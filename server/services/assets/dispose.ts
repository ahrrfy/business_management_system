// إخراج من الخدمة (retired) أو استبعاد ببيع/خردة (disposed) مع احتساب الربح/الخسارة.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, desc, eq, isNull, like, sql } from "drizzle-orm";
import {
  accountingEntries,
  accrualObligations,
  assetCustodyLog,
  fixedAssets,
  receipts,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
  type AccountRole,
  type JournalLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, toDateStr, toDbMoney } from "../money";
import { computeSignature, nextVoucherNumber } from "../voucher/helpers";
import { type Actor, withTx } from "../tx";
import { companyBranchScope } from "../companyBranchScope";
import { computeDepreciation } from "./depreciation";
import { loadForUpdate } from "./helpers";
import { getAsset } from "./queries";
import {
  assertCashOutAvailable,
  lockCashSourceForUpdate,
  lockMaterializedCashReceiptSourceForWrite,
} from "../cash/cashAvailability";
import { assertPeriodOpen } from "../periodLockService";
import { resolveApprovalActor } from "../approval/ownerGate";

export interface DisposeInput {
  kind: "retired" | "disposed";
  date: string;
  reason?: string | null;
  value?: string | number | null;
}

/** قيد إلغاء الاعتراف الكامل بالأصل: gross cost + contra asset + gain/loss + cash proceeds. */
export function fullDisposalLines(
  purchaseValue: Decimal,
  accumulatedDepreciation: Decimal,
  proceeds: Decimal,
  gain: Decimal,
  cashRole: AccountRole = "TREASURY_CASH",
): JournalLine[] {
  const lines: JournalLine[] = [];
  if (proceeds.gt(0)) lines.push(debitLine(cashRole, proceeds));
  if (accumulatedDepreciation.gt(0)) {
    lines.push(debitLine("ACCUMULATED_DEPRECIATION", accumulatedDepreciation));
  }
  if (gain.lt(0)) lines.push(debitLine("ASSET_DISPOSAL_LOSS", gain.abs()));
  if (purchaseValue.gt(0))
    lines.push(creditLine("FIXED_ASSETS", purchaseValue));
  if (gain.gt(0)) lines.push(creditLine("ASSET_DISPOSAL_GAIN", gain));
  return lines;
}

/** Independent role evidence derived from the disposal facts, not from intent lines. */
export function fullDisposalSourceComponents(
  purchaseValue: Decimal,
  accumulatedDepreciation: Decimal,
  proceeds: Decimal,
  gain: Decimal,
  cashRole: AccountRole = "TREASURY_CASH",
): PostingSourceComponents {
  const roleDebits: Partial<Record<AccountRole, Decimal>> = {};
  const roleCredits: Partial<Record<AccountRole, Decimal>> = {};
  if (proceeds.gt(0)) roleDebits[cashRole] = proceeds;
  if (accumulatedDepreciation.gt(0)) {
    roleDebits.ACCUMULATED_DEPRECIATION = accumulatedDepreciation;
  }
  if (gain.lt(0)) roleDebits.ASSET_DISPOSAL_LOSS = gain.abs();
  if (purchaseValue.gt(0)) roleCredits.FIXED_ASSETS = purchaseValue;
  if (gain.gt(0)) roleCredits.ASSET_DISPOSAL_GAIN = gain;
  return { roleDebits, roleCredits };
}

/**
 * الجزء المتبقّي من إلغاء الاعتراف بعد أن أثبت PAYMENT_IN النقد مقابل FIXED_ASSETS بالمتحصّل.
 * قد يكون رصيد FIXED_ASSETS المتبقي مديناً إن تجاوز الربح الإهلاك المتراكم؛ نوجّهه بإشارته الفعلية.
 */
