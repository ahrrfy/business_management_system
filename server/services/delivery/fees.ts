import { appErrorMessage } from "@shared/errors";
// أجور التوصيل — أثر تسوية مشترك للصرف المستقل أو الحسم الموثق من التوريد.
// المستحقّ يُشتقّ من دفتر التوصيل حصراً (FEE_EARNED − FEE_REFUNDED − FEE_PAID − FEE_OFFSET)
// لا من عمود deliveryFee: الدفترُ يعرف ما صُرف من أيّ مسارٍ كان، والعمود لا يعرف.
import { TRPCError } from "@trpc/server";
import { loadShipmentMembersTx, shipmentFeeDeliveryProvenExpr, shipmentFeeDeliveryProvenTx } from "./shipments";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { accountingEntries, courierCommissionRules, deliveryConsignments, deliveryLedgerEntries, deliveryParties, invoices, receipts } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { resolveBranchCashShiftTx } from "../shiftService";
import { assertCashOutAvailable, lockCashSourceForUpdate } from "../cash/cashAvailability";
import { withTx } from "../tx";
import { appendDeliveryLedgerEntry } from "./lifecycle";
import {
  deliveryCommissionSettlementIntent,
  deliveryFeeHeldPayoutIntent,
  deliveryFeeSettlementIntent,
  paymentAccountRole,
} from "./posting";
import { commissionPreviewerFromRows, createCommissionPreviewer } from "./commissionRules";
import type { DeliveryTxActor } from "./types";
import { effectiveDeliveryLedgerEntrySql, verifiedConsignmentLedgerRows } from "./legacyLedger";
import { shortfallAssignedForConsignmentTx } from "./openParcelPredicates";
import { syncAftercareFeePaymentTx } from "../fulfillment/aftercareDelivery";

/** Indexed per-consignment fee balance; canonical ledger filter also excludes legacy duplicates. */
export function consignmentFeeDueSql() {
  return sql<string>`GREATEST(COALESCE((SELECT SUM(CASE
    WHEN ${deliveryLedgerEntries.entryType} = 'FEE_EARNED' THEN ${deliveryLedgerEntries.amount}
    WHEN ${deliveryLedgerEntries.entryType} IN ('FEE_REFUNDED','FEE_PAID','FEE_OFFSET') THEN -${deliveryLedgerEntries.amount}
    ELSE 0 END) FROM ${deliveryLedgerEntries}
    WHERE ${deliveryLedgerEntries.consignmentId} = ${deliveryConsignments.id}
      AND ${effectiveDeliveryLedgerEntrySql()}),0),0)`;
}

/** المستحقّ الدفتري لأجرة إرسالية = Σ(FEE_EARNED − FEE_REFUNDED) − Σ(FEE_PAID + FEE_OFFSET). */
export async function ledgerFeeDue(tx: Tx, consignmentId: number): Promise<Decimal> {
  const sums = (await tx.select({
    earned: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} = 'FEE_EARNED' THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} = 'FEE_REFUNDED' THEN -${deliveryLedgerEntries.amount} ELSE 0 END),0)`,
    paid: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('FEE_PAID','FEE_OFFSET') THEN ${deliveryLedgerEntries.amount} ELSE 0 END),0)`,
  }).from(deliveryLedgerEntries).where(and(eq(deliveryLedgerEntries.consignmentId, consignmentId), effectiveDeliveryLedgerEntrySql())).for("share"))[0];
  return round2(money(sums?.earned ?? "0").minus(money(sums?.paid ?? "0")));
}

/**
 * استبعاد أزواج المقاصة التلقائية الملغاة لجهات توصيل سابقة على نفس الإرسالية (`CN:<id>:FEE_EARNED:SHOP:<cycle>`
 * + `CN:<id>:FEE_OFFSET:SHOP:<cycle>` متساوية القيمة والفرع وصافية الأثر 0.00) حتى لا يمنع إلغاء الإسناد
 * وإعادة توجيه الطرد لمندوب آخر تسليمَ الإرسالية الجديدة، مع إبقاء أي قيد غير مقترن أو سالب خاضعاً للرفض الصارم.
 */
