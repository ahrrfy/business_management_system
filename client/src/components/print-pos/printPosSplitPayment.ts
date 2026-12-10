import { allocateCombinedPaymentLegs, type CheckoutChargesInput } from "@shared/checkoutCharges";
import { D, roundCashIQD } from "@/lib/money";
import { METHOD_LABEL, paymentMethodLabel } from "@/lib/paymentMethod";
import { checkoutExtraTotal } from "@/components/pos/checkoutExtraAmounts";
import { type PosPaymentLegDraft, type Receipt } from "@/components/pos/posShared";
import { isSplitLegExternalConfirmed, parsePosLegAmountD } from "@/components/pos/posTotals";
import type { PaymentMethod } from "./PrintPosCheckout";
import type { PrintCartLine as CartLine } from "@/components/print-pos/PrintCartList";

export function computePrintPosSplitMetrics(params: {
  splitMode?: boolean;
  splitLegs?: PosPaymentLegDraft[];
  editingInvoice: unknown;
  total: number;
  extraAmount?: string;
  chargeOnly?:boolean;
}) {
  const splitLegs = params.splitLegs ?? [];
  const isSplitPayment = Boolean(params.splitMode && splitLegs.length > 0 && !params.editingInvoice);
  const splitTotalPaidD = isSplitPayment
    ? splitLegs.reduce((sum, l) => sum.plus(parsePosLegAmountD(l.amount)), D(0))
    : D(0);
  const splitNonCashPaidD = isSplitPayment
    ? splitLegs.reduce((sum, l) =>
          l.method === "CASH" ? sum : sum.plus(parsePosLegAmountD(l.amount)), D(0))
    : D(0);
  const splitHasCash = isSplitPayment && splitLegs.some((l) => l.method === "CASH");
  const combinedDueD = params.chargeOnly
    ? D(params.extraAmount ?? 0)
    : D(params.total).plus(params.extraAmount ?? 0);
  const splitNonCashOverpay =
    isSplitPayment &&
    (splitNonCashPaidD.gt(combinedDueD) || (!splitHasCash && splitTotalPaidD.gt(combinedDueD)));
  const splitLegsValid =
    isSplitPayment &&
    splitLegs.length >= 2 &&
    !splitNonCashOverpay &&
    splitLegs.every((l) => parsePosLegAmountD(l.amount).gt(0) && isSplitLegExternalConfirmed(l, D(0)));
  return {
    splitLegs,
    isSplitPayment,
    splitTotalPaidD,
    splitNonCashPaidD,
    splitHasCash,
    splitNonCashOverpay,
    splitLegsValid,
  };
}

export function buildInitialPrintSplitLegs(params: {
  payInput: string;
  total: number;
  method: PaymentMethod;
  paymentRef?: string;
}): PosPaymentLegDraft[] {
  const currentEntered = Number(params.payInput || 0);
  const hasPartial = currentEntered > 0 && currentEntered < params.total;
  const enteredAmt = hasPartial
    ? String(currentEntered)
    : params.total > 0
      ? String(Math.floor(params.total / 2))
      : "";
  const rem = Math.max(0, params.total - Number(enteredAmt || 0));
  const remAmt = rem > 0 ? String(rem) : "";
  const startedOnCard = params.method === "CARD" && hasPartial;
  return [
    {
      id: crypto.randomUUID(),
      method: "CASH",
      amount: startedOnCard ? remAmt : enteredAmt,
      paymentRef: "",
      externalPayment: null,
    },
    {
      id: crypto.randomUUID(),
      method: "CARD",
      amount: startedOnCard ? enteredAmt : remAmt,
      paymentRef: params.method === "CARD" ? (params.paymentRef ?? "") : "",
      externalPayment: null,
    },
  ];
}

