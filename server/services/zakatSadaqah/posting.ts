import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountingEntries,
  accounts,
  charityDisbursements,
  doubleEntrySettings,
  sadaqahCarryovers,
  sadaqahInvoiceAllocations,
  sadaqahMonthlyRuns,
  statutoryAccountingProfiles,
  statutoryAccountMappings,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { DB, Tx } from "../../db";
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
    createdBy: number | null;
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

async function reconcileSignedPairPrefixTx(
  tx: Tx,
  input: {
    prefixKind: "CARRY" | "CASH";
    runId: number;
    targetSignedByPair: Map<string, Decimal>;
    actorUserId: number | null;
    notes: string;
  },
): Promise<void> {
  const existingRows = await tx
    .select({
      amount: accountingEntries.amount,
      dedupeKey: accountingEntries.dedupeKey,
    })
    .from(accountingEntries)
    .where(
      sql`${accountingEntries.dedupeKey} LIKE ${`SADAQAH_INTERBRANCH_OUT:${input.prefixKind}:RUN:${input.runId}:%`}`,
    );

  const re = new RegExp(
    `^SADAQAH_INTERBRANCH_OUT:${input.prefixKind}:RUN:\\d+:O(\\d+):F(\\d+):S\\d+$`,
  );
  const postedSignedByPair = new Map<string, Decimal>();
  for (const row of existingRows) {
    const m = (row.dedupeKey ?? "").match(re);
    if (!m) continue;
    const orig = Number(m[1]);
    const fund = Number(m[2]);
    const minB = Math.min(orig, fund);
    const maxB = Math.max(orig, fund);
    const pairKey = `${minB}:${maxB}`;
    const amt = round2(money(row.amount));
    const signed = orig === minB ? amt : amt.neg();
    postedSignedByPair.set(
      pairKey,
      round2((postedSignedByPair.get(pairKey) ?? money(0)).plus(signed)),
    );
  }

  const allPairKeys = Array.from(
    new Set([
      ...Array.from(input.targetSignedByPair.keys()),
      ...Array.from(postedSignedByPair.keys()),
    ]),
  ).sort();

  let seq = existingRows.length;
  for (const pairKey of allPairKeys) {
    const [minBStr, maxBStr] = pairKey.split(":");
    const minB = Number(minBStr);
    const maxB = Number(maxBStr);
    const target = input.targetSignedByPair.get(pairKey) ?? money(0);
    const posted = postedSignedByPair.get(pairKey) ?? money(0);
    const diff = round2(target.minus(posted));
    if (diff.isZero()) continue;
    seq += 1;
    const originBranchId = diff.gt(0) ? minB : maxB;
    const fundingBranchId = diff.gt(0) ? maxB : minB;
    await postSadaqahInterbranchTransferTx(tx, {
      originBranchId,
      fundingBranchId,
      amount: diff.abs(),
      dedupeSuffix: `${input.prefixKind}:RUN:${input.runId}:O${originBranchId}:F${fundingBranchId}:S${seq}`,
      createdBy: input.actorUserId,
      notes: input.notes,
    });
  }
}

/**
 * يسوّي كافة القيود البينية (INTERBRANCH_CLEARING) لمسيّر صدقة موحّد للشركة:
 * 1) مقاصة الترحيل العابرة للفروع (`CARRY:RUN:<id>`) — وتُعكس تلقائياً للصفر عند إعادة فتح مسيّر غير مصروف إلى `PENDING_APPROVAL`.
 * 2) تسوية الدفعات النقدية العابرة للفروع (`CASH:RUN:<id>`) — وتُعيد توزيع أنصبة الفروع تلقائياً حتى لو أُلغيت فاتورة فرع منشئ أثناء الصرف الجزئي وأُغلق المسيّر.
 */
