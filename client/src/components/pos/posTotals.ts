import type Decimal from "decimal.js";
import { D, roundCashIQD, round2 } from "@/lib/money";
import { buildDeliveryPayload, saleReceiptAmounts } from "@/components/pos/deliveryMode";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import {
  type CartItem,
  type PaymentMethod,
  type PosPaymentLegDraft,
  type POSTab,
  type Receipt,
  CASHIER_INVOICE_DISCOUNT_MAX_PCT,
  computeInvoiceDiscount,
  itemTotal,
  money,
  officialPromoDiscountOfItem,
} from "./posShared";

import { allocateCombinedPaymentLegs, allocateCombinedUpfrontSplit } from "@shared/checkoutCharges";
import { toNormalizedNumber } from "@shared/numberNormalize";
import { checkoutExtraTotal, splitCombinedCashierPaid } from "./checkoutExtraAmounts";

export function parsePosLegAmountD(rawAmount: string): Decimal {
  const norm = toNormalizedNumber(rawAmount ?? "").trim();
  const n = Number(norm);
  return norm !== "" && Number.isFinite(n) && n > 0 ? round2(D(norm)) : D(0);
}

export function computeSplitLegFingerprint(
  leg: Pick<PosPaymentLegDraft, "method" | "amount" | "paymentRef">,
  feeAmount: Decimal = D(0),
): string {
  const amtD = parsePosLegAmountD(leg.amount).plus(feeAmount);
  return `${leg.method}|${amtD.toFixed(2)}|${(leg.paymentRef ?? "").trim().toUpperCase()}`;
}

export function isSplitLegExternalConfirmed(leg: PosPaymentLegDraft, feeAmount: Decimal = D(0)): boolean {
  if (leg.method === "CASH") return true;
  const ep = leg.externalPayment;
  if (!ep || ep.state !== "CONFIRMED" || ep.attemptId == null) return false;
  return ep.fingerprint === computeSplitLegFingerprint(leg, feeAmount);
}

export interface ComputePOSTotalsParams {
  cart: CartItem[];
  activeTab: POSTab;
}