export function appendPrintSplitLeg(
  existing: PosPaymentLegDraft[],
  total: number,
  currentSplitTotalPaid: number,
): PosPaymentLegDraft[] {
  if (existing.length >= 2) return existing;
  const usedMethods = new Set(existing.map((l) => l.method));
  const nextMethod: PaymentMethod = !usedMethods.has("CASH") ? "CASH" : "CARD";
  const rem = Math.max(0, total - currentSplitTotalPaid);
  return [
    ...existing,
    {
      id: crypto.randomUUID(),
      method: nextMethod,
      amount: rem > 0 ? String(rem) : "",
      paymentRef: "",
      externalPayment: null,
    },
  ];
}

export function patchPrintSplitLeg(
  existing: PosPaymentLegDraft[],
  legId: string,
  legPatch: Partial<Pick<PosPaymentLegDraft, "method" | "amount" | "paymentRef">>,
  total: number,
): PosPaymentLegDraft[] {
  const idx = existing.findIndex((l) => l.id === legId);
  if (idx < 0) return existing;
  const next = existing.map((leg) => {
    if (leg.id !== legId) return leg;
    const invalidateExt =
      (legPatch.method !== undefined && legPatch.method !== leg.method) ||
      (legPatch.amount !== undefined && legPatch.amount !== leg.amount) ||
      (legPatch.paymentRef !== undefined && legPatch.paymentRef !== leg.paymentRef);
    return {
      ...leg,
      ...legPatch,
      ...(invalidateExt ? { externalPayment: null } : {}),
    };
  });
  if (
    next.length === 2 &&
    idx === 0 &&
    legPatch.amount !== undefined &&
    total > 0 &&
    next[1].externalPayment?.state !== "CONFIRMED"
  ) {
    const amt0 = Number(legPatch.amount);
    if (Number.isFinite(amt0) && amt0 >= 0 && amt0 <= total && legPatch.amount.trim() !== "") {
      const rem = Math.max(0, total - amt0);
      next[1] = {
        ...next[1],
        amount: rem > 0 ? String(rem) : "",
        externalPayment: null,
      };
    }
  }
  return next;
}

