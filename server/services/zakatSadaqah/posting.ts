import { TRPCError } from "@trpc/server";
import type Decimal from "decimal.js";
import { and, eq, inArray } from "drizzle-orm";
import {
  accounts,
  doubleEntrySettings,
  statutoryAccountingProfiles,
  statutoryAccountMappings,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { Tx } from "../../db";
import {
  createPostingIntent,
  signedPostingLines,
  type AccountRole,
  type PostingIntent,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import { paymentAssetRole, type PostingCashBucket } from "../sale/paymentPosting";
import type { ZakatEquitySourceRole } from "../../../shared/zakatSadaqahTerms";

/**
 * يتحقق من جاهزية الحسابات التشغيلية وخريطة الدليل النظامي المعتمد (في حال تفعيل القيد المزدوج ACTIVE/SHADOW)
 * قبل تفعيل قواعد الصدقة أو اعتماد الزكاة، لمنع فشل القيود اللاحقة على المبيعات أو حقوق الملكية.
 */
export async function assertRolesPostingReadinessTx(
  tx: Tx,
  roles: readonly AccountRole[],
  featureTitle: string,
): Promise<void> {
  const uniqueRoles = Array.from(new Set(roles));
  const internalRows = await tx
    .select({
      id: accounts.id,
      code: accounts.code,
      systemRole: accounts.systemRole,
    })
    .from(accounts)
    .where(
      and(eq(accounts.isActive, true), inArray(accounts.systemRole, uniqueRoles)),
    );
  const internalByRole = new Map(
    internalRows
      .filter((r) => r.systemRole)
      .map((r) => [r.systemRole!, r]),
  );
  const missingRoles = uniqueRoles.filter((r) => !internalByRole.has(r));
  if (missingRoles.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذر ${featureTitle} لغياب حسابات تشغيلية مطلوبة`,
        why: `شجرة الحسابات لا تحتوي على حساب نشط للأدوار (${missingRoles.join("، ")})`,
        doThis: "تحقق من تطبيق ترحيل قاعدة البيانات 0436 وتفعيل حسابات الزكاة والصدقة",
      }),
    });
  }

  const [deSettings] = await tx
    .select({ mode: doubleEntrySettings.mode })
    .from(doubleEntrySettings)
    .where(eq(doubleEntrySettings.id, 1))
    .limit(1);
  if (
    !deSettings ||
    (deSettings.mode !== "ACTIVE" && deSettings.mode !== "SHADOW")
  ) {
    return;
  }

  const [activeProfile] = await tx
    .select({
      id: statutoryAccountingProfiles.id,
      version: statutoryAccountingProfiles.version,
    })
    .from(statutoryAccountingProfiles)
    .where(eq(statutoryAccountingProfiles.status, "ACTIVE"))
    .for("share")
    .limit(1);
  if (!activeProfile) {
    return;
  }

  const mappingRows = await tx
    .select({ internalAccountId: statutoryAccountMappings.internalAccountId })
    .from(statutoryAccountMappings)
    .where(
      and(
        eq(statutoryAccountMappings.profileId, activeProfile.id),
        inArray(
          statutoryAccountMappings.internalAccountId,
          internalRows.map((r) => Number(r.id)),
        ),
      ),
    );
  const mappedIds = new Set(mappingRows.map((r) => Number(r.internalAccountId)));
  const unmappedCodes = internalRows
    .filter((r) => !mappedIds.has(Number(r.id)))
    .map((r) => r.code);
  if (unmappedCodes.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذر ${featureTitle} قبل ترقية ربط الدليل المحاسبي النظامي`,
        why: `الإصدار النظامي المعتمد حالياً (v${activeProfile.version}) يفتقد ربط الحسابات المستحدثة (${unmappedCodes.join("، ")}) بينما القيد المزدوج مفعّل`,
        doThis: "نفّذ ترقية إصدار الدليل العراقي الموحد واعتمده لتغطية حسابات الزكاة والصدقة أولاً",
      }),
    });
  }
}

function positiveComponents(
  debitRole: AccountRole,
  creditRole: AccountRole,
  amount: Decimal,
): PostingSourceComponents {
  const abs = round2(amount.abs());
  return {
    roleDebits: { [debitRole]: abs },
    roleCredits: { [creditRole]: abs },
  };
}

export function sadaqahAccrualSourceComponents(amount: Decimal): PostingSourceComponents {
  return positiveComponents("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", amount);
}

export function sadaqahAccrualIntent(amount: Decimal): PostingIntent {
  const positive = round2(amount.abs());
  const sourceComponents = sadaqahAccrualSourceComponents(positive);
  return createPostingIntent(
    "ADJUST_SADAQAH_ACCRUAL",
    "ADJUST",
    signedPostingLines("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", positive),
    sourceComponents,
  );
}

export function sadaqahReversalSourceComponents(absAmount: Decimal): PostingSourceComponents {
  return positiveComponents("SADAQAH_PAYABLE", "SADAQAH_EXPENSE", absAmount);
}