export function disposalAdjustmentLines(
  purchaseValue: Decimal,
  accumulatedDepreciation: Decimal,
  proceeds: Decimal,
  gain: Decimal,
  cashRole: AccountRole = "TREASURY_CASH",
): JournalLine[] {
  if (proceeds.isZero()) {
    return fullDisposalLines(
      purchaseValue,
      accumulatedDepreciation,
      proceeds,
      gain,
      cashRole,
    );
  }
  const lines: JournalLine[] = [];
  if (accumulatedDepreciation.gt(0)) {
    lines.push(debitLine("ACCUMULATED_DEPRECIATION", accumulatedDepreciation));
  }
  const fixedResidual = purchaseValue.minus(proceeds);
  if (fixedResidual.gt(0))
    lines.push(creditLine("FIXED_ASSETS", fixedResidual));
  else if (fixedResidual.lt(0))
    lines.push(debitLine("FIXED_ASSETS", fixedResidual.abs()));
  if (gain.gt(0)) lines.push(creditLine("ASSET_DISPOSAL_GAIN", gain));
  else if (gain.lt(0))
    lines.push(debitLine("ASSET_DISPOSAL_LOSS", gain.abs()));
  return lines;
}

/** Independent role evidence for the residual derecognition after proceeds posting. */
export function disposalAdjustmentSourceComponents(
  purchaseValue: Decimal,
  accumulatedDepreciation: Decimal,
  proceeds: Decimal,
  gain: Decimal,
  cashRole: AccountRole = "TREASURY_CASH",
): PostingSourceComponents {
  if (proceeds.isZero()) {
    return fullDisposalSourceComponents(
      purchaseValue,
      accumulatedDepreciation,
      proceeds,
      gain,
      cashRole,
    );
  }
  const roleDebits: Partial<Record<AccountRole, Decimal>> = {};
  const roleCredits: Partial<Record<AccountRole, Decimal>> = {};
  if (accumulatedDepreciation.gt(0)) {
    roleDebits.ACCUMULATED_DEPRECIATION = accumulatedDepreciation;
  }
  const fixedResidual = purchaseValue.minus(proceeds);
  if (fixedResidual.gt(0)) roleCredits.FIXED_ASSETS = fixedResidual;
  else if (fixedResidual.lt(0)) roleDebits.FIXED_ASSETS = fixedResidual.abs();
  if (gain.gt(0)) roleCredits.ASSET_DISPOSAL_GAIN = gain;
  else if (gain.lt(0)) roleDebits.ASSET_DISPOSAL_LOSS = gain.abs();
  return { roleDebits, roleCredits };
}