function stripNeutralSupersededShopFeePairs(
  cn: { id: number | string; partyId: number | string; branchId: number | string },
  rows: Array<typeof deliveryLedgerEntries.$inferSelect>,
): Array<typeof deliveryLedgerEntries.$inferSelect> {
  const earnedPrefix = `CN:${cn.id}:FEE_EARNED:SHOP:`;
  const offsetPrefix = `CN:${cn.id}:FEE_OFFSET:SHOP:`;
  const foreignEarnedByCycle = new Map<string, typeof deliveryLedgerEntries.$inferSelect>();
  const foreignOffsetByCycle = new Map<string, typeof deliveryLedgerEntries.$inferSelect>();

  for (const row of rows) {
    if (Number(row.partyId) === Number(cn.partyId)) continue;
    if (row.branchId == null || Number(row.branchId) !== Number(cn.branchId)) continue;
    if (money(row.amount).lte(0)) continue;
    if (row.entryType === "FEE_EARNED" && row.eventKey.startsWith(earnedPrefix)) {
      const cycle = row.eventKey.slice(earnedPrefix.length);
      if (cycle && !foreignEarnedByCycle.has(cycle)) {
        foreignEarnedByCycle.set(cycle, row);
      }
    } else if (row.entryType === "FEE_OFFSET" && row.eventKey.startsWith(offsetPrefix)) {
      const cycle = row.eventKey.slice(offsetPrefix.length);
      if (cycle && !foreignOffsetByCycle.has(cycle)) {
        foreignOffsetByCycle.set(cycle, row);
      }
    }
  }

  const neutralSupersededIds = new Set<number>();
  for (const [cycle, earned] of Array.from(foreignEarnedByCycle.entries())) {
    const offset = foreignOffsetByCycle.get(cycle);
    if (
      offset &&
      Number(earned.partyId) === Number(offset.partyId) &&
      money(earned.amount).eq(money(offset.amount))
    ) {
      neutralSupersededIds.add(Number(earned.id));
      neutralSupersededIds.add(Number(offset.id));
    }
  }

  if (neutralSupersededIds.size === 0) return rows;
  return rows.filter((row) => !neutralSupersededIds.has(Number(row.id)));
}

/** Validate and total locked fee evidence without counting an exact legacy snapshot twice. */
export function verifiedFeeBalance(
  cn: { id: number | string; partyId: number | string; branchId: number | string },
  rows: Array<typeof deliveryLedgerEntries.$inferSelect>,
): { due: Decimal; active: boolean } {
  const scopedRows = stripNeutralSupersededShopFeePairs(cn, rows);
  const effective = verifiedConsignmentLedgerRows(cn, scopedRows, "تعذر مطابقة قيود الأجرة للشحنة");
  const due = round2(effective.reduce((sum, row) => row.entryType === "FEE_EARNED"
    ? sum.plus(money(row.amount)) : sum.minus(money(row.amount)), money(0)));
  if (due.lt(0)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذر مطابقة قيود أجرة الشحنة", why: "قيود الأجرة أو الجهة أو الفرع غير متسقة أو ملتبسة",
      doThis: "راجع مستندات الأجرة قبل التوريد",
    }) });
  }
  return { due, active: effective.length > 0 };
}

/** The caller holds the party lock shared with fee payments. */
export async function verifiedLedgerFeeDue(tx: Tx, cn: { id: number; partyId: number; branchId: number }): Promise<Decimal> {
  const rows = await tx.select().from(deliveryLedgerEntries).where(and(
    eq(deliveryLedgerEntries.consignmentId, cn.id),
    inArray(deliveryLedgerEntries.entryType, ["FEE_EARNED", "FEE_REFUNDED", "FEE_PAID", "FEE_OFFSET"]),
  )).for("share");
  return verifiedFeeBalance(cn, rows).due;
}

/**
 * أثر دفع أجرة إرسالية واحدة — قيد الدفتر التشغيلي + القيد المحاسبي + ختم `feeSettledAt`
 * عند اكتمال الدفع. **مشتركٌ حرفياً** بين السند الفردي والسند المجمّع كي لا ينجرف المساران:
 * COUNTER أمانةٌ تُبرَّأ (DELIVERY_FEE_HELD بإشارة سالبة، Σ المستند = 0 ⇔ مُبرَّأة)، وغيرها
 * تسويةُ التزامٍ مستحَقٍّ سلفاً (DELIVERY_FEE بلا مصروفٍ ثانٍ — المصروف قُيّد عند التسليم).
 */