export async function reconcileCompanyRunInterbranchLedgerTx(
  tx: Tx,
  runId: number,
  actorUserId: number | null,
): Promise<void> {
  const [run] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(eq(sadaqahMonthlyRuns.id, runId))
    .limit(1);
  if (!run || run.branchId != null) {
    return;
  }

  // إذا أُعيد فتح المسيّر إلى المسودة أو بانتظار الاعتماد، تصبح التسويات البينية المستهدفة صفراً فتُعكس أي قيود مقاصة سابقة
  if (run.status === "DRAFT" || run.status === "PENDING_APPROVAL") {
    await reconcileSignedPairPrefixTx(tx, {
      prefixKind: "CARRY",
      runId,
      targetSignedByPair: new Map(),
      actorUserId,
      notes: `عكس مقاصة ترحيل صدقة عابر للفروع عند إعادة فتح مسيّر شهر (${run.month}) #${runId}`,
    });
    await reconcileSignedPairPrefixTx(tx, {
      prefixKind: "CASH",
      runId,
      targetSignedByPair: new Map(),
      actorUserId,
      notes: `عكس تسوية صدقة نقدية عابرة للفروع عند إعادة فتح مسيّر شهر (${run.month}) #${runId}`,
    });
    return;
  }

  // الاستحقاق الإجمالي الفعّال المسوّى لكل فرع على هذا المسيّر = التخصيصات القائمة + أي ترحيل فائض متولّد من هذا المسيّر
  const allocByBranchRows = await tx
    .select({
      branchId: sadaqahInvoiceAllocations.branchId,
      gross: sql<string>`CAST(COALESCE(SUM(${sadaqahInvoiceAllocations.allocatedAmount}), 0) AS CHAR)`,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.settledInRunId, runId),
        eq(sadaqahInvoiceAllocations.status, "ELIGIBLE_ACCRUED"),
      ),
    )
    .groupBy(sadaqahInvoiceAllocations.branchId)
    .orderBy(sadaqahInvoiceAllocations.branchId);

  const originCarryRows = await tx
    .select({
      branchId: sadaqahCarryovers.branchId,
      deltaSum: sql<string>`CAST(COALESCE(SUM(${sadaqahCarryovers.deltaAmount}), 0) AS CHAR)`,
    })
    .from(sadaqahCarryovers)
    .where(eq(sadaqahCarryovers.originRunId, runId))
    .groupBy(sadaqahCarryovers.branchId)
    .orderBy(sadaqahCarryovers.branchId);

  const grossLeftByBranch = new Map<number, Decimal>();
  for (const r of allocByBranchRows) {
    const b = Number(r.branchId);
    grossLeftByBranch.set(
      b,
      round2((grossLeftByBranch.get(b) ?? money(0)).plus(money(r.gross))),
    );
  }
  for (const oc of originCarryRows) {
    const b = Number(oc.branchId);
    grossLeftByBranch.set(
      b,
      round2((grossLeftByBranch.get(b) ?? money(0)).plus(money(oc.deltaSum))),
    );
  }

  // الجزء (أ): مقاصة أرصدة الترحيل المستهلكة في المسيّر
  let carryBudget = round2(money(run.carryoverDeducted));
  const carryLeftByBranch = new Map<number, Decimal>();
  if (carryBudget.gt(0)) {
    const persistedSlices = Array.isArray(run.carryoverAllocationsJson)
      ? run.carryoverAllocationsJson
      : [];
    if (persistedSlices.length > 0) {
      for (const sl of persistedSlices) {
        if (carryBudget.lte(0)) break;
        const b = Number(sl.branchId);
        const take = Decimal.min(carryBudget, round2(money(sl.amount)));
        if (take.gt(0)) {
          carryLeftByBranch.set(
            b,
            round2((carryLeftByBranch.get(b) ?? money(0)).plus(take)),
          );
          carryBudget = round2(carryBudget.minus(take));
        }
      }
    } else {
      const carryRows = await tx
        .select({
          branchId: sadaqahCarryovers.branchId,
          appliedAmount: sadaqahCarryovers.appliedAmount,
        })
        .from(sadaqahCarryovers)
        .where(eq(sadaqahCarryovers.appliedInRunId, runId))
        .orderBy(sadaqahCarryovers.id);
      for (const cr of carryRows) {
        if (carryBudget.lte(0)) break;
        const b = Number(cr.branchId);
        const take = Decimal.min(carryBudget, round2(money(cr.appliedAmount)));
        if (take.gt(0)) {
          carryLeftByBranch.set(
            b,
            round2((carryLeftByBranch.get(b) ?? money(0)).plus(take)),
          );
          carryBudget = round2(carryBudget.minus(take));
        }
      }
    }
  }

  for (const [b, cAmt] of Array.from(carryLeftByBranch.entries()).sort(
    (a, z) => a[0] - z[0],
  )) {
    if (cAmt.lte(0)) continue;
    const gAmt = grossLeftByBranch.get(b) ?? money(0);
    if (gAmt.lte(0)) continue;
    const same = Decimal.min(cAmt, gAmt);
    carryLeftByBranch.set(b, round2(cAmt.minus(same)));
    grossLeftByBranch.set(b, round2(gAmt.minus(same)));
  }

  const targetCarrySignedByPair = new Map<string, Decimal>();
  for (const [carryBranchA, initRemCarry] of Array.from(
    carryLeftByBranch.entries(),
  ).sort((a, z) => a[0] - z[0])) {
    let remCarry = initRemCarry;
    if (remCarry.lte(0)) continue;
    for (const [allocBranchB, remGross] of Array.from(
      grossLeftByBranch.entries(),
    ).sort((a, z) => a[0] - z[0])) {
      if (remCarry.lte(0)) break;
      if (allocBranchB === carryBranchA || remGross.lte(0)) continue;
      const cross = Decimal.min(remCarry, remGross);
      if (cross.gt(0)) {
        remCarry = round2(remCarry.minus(cross));
        carryLeftByBranch.set(carryBranchA, remCarry);
        grossLeftByBranch.set(allocBranchB, round2(remGross.minus(cross)));
        const minB = Math.min(allocBranchB, carryBranchA);
        const maxB = Math.max(allocBranchB, carryBranchA);
        const pairKey = `${minB}:${maxB}`;
        const signed = allocBranchB === minB ? cross : cross.neg();
        targetCarrySignedByPair.set(
          pairKey,
          round2(
            (targetCarrySignedByPair.get(pairKey) ?? money(0)).plus(signed),
          ),
        );
      }
    }
  }

  await reconcileSignedPairPrefixTx(tx, {
    prefixKind: "CARRY",
    runId,
    targetSignedByPair: targetCarrySignedByPair,
    actorUserId,
    notes: `مقاصة ترحيل صدقة عابر للفروع — مسيّر شهر (${run.month}) #${runId}`,
  });

  // الجزء (ب): تسوية الدفعات النقدية الفعلية على المسيّر مقابل صافي التزام كل فرع بعد المقاصة
  const disbRows = await tx
    .select({
      branchId: charityDisbursements.branchId,
      amount: charityDisbursements.amount,
    })
    .from(charityDisbursements)
    .where(eq(charityDisbursements.sadaqahRunId, runId))
    .orderBy(charityDisbursements.id);

  const paidLeftByBranch = new Map<number, Decimal>();
  for (const d of disbRows) {
    const fb = Number(d.branchId);
    paidLeftByBranch.set(
      fb,
      round2((paidLeftByBranch.get(fb) ?? money(0)).plus(money(d.amount))),
    );
  }

  for (const [fb, pAmt] of Array.from(paidLeftByBranch.entries()).sort(
    (a, z) => a[0] - z[0],
  )) {
    if (pAmt.lte(0)) continue;
    const ownNeed = grossLeftByBranch.get(fb) ?? money(0);
    if (ownNeed.lte(0)) continue;
    const sameCash = Decimal.min(pAmt, ownNeed);
    paidLeftByBranch.set(fb, round2(pAmt.minus(sameCash)));
    grossLeftByBranch.set(fb, round2(ownNeed.minus(sameCash)));
  }

  const targetCashSignedByPair = new Map<string, Decimal>();
  for (const [fundingBranchId, initRemPaid] of Array.from(
    paidLeftByBranch.entries(),
  ).sort((a, z) => a[0] - z[0])) {
    let remPaid = initRemPaid;
    if (remPaid.lte(0)) continue;
    for (const [originBranchId, remNeed] of Array.from(
      grossLeftByBranch.entries(),
    ).sort((a, z) => a[0] - z[0])) {
      if (remPaid.lte(0)) break;
      if (originBranchId === fundingBranchId || remNeed.lte(0)) continue;
      const crossCash = Decimal.min(remPaid, remNeed);
      if (crossCash.gt(0)) {
        remPaid = round2(remPaid.minus(crossCash));
        paidLeftByBranch.set(fundingBranchId, remPaid);
        grossLeftByBranch.set(originBranchId, round2(remNeed.minus(crossCash)));
        const minB = Math.min(originBranchId, fundingBranchId);
        const maxB = Math.max(originBranchId, fundingBranchId);
        const pairKey = `${minB}:${maxB}`;
        const signed = originBranchId === minB ? crossCash : crossCash.neg();
        targetCashSignedByPair.set(
          pairKey,
          round2(
            (targetCashSignedByPair.get(pairKey) ?? money(0)).plus(signed),
          ),
        );
      }
    }
  }

  await reconcileSignedPairPrefixTx(tx, {
    prefixKind: "CASH",
    runId,
    targetSignedByPair: targetCashSignedByPair,
    actorUserId,
    notes: `تسوية صدقة شهر (${run.month}) بين الفروع — مسيّر #${runId}`,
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

function rowsOfResult(res: unknown): Array<Record<string, unknown>> {
  const data = (res as unknown[][])?.[0] ?? res;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
}

/**
 * قراءة خفيفة وفورية لأرصدة التزامات الصدقة والزكاة المستحقة مباشرة عبر فهرس اليومية (ACTIVE/SHADOW)
 * أو فهرس `uq_entry_dedupe` في `accountingEntries` (وضع OFF)، دون تشغيل عشرات استعلامات المركز المالي الكامل.
 */
export async function readCharityLiabilityBalances(
  db: DB | Tx,
  opts?: {
    branchId?: number | null;
    asOf?: string | null;
    modeOverride?: { mode?: string; cycleId?: string | null } | null;
  },
): Promise<{
  sadaqahPayable: Decimal;
  sadaqahPrepaidAsset: Decimal;
  zakatPayable: Decimal;
}> {
  const bId = opts?.branchId ?? null;
  const asOf = opts?.asOf ?? null;

  const deMode =
    opts?.modeOverride !== undefined
      ? opts.modeOverride
      : (rowsOfResult(
          await db.execute(sql`
            SELECT mode, shadowCycleId AS cycleId FROM doubleEntrySettings WHERE id = 1 LIMIT 1
          `),
        )[0] as { mode?: string; cycleId?: string | null } | undefined);

  const charityLiabilityRows =
    deMode?.cycleId && (deMode.mode === "ACTIVE" || deMode.mode === "SHADOW")
      ? (rowsOfResult(
          await db.execute(sql`
            SELECT
              jl.role AS role,
              CAST(COALESCE(SUM(jl.credit - jl.debit), 0) AS CHAR) AS balance
            FROM journalLines jl
            INNER JOIN journalEntries je ON je.id = jl.journalId
            WHERE je.status = 'POSTED'
              AND je.cycleId = ${deMode.cycleId}
              AND jl.role IN ('SADAQAH_PAYABLE', 'ZAKAT_PAYABLE')
              ${bId ? sql`AND je.branchId = ${bId}` : sql``}
              ${asOf ? sql`AND je.entryDate <= ${asOf}` : sql``}
            GROUP BY jl.role
          `),
        ) as Array<{ role: string; balance: string }>)
      : (rowsOfResult(
          await db.execute(sql`
            SELECT
              CASE
                WHEN ae.dedupeKey LIKE 'SADAQAH_%' OR ae.dedupeKey LIKE 'CHARITY_DISB_REVERSAL:SADAQAH:%' THEN 'SADAQAH_PAYABLE'
                ELSE 'ZAKAT_PAYABLE'
              END AS role,
              CAST(COALESCE(SUM(CASE
                WHEN ae.dedupeKey LIKE 'SADAQAH_ACCRUAL:%' OR ae.dedupeKey LIKE 'SADAQAH_REVERSAL:%' THEN ae.amount
                WHEN ae.dedupeKey LIKE 'SADAQAH_SETTLEMENT:%' OR ae.dedupeKey LIKE 'CHARITY_DISB_REVERSAL:SADAQAH:%' THEN -ae.amount
                WHEN ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_IN:%' THEN ae.amount
                WHEN ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_OUT:%' THEN -ae.amount
                WHEN ae.dedupeKey LIKE 'ZAKAT_ACCRUAL:%' OR ae.dedupeKey LIKE 'ZAKAT_REVERSAL:%' THEN ae.amount
                WHEN ae.dedupeKey LIKE 'ZAKAT_SETTLEMENT:%' OR ae.dedupeKey LIKE 'CHARITY_DISB_REVERSAL:ZAKAT:%' THEN -ae.amount
                WHEN ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_IN:%' THEN ae.amount
                WHEN ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_OUT:%' THEN -ae.amount
                ELSE 0
              END), 0) AS CHAR) AS balance
            FROM accountingEntries ae
            WHERE (
              ae.dedupeKey LIKE 'SADAQAH_ACCRUAL:%'
              OR ae.dedupeKey LIKE 'SADAQAH_REVERSAL:%'
              OR ae.dedupeKey LIKE 'SADAQAH_SETTLEMENT:%'
              OR ae.dedupeKey LIKE 'CHARITY_DISB_REVERSAL:SADAQAH:%'
              OR ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_IN:%'
              OR ae.dedupeKey LIKE 'SADAQAH_INTERBRANCH_OUT:%'
              OR ae.dedupeKey LIKE 'ZAKAT_ACCRUAL:%'
              OR ae.dedupeKey LIKE 'ZAKAT_REVERSAL:%'
              OR ae.dedupeKey LIKE 'ZAKAT_SETTLEMENT:%'
              OR ae.dedupeKey LIKE 'CHARITY_DISB_REVERSAL:ZAKAT:%'
              OR ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_IN:%'
              OR ae.dedupeKey LIKE 'ZAKAT_INTERBRANCH_OUT:%'
            )
              ${bId ? sql`AND ae.branchId = ${bId}` : sql``}
              ${asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``}
            GROUP BY role
          `),
        ) as Array<{ role: string; balance: string }>);

  const charityByRole = new Map(
    charityLiabilityRows.map((row) => [
      String(row.role),
      money(row.balance ?? 0),
    ]),
  );
  const rawSadaqahPayable = charityByRole.get("SADAQAH_PAYABLE") ?? money(0);
  const rawZakatPayable = charityByRole.get("ZAKAT_PAYABLE") ?? money(0);
  const sadaqahPayable = rawSadaqahPayable.gt(0) ? rawSadaqahPayable : money(0);
  const sadaqahPrepaidAsset = rawSadaqahPayable.lt(0)
    ? rawSadaqahPayable.abs()
    : money(0);
  const zakatPayable = rawZakatPayable.gt(0) ? rawZakatPayable : money(0);

  return {
    sadaqahPayable,
    sadaqahPrepaidAsset,
    zakatPayable,
  };
}