/** إخراج من الخدمة (retired) أو استبعاد ببيع/خردة (disposed) مع احتساب الربح/الخسارة. */
export async function disposeAsset(
  assetId: number,
  input: DisposeInput,
  actor: Actor,
) {
  const scope = companyBranchScope(actor);
  await withTx(async (tx) => {
    // مسار اعتماد اقتناء الأصل يقفل الخزينة قبل الأصل. نأخذ معاينة غير قافلة للفرع
    // ثم نتبع الترتيب نفسه حتى لا نصنع دورة asset → treasury مقابل treasury → asset.
    let prelockedCashBranchId: number | null = null;
    const requestedProceeds =
      input.kind === "disposed" ? money(input.value ?? "0") : new Decimal(0);
    if (requestedProceeds.gt(0)) {
      const previewConditions = [eq(fixedAssets.id, assetId)];
      if (scope.branchId != null) {
        previewConditions.push(eq(fixedAssets.branchId, scope.branchId));
      }
      const [preview] = await tx
        .select({ branchId: fixedAssets.branchId })
        .from(fixedAssets)
        .where(and(...previewConditions))
        .limit(1);
      if (preview) {
        prelockedCashBranchId =
          preview.branchId != null ? Number(preview.branchId) : actor.branchId || null;
        await lockMaterializedCashReceiptSourceForWrite(tx, {
          branchId: prelockedCashBranchId,
          shiftId: null,
          cashBucket: "TREASURY",
          paymentMethod: "CASH",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        });
      }
    }
    const a = await loadForUpdate(tx, assetId, scope);
    const lockedAssetBranchId =
      a.branchId != null ? Number(a.branchId) : actor.branchId || null;
    if (prelockedCashBranchId != null && lockedAssetBranchId !== prelockedCashBranchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر فرع الأصل أثناء قفل مصدر النقد؛ أعد المحاولة",
      });
    }
    if (a.status === "disposed" || a.status === "retired") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر استبعاد الأصل",
          why: "الأصل مستبعد أو خارج الخدمة مسبقا",
          doThis: "تحقق من حالة الأصل في سجل الأصول الثابتة؛ لا يمكن إخراج أصل مستبعد أو مشطوب مرة ثانية",
        }),
      });
    }
    const obligations = await tx
      .select({
        id: accrualObligations.id,
        status: accrualObligations.status,
      })
      .from(accrualObligations)
      .where(eq(accrualObligations.assetId, assetId))
      .for("update");
    const pendingObligation = obligations.find((ob) =>
      [
        "ACCRUED_UNPAID",
        "PAYMENT_PENDING",
        "CORRECTION_PENDING",
        "REFUND_PENDING",
      ].includes(ob.status),
    );
    if (pendingObligation) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر استبعاد أو بيع الأصل الثابت",
          why: "لا يزال على الأصل التزام استحواذ أو صيانة غير مسوى أو سند صرف معلق أو قيد تصحيح",
          doThis:
            "أكمل تسوية التزام الأصل واعتماد سند صرفه أو معالجة التصحيح المعلق أولا ثم أعد الاستبعاد",
        }),
      });
    }
    await tx
      .update(assetCustodyLog)
      .set({ toDate: input.date })
      .where(
        and(
          eq(assetCustodyLog.assetId, assetId),
          isNull(assetCustodyLog.toDate),
        ),
      );

    // FI-02 (سدّ فجوة الاتّساق، تحقّق عدائي ٢٠/٦): رحّل أيّ إهلاك غير مُرحَّل حتى تاريخ التصرّف قبل
    // الاحتساب ⇒ المتراكم المخزَّن = computeDepreciation(التاريخ).accumulated. بدونه (إن لم يُشغَّل
    // الترحيل الشهري) يَخرج الأصل من الميزانية بقيمة دفترية منفوخة فتتسرّب القيمة من حقوق الملكية بلا
    // اعتراف بمصروف الإهلاك في P&L. dedupeKey DEPR:id:DISP فريد (مرّة واحدة عند التصرّف).
    const rawAccumTarget = money(
      computeDepreciation(
        {
          purchaseValue: a.purchaseValue,
          salvageValue: a.salvageValue ?? "0",
          usefulLifeYears: a.usefulLifeYears,
          depreciationMethod: (a.depreciationMethod as "sl" | "db") ?? "sl",
          purchaseDate: a.purchaseDate as unknown as string,
          status: a.status,
          disposalDate: input.date,
          openingDepreciation: a.openingDepreciation,
          accumulatedDepreciation: a.accumulatedDepreciation,
        },
        new Date(input.date),
      ).accumulated,
    );
    const storedAccum = money(a.accumulatedDepreciation ?? "0");
    const rawCatchUp = rawAccumTarget.sub(storedAccum);
    const depreciable = Decimal.max(
      0,
      money(a.purchaseValue).sub(money(a.salvageValue ?? "0")),
    );
    const remainingHeadroom = Decimal.max(0, depreciable.sub(storedAccum));
    let catchUp = Decimal.min(rawCatchUp, remainingHeadroom);
    // صمام أمان للأصول الافتتاحية (مطابق لـ monthlyDepreciation.ts): يمنع تفريغ إهلاك ما قبل النظام
    // دفعةً واحدة في قائمة الدخل عند الاستبعاد.
    if (money(a.openingDepreciation ?? "0").gt(0) && (a.usefulLifeYears || 0) > 0) {
      const monthlyShare = depreciable
        .div((a.usefulLifeYears || 1) * 12)
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      if (monthlyShare.gt(0)) {
        const systemStartMs = a.createdAt ? new Date(a.createdAt).getTime() : Date.now();
        const dispMs = new Date(input.date).getTime();
        const elapsedMonths = Math.max(
          1,
          Math.ceil(Math.max(0, dispMs - systemStartMs) / (30.4375 * 86_400_000)),
        );
        catchUp = Decimal.min(catchUp, monthlyShare.times(elapsedMonths));
      }
    }
    const accumTarget = catchUp.gt(0) ? storedAccum.add(catchUp) : storedAccum;
    const priorReversalsRow = (
      await tx
        .select({ n: sql<number>`COUNT(*)` })
        .from(accountingEntries)
        .where(
          sql`${accountingEntries.dedupeKey} LIKE ${`ASSET_DISP_REV:${assetId}:%`} OR ${accountingEntries.dedupeKey} LIKE ${`ASSET_DISP_REV_PL:${assetId}:%`}`,
        )
        .limit(1)
    )[0];
    const dispSuffix =
      Number(priorReversalsRow?.n ?? 0) > 0
        ? `:R${Number(priorReversalsRow?.n ?? 0) + 1}`
        : "";
    if (catchUp.gt(0)) {
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId:
          a.branchId != null ? Number(a.branchId) : actor.branchId || null,
        cost: catchUp,
        profit: catchUp.neg(),
        amount: catchUp,
        postingIntent: createPostingIntent(
          "ADJUST_DEPRECIATION",
          "ADJUST",
          signedPostingLines(
            "DEPRECIATION_EXPENSE",
            "ACCUMULATED_DEPRECIATION",
            catchUp,
          ),
        ),
        entryDate: new Date(input.date),
        dedupeKey: `DEPR:${assetId}:DISP${dispSuffix}`,
        notes: `إهلاك حتى التصرّف لأصل ${a.code}`,
      });
      await tx
        .update(fixedAssets)
        .set({ accumulatedDepreciation: toDbMoney(accumTarget) })
        .where(eq(fixedAssets.id, assetId));
    }

    // FA-02 (تدقيق ٢٠/٦، قرار المالك): التصرّف يُرحَّل للدفتر — نقد + ربح/خسارة (كانا يُهمَلان: نقد غير
    // مرئيّ والربح/الخسارة يُحسَب للعرض فقط). NBV عند تاريخ التصرّف (computeDepreciation يَتوقّف عند
    // disposalDate). الربح/الخسارة = المتحصّل − NBV. (الاتساق الكامل مع الميزانية يكتمل مع FI-02 قيد الإهلاك.)
    const nbv = money(
      computeDepreciation(
        {
          purchaseValue: a.purchaseValue,
          salvageValue: a.salvageValue ?? "0",
          usefulLifeYears: a.usefulLifeYears,
          depreciationMethod: (a.depreciationMethod as "sl" | "db") ?? "sl",
          purchaseDate: a.purchaseDate as unknown as string,
          status: a.status,
          disposalDate: input.date,
          openingDepreciation: a.openingDepreciation,
          accumulatedDepreciation: toDbMoney(accumTarget),
        },
        new Date(input.date),
      ).bookValue,
    );
    const proceeds = requestedProceeds;
    const purchaseValue = money(a.purchaseValue ?? "0");
    const gain = proceeds.minus(nbv);
    const branchId =
      a.branchId != null ? Number(a.branchId) : actor.branchId || null;
    const entryDate = new Date(input.date);

    // (أ) النقد المتحصّل: إيصال IN (خزينة) + قيد PAYMENT_IN ⇒ النقد مرئيّ في الدفتر والخزينة (لا يُجيَّب).
    if (proceeds.gt(0)) {
      const resolvedActor = await resolveApprovalActor(tx, actor);
      if (!resolvedActor.isOwner && actor.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "استبعاد الأصل بعائد نقدي يتطلب اعتماد المالك أو مدير النظام",
            why: "إصدار سند قبض خزينة معتمد مباشرةً محصور بصلاحية المالك أو مدير النظام لمنع الاعتماد الذاتي غير المصرّح به",
            doThis: "اطلب من المالك أو مدير النظام تنفيذ استبعاد الأصل بعائد نقدي",
          }),
        });
      }
      if (branchId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تسجيل تحصيل بيع الأصل الثابت",
            why: "بيع الأصل نقدا يتطلب فرعا محددا لتوثيق سند قبض الخزينة",
            doThis: "انقل الأصل إلى فرع تشغيلي محدد أو نفذ البيع بحساب مرتبط بفرع",
          }),
        });
      }
      const disposalVoucherNumber = await nextVoucherNumber(tx, "RECEIPT", branchId);
      const disposalVoucherDate = toDateStr(entryDate);
      const disposalDescription = `تحصيل بيع أصل ثابت ${a.code} — ${a.name}`;
      const rRes = await tx.insert(receipts).values({
        branchId,
        cashBucket: "TREASURY",
        direction: "IN",
        amount: toDbMoney(proceeds),
        paymentMethod: "CASH",
        voucherNumber: disposalVoucherNumber,
        voucherDate: new Date(`${disposalVoucherDate}T00:00:00.000Z`),
        referenceNumber: `ASSET-DISP:${assetId}${dispSuffix}`,
        partyType: "OTHER",
        counterpartyName: (input as { buyer?: string | null }).buyer?.trim() || "مشتري أصل ثابت",
        description: disposalDescription,
        internalNote: `ASSET_DISPOSAL:${assetId}`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        createdBy: actor.userId,
      });
      const receiptId = extractInsertId(rRes);
      const disposalSig = computeSignature({
        id: receiptId,
        amount: toDbMoney(proceeds),
        partyType: "OTHER",
        partyId: null,
        paymentMethod: "CASH",
        voucherDate: disposalVoucherDate,
        voucherNumber: disposalVoucherNumber,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        branchId,
      });
      await tx
        .update(receipts)
        .set({ signatureHash: disposalSig })
        .where(eq(receipts.id, receiptId));
      const proceedsLines = gain.isZero()
        ? fullDisposalLines(
            purchaseValue,
            accumTarget,
            proceeds,
            gain,
            "TREASURY_CASH",
          )
        : signedPostingLines(
            "TREASURY_CASH",
            "FIXED_ASSETS",
            proceeds,
          );
      const postingSourceComponents = gain.isZero()
        ? fullDisposalSourceComponents(
            purchaseValue,
            accumTarget,
            proceeds,
            gain,
            "TREASURY_CASH",
          )
        : {
            roleDebits: { TREASURY_CASH: proceeds },
            roleCredits: { FIXED_ASSETS: proceeds },
          } as const;
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId,
        receiptId,
        amount: proceeds,
        paymentMethod: "CASH",
        postingIntent: createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          proceedsLines,
          postingSourceComponents,
        ),
        postingSourceComponents,
        entryDate,
        dedupeKey: `ASSET_DISP:${assetId}${dispSuffix}`,
        notes: `متحصّل تصرّف بأصل ${a.code}`,
      });
    }

    // (ب) الربح/الخسارة = المتحصّل − NBV (موجب=ربح إيراد، سالب=خسارة) ⇒ يَظهر في P&L.
    //     retired (بلا متحصّل) ⇒ خسارة = −NBV (شطب القيمة الدفترية المتبقّية).
    // حتى الأصل المُهلك بالكامل بلا متحصّل يحتاج مستند إلغاء اعتراف: Dr contra / Cr gross.
    // صفّ ADJUST الصفري هنا لا يغيّر P&L ولا النقد؛ دوره حمل intent الميزانية القابل للتدقيق.
    const needsBalanceSheetDerecognition =
      proceeds.isZero() && gain.isZero() && purchaseValue.gt(0);
    if (!gain.isZero() || needsBalanceSheetDerecognition) {
      const adjustmentLines = disposalAdjustmentLines(
        purchaseValue,
        accumTarget,
        proceeds,
        gain,
        "TREASURY_CASH",
      );
      const postingSourceComponents = disposalAdjustmentSourceComponents(
        purchaseValue,
        accumTarget,
        proceeds,
        gain,
        "TREASURY_CASH",
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId,
        revenue: gain,
        profit: gain,
        amount: gain,
        postingIntent: createPostingIntent(
          "ADJUST_ASSET_DISPOSAL",
          "ADJUST",
          adjustmentLines,
          postingSourceComponents,
        ),
        postingSourceComponents,
        entryDate,
        dedupeKey: `ASSET_DISP_PL:${assetId}${dispSuffix}`,
        notes: `ربح/خسارة تصرّف بأصل ${a.code} (متحصّل ${proceeds.toFixed(2)} − NBV ${nbv.toFixed(2)})`,
      });
    }

    await tx
      .update(fixedAssets)
      .set({
        status: input.kind,
        disposalDate: input.date,
        disposalReason: input.reason ?? null,
        disposalValue:
          input.kind === "disposed" ? toDbMoney(input.value ?? "0") : null,
        custodianId: null,
      })
      .where(eq(fixedAssets.id, assetId));
  });
  return getAsset(assetId, scope);
}