export async function postFeePayment(
  tx: Tx,
  cn: {
    id: number | string;
    branchId: number | string;
    partyId: number | string;
    invoiceId: number | string | null;
    sourceType?: string;
    aftercareExecutionId?: number | null;
    fulfillmentRequestId?: number | null;
    consignmentNumber: string;
    feeCollection: string | null;
  },
  amount: Decimal,
  fullyPaid: boolean,
  receiptId: number | null,
  /** لاحقة مفاتيح idempotency للقيدين — clientRequestId للفردي، BULK:{receipt} للمجمّع. */
  keySuffix: string,
  actor: DeliveryTxActor,
  /**
   * H2 (٢٩/٨/٢٦): مبلغُ العمولة الفعليّ المدفوع للمندوب حين تكون للجهة قاعدةٌ فعّالة والعلَم
   * `useCommissionForSettlement=true`. `null` = السلوك الحاليّ (تُدفَع كامل الأجرة). لا يمسّ
   * COUNTER (أمانةٌ تُبرَّأ بمبلغها المقبوض حرفياً — لا هامشَ فيها). commission > amount مرفوضٌ
   * في المستدعي (لا نُقيّد إيراداً سالباً في هذه الدالّة).
   */
  commissionOverride?: Decimal | null,
  withholding?: {
    cashBucket: "DRAWER" | "TREASURY" | null;
    remittanceId: number;
    paymentMethod?: "CASH" | "CARD";
  },
): Promise<void> {
  if ((cn.sourceType === "AFTERCARE_EXECUTION" && cn.feeCollection !== "SHOP") || (cn.sourceType === "AFTERCARE_EXECUTION" && withholding)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر صرف أجرة التوصيل", why: "أجرة معالجة النقص على المكتبة وتُصرف من مصدر نقد معتمد", doThis: "راجع مصدر الإرسالية ثم اصرف الأجرة من مسار الأجور المعتمد" }) });
  }
  await appendDeliveryLedgerEntry(tx, {
    eventKey: `CN:${cn.id}:${withholding ? "FEE_OFFSET" : "FEE_PAID"}:${keySuffix}`,
    partyId: Number(cn.partyId),
    consignmentId: Number(cn.id),
    branchId: Number(cn.branchId),
    entryType: withholding ? "FEE_OFFSET" : "FEE_PAID",
    remittanceId: withholding?.remittanceId,
    amount: toDbMoney(amount),
    actorUserId: actor.userId,
  });
  // H2: للجهة قاعدةُ عمولة فعّالة + العلَم مُشغَّل ⇒ استبدلِ الأجرة بالعمولة (لا يمسّ COUNTER).
  const useCommission =
    cn.sourceType !== "AFTERCARE_EXECUTION"
    && cn.sourceType !== "FULFILLMENT_REQUEST"
    && cn.feeCollection !== "COUNTER"
    && commissionOverride != null
    && commissionOverride.gte(0)
    && commissionOverride.lt(amount);
  const cashOut = useCommission ? commissionOverride! : amount;
  const margin = useCommission ? amount.minus(commissionOverride!) : new Decimal(0);
  const settlementMethod = withholding?.paymentMethod ?? "CASH";
  const cashBucket =
    settlementMethod === "CASH"
      ? (withholding?.cashBucket ?? "DRAWER")
      : null;
  const assetRole = paymentAccountRole(settlementMethod, cashBucket, "OUT");
  if (cn.feeCollection === "COUNTER") {
    const accrualExact = `DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:${cn.id}`;
    const accrualCycled = `DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:${cn.id}:%`;
    const paidPrefix = `DELIVERY_FEE_PAID:COUNTER_DIFF:${cn.id}:%`;
    const offsetPrefix = `DELIVERY_FEE_OFFSET:COUNTER_DIFF:${cn.id}:%`;
    const [diffRow] = await tx
      .select({
        unpaidDiff: sql<string>`COALESCE(SUM(CASE
          WHEN ${accountingEntries.dedupeKey} = ${accrualExact}
            OR ${accountingEntries.dedupeKey} LIKE ${accrualCycled} THEN ${accountingEntries.amount}
          WHEN ${accountingEntries.dedupeKey} LIKE ${paidPrefix}
            OR ${accountingEntries.dedupeKey} LIKE ${offsetPrefix} THEN -${accountingEntries.amount}
          ELSE 0 END), 0)`,
      })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.entryType, "DELIVERY_FEE"),
          or(
            eq(accountingEntries.dedupeKey, accrualExact),
            sql`${accountingEntries.dedupeKey} LIKE ${accrualCycled}`,
            sql`${accountingEntries.dedupeKey} LIKE ${paidPrefix}`,
            sql`${accountingEntries.dedupeKey} LIKE ${offsetPrefix}`,
          ),
        ),
      );
    const unpaidShopDiff = Decimal.max(
      0,
      round2(money(diffRow?.unpaidDiff ?? "0")),
    );
    const counterShopPortion = Decimal.min(amount, unpaidShopDiff);
    const counterHeldPortion = round2(amount.minus(counterShopPortion));
    if (counterHeldPortion.gt(0)) {
      await postEntry(tx, {
        entryType: "DELIVERY_FEE_HELD",
        postingIntent: deliveryFeeHeldPayoutIntent(
          counterHeldPortion.neg(),
          cashBucket,
          settlementMethod,
        ),
        postingSourceComponents: {
          roleDebits: { COURIER_PAYABLE: counterHeldPortion },
          roleCredits: { [assetRole]: counterHeldPortion },
        },
        dedupeKey: `DELIVERY_FEE_${withholding ? "OFFSET" : "PAID"}:${cn.id}:${keySuffix}`,
        branchId: Number(cn.branchId),
        invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
        deliveryPartyId: Number(cn.partyId),
        receiptId,
        amount: counterHeldPortion.neg(),
        revenue: new Decimal(0),
        profit: new Decimal(0),
        notes: `${withholding ? "حسم أجرة من التوريد" : "دفع أجرة"} ${cn.consignmentNumber}`,
      });
    }
    if (counterShopPortion.gt(0)) {
      await postEntry(tx, {
        entryType: "DELIVERY_FEE",
        postingIntent: deliveryFeeSettlementIntent(
          counterShopPortion,
          cashBucket,
          settlementMethod,
        ),
        postingSourceComponents: {
          roleDebits: { COURIER_PAYABLE: counterShopPortion },
          roleCredits: { [assetRole]: counterShopPortion },
        },
        dedupeKey: `DELIVERY_FEE_${withholding ? "OFFSET" : "PAID"}:COUNTER_DIFF:${cn.id}:${keySuffix}`,
        branchId: Number(cn.branchId),
        invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
        deliveryPartyId: Number(cn.partyId),
        receiptId,
        amount: counterShopPortion,
        revenue: new Decimal(0),
        profit: new Decimal(0),
        notes: `${withholding ? "حسم فرق أجرة متحمل من التوريد" : "دفع فرق أجرة متحمل"} ${cn.consignmentNumber}`,
      });
    }
  } else {
    await postEntry(tx, {
      entryType: "DELIVERY_FEE",
      postingIntent: useCommission
        ? deliveryCommissionSettlementIntent(
            amount,
            commissionOverride!,
            cashBucket,
            settlementMethod,
          )
        : deliveryFeeSettlementIntent(amount, cashBucket, settlementMethod),
      postingSourceComponents: useCommission
        ? {
            roleDebits: { COURIER_PAYABLE: amount },
            roleCredits: { [assetRole]: cashOut, DELIVERY_REVENUE: margin },
          }
        : {
            roleDebits: { COURIER_PAYABLE: amount },
            roleCredits: { [assetRole]: amount },
          },
      dedupeKey: `DELIVERY_FEE_${withholding ? "OFFSET" : "PAID"}:${cn.id}:${keySuffix}`,
      branchId: Number(cn.branchId),
      invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
      deliveryPartyId: Number(cn.partyId),
      receiptId,
      amount,
      revenue: margin,
      profit: margin,
      notes: useCommission
        ? `دفع عمولة ${cn.consignmentNumber} — استُبقيَ ${margin.toFixed(2)} إيراداً`
        : `${withholding ? "حسم أجرة من التوريد" : "دفع أجرة"} ${cn.consignmentNumber}`,
    });
  }
  if (fullyPaid) {
    await tx.update(deliveryConsignments).set({ feeSettledAt: new Date() }).where(eq(deliveryConsignments.id, Number(cn.id)));
  }
  if (cn.sourceType === "AFTERCARE_EXECUTION") {
    if (receiptId == null) throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر صرف أجرة المعالجة", why: "سند الصرف الفعلي مفقود", doThis: "اصرف الأجرة بسند معتمد من مسار أجور التوصيل" }) });
    await syncAftercareFeePaymentTx(tx, { consignmentId: Number(cn.id), receiptId, actorId: actor.userId });
  }
}