export function computePOSTotals({ cart, activeTab }: ComputePOSTotalsParams) {
  const subtotalD = cart.reduce((s, c) => s.plus(D(itemTotal(c))), D(0));
  const cartHasDigital = cart.some((c) => c.digital);
  const cartAllDigital = cart.length > 0 && cart.every((c) => c.digital);
  const invoiceDiscountAllowed = !cartAllDigital && !cartHasDigital;

  const referenceGrossD = cart.reduce((s, c) => {
    if (c.digital) return s;
    const refUnit = D((c.row as any).contractUnitPrice ?? c.row.price ?? 0);
    const refAfterPromo = refUnit.times(c.qty).minus(officialPromoDiscountOfItem(c));
    return s.plus(refAfterPromo.lt(0) ? D(0) : refAfterPromo);
  }, D(0));

  const priorDeviationRatioD = referenceGrossD.gt(0)
    ? referenceGrossD.minus(subtotalD).div(referenceGrossD)
    : D(0);

  const remainingHeaderAuthorityFractionD = D(0.15).minus(priorDeviationRatioD);
  const remainingHeaderPctOnSubtotalD =
    subtotalD.gt(0) && referenceGrossD.gt(0)
    ? remainingHeaderAuthorityFractionD.times(referenceGrossD).div(subtotalD).times(100)
    : D(CASHIER_INVOICE_DISCOUNT_MAX_PCT);

  const effectiveHeaderCapPctD = (remainingHeaderPctOnSubtotalD.lt(0)
    ? D(0)
    : remainingHeaderPctOnSubtotalD.gt(CASHIER_INVOICE_DISCOUNT_MAX_PCT)
      ? D(CASHIER_INVOICE_DISCOUNT_MAX_PCT)
      : remainingHeaderPctOnSubtotalD).toDecimalPlaces(2, 1 /* ROUND_DOWN */);

  const discountCalc = computeInvoiceDiscount({
    subtotalD,
    effectiveHeaderCapPctD,
    invoiceDiscountAllowed,
    type: activeTab.invoiceDiscountType ?? "percent",
    value: activeTab.invoiceDiscountValue ?? (activeTab.invoiceDiscountPct || ""),
  });

  const {
    discountAmountD: invoiceDiscountAmountD,
    discountAmount: invoiceDiscountAmount,
    discountPctD: invoiceDiscountPctD,
    maxDiscountAmount,
  } = discountCalc;

  const subtotal = round2(subtotalD).toNumber();
  const netAfterHeaderD = subtotalD.minus(invoiceDiscountAmountD);
  const codMode = activeTab.delivery != null;
  const deliveryPayload = activeTab.delivery ? buildDeliveryPayload(activeTab.delivery) : null;
  const paymentLegs = activeTab.paymentLegs ?? [];
  const serviceChargeD = checkoutExtraTotal(activeTab.extraCharges),chargeOnly=cart.length===0&&serviceChargeD.gt(0);
  const isSplitPayment = paymentLegs.length > 0;
  const splitHasNonCash = isSplitPayment && paymentLegs.some((l) => l.method !== "CASH");
  const splitHasCash = isSplitPayment && paymentLegs.some((l) => l.method === "CASH");
  const rawLegsPaidD = isSplitPayment
    ? paymentLegs.reduce((sum, l) => sum.plus(parsePosLegAmountD(l.amount)), D(0))
    : D(0);
  const nonCashLegsPaidD = isSplitPayment
    ? paymentLegs.reduce(
        (sum, l) =>
          l.method === "CASH" ? sum : sum.plus(parsePosLegAmountD(l.amount)),
        D(0),
      )
    : D(0);

  const deliveryFeeHeldD = !chargeOnly && deliveryPayload?.feeCollection === "COUNTER" ? D(deliveryPayload.fee) : D(0);
  const canCashRound =
    (isSplitPayment ? splitHasCash && !splitHasNonCash : activeTab.method === "CASH") &&
    !cartHasDigital &&
    !codMode;
  const cashRoundedTotalD = canCashRound
    ? roundCashIQD(netAfterHeaderD.toFixed(2))
    : netAfterHeaderD;
  const trimmedPayInput = activeTab.payInput.trim();
  const hasExplicitPayInput = trimmedPayInput !== "";
  const explicitPayInputD =
    hasExplicitPayInput && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmedPayInput)
      ? D(trimmedPayInput)
      : D(0);
  const isCashFull =
    canCashRound &&
    (isSplitPayment
      ? rawLegsPaidD.gte(cashRoundedTotalD.plus(serviceChargeD))
      : !hasExplicitPayInput || explicitPayInputD.gte(cashRoundedTotalD.plus(serviceChargeD).plus(deliveryFeeHeldD)));
  const effectiveTotalD = isCashFull ? cashRoundedTotalD : netAfterHeaderD;

  const splitAlloc = isSplitPayment
    ? allocateCombinedUpfrontSplit({
        goodsDue: effectiveTotalD,
        extraTotal: serviceChargeD,
        paidNow: rawLegsPaidD,
      })
    : null;
  const combinedSplit = !isSplitPayment
    ? splitCombinedCashierPaid({
        payInput: activeTab.payInput,
        extraCharges: activeTab.extraCharges,
        goodsDue: effectiveTotalD.toFixed(2),
        heldDelivery: deliveryFeeHeldD,
        codMode,
      })
    : null;
  const underpaidExtra = Boolean(combinedSplit?.underpaidExtra);
  const paidD = isSplitPayment
    ? D(splitAlloc!.upfrontGoods).plus(splitAlloc!.changeAmount)
    : combinedSplit?.hasExplicit
      ? combinedSplit.goodsTenderD
      : D(0);

  const cashRoundedPaidD = isCashFull
    ? roundCashIQD(paidD.toFixed(2))
    : paidD;

  const cashRoundedTotal = cashRoundedTotalD.toNumber();
  const cashRoundedPaid = cashRoundedPaidD.toNumber();

  const isZeroPayCredit =
    !isSplitPayment &&
    !underpaidExtra &&
    activeTab.customerId != null &&
    hasExplicitPayInput &&
    paidD.eq(0) &&
    effectiveTotalD.gt(0);
  const isCredit = isSplitPayment
    ? effectiveTotalD.gt(0) && paidD.lt(effectiveTotalD)
    : !underpaidExtra && (isZeroPayCredit || (paidD.gt(0) && paidD.lt(effectiveTotalD)));
  const isChange =
    !underpaidExtra &&
    (isSplitPayment
      ? rawLegsPaidD.gt(0)
      : Boolean(combinedSplit?.hasExplicit) && (serviceChargeD.gt(0) || paidD.gt(0))) &&
    paidD.gte(effectiveTotalD);

  const total = round2(effectiveTotalD).toNumber();
  const paid = round2(paidD).toNumber();
  const change = round2(paidD.minus(effectiveTotalD)).toNumber();
  const credit = round2(effectiveTotalD.minus(paidD)).toNumber();
  const cashRoundingDelta = isCashFull
    ? cashRoundedTotalD.minus(netAfterHeaderD).toNumber()
    : 0;

  const splitInvalidLeg =
    isSplitPayment &&
    (paymentLegs.length < 2 || paymentLegs.some((l) => parsePosLegAmountD(l.amount).lte(0)));
  const splitCombinedMaxD = effectiveTotalD.plus(serviceChargeD);
  const splitNonCashOverpay =
    isSplitPayment &&
    (nonCashLegsPaidD.gt(splitCombinedMaxD) || (!splitHasCash && rawLegsPaidD.gt(splitCombinedMaxD)));

  const externalPaymentAmountD = round2(
    (combinedSplit
      ? combinedSplit.hasExplicit
        ? combinedSplit.goodsTenderD.clamp(0, effectiveTotalD).plus(combinedSplit.extraTenderD)
        : codMode
          ? D(0)
          : D(total).plus(serviceChargeD)
      : D(isCredit ? paid : total).plus(serviceChargeD)
    ).plus(deliveryFeeHeldD),
  );
  const externalPaymentAmount = externalPaymentAmountD.toFixed(2);
  const externalPaymentFingerprint = `${activeTab.method}|${externalPaymentAmount}|${(activeTab.paymentRef ?? "").trim().toUpperCase()}${deliveryFeeHeldD.gt(0) ? `|fee:${deliveryFeeHeldD.toFixed(2)}` : ""}`;
  const externalPaymentConfirmed = isSplitPayment
    ? !splitInvalidLeg &&
      !splitNonCashOverpay &&
      paymentLegs.every((leg, index) => isSplitLegExternalConfirmed(leg, index === 0 && !chargeOnly ? deliveryFeeHeldD : D(0)))
    : activeTab.method === "CASH" ||
      externalPaymentAmountD.lte(0) ||
      (activeTab.externalPayment?.state === "CONFIRMED" &&
        activeTab.externalPayment.fingerprint === externalPaymentFingerprint &&
        activeTab.externalPayment.attemptId != null);

  return {
    subtotalD,
    subtotal,
    cartHasDigital,
    cartAllDigital,
    invoiceDiscountAllowed,
    referenceGrossD,
    effectiveHeaderCapPctD,
    discountCalc,
    invoiceDiscountAmountD,
    invoiceDiscountAmount,
    invoiceDiscountPctD,
    maxDiscountAmount,
    netAfterHeaderD,
    codMode,
    deliveryPayload,
    paidD,
    cashRoundedTotalD,
    cashRoundedPaidD,
    cashRoundedTotal,
    cashRoundedPaid,
    isCredit,
    isChange,
    isCashFull,
    effectiveTotalD,
    total,
    serviceChargeD,
    serviceCharge: round2(serviceChargeD).toNumber(),
    underpaidExtra,
    paid,
    change,
    credit,
    cashRoundingDelta,
    externalPaymentAmount, deliveryFeeHeldD,
    externalPaymentFingerprint,
    externalPaymentConfirmed,
    isSplitPayment,
    splitInvalidLeg,
    splitNonCashOverpay,
  };
}

