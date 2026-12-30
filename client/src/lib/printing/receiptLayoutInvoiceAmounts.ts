import Decimal from "decimal.js";
import { D, round2 } from "@/lib/money";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { invoiceStatusLabel, isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { invoiceDeliveryCollection } from "@shared/invoiceDeliveryCollection";

type PrintMoney = string | number | null;
export interface InvoicePrintAmountsInput {
  total: string | number;
  paidAmount?: PrintMoney;
  returnedTotal?: PrintMoney;
  currentTotal?: PrintMoney;
  remainingAmount?: PrintMoney;
  status?: string | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  customerBalance?: PrintMoney;
  customerBalanceBefore?: PrintMoney;
  customerBalanceAfter?: PrintMoney;
  extraCharges?: InvoiceExtraChargesSummary | null;
}

export const HELD_DELIVERY_FEE_REF_RE = /^DLV-FEE-(?:INV|WO)-\d+$/;
export const BOOK_REVERSAL_RECEIPT_REF_RE = /^(?:CANCEL-VCH|CORR-REV)-\d+$/i;

export function isHeldDeliveryFeeReference(ref: string | null | undefined): boolean {
  return typeof ref === "string" && HELD_DELIVERY_FEE_REF_RE.test(ref.trim());
}

export function isBookReversalReceiptReference(ref: string | null | undefined): boolean {
  return typeof ref === "string" && BOOK_REVERSAL_RECEIPT_REF_RE.test(ref.trim());
}

/**
 * Nets completed non-extra-charge, non-`DLV-FEE-*` `OUT` refund receipts against `IN` legs
 * (matching rail/method LIFO first, then cross-rail LIFO) so `paymentLegs` never inflates
 * above net goods paid or leaks `#DLV-FEE-INV-...` references.
 */
export function netPrintedGoodsPaymentLegs<
  T extends {
    direction?: string | null;
    status?: string | null;
    isExtraCharge?: boolean | null;
    amount?: string | number | null;
    paymentMethod?: string | null;
    referenceNumber?: string | null;
  },
>(
  payments: ReadonlyArray<T> | null | undefined,
): Array<{ paymentMethod: string | null; amount: string; referenceNumber: string | null }> {
  if (!Array.isArray(payments) || payments.length === 0) return [];
  const inLegs: Array<{ paymentMethod: string | null; amountD: Decimal; referenceNumber: string | null }> = [];
  const outRows: Array<{ paymentMethod: string | null; amountD: Decimal }> = [];
  for (const p of payments) {
    if (p.status && p.status !== "COMPLETED") continue;
    if (p.isExtraCharge === true) continue;
    if (isHeldDeliveryFeeReference(p.referenceNumber)) continue;
    if (isBookReversalReceiptReference(p.referenceNumber)) continue;
    const amtD = D(p.amount ?? 0);
    if (!amtD.gt(0)) continue;
    const dir = (p.direction ?? "IN").toUpperCase();
    if (dir === "OUT") {
      outRows.push({ paymentMethod: p.paymentMethod ?? null, amountD: amtD });
    } else if (dir === "IN") {
      inLegs.push({
        paymentMethod: p.paymentMethod ?? null,
        amountD: amtD,
        referenceNumber: p.referenceNumber ?? null,
      });
    }
  }
  for (const out of outRows) {
    let rem = out.amountD;
    for (let i = inLegs.length - 1; i >= 0 && rem.gt(0); i--) {
      const leg = inLegs[i]!;
      if (leg.paymentMethod !== out.paymentMethod || !leg.amountD.gt(0)) continue;
      const deduct = Decimal.min(leg.amountD, rem);
      leg.amountD = round2(leg.amountD.minus(deduct));
      rem = round2(rem.minus(deduct));
    }
    for (let i = inLegs.length - 1; i >= 0 && rem.gt(0); i--) {
      const leg = inLegs[i]!;
      if (!leg.amountD.gt(0)) continue;
      const deduct = Decimal.min(leg.amountD, rem);
      leg.amountD = round2(leg.amountD.minus(deduct));
      rem = round2(rem.minus(deduct));
    }
  }
  return inLegs
    .filter((leg) => leg.amountD.gt(0))
    .map((leg) => ({
      paymentMethod: leg.paymentMethod,
      amount: round2(leg.amountD).toFixed(2),
      referenceNumber: leg.referenceNumber,
    }));
}

/** Ensures printed builders always emit explicit `paidAmount` and `payments` (`[]` when unpaid). */
export function normalizePrintedExtraCharges(
  extra: InvoiceExtraChargesSummary | null | undefined,
): InvoiceExtraChargesSummary | null {
  if (!extra) return null;
  const totalD = Decimal.max(0, D(extra.total ?? 0));
  const payments = Array.isArray(extra.payments) ? extra.payments : [];
  let paidD: Decimal;
  if (extra.paidAmount != null) {
    paidD = Decimal.min(totalD, Decimal.max(0, D(extra.paidAmount)));
  } else if (extra.payments !== undefined) {
    paidD = Decimal.min(
      totalD,
      payments.reduce(
        (sum, leg) => (D(leg.amount ?? 0).gt(0) ? sum.plus(D(leg.amount)) : sum),
        new Decimal(0),
      ),
    );
  } else {
    paidD = totalD;
  }
  const refundedD = Decimal.min(totalD, Decimal.max(0, D(extra.refundedTotal ?? 0)));
  const currentD = Decimal.max(0, totalD.minus(refundedD));
  const unpaidD =
    extra.unpaidAmount != null
      ? Decimal.max(0, D(extra.unpaidAmount))
      : Decimal.max(0, currentD.minus(paidD));
  return {
    ...extra,
    paidAmount: paidD.toFixed(2),
    unpaidAmount: unpaidD.toFixed(2),
    payments,
  };
}

/** Historical total stays unchanged; live obligations use explicit current facts when supplied. */
export function invoicePrintAmounts(data: InvoicePrintAmountsInput) {
  const dead = isDeadInvoiceStatus(data.status);
  const returned = round2(D(data.returnedTotal ?? 0).clamp(0, Infinity));
  const current = dead
    ? D(0)
    : round2(
        (data.currentTotal != null
          ? D(data.currentTotal)
          : D(data.total).minus(returned)
        ).clamp(0, Infinity),
      );
  const remaining = dead
    ? D(0)
    : round2(
        (data.remainingAmount != null
          ? D(data.remainingAmount)
          : current.minus(D(data.paidAmount ?? 0))
        ).clamp(0, Infinity),
      );
  const collection = invoiceDeliveryCollection({
    remainingAmount: remaining.toFixed(2),
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    status: data.status,
  });
  const extraResolved = data.extraCharges
    ? resolvePrintedExtraChargesTotals({
        goodsTotal: data.total,
        goodsCurrentTotal: current.toFixed(2),
        goodsPaid: data.paidAmount,
        goodsRemaining: remaining.toFixed(2),
        courierGoodsDue: collection.goodsDue,
        paymentMode: data.paymentMode,
        collectCreditOnDelivery: data.collectCreditOnDelivery,
        isDead: dead,
        extraCharges: data.extraCharges,
      })
    : null;
  const effectiveRemaining = extraResolved
    ? round2(D(extraResolved.combinedRemaining))
    : remaining;
  const effectivePaid = extraResolved
    ? D(extraResolved.combinedPaid ?? 0).gt(0)
    : D(data.paidAmount ?? 0).gt(0);
  const afterRaw = data.customerBalanceAfter ?? data.customerBalance;
  const after =
    afterRaw == null || afterRaw === "" ? null : round2(D(afterRaw));
  const before =
    data.customerBalanceBefore != null
      ? round2(D(data.customerBalanceBefore))
      : (after?.minus(effectiveRemaining) ?? null);
  const cod = data.paymentMode === "COD" || data.collectCreditOnDelivery === true;
  return {
    dead,
    currentTotal: current.toFixed(2),
    returnedTotal: returned.toFixed(2),
    remainingAmount: remaining.toFixed(2),
    courierGoodsDue: collection.goodsDue,
    creditDue: collection.creditDue,
    balanceAfter: after?.toFixed(2) ?? null,
    balanceBefore: before?.toFixed(2) ?? null,
    statusLabel: dead
      ? invoiceStatusLabel(data.status)
      : effectiveRemaining.isZero()
        ? "مدفوعة"
        : cod
          ? "دفع عند الاستلام"
          : effectivePaid
            ? "مدفوعة جزئياً"
            : "آجلة",
    statusColor: dead
      ? "#8A1F11"
      : effectiveRemaining.isZero()
        ? "#0D6B52"
        : cod
          ? "#0284C7"
          : effectivePaid
            ? "#92400E"
            : "#8A1F11",
  };
}