/** Invoice-less fees keep their operational owner; historical sales are never fee carriers. */
async function lockFeeSourceTx(tx: Tx, cn: { sourceType: string; invoiceId: number | null; aftercareExecutionId: number | null; fulfillmentRequestId: number | null; feeCollection: string | null }) {
  if (cn.sourceType === "AFTERCARE_EXECUTION" || cn.sourceType === "FULFILLMENT_REQUEST") {
    const sourceId = cn.sourceType === "AFTERCARE_EXECUTION" ? cn.aftercareExecutionId : cn.fulfillmentRequestId;
    if (sourceId == null || cn.invoiceId != null || (cn.sourceType === "AFTERCARE_EXECUTION" && cn.feeCollection !== "SHOP")) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذر صرف أجرة التوصيل", why: "روابط مصدر أجرة التوصيل غير متسقة؛ راجع مستند التجهيز أو المعالجة", doThis: "راجع مصدر الإرسالية ثم اصرف الأجرة من مسار الأجور المعتمد" }) });
    }
    return null;
  }
  if (cn.invoiceId == null) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذر صرف أجرة التوصيل", why: "فاتورة الإرسالية غير موجودة", doThis: "راجع روابط مصدر الإرسالية قبل صرف الأجرة" }) });
  const invoice = (await tx.select({ id: invoices.id, total: invoices.total, returnedTotal: invoices.returnedTotal }).from(invoices)
    .where(eq(invoices.id, cn.invoiceId)).for("update").limit(1))[0];
  if (!invoice) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذر صرف أجرة التوصيل", why: "فاتورة الإرسالية غير موجودة", doThis: "راجع روابط مصدر الإرسالية قبل صرف الأجرة" }) });
  return invoice;
}