export function computePosSaleReceiptSnapshot(params: {
  activeTab: POSTab;
  effectiveTotalD: Decimal;
  cashRoundedPaidD: Decimal;
  paidD: Decimal;
  isCredit: boolean;
  codMode: boolean;
  upfrontExtraD?: Decimal;
}) {
  const { activeTab, effectiveTotalD, cashRoundedPaidD, paidD, isCredit, codMode } = params;
  const legs = activeTab.paymentLegs ?? [];
  const splitActive = legs.length > 0;
  const splitMethods = new Set(legs.map((l) => l.method));
  const effectiveMethodCode: PaymentMethod | "MIXED" = splitActive
    ? splitMethods.size > 1 ? "MIXED" : (legs[0]?.method ?? activeTab.method)
    : activeTab.method;
  const cashFull = !splitActive && activeTab.method === "CASH" && !isCredit;
  const displayPaidD = cashFull ? cashRoundedPaidD : paidD;
  const receiptCalcMethod = splitActive
    ? legs.some((l) => l.method === "CASH") ? "CASH" : "CARD"
    : activeTab.method;
  const { received: finalReceivedD, change: finalChangeD, credit: finalCreditD } =
    saleReceiptAmounts({ codMode, method: receiptCalcMethod, paidNow: displayPaidD, total: effectiveTotalD, isCredit });
  const extraTotalD = checkoutExtraTotal(activeTab.extraCharges);
  const activeSplitLegs = splitActive ? legs.filter((l) => parsePosLegAmountD(l.amount).gt(0)) : [];
  const splitSnapPlan = splitActive
    ? allocateCombinedPaymentLegs({
        goodsDue: effectiveTotalD,
        extraTotal: extraTotalD,
        legs: activeSplitLegs.map((l) => ({
          ...l,
          amount: parsePosLegAmountD(l.amount).toFixed(2),
        })),
      })
    : null;
  const chargeBySnapIdx = new Map(
    (splitSnapPlan?.chargePayments ?? []).map((cp) => [cp.paymentIndex, D(cp.amount)]),
  );
  let snapCashChangeRemD = splitSnapPlan ? D(splitSnapPlan.split.changeAmount) : D(0);
  const snapReceiptAmounts = activeSplitLegs.map((l, idx) => {
    const rawD = parsePosLegAmountD(l.amount);
    const chargeD = chargeBySnapIdx.get(idx) ?? D(0);
    return rawD.gt(chargeD) ? rawD.minus(chargeD) : D(0);
  });
  for (let i = activeSplitLegs.length - 1; i >= 0 && snapCashChangeRemD.gt(0); i--) {
    if (activeSplitLegs[i]!.method === "CASH") {
      const deduct = snapCashChangeRemD.gt(snapReceiptAmounts[i]!) ? snapReceiptAmounts[i]! : snapCashChangeRemD;
      snapReceiptAmounts[i] = snapReceiptAmounts[i]!.minus(deduct);
      snapCashChangeRemD = snapCashChangeRemD.minus(deduct);
    }
  }
  const paymentLegs: Receipt["paymentLegs"] = splitActive
    ? activeSplitLegs
        .map((l, idx) => ({
          method: paymentMethodLabel(l.method),
          amount: snapReceiptAmounts[idx]!.toNumber(),
          reference: l.paymentRef.trim() || null,
        }))
        .filter((l) => l.amount > 0)
    : undefined;
  const hasUpfrontExtra = (params.upfrontExtraD ?? D(0)).gt(0);
  const isZeroUpfront = round2(finalReceivedD).eq(0) && !hasUpfrontExtra;
  const paymentMode: "COD" | "CREDIT" | "PREPAID" = codMode
    ? "COD"
    : isCredit
      ? "CREDIT"
      : "PREPAID";
  const method = isZeroUpfront
    ? codMode
      ? "دفع عند الاستلام (COD)"
      : "آجل"
    : paymentMethodLabel(effectiveMethodCode);
  return {
    effectiveMethodCode,
    method,
    paymentMode,
    total: round2(effectiveTotalD).toNumber(),
    received: round2(finalReceivedD).toNumber(),
    change: round2(finalChangeD).toNumber(),
    credit: round2(finalCreditD).toNumber(),
    paymentLegs,
  };
}