/**
 * عكس استبعاد أو إخراج أصل ثابت (reverseDisposal):
 * يُعيد الأصل إلى حالة `active` ويعكس أي قيد ربح/خسارة أو إلغاء اعتراف وسند قبض خزينة
 * مرتبط بالإخراج داخل معاملة ذرية واحدة (صلاحية المالك أو مدير النظام فقط).
 */
export async function reverseAssetDisposal(
  assetId: number,
  reasonInput: string,
  actor: Actor,
) {
  const reason = reasonInput.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس الاستبعاد قصير جداً",
        why: "يتطلب عكس مستند الإخراج سبباً تدقيقياً واضحاً (5 أحرف على الأقل)",
        doThis: "أدخل سبب الخطأ أو مبرّر إعادة الأصل للخدمة ثم أعد المحاولة",
      }),
    });
  }
  const scope = companyBranchScope(actor);
  await withTx(async (tx) => {
    const resolvedActor = await resolveApprovalActor(tx, actor);
    if (!resolvedActor.isOwner && actor.role !== "admin") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "عكس استبعاد الأصل محصور بالمالك أو مدير النظام",
          why: "إعادة أصل أُلغي الاعتراف به تمس الأصول الثابتة والخزينة والأرباح",
          doThis: "اطلب من المالك أو مدير النظام تنفيذ عكس مستند الإخراج",
        }),
      });
    }
    const now = new Date();
    await assertPeriodOpen(tx, now);

    const previewConds = [eq(fixedAssets.id, assetId)];
    if (scope.branchId != null) previewConds.push(eq(fixedAssets.branchId, scope.branchId));
    const [preview] = await tx
      .select({ branchId: fixedAssets.branchId, disposalValue: fixedAssets.disposalValue, status: fixedAssets.status })
      .from(fixedAssets)
      .where(and(...previewConds))
      .limit(1);
    const [previewReceipt] = preview && preview.branchId == null && money(preview.disposalValue ?? "0").gt(0)
      ? await tx
          .select({ branchId: receipts.branchId })
          .from(receipts)
          .where(
            and(
              sql`(${receipts.referenceNumber} = ${`ASSET-DISP:${assetId}`} OR ${receipts.referenceNumber} LIKE ${`ASSET-DISP:${assetId}:%`})`,
              eq(receipts.status, "COMPLETED"),
              eq(receipts.direction, "IN"),
            ),
          )
          .orderBy(desc(receipts.id))
          .limit(1)
      : [undefined];
    const previewBranchId =
      preview?.branchId != null
        ? Number(preview.branchId)
        : previewReceipt?.branchId != null
          ? Number(previewReceipt.branchId)
          : actor.branchId || null;
    const prelockedTreasury = Boolean(
      preview &&
        preview.status === "disposed" &&
        money(preview.disposalValue ?? "0").gt(0) &&
        previewBranchId != null,
    );
    if (prelockedTreasury && previewBranchId != null) {
      await lockCashSourceForUpdate(tx, {
        branchId: previewBranchId,
        cashBucket: "TREASURY",
      });
    }

    const a = await loadForUpdate(tx, assetId, scope);
    if (a.status !== "disposed" && a.status !== "retired") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الأصل ليس في حالة استبعاد أو إخراج من الخدمة",
          why: `حالة الأصل الحالية هي (${a.status})`,
          doThis: "لا يُعكس الإخراج إلا لأصل بحالة مستبعد أو خارج الخدمة",
        }),
      });
    }

    const purchaseValue = money(a.purchaseValue ?? "0");
    const accum = money(a.accumulatedDepreciation ?? "0");
    const nbv = Decimal.max(0, purchaseValue.minus(accum));
    const proceeds = a.status === "disposed" ? money(a.disposalValue ?? "0") : new Decimal(0);
    const gain = proceeds.minus(nbv);

    const [origReceipt] = proceeds.gt(0)
      ? await tx
          .select()
          .from(receipts)
          .where(
            and(
              sql`(${receipts.referenceNumber} = ${`ASSET-DISP:${assetId}`} OR ${receipts.referenceNumber} LIKE ${`ASSET-DISP:${assetId}:%`})`,
              eq(receipts.status, "COMPLETED"),
              eq(receipts.direction, "IN"),
            ),
          )
          .orderBy(desc(receipts.id))
          .for("update")
          .limit(1)
      : [undefined];

    const branchId =
      a.branchId != null
        ? Number(a.branchId)
        : origReceipt?.branchId != null
          ? Number(origReceipt.branchId)
          : actor.branchId || null;
    if (proceeds.gt(0) && (!prelockedTreasury || branchId !== previewBranchId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت بيانات استبعاد الأصل أثناء المعالجة",
          why: "فرع الأصل أو قيمة عائد البيع تغيّرت بعد بدء عملية العكس",
          doThis: "حدّث صفحة الأصل ثم أعد تنفيذ عكس الإخراج",
        }),
      });
    }

    const priorRevCount = Number(
      (
        await tx
          .select({ n: sql<number>`COUNT(*)` })
          .from(accountingEntries)
          .where(
            sql`${accountingEntries.dedupeKey} LIKE ${`ASSET_DISP_REV:${assetId}:%`} OR ${accountingEntries.dedupeKey} LIKE ${`ASSET_DISP_REV_PL:${assetId}:%`}`,
          )
          .limit(1)
      )[0]?.n ?? 0,
    );
    const revSeq = priorRevCount + 1;

    const flipLines = (lines: JournalLine[]): JournalLine[] =>
      lines.map((ln) => ({
        role: ln.role,
        debit: ln.credit,
        credit: ln.debit,
      }));
    const flipComponents = (comp: PostingSourceComponents): PostingSourceComponents => ({
      roleDebits: comp.roleCredits,
      roleCredits: comp.roleDebits,
    });

    if (proceeds.gt(0)) {
      if (branchId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر عكس عائد بيع الأصل",
            why: "لا يوجد فرع مالي محدد لإخراج النقد المسترد من الخزينة",
            doThis: "اربط الأصل بفرعه الأصلي ثم أعد المحاولة",
          }),
        });
      }

      await assertCashOutAvailable(tx, {
        branchId,
        cashBucket: "TREASURY",
        amount: proceeds,
        operation: "عكس تحصيل بيع أصل ثابت",
      });

      if (origReceipt) {
        await tx
          .update(receipts)
          .set({ status: "REVERSED" })
          .where(eq(receipts.id, Number(origReceipt.id)));
      }

      const revVoucherNumber = await nextVoucherNumber(tx, "PAYMENT", branchId);
      const revVoucherDate = toDateStr(now);
      const revRes = await tx.insert(receipts).values({
        branchId,
        cashBucket: "TREASURY",
        direction: "OUT",
        amount: toDbMoney(proceeds),
        paymentMethod: "CASH",
        voucherNumber: revVoucherNumber,
        voucherDate: new Date(`${revVoucherDate}T00:00:00.000Z`),
        referenceNumber: `REV-ASSET-DISP:${assetId}:${revSeq}`,
        partyType: "OTHER",
        counterpartyName: origReceipt?.counterpartyName ?? "عكس بيع أصل ثابت",
        description: `عكس تحصيل بيع أصل ثابت ${a.code} — ${reason}`.slice(0, 500),
        internalNote: `ASSET_DISPOSAL_REVERSAL:${assetId}:${revSeq}`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: now,
        createdBy: actor.userId,
      });
      const revReceiptId = extractInsertId(revRes);
      const revSig = computeSignature({
        id: revReceiptId,
        amount: toDbMoney(proceeds),
        partyType: "OTHER",
        partyId: null,
        paymentMethod: "CASH",
        voucherDate: revVoucherDate,
        voucherNumber: revVoucherNumber,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        branchId,
      });
      await tx
        .update(receipts)
        .set({ signatureHash: revSig })
        .where(eq(receipts.id, revReceiptId));

      const revProceedsLines = gain.isZero()
        ? flipLines(fullDisposalLines(purchaseValue, accum, proceeds, gain, "TREASURY_CASH"))
        : signedPostingLines("FIXED_ASSETS", "TREASURY_CASH", proceeds);
      const revProceedsComponents = gain.isZero()
        ? flipComponents(
            fullDisposalSourceComponents(purchaseValue, accum, proceeds, gain, "TREASURY_CASH"),
          )
        : ({
            roleDebits: { FIXED_ASSETS: proceeds },
            roleCredits: { TREASURY_CASH: proceeds },
          } as const);

      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId,
        receiptId: revReceiptId,
        amount: proceeds,
        paymentMethod: "CASH",
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_OTHER",
          "PAYMENT_OUT",
          revProceedsLines,
          revProceedsComponents,
        ),
        postingSourceComponents: revProceedsComponents,
        entryDate: now,
        dedupeKey: `ASSET_DISP_REV:${assetId}:${revSeq}`,
        notes: `عكس متحصّل تصرّف بأصل ${a.code}: ${reason}`,
      });
    }

    const needsBalanceSheetDerecognition =
      proceeds.isZero() && gain.isZero() && purchaseValue.gt(0);
    if (!gain.isZero() || needsBalanceSheetDerecognition) {
      const revAdjLines = flipLines(
        disposalAdjustmentLines(purchaseValue, accum, proceeds, gain, "TREASURY_CASH"),
      );
      const revAdjComponents = flipComponents(
        disposalAdjustmentSourceComponents(purchaseValue, accum, proceeds, gain, "TREASURY_CASH"),
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId,
        revenue: gain.neg(),
        profit: gain.neg(),
        amount: gain.neg(),
        postingIntent: createPostingIntent(
          "ADJUST_ASSET_DISPOSAL",
          "ADJUST",
          revAdjLines,
          revAdjComponents,
        ),
        postingSourceComponents: revAdjComponents,
        entryDate: now,
        dedupeKey: `ASSET_DISP_REV_PL:${assetId}:${revSeq}`,
        notes: `عكس ربح/خسارة تصرّف بأصل ${a.code}: ${reason}`,
      });
    }

    await tx
      .update(fixedAssets)
      .set({
        status: "active",
        disposalDate: null,
        disposalReason: null,
        disposalValue: null,
      })
      .where(eq(fixedAssets.id, assetId));
  });
  return getAsset(assetId, scope);
}