/** Cash to retain against an existing SHOP payable; reused by preview and posting. */
export async function createFeeWithholdingQuote(tx: Pick<Tx, "select">, partyId: number, useCommission: boolean) {
  return (await createFeeWithholdingPolicy(tx, partyId, useCommission)).quoteFee;
}

/** Read one consistent rule set for both ordinary and detached shipment fees. */
export async function createFeeWithholdingPolicy(tx: Pick<Tx, "select">, partyId: number, useCommission: boolean, currentRead = false) {
  const query = tx.select().from(courierCommissionRules)
    .where(or(eq(courierCommissionRules.partyId, partyId), isNull(courierCommissionRules.partyId)))
    .orderBy(
      sql`CASE WHEN ${courierCommissionRules.partyId} IS NOT NULL THEN 0 ELSE 1 END`,
      sql`CASE WHEN ${courierCommissionRules.branchId} IS NOT NULL THEN 0 ELSE 1 END`,
      asc(courierCommissionRules.id),
    );
  const rules = useCommission ? await (currentRead ? query.for("share") : query) : [];
  return {
    quoteFee: feeWithholdingQuoteFromPreview(useCommission ? commissionPreviewerFromRows(rules) : null),
    hasOrderBasedCommission: rules.find((rule) => rule.isActive)?.ruleType === "PERCENT_OF_ORDER",
  };
}

/** Use the identical withholding calculation for a preloaded rule set. */
export function feeWithholdingQuoteFromPreview(preview: Awaited<ReturnType<typeof createCommissionPreviewer>> | null) {
  return (due: Decimal, orderTotal: Decimal): Decimal => {
    if (!preview || due.lte(0)) return due;
    const quote = preview(Number(due.toFixed(2)), Number(orderTotal.toFixed(2)));
    const commission = quote == null ? null : round2(money(quote.commission));
    return commission != null && commission.gte(0) && commission.lt(due) ? commission : due;
  };
}