export function validatePosSaleBeforeSubmit(params: {
  activeTab: POSTab;
  cart: CartItem[];
  codMode: boolean;
  isSplitPayment: boolean;
  splitInvalidLeg: boolean;
  splitNonCashOverpay: boolean;
  externalPaymentConfirmed: boolean;
  isCredit: boolean;
}): string | null {
  const { activeTab, cart, codMode, isSplitPayment, splitInvalidLeg, splitNonCashOverpay, externalPaymentConfirmed, isCredit } = params;
  if (isSplitPayment) {
    if (cart.some((c) => c.digital)) return "تقسيم الدفع غير متاح لفاتورة تحتوي بطاقات رقمية.";
    if (splitInvalidLeg) return "أدخل مبلغاً موجباً لكل دفعة من الدفعات المقسّمة.";
    if (splitNonCashOverpay) return "مجموع الدفعات غير النقدية لا يمكن أن يتجاوز إجمالي الفاتورة.";
    if (!externalPaymentConfirmed) return "أكمل مرجع العملية وثبّت نجاح كل دفعة غير نقدية لدى المزوّد قبل إتمام البيع.";
  } else if (activeTab.method !== "CASH" && !externalPaymentConfirmed) {
    return "أدخل مرجع العملية وثبّت نجاح الدفع لدى المزوّد قبل إتمام البيع.";
  }
  if (!codMode && !isSplitPayment && activeTab.payInput.trim() !== "" && D(activeTab.payInput).eq(0) && activeTab.customerId == null) {
    return "أدخل المبلغ المقبوض، أو امسح الحقل للدفع النقدي الكامل. للبيع الآجل اختر عميلاً أولاً.";
  }
  if (!isSplitPayment && activeTab.payInput.trim() !== "" && D(activeTab.payInput).lt(0)) {
    return "المبلغ المقبوض لا يكون سالباً — صحّح المبلغ أو امسح الحقل للدفع الكامل.";
  }
  if (!codMode && isCredit && activeTab.customerId == null) {
    return "البيع الآجل يتطلّب اختيار عميل.";
  }
  return null;
}