export function buildPrintSplitSubmitPayload(params: {
  cart: CartLine[];
  splitLegs: PosPaymentLegDraft[];
  extraCharges?: CheckoutChargesInput;
  total: number;
  rawTotal?: number;
  invoiceDiscount?: number;
  isReservation: boolean;
  customerName?: string;
  customerPhone?: string;
}) {
  const { cart, splitLegs, extraCharges, total, rawTotal, invoiceDiscount, isReservation, customerName, customerPhone } = params;
  const extraChargeD = checkoutExtraTotal(extraCharges);
  const splitTotalPaidD = splitLegs.reduce((sum, l) => sum.plus(parsePosLegAmountD(l.amount)), D(0));
  const combinedTotalD = D(total).plus(extraChargeD);
  const splitMethods = new Set(splitLegs.map((l) => l.method));
  const effectiveMethod: PaymentMethod | "MIXED" =
    splitMethods.size > 1 ? "MIXED" : ((splitLegs[0]?.method as PaymentMethod | undefined) ?? "CASH");
  const allCashSplit = splitLegs.every((l) => l.method === "CASH");
  const cashTotal = allCashSplit ? roundCashIQD(total).toNumber() : total;
  const cashCombinedD = D(cashTotal).plus(extraChargeD);
  const cashFull = allCashSplit && !isReservation && splitTotalPaidD.gte(cashCombinedD);
  const isCredit = !isReservation && !cashFull && splitTotalPaidD.plus(0.005).lt(combinedTotalD);
  const finalTotal = cashFull ? cashTotal : total;
  const activeLegs = splitLegs.filter((l) => parsePosLegAmountD(l.amount).gt(0));
  const splitPlan = allocateCombinedPaymentLegs({
    goodsDue: finalTotal,
    extraTotal: extraChargeD,
    legs: activeLegs.map((l) => ({
      ...l,
      amount: parsePosLegAmountD(l.amount).toFixed(2),
    })),
  });
  const upfrontGoodsD = D(splitPlan.split.upfrontGoods);
  const upfrontExtraD = D(splitPlan.split.upfrontExtra);
  const goodsPaidNum = upfrontGoodsD.toNumber();
  const isZeroUpfront = goodsPaidNum <= 0 && upfrontExtraD.lte(0);
  const paymentMode: "COD" | "CREDIT" | "PREPAID" = isReservation
    ? "COD"
    : isCredit
      ? "CREDIT"
      : "PREPAID";
  const methodLabel = isZeroUpfront
    ? isReservation
      ? "دفع عند الاستلام (COD)"
      : "آجل"
    : METHOD_LABEL[effectiveMethod];
  const chargeByIndex = new Map(splitPlan.chargePayments.map((cp) => [cp.paymentIndex, D(cp.amount)]));
  const tenderedGoodsLegs = activeLegs.map((l, idx) => {
    const rawD = parsePosLegAmountD(l.amount);
    const chargeD = chargeByIndex.get(idx) ?? D(0);
    const goodsD =
      l.method === "CASH"
        ? D(Math.max(0, rawD.minus(chargeD).toNumber()))
        : D(splitPlan.goodsLegs[idx]?.amount ?? Math.max(0, rawD.minus(chargeD).toNumber()));
    return { leg: l, idx, goodsD, chargeD };
  });
  let cashChangeRemD = D(splitPlan.split.changeAmount);
  const netReceiptAmounts = tenderedGoodsLegs.map((item) => item.goodsD);
  for (let i = tenderedGoodsLegs.length - 1; i >= 0 && cashChangeRemD.gt(0); i--) {
    if (tenderedGoodsLegs[i]!.leg.method === "CASH") {
      const deduct = cashChangeRemD.gt(netReceiptAmounts[i]!) ? netReceiptAmounts[i]! : cashChangeRemD;
      netReceiptAmounts[i] = netReceiptAmounts[i]!.minus(deduct);
      cashChangeRemD = cashChangeRemD.minus(deduct);
    }
  }
  const receiptLegs: Receipt["paymentLegs"] = tenderedGoodsLegs
    .map((item, i) => ({
      method: paymentMethodLabel(item.leg.method),
      amount: netReceiptAmounts[i]!.toNumber(),
      reference: item.leg.paymentRef.trim() || null,
    }))
    .filter((l) => l.amount > 0);
  const pendingSnapshot = {
    customerPhone,
    lines: cart.map((c) => ({
      name: c.svc.productName,
      unit: c.svc.unitName,
      qty: c.qty,
      price: c.price,
      total: c.price * c.qty,
    })),
    customerName,
    method: effectiveMethod,
    methodLabel,
    paymentMode,
    paymentLegs: receiptLegs,
    cashTotal: finalTotal,
    rawTotal: rawTotal ?? total,
    ...(invoiceDiscount && invoiceDiscount > 0 ? { invoiceDiscount } : {}),
    cashRounding: cashFull ? cashTotal - total : 0,
    received: isReservation || isCredit ? goodsPaidNum : finalTotal,
    change: isReservation || isCredit ? 0 : D(splitPlan.split.changeAmount).toNumber(),
    credit: isReservation || isCredit ? Math.max(0, finalTotal - goodsPaidNum) : 0,
    isCredit: Boolean(isCredit || isReservation),
  };
  const splitDeviceId = splitLegs.find((l) => l.method !== "CASH")?.externalPayment?.deviceId;
  const paymentsPayload = tenderedGoodsLegs
    .filter((item) => item.goodsD.gt(0) || item.chargeD.gt(0))
    .map(({ leg: l, goodsD }) => ({
      amount: goodsD.toFixed(2),
      method: l.method,
      ...(l.method !== "CASH" ? { reference: l.paymentRef.trim() } : {}),
      ...(l.method !== "CASH" && l.externalPayment?.attemptId != null
        ? { externalPaymentAttemptId: l.externalPayment.attemptId }
        : {}),
    }));
  return {
    isCredit,
    cashFull,
    upfrontExtraD,
    chargePayments: splitPlan.chargePayments,
    pendingSnapshot,
    splitDeviceId,
    paymentsPayload,
  };
}