export async function payDeliveryFee(
  input: {
    consignmentId: number;
    shiftId: number;
    amount?: string | null;
    clientRequestId: string;
  },
  actor: DeliveryTxActor,
) {
  const hash = idempotencyHash(input);
  return withTx(async (tx) => {
    const cnPreview = (
      await tx
        .select({
          branchId: deliveryConsignments.branchId,
          partyId: deliveryConsignments.partyId,
          invoiceId: deliveryConsignments.invoiceId,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .limit(1)
    )[0];
    if (!cnPreview) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
    if (actor.role !== "admin" && (actor.branchId == null || Number(cnPreview.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخص فرعاً آخر" });
    }
    const replay = await checkIdempotency(tx, "delivery.payFee", input.clientRequestId, hash);
    if (replay != null) return { receiptId: replay, replay: true };
    const resolved = await resolveBranchCashShiftTx(tx, Number(cnPreview.branchId), input.shiftId);
    await lockCashSourceForUpdate(tx, {
      branchId: Number(cnPreview.branchId), cashBucket: "DRAWER", shiftId: resolved.shiftId,
    });
    const party = (
      await tx.select({ id: deliveryParties.id }).from(deliveryParties)
        .where(eq(deliveryParties.id, Number(cnPreview.partyId))).for("update").limit(1)
    )[0];
    if (!party) throw new TRPCError({ code: "CONFLICT", message: "جهة توصيل الإرسالية غير موجودة" });
    const cn = (await tx.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, input.consignmentId)).for("update").limit(1))[0];
    if (!cn) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
    if (
      Number(cn.branchId) !== Number(cnPreview.branchId) ||
      Number(cn.partyId) !== Number(cnPreview.partyId) ||
      cn.invoiceId !== cnPreview.invoiceId
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت أطراف الإرسالية أثناء دفع الأجرة؛ أعد المحاولة" });
    }
    await lockFeeSourceTx(tx, cn);
    const due = await verifiedLedgerFeeDue(tx, { id: Number(cn.id), partyId: Number(cn.partyId), branchId: Number(cn.branchId) });
    if (!(cn.sourceType === "AFTERCARE_EXECUTION" ? due.gt(0) : await shipmentFeeDeliveryProvenTx(tx, Number(cn.id)))) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا تستحق الأجرة قبل نجاح التوصيل" });
    if (actor.role !== "admin" && (actor.branchId == null || Number(cn.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخص فرعاً آخر" });
    }
    const amount = round2(money(input.amount ?? due));
    if (amount.lte(0) || amount.gt(due)) throw new TRPCError({ code: "BAD_REQUEST", message: `المبلغ يجب أن يكون ضمن المستحق ${due.toFixed(2)}` });

    await assertCashOutAvailable(tx, {
      branchId: Number(cn.branchId), cashBucket: "DRAWER", shiftId: resolved.shiftId,
      amount, operation: "دفع أجرة التوصيل من الدرج",
    });
    const inserted = await tx.insert(receipts).values({
      branchId: Number(cn.branchId),
      shiftId: resolved.shiftId,
      invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
      direction: "OUT",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      partyType: "OTHER",
      referenceNumber: cn.consignmentNumber,
      description: `دفع أجرة توصيل ${cn.consignmentNumber}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(inserted);
    await postFeePayment(tx, cn, amount, amount.eq(due), receiptId, input.clientRequestId, actor);
    await recordIdempotencyKey(tx, "delivery.payFee", input.clientRequestId, receiptId, hash);
    return { receiptId, paid: amount.toFixed(2), remaining: due.minus(amount).toFixed(2), replay: false };
  });
}

export interface PayPartyDeliveryFeesInput {
  partyId: number;
  branchId: number;
  shiftId: number;
  consignmentIds?: number[];
  clientRequestId: string;
}

export interface PayPartyDeliveryFeesResult {
  receiptId: number;
  /** Σ المصروف فعلاً بهذا السند. */
  paidTotal: string;
  /** عدد الإرساليات التي صُرفت أجرتها. */
  count: number;
  replay: boolean;
}

/**
 * **صرف أجور الجهة مجمّعاً** (٢٢/٨): كل إرساليات الجهة المُسلَّمة (`parcelStatus=DELIVERED`)
 * ذات مستحقٍّ دفتريّ موجب تُصرف بسند صرفٍ واحد وقيودٍ لكل إرسالية.
 *
 * لماذا: الشركة تُسلّم عشرات الطرود دفعةً واحدة، وصرفُ كل أجرةٍ بسند `payDeliveryFee` مستقلّ
 * يعني عشرات الإيصالات لعملية دفعٍ واحدة — فكانت الأجور لا تُصرف أصلاً ويتراكم `feeDue`
 * التزاماً معلّقاً بلا نهاية. السند واحدٌ (إيصال OUT واحد يطابق النقد الخارج فعلاً من الدرج)
 * والقيود لكل إرسالية (نفس `postFeePayment` المشترك) — فيبقى كل دينارٍ منسوباً إلى طرده.
 *
 * idempotent بمفتاحٍ واحد للعملية كلّها: التكرار يُعيد نفس السند بنتيجته لا سنداً ثانياً.
 */
export async function payPartyDeliveryFees(
  input: PayPartyDeliveryFeesInput,
  actor: DeliveryTxActor,
): Promise<PayPartyDeliveryFeesResult> {
  const hash = idempotencyHash(input);
  return withTx(async (tx) => {
    /** إعادةُ نتيجة السند المسجَّل: المبلغ من إيصاله، والعدد من قيوده المحاسبية المرتبطة به. */
    const replayResult = async (receiptId: number): Promise<PayPartyDeliveryFeesResult> => {
      const receipt = (
        await tx.select({ amount: receipts.amount }).from(receipts).where(eq(receipts.id, receiptId)).limit(1)
      )[0];
      const cntRow = (
        await tx
          .select({ n: sql<number>`COUNT(*)` })
          .from(accountingEntries)
          .where(and(
            eq(accountingEntries.receiptId, receiptId),
            sql`${accountingEntries.entryType} IN ('DELIVERY_FEE','DELIVERY_FEE_HELD')`,
          ))
      )[0];
      return {
        receiptId,
        paidTotal: toDbMoney(round2(money(receipt?.amount ?? "0"))),
        count: Number(cntRow?.n ?? 0),
        replay: true,
      };
    };

    // نفس حارس الفرع الصفري في settle.ts: سندٌ على فرعٍ وهميّ يسقط من كل التقارير.
    if (!Number.isInteger(Number(input.branchId)) || Number(input.branchId) <= 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا فرع مسند لصرف الأجور — اختر الفرع صراحةً" });
    }
    if (actor.role !== "admin" && (actor.branchId == null || Number(input.branchId) !== Number(actor.branchId))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "صرف أجور فرعٍ آخر غير مسموح" });
    }

    const replay = await checkIdempotency(tx, "delivery.payPartyFees", input.clientRequestId, hash);
    if (replay != null) return replayResult(replay);

    // ترتيب الأقفال مرآةُ payDeliveryFee والتوريد حرفياً: مصدر النقد ← الجهة ← الإرساليات
    // تصاعدياً بمعرّفها (وفاتورةُ كلٍّ معها) — نفس الترتيب في كل مسار ⇒ لا جمود متقاطع.
    const resolved = await resolveBranchCashShiftTx(tx, Number(input.branchId), input.shiftId);
    await lockCashSourceForUpdate(tx, {
      branchId: Number(input.branchId), cashBucket: "DRAWER", shiftId: resolved.shiftId,
    });
    const party = (
      await tx.select({
        id: deliveryParties.id,
        branchId: deliveryParties.branchId,
        useCommissionForSettlement: deliveryParties.useCommissionForSettlement,
      }).from(deliveryParties)
        .where(eq(deliveryParties.id, Number(input.partyId))).for("update").limit(1)
    )[0];
    if (!party) throw new TRPCError({ code: "NOT_FOUND", message: "جهة التوصيل غير موجودة" });
    if (party.branchId != null && Number(party.branchId) !== Number(input.branchId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "جهة التوصيل لا تخصّ فرع الصرف" });
    }
    const replayAfterLock = await checkIdempotency(tx, "delivery.payPartyFees", input.clientRequestId, hash);
    if (replayAfterLock != null) return replayResult(replayAfterLock);

    // المرشّحون بلا قفل أولاً (المستحقّ يُعاد حسابه تحت القفل) — القفل الفعلي واحدةً واحدة
    // بترتيب المعرّف التصاعدي، وكلُّ صفٍّ يُعاد التحقق من أهليته بعد قفله (نمط التوريد).
    const requestedIds =
      input.consignmentIds && input.consignmentIds.length > 0
        ? Array.from(new Set(input.consignmentIds.map((id) => Number(id))))
        : null;
    const candidates = await tx
      .select({ id: deliveryConsignments.id })
      .from(deliveryConsignments)
      .where(and(
        eq(deliveryConsignments.partyId, Number(input.partyId)),
        eq(deliveryConsignments.branchId, Number(input.branchId)),
        ...(requestedIds ? [inArray(deliveryConsignments.id, requestedIds)] : []),
        or(shipmentFeeDeliveryProvenExpr(), and(eq(deliveryConsignments.sourceType, "AFTERCARE_EXECUTION"), sql`${consignmentFeeDueSql()} > 0`)),
      ))
      .orderBy(deliveryConsignments.id);

    type FeeItem = {
      cn: {
        id: number; branchId: number; partyId: number; invoiceId: number | null;
        sourceType: string; aftercareExecutionId: number | null; fulfillmentRequestId: number | null;
        consignmentNumber: string; feeCollection: string | null;
      };
      due: Decimal;
      /** H2: عمولةٌ محسوبة (null = لا استبدال — تُدفَع الأجرة كاملة). */
      commission: Decimal | null;
    };
    const items: FeeItem[] = [];
    let total = round2(money("0"));
    let cashOutTotal = round2(money("0"));
    const feePolicy = await createFeeWithholdingPolicy(tx, Number(input.partyId), party.useCommissionForSettlement === true, true);
    const { quoteFee } = feePolicy;
    for (const candidate of candidates) {
      const cn = (
        await tx.select().from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, Number(candidate.id))).for("update").limit(1)
      )[0];
      if (!cn) continue;
      if (
        Number(cn.partyId) !== Number(input.partyId)
        || Number(cn.branchId) !== Number(input.branchId)
      ) continue; // تغيّر بين الترشيح والقفل — يسقط من هذا السند بلا خطأ.
      const due = await verifiedLedgerFeeDue(tx, { id: Number(cn.id), partyId: Number(cn.partyId), branchId: Number(cn.branchId) });
      if (!(cn.sourceType === "AFTERCARE_EXECUTION" ? due.gt(0) : await shipmentFeeDeliveryProvenTx(tx, Number(cn.id)))) continue;
      const invoice = await lockFeeSourceTx(tx, cn);
      if (due.lte(0)) continue;
      if (feePolicy.hasOrderBasedCommission && cn.sourceType !== "AFTERCARE_EXECUTION" && cn.feeCollection === "SHOP" &&
          (await loadShipmentMembersTx(tx, Number(cn.id), { currentRead: true })).length > 1) {
        const shortfall = await shortfallAssignedForConsignmentTx(tx, Number(cn.id), {
          partyId: Number(cn.partyId), branchId: Number(cn.branchId),
        });
        const remaining = money(cn.codAmount).minus(money(cn.collectedAmount ?? "0"))
          .minus(money(cn.counterSettledAmount ?? "0")).minus(shortfall);
        const closedFeeOwner = ["RETURNED", "CANCELLED", "WRITTEN_OFF"].includes(cn.status) ||
          ["RETURNED", "CANCELLED"].includes(cn.parcelStatus) || remaining.lte(0);
        if (closedFeeOwner) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
            what: "تعذر صرف عمولة الشحنة", why: "أجرة الشحنة على فاتورة مغلقة أو قيودها ملتبسة وقاعدة العمولة تعتمد على قيمة الطلب",
            doThis: "راجع أساس العمولة لفواتير الشحنة قبل صرف الأجرة",
          }) });
        }
      }
      // H2 (٢٩/٨/٢٦): إن كان العلَم مفعّلاً + قاعدةٌ فعّالة + الأجرة NOT COUNTER (الأمانة تُبرَّأ حرفياً
      // بمقبوضها). العمولة تُقصَر إلى due أعلى (لا هامشَ سالب). null ⇒ سلوكٌ سابق (كامل الأجرة).
      let commission: Decimal | null = null;
      if (invoice && party.useCommissionForSettlement && cn.feeCollection !== "COUNTER") {
        const cash = quoteFee(due,
          Decimal.max(0, money(invoice.total).minus(money(invoice.returnedTotal ?? "0"))));
        if (cash.lt(due)) commission = cash;
      }
      items.push({
        cn: {
          id: Number(cn.id),
          branchId: Number(cn.branchId),
          partyId: Number(cn.partyId),
          invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
          sourceType: cn.sourceType,
          aftercareExecutionId: cn.aftercareExecutionId,
          fulfillmentRequestId: cn.fulfillmentRequestId,
          consignmentNumber: cn.consignmentNumber,
          feeCollection: cn.feeCollection,
        },
        due,
        commission,
      });
      total = round2(total.plus(due));
      cashOutTotal = round2(cashOutTotal.plus(commission ?? due));
    }
    if (!items.length || total.lte(0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا أجور مستحقّة للجهة على هذا الفرع" });
    }

    // H2: النقد الخارج فعلياً = Σ(commission ?? due) ≤ total. الإيصال يعكسه بدقّة.
    await assertCashOutAvailable(tx, {
      branchId: Number(input.branchId), cashBucket: "DRAWER", shiftId: resolved.shiftId,
      amount: cashOutTotal, operation: "صرف أجور توصيل مجمّع من الدرج",
    });
    const marginTotal = round2(total.minus(cashOutTotal));
    const inserted = await tx.insert(receipts).values({
      branchId: Number(input.branchId),
      shiftId: resolved.shiftId,
      // سندٌ واحد لعدّة فواتير ⇒ لا invoiceId على الإيصال؛ النسبةُ لكل فاتورةٍ في قيودها.
      direction: "OUT",
      amount: toDbMoney(cashOutTotal),
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      partyType: "OTHER",
      referenceNumber: `DLV-FEES-${input.partyId}`,
      description: marginTotal.gt(0)
        ? `صرف عمولة توصيل مجمّع — جهة #${input.partyId} (${items.length} إرسالية) — أجرة ${total.toFixed(2)}، عمولة ${cashOutTotal.toFixed(2)}، هامش ${marginTotal.toFixed(2)}`
        : `صرف أجور توصيل مجمّع — جهة #${input.partyId} (${items.length} إرسالية)`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(inserted);
    for (const item of items) {
      // اللاحقة برقم الإيصال لا clientRequestId: القيود تظلّ قابلة للإحصاء عند الإعادة
      // (replayResult) بلا مطابقة نصوصٍ حرّة، والإيصالُ فريدٌ ففريدةٌ مفاتيحُه حتماً.
      await postFeePayment(tx, item.cn, item.due, true, receiptId, `BULK:${receiptId}`, actor, item.commission);
    }
    await recordIdempotencyKey(tx, "delivery.payPartyFees", input.clientRequestId, receiptId, hash);
    return { receiptId, paidTotal: cashOutTotal.toFixed(2), count: items.length, replay: false };
  });
}