export interface CustomerCreditLimitCheckParams {
  selectedCustomer:
    | {
        creditLimit?: string | number | null;
        currentBalance?: string | number | null;
        isCashOnly?: boolean;
      }
    | null
    | undefined;
  isCredit: boolean;
  creditAmount: number;
}

/**
 * فحص سقف الائتمان قبل إرسال البيع في نقطة البيع:
 * - حدّ ائتمان صفر (نقدي فقط): يطلب موافقة مدير فوراً
 * - تجاوز سقف الائتمان (الرصيد السابق + هذا البيع > السقف): يطلب موافقة مدير فوراً
 * - سقف غير محدود (null) أو بيع ضمن السقف: يعيد null (مسموح)
 */
export function evaluatePosCreditPrompt({
  selectedCustomer,
  isCredit,
  creditAmount,
}: CustomerCreditLimitCheckParams): string | null {
  if (!isCredit || !selectedCustomer) return null;
  if (selectedCustomer.isCashOnly === true && selectedCustomer.creditLimit == null) {
    return "هذا العميل نقديٌّ فقط (حدّ ائتمانه صفر) — لا يمكن البيع بالآجل دون موافقة مدير";
  }
  if (selectedCustomer.creditLimit == null) return null;
  const limit = Number(selectedCustomer.creditLimit);
  const balance = Number(selectedCustomer.currentBalance ?? 0);
  if (limit === 0) {
    return balance > 0
      ? `هذا العميل نقديٌّ فقط (حدّ ائتمانه صفر) وعليه رصيد سابق (${balance.toFixed(2)}) — لا يمكن البيع بالآجل دون موافقة مدير`
      : "هذا العميل نقديٌّ فقط (حدّ ائتمانه صفر) — لا يمكن البيع بالآجل دون موافقة مدير";
  }
  const projected = balance + creditAmount;
  if (projected > limit) {
    const available = limit - balance;
    return `تجاوز حدّ الائتمان: على العميل ${balance.toFixed(2)} وهذا البيع يضيف ${creditAmount.toFixed(2)}، وسقفه ${limit.toFixed(2)} — المتاح ${available <= 0 ? "0.00" : available.toFixed(2)} — لا يمكن البيع بالآجل دون موافقة مدير`;
  }
  return null;
}