export function sadaqahReversalIntent(absAmount: Decimal): PostingIntent {
  const positive = round2(absAmount.abs());
  const sourceComponents = sadaqahReversalSourceComponents(positive);
  return createPostingIntent(
    "ADJUST_SADAQAH_ACCRUAL_REVERSAL",
    "ADJUST",
    signedPostingLines("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", positive.neg()),
    sourceComponents,
  );
}

export function sadaqahSettlementSourceComponents(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingSourceComponents {
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  return positiveComponents("SADAQAH_PAYABLE", assetRole, amount);
}

export function sadaqahSettlementIntent(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const sourceComponents = sadaqahSettlementSourceComponents(
    paymentMethod,
    cashBucket,
    positive,
  );
  return createPostingIntent(
    "PAYMENT_OUT_SADAQAH_SETTLEMENT",
    "PAYMENT_OUT",
    signedPostingLines("SADAQAH_PAYABLE", assetRole, positive),
    sourceComponents,
  );
}

export function zakatEquityAccrualSourceComponents(
  equitySourceRole: ZakatEquitySourceRole,
  amount: Decimal,
): PostingSourceComponents {
  return positiveComponents(equitySourceRole, "ZAKAT_PAYABLE", amount);
}

export function zakatEquityAccrualIntent(
  equitySourceRole: ZakatEquitySourceRole,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const sourceComponents = zakatEquityAccrualSourceComponents(
    equitySourceRole,
    positive,
  );
  return createPostingIntent(
    "ADJUST_ZAKAT_EQUITY_ACCRUAL",
    "ADJUST",
    signedPostingLines(equitySourceRole, "ZAKAT_PAYABLE", positive),
    sourceComponents,
  );
}

export function zakatEquityReversalSourceComponents(
  equitySourceRole: ZakatEquitySourceRole,
  absAmount: Decimal,
): PostingSourceComponents {
  return positiveComponents("ZAKAT_PAYABLE", equitySourceRole, absAmount);
}

export function zakatEquityReversalIntent(
  equitySourceRole: ZakatEquitySourceRole,
  absAmount: Decimal,
): PostingIntent {
  const positive = round2(absAmount.abs());
  const sourceComponents = zakatEquityReversalSourceComponents(
    equitySourceRole,
    positive,
  );
  return createPostingIntent(
    "ADJUST_ZAKAT_EQUITY_REVERSAL",
    "ADJUST",
    signedPostingLines(equitySourceRole, "ZAKAT_PAYABLE", positive.neg()),
    sourceComponents,
  );
}

export function zakatSettlementSourceComponents(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingSourceComponents {
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  return positiveComponents("ZAKAT_PAYABLE", assetRole, amount);
}

export function zakatSettlementIntent(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const sourceComponents = zakatSettlementSourceComponents(
    paymentMethod,
    cashBucket,
    positive,
  );
  return createPostingIntent(
    "PAYMENT_OUT_ZAKAT_SETTLEMENT",
    "PAYMENT_OUT",
    signedPostingLines("ZAKAT_PAYABLE", assetRole, positive),
    sourceComponents,
  );
}

export async function postSadaqahAccrualEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    invoiceId: number;
    revision: number;
    amount: Decimal;
    createdBy: number | null;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = sadaqahAccrualSourceComponents(positive);
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: sadaqahAccrualIntent(positive),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    invoiceId: input.invoiceId,
    revenue: money(0),
    cost: positive,
    profit: positive.neg(),
    amount: positive,
    dedupeKey: `SADAQAH_ACCRUAL:INV:${input.invoiceId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postSadaqahReversalEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    invoiceId: number;
    revision: number;
    absAmount: Decimal;
    createdBy: number | null;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.absAmount.abs());
  const signed = positive.neg();
  const sourceComponents = sadaqahReversalSourceComponents(positive);
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: sadaqahReversalIntent(positive),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    invoiceId: input.invoiceId,
    revenue: money(0),
    cost: signed,
    profit: positive,
    amount: signed,
    dedupeKey: `SADAQAH_REVERSAL:INV:${input.invoiceId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postSadaqahSettlementEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    receiptId: number;
    paymentMethod: string;
    cashBucket: PostingCashBucket;
    amount: Decimal;
    dedupeSuffix: string;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = sadaqahSettlementSourceComponents(
    input.paymentMethod,
    input.cashBucket,
    positive,
  );
  return postEntry(tx, {
    entryType: "PAYMENT_OUT",
    postingIntent: sadaqahSettlementIntent(
      input.paymentMethod,
      input.cashBucket,
      positive,
    ),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    receiptId: input.receiptId,
    paymentMethod: input.paymentMethod,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `SADAQAH_SETTLEMENT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

/**
 * ينقل التزام الصدقة المستحقة من الفرع المنشئ إلى فرع التمويل عبر INTERBRANCH_CLEARING
 * عند صرف مسيّر صدقة موحّد للشركة من خزينة فرع واحد، ليبقى رصيد كل فرع متطابقاً 100%.
 */
export async function postSadaqahInterbranchTransferTx(
  tx: Tx,
  input: {
    originBranchId: number;
    fundingBranchId: number;
    amount: Decimal;
    dedupeSuffix: string;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<void> {
  const positive = round2(input.amount.abs());
  if (!positive.gt(0) || input.originBranchId === input.fundingBranchId) {
    return;
  }

  const outComponents = positiveComponents(
    "SADAQAH_PAYABLE",
    "INTERBRANCH_CLEARING",
    positive,
  );
  await postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: createPostingIntent(
      "ADJUST_SADAQAH_INTERBRANCH_OUT",
      "ADJUST",
      signedPostingLines("SADAQAH_PAYABLE", "INTERBRANCH_CLEARING", positive),
      outComponents,
    ),
    postingSourceComponents: outComponents,
    branchId: input.originBranchId,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `SADAQAH_INTERBRANCH_OUT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: `${input.notes} (نقل التزام الصدقة من الفرع #${input.originBranchId} إلى فرع الصرف #${input.fundingBranchId})`,
  });

  const inComponents = positiveComponents(
    "INTERBRANCH_CLEARING",
    "SADAQAH_PAYABLE",
    positive,
  );
  await postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: createPostingIntent(
      "ADJUST_SADAQAH_INTERBRANCH_IN",
      "ADJUST",
      signedPostingLines("INTERBRANCH_CLEARING", "SADAQAH_PAYABLE", positive),
      inComponents,
    ),
    postingSourceComponents: inComponents,
    branchId: input.fundingBranchId,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `SADAQAH_INTERBRANCH_IN:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: `${input.notes} (استلام التزام صدقة الفرع #${input.originBranchId} للتسديد من فرع الصرف #${input.fundingBranchId})`,
  });
}

export async function postZakatEquityAccrualEntryTx(
  tx: Tx,
  input: {
    assessmentId: number;
    equitySourceRole: ZakatEquitySourceRole;
    amount: Decimal;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = zakatEquityAccrualSourceComponents(
    input.equitySourceRole,
    positive,
  );
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: zakatEquityAccrualIntent(input.equitySourceRole, positive),
    postingSourceComponents: sourceComponents,
    branchId: null,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_ACCRUAL:CERT:${input.assessmentId}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postZakatEquityReversalEntryTx(
  tx: Tx,
  input: {
    assessmentId: number;
    revision: number;
    equitySourceRole: ZakatEquitySourceRole;
    absAmount: Decimal;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.absAmount.abs());
  const sourceComponents = zakatEquityReversalSourceComponents(
    input.equitySourceRole,
    positive,
  );
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: zakatEquityReversalIntent(input.equitySourceRole, positive),
    postingSourceComponents: sourceComponents,
    branchId: null,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive.neg(),
    dedupeKey: `ZAKAT_REVERSAL:CERT:${input.assessmentId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postZakatSettlementEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    receiptId: number;
    paymentMethod: string;
    cashBucket: PostingCashBucket;
    amount: Decimal;
    dedupeSuffix: string;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());

  // نقل التزام الزكاة المسدّد من نطاق الشركة العام (branchId: null) إلى فرع التمويل عبر جاري الفروع
  const outComponents = positiveComponents(
    "ZAKAT_PAYABLE",
    "INTERBRANCH_CLEARING",
    positive,
  );
  await postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: createPostingIntent(
      "ADJUST_ZAKAT_INTERBRANCH_OUT",
      "ADJUST",
      signedPostingLines("ZAKAT_PAYABLE", "INTERBRANCH_CLEARING", positive),
      outComponents,
    ),
    postingSourceComponents: outComponents,
    branchId: null,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_INTERBRANCH_OUT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: `${input.notes} (تخفيض مخصص الزكاة العام مقابل تمويل الفرع #${input.branchId})`,
  });

  const inComponents = positiveComponents(
    "INTERBRANCH_CLEARING",
    "ZAKAT_PAYABLE",
    positive,
  );
  await postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: createPostingIntent(
      "ADJUST_ZAKAT_INTERBRANCH_IN",
      "ADJUST",
      signedPostingLines("INTERBRANCH_CLEARING", "ZAKAT_PAYABLE", positive),
      inComponents,
    ),
    postingSourceComponents: inComponents,
    branchId: input.branchId,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_INTERBRANCH_IN:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: `${input.notes} (إثبات التزام الزكاة على فرع التمويل #${input.branchId} مقابل جاري المركز العام)`,
  });

  const sourceComponents = zakatSettlementSourceComponents(
    input.paymentMethod,
    input.cashBucket,
    positive,
  );
  return postEntry(tx, {
    entryType: "PAYMENT_OUT",
    postingIntent: zakatSettlementIntent(
      input.paymentMethod,
      input.cashBucket,
      positive,
    ),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    receiptId: input.receiptId,
    paymentMethod: input.paymentMethod,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_SETTLEMENT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}
