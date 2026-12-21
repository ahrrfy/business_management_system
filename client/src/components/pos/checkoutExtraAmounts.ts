import Decimal from "decimal.js";
import { D } from "@/lib/money";
import {
  allocateCombinedPaymentLegs,
  allocateCombinedUpfrontSplit,
  type CheckoutChargesInput,
  type CheckoutReceiptAllocation,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import type {PosPaymentLegDraft} from "./posShared";

/** Confirmed charge-only tenders are consumed and cannot remain on the next checkout. */
export function clearedChargeOnlyTender(channel:"POS"):{payInput:string;paymentRef:string;externalPayment:null;paymentLegs:PosPaymentLegDraft[]};
export function clearedChargeOnlyTender(channel:"PRINT_POS"):{payInput:string;paymentRef:string;externalPayment:null;splitMode:false;splitLegs:PosPaymentLegDraft[]};
export function clearedChargeOnlyTender(channel:"POS"|"PRINT_POS"):object{
  const common={payInput:"",paymentRef:"",externalPayment:null};
  return channel==="POS"?{...common,paymentLegs:[]}:{...common,splitMode:false as const,splitLegs:[]};
}

/** Resolves goods-only tender share for single-leg submission without synthesizing zero cash legs. */
export function checkoutGoodsTenderAmount(input: {
  extraCharges?: CheckoutChargesInput;
  method: string;
  paidAmount: string;
  codMode: boolean;
  fallbackAmount: string;
  upfrontExtraAmount?: string;
}) {
  const paid = D(input.paidAmount || 0);
  const hasUpfrontExtra =
    input.upfrontExtraAmount != null
      ? D(input.upfrontExtraAmount || 0).gt(0)
      : checkoutExtraTotal(input.extraCharges).gt(0);
  if (input.codMode) {
    return paid.gt(0) ? paid.toFixed(2) : "0.00";
  }
  return hasUpfrontExtra && input.method === "CASH" && paid.gt(0)
    ? paid.toFixed(2)
    : input.fallbackAmount;
}
export function checkoutExtraTotal(input?: CheckoutChargesInput) {
  return [
    ...(input?.serviceCharges ?? []),
    ...(input?.approvedChargeAllocations ?? []),
  ].reduce((sum, row) => sum.plus(/^\d+(\.\d{0,2})?$/.test(row.amount)?D(row.amount):D(0)), D(0));
}

const STRICT_MONEY_RE = /^\d{1,13}(\.\d{1,2})?$/;

export function validateCheckoutExtraCharges(input?: CheckoutChargesInput): string | null {
  for (const row of input?.serviceCharges ?? []) {
    const desc = row.description.trim();
    const amt = row.amount.trim();
    if (!desc) return "أدخل بيان الخدمة الإضافية أو احذف السطر الفارغ";
    if (!STRICT_MONEY_RE.test(amt) || !D(amt).gt(0))
      return `أدخل مبلغاً موجباً صحيحاً للخدمة «${desc}»`;
  }
  for (const row of input?.approvedChargeAllocations ?? []) {
    const amt = row.amount.trim();
    if (!STRICT_MONEY_RE.test(amt) || !D(amt).gt(0))
      return `مبلغ التخصيص CHG-${row.chargeId} غير صالح`;
  }
  return null;
}

export function extractExtraChargeLines(
  input?: CheckoutChargesInput,
): Array<{ description: string; amount: string }> {
  return [
    ...(input?.serviceCharges ?? [])
      .filter((r) => r.description.trim() && STRICT_MONEY_RE.test(r.amount.trim()) && D(r.amount.trim()).gt(0))
      .map((r) => ({ description: r.description.trim(), amount: D(r.amount.trim()).toFixed(2) })),
    ...(input?.approvedChargeAllocations ?? [])
      .filter((r) => STRICT_MONEY_RE.test(r.amount.trim()) && D(r.amount.trim()).gt(0))
      .map((r) => ({ description: `أجر معتمد CHG-${r.chargeId}`, amount: D(r.amount.trim()).toFixed(2) })),
  ];
}

export function buildPrintedExtraCharges(
  input?: CheckoutChargesInput,
  checkoutReceipts?: CheckoutReceiptAllocation[] | null,
): InvoiceExtraChargesSummary | null {
  const totalD = checkoutExtraTotal(input);
  if (!totalD.gt(0)) return null;
  const payments = (checkoutReceipts ?? [])
    .filter((r) => (r.kind === "SERVICE" || r.kind === "CHARGE") && D(r.amount || 0).gt(0))
    .map((r) => ({
      method: r.method,
      amount: D(r.amount).toFixed(2),
      reference: r.reference ?? null,
      paymentIndex: r.paymentIndex,
    }));
  const paidAmountD = Decimal.min(
    totalD,
    payments.reduce((sum, p) => sum.plus(D(p.amount)), D(0)),
  );
  return {
    total: totalD.toFixed(2),
    paidAmount: paidAmountD.toFixed(2),
    unpaidAmount: Decimal.max(0, totalD.minus(paidAmountD)).toFixed(2),
    lines: extractExtraChargeLines(input),
    payments,
  };
}

/**
 * Splits a combined cashier tender input (`payInput` = goods + extra charges)
 * into goods and extra-charge shares using unified `allocateCombinedUpfrontSplit`:
 * - Zero upfront (`paidNow === 0`, or empty `payInput` on COD/deferred): `0.00` goods / `0.00` extra.
 * - Full upfront (`paidNow >= goodsDue + extraTotal`): full shares + cash change on `goodsTenderD`.
 * - Partial upfront (`0 < paidNow < combinedDue`): proportional split with NO hard block when `goodsDue > 0`.
 */
export function splitCombinedCashierPaid(input: {
  payInput: string;
  extraCharges?: CheckoutChargesInput;
  goodsDue: string | number;
  heldDelivery?: Decimal.Value;
  codMode?: boolean;
  deferred?: boolean;
}) {
  const extraD = checkoutExtraTotal(input.extraCharges);
  const goodsDueD = Decimal.max(0, D(input.goodsDue || 0));
  const heldDeliveryD = Decimal.max(0, D(input.heldDelivery != null ? String(input.heldDelivery) : 0));
  const combinedDueD = goodsDueD.plus(extraD);
  const totalDueWithHeldD = combinedDueD.plus(heldDeliveryD);
  const trimmed = input.payInput.trim();
  const hasExplicit = trimmed !== "";
  const parseExplicitD = (raw: string) => {
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return D(0);
    return D(raw);
  };
  const defaultZeroUpfront = Boolean(input.codMode || input.deferred);
  const paidNowD = hasExplicit
    ? parseExplicitD(trimmed)
    : defaultZeroUpfront
      ? D(0)
      : totalDueWithHeldD;
  const underpaidHeldDelivery =
    heldDeliveryD.gt(0) &&
    hasExplicit &&
    paidNowD.gt(0) &&
    paidNowD.lt(heldDeliveryD);
  const paidAfterHeldD = hasExplicit
    ? paidNowD.gte(heldDeliveryD)
      ? paidNowD.minus(heldDeliveryD)
      : D(0)
    : defaultZeroUpfront
      ? D(0)
      : combinedDueD;
  const split = allocateCombinedUpfrontSplit({
    goodsDue: goodsDueD,
    extraTotal: extraD,
    paidNow: paidAfterHeldD,
  });
  const isChargeOnly = goodsDueD.lte(0) && extraD.gt(0);
  const underpaidExtra = isChargeOnly && hasExplicit && paidAfterHeldD.lt(extraD);
  const upfrontGoodsD = D(split.upfrontGoods);
  const changeD = D(split.changeAmount);
  return {
    goodsTenderD: upfrontGoodsD.plus(changeD),
    extraTenderD: D(split.upfrontExtra),
    extraD,
    heldDeliveryD,
    combinedDueD,
    totalDueWithHeldD,
    remainingGoodsD: D(split.remainingGoods),
    remainingExtraD: D(split.remainingExtra),
    remainingTotalD: D(split.remainingTotal),
    appliedTotalD: D(split.appliedTotal),
    changeD,
    splitMode: split.mode,
    hasExplicit,
    underpaidExtra,
    underpaidHeldDelivery,
  };
}

export const UNDERPAID_HELD_DELIVERY_ERROR =
  "المبلغ المدفوع أقل من أمانة أجرة التوصيل المطلوبة الآن";

export const UNDERPAID_EXTRA_CHARGES_ERROR =
  "الأجور الفورية المستقلة تتطلب قبض قيمتها كاملة الآن";
export function checkoutExtraPayload(
  input?: CheckoutChargesInput,
  upfrontExtraAmount?: Decimal.Value | null,
  chargePaymentsOverride?: ReadonlyArray<{ paymentIndex: number; amount: string }>,
) {
  const total = checkoutExtraTotal(input);
  if (!total.gt(0)) return {};
  if (chargePaymentsOverride !== undefined) {
    const normalized = chargePaymentsOverride.filter((cp) => D(cp.amount || 0).gt(0));
    return {
      serviceCharges: input?.serviceCharges ?? [],
      approvedChargeAllocations: input?.approvedChargeAllocations ?? [],
      ...(normalized.length > 0 ? { chargePayments: normalized } : {}),
    };
  }
  const upfrontD =
    upfrontExtraAmount === undefined || upfrontExtraAmount === null
      ? total
      : Decimal.min(total, Decimal.max(0, new Decimal(upfrontExtraAmount)));
  return {
    serviceCharges: input?.serviceCharges ?? [],
    approvedChargeAllocations: input?.approvedChargeAllocations ?? [],
    ...(upfrontD.gt(0)
      ? { chargePayments: [{ paymentIndex: 0, amount: upfrontD.toFixed(2) }] }
      : {}),
  };
}

export type CashierCollectionMode = "UPFRONT" | "COD" | "CREDIT" | "PARTIAL";

export function resolvePosCheckoutSplit<
  TLeg extends {
    method: string;
    amount: string;
    paymentRef?: string;
    externalPayment?: { attemptId?: number | null; deviceId?: string } | null;
  } = { method: string; amount: string },
>(input: {
  payInput: string;
  extraCharges?: CheckoutChargesInput;
  goodsDue: Decimal.Value;
  codMode: boolean;
  isSplitPayment: boolean;
  splitLegs?: ReadonlyArray<TLeg>;
  method: string;
  deliveryFeeHeld?: Decimal.Value;
  paymentRef?: string | null;
  externalPayment?: { state?: string; fingerprint?: string; attemptId?: number | null } | null;
  splitExternalConfirmed?: boolean;
}) {
  const extraD = checkoutExtraTotal(input.extraCharges);
  const goodsDueD = Decimal.max(0, new Decimal(input.goodsDue || 0));
  const feeHeldD = Decimal.max(0, new Decimal(input.deliveryFeeHeld || 0));
  const refNorm = (input.paymentRef ?? "").trim().toUpperCase();
  const newServicesD = checkoutExtraTotal({ serviceCharges: input.extraCharges?.serviceCharges });
  if (input.isSplitPayment) {
    const activeLegs = (input.splitLegs ?? []).filter((l) => D(l.amount || 0).gt(0));
    const splitPlan = allocateCombinedPaymentLegs({
      goodsDue: goodsDueD,
      extraTotal: extraD,
      legs: activeLegs.map((l) => ({
        ...l,
        method: l.method as "CASH" | "CARD" | "TRANSFER" | "WALLET" | "CHECK",
        amount: l.amount || "0",
      })),
    });
    const chargeByIndex = new Map(splitPlan.chargePayments.map((cp) => [cp.paymentIndex, D(cp.amount)]));
    const splitGoodsLegs = activeLegs.map((leg, idx) => {
      const tenderedD = D(leg.amount || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const chargeShareD = chargeByIndex.get(idx) ?? D(0);
      const goodsShareD =
        leg.method === "CASH"
          ? Decimal.max(0, tenderedD.minus(chargeShareD))
          : D(splitPlan.goodsLegs[idx]?.amount ?? Decimal.max(0, tenderedD.minus(chargeShareD)));
      return {
        ...leg,
        amount: goodsShareD.toFixed(2),
        paymentIndex: idx,
      };
    });
    const legsPaidD = activeLegs.reduce(
      (sum, l) => sum.plus(D(l.amount || 0)),
      D(0),
    );
    const upfrontGoodsD = D(splitPlan.split.upfrontGoods);
    const upfrontExtraD = D(splitPlan.split.upfrontExtra);
    const remainingGoodsD = D(splitPlan.split.remainingGoods);
    const remainingExtraD = D(splitPlan.split.remainingExtra);
    const remainingTotalD = D(splitPlan.split.remainingTotal);
    const changeD = D(splitPlan.split.changeAmount);
    const creditLimitExposureD = remainingGoodsD.plus(Decimal.max(0, newServicesD.minus(upfrontExtraD)));
    const externalAmountD = legsPaidD.plus(feeHeldD);
    const externalAmount = externalAmountD.toFixed(2);
    const externalFingerprint = `${input.method}|${externalAmount}|${refNorm}`;
    const collectionMode: CashierCollectionMode = remainingTotalD.gt(0)
      ? upfrontGoodsD.gt(0) || upfrontExtraD.gt(0)
        ? "PARTIAL"
        : input.codMode
          ? "COD"
          : "CREDIT"
      : "UPFRONT";
    return {
      extraD,
      upfrontGoodsD,
      goodsTenderD: upfrontGoodsD.plus(changeD),
      upfrontExtraD,
      remainingGoodsD,
      remainingExtraD,
      remainingTotalD,
      creditLimitExposureD,
      changeD,
      sendsPayment: upfrontGoodsD.gt(0) || upfrontExtraD.gt(0) || changeD.gt(0),
      externalAmountD,
      externalAmount,
      externalFingerprint,
      externalConfirmed: Boolean(input.splitExternalConfirmed),
      collectionMode,
      splitGoodsLegs,
      chargePayments: splitPlan.chargePayments,
    };
  }
  const defaultZeroUpfront = input.codMode;
  const isChargeOnly = goodsDueD.lte(0) && extraD.gt(0);
  const split = splitCombinedCashierPaid({
    payInput: input.payInput,
    extraCharges: input.extraCharges,
    goodsDue: goodsDueD.toFixed(2),
    heldDelivery: isChargeOnly ? D(0) : feeHeldD,
    codMode: defaultZeroUpfront,
  });
  const hasExplicit = split.hasExplicit;
  const isExplicitZero = hasExplicit && split.appliedTotalD.eq(0);
  const upfrontGoodsAppliedD = Decimal.min(goodsDueD, split.goodsTenderD);
  const upfrontExtraD = split.extraTenderD;
  const remainingGoodsD = split.remainingGoodsD;
  const remainingExtraD = split.remainingExtraD;
  const remainingTotalD = split.remainingTotalD;
  const creditLimitExposureD = remainingGoodsD.plus(Decimal.max(0, newServicesD.minus(upfrontExtraD)));
  const sendsPayment =
    upfrontGoodsAppliedD.gt(0) ||
    upfrontExtraD.gt(0) ||
    (!defaultZeroUpfront && !hasExplicit && goodsDueD.gt(0));
  const externalAmountD = sendsPayment
    ? (input.method === "CASH" ? split.goodsTenderD : upfrontGoodsAppliedD)
        .plus(upfrontExtraD)
        .plus(feeHeldD)
    : feeHeldD;
  const externalAmount = externalAmountD.toFixed(2);
  const externalFingerprint = `${input.method}|${externalAmount}|${refNorm}`;
  const externalConfirmed =
    input.method === "CASH" ||
    externalAmountD.lte(0) ||
    (input.externalPayment?.state === "CONFIRMED" &&
      input.externalPayment.fingerprint === externalFingerprint &&
      input.externalPayment.attemptId != null);
  let collectionMode: CashierCollectionMode = "UPFRONT";
  if (defaultZeroUpfront && !hasExplicit) {
    collectionMode = "COD";
  } else if (isExplicitZero) {
    collectionMode = input.codMode ? "COD" : "CREDIT";
  } else if (remainingTotalD.gt(0) && (upfrontGoodsAppliedD.gt(0) || upfrontExtraD.gt(0))) {
    collectionMode = "PARTIAL";
  } else if (remainingTotalD.gt(0)) {
    collectionMode = input.codMode ? "COD" : "CREDIT";
  }
  return {
    extraD,
    upfrontGoodsD: upfrontGoodsAppliedD,
    goodsTenderD: split.goodsTenderD,
    upfrontExtraD,
    remainingGoodsD,
    remainingExtraD,
    remainingTotalD,
    creditLimitExposureD,
    changeD: split.changeD,
    sendsPayment,
    externalAmountD,
    externalAmount,
    externalFingerprint,
    externalConfirmed,
    collectionMode,
    splitGoodsLegs: [] as Array<TLeg & { paymentIndex: number }>,
    chargePayments: undefined as Array<{ paymentIndex: number; amount: string }> | undefined,
  };
}

export function buildPosSingleOrSplitPaymentFields(input: {
  isSplitPayment: boolean;
  splitLegs: ReadonlyArray<{ amount: string; method: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "CHECK"; paymentRef?: string; externalPayment?: { attemptId?: number | null } | null }>;
  chargePayments?: ReadonlyArray<{ paymentIndex: number; amount: string }>;
  sendsGoodsPayment: boolean;
  payAmount: string;
  method: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "CHECK";
  attemptId?: number | null;
}) {
  if (input.isSplitPayment) {
    const payments = input.splitLegs
      .filter((l, idx) => {
        const amtD = D(l.amount || 0);
        const chargeD = D(input.chargePayments?.find((cp) => cp.paymentIndex === idx)?.amount ?? 0);
        return amtD.gt(0) || chargeD.gt(0);
      })
      .map((l) => ({
        amount: D(l.amount || 0).toFixed(2),
        method: l.method,
        ...(l.method !== "CASH" ? { reference: (l.paymentRef ?? "").trim() } : {}),
        ...(l.method !== "CASH" && l.externalPayment?.attemptId != null
          ? { externalPaymentAttemptId: l.externalPayment.attemptId }
          : {}),
      }));
    return payments.length > 0 ? { payments } : {};
  }
  if (!input.sendsGoodsPayment) return {};
  return {
    payment: {
      amount: input.payAmount,
      method: input.method,
      ...(input.method !== "CASH" && input.attemptId != null ? { externalPaymentAttemptId: input.attemptId } : {}),
    },
  };
}

export function resolveReceptionUpfrontExtra(input: {
  extraCharges?: CheckoutChargesInput;
  goodsDue: Decimal.Value;
  heldDelivery?: Decimal.Value;
  payInput: string;
  deferred: boolean;
  isReserve: boolean;
  quickFullPay: boolean;
  hasDirect: boolean;
  hasDelivery?: boolean;
}): Decimal {
  const extraD = checkoutExtraTotal(input.extraCharges);
  if (!extraD.gt(0)) return D(0);
  const trimmed = input.payInput.trim();
  if (trimmed !== "") {
    return splitCombinedCashierPaid({
      payInput: trimmed,
      extraCharges: input.extraCharges,
      goodsDue: new Decimal(input.goodsDue || 0).toFixed(2),
      heldDelivery: input.heldDelivery,
      codMode: Boolean(input.hasDelivery || input.isReserve),
      deferred: input.deferred,
    }).extraTenderD;
  }
  if (input.isReserve || input.deferred || input.hasDelivery) return D(0);
  return input.quickFullPay || input.hasDirect ? extraD : D(0);
}

/** Charge-only split amounts are actual tender, with change restricted to CASH. */
export function buildChargeOnlyTender(input:CheckoutChargesInput|undefined,legs:Array<{method:"CASH"|"CARD"|"TRANSFER"|"WALLET";amount:string;externalPaymentAttemptId?:number|null;externalPaymentDeviceId?:string|null}>){
  const total=checkoutExtraTotal(input);
  if(!total.gt(0)||!legs.length||legs.length>10)throw new Error("حدد أجوراً موجبة ودفعات قبض صحيحة");
  const amounts=legs.map(leg=>{if(!/^\d+(\.\d{1,2})?$/.test(leg.amount)||!D(leg.amount).gt(0))throw new Error("مبلغ كل دفعة قبض يجب أن يكون موجباً");return D(leg.amount);});
  const tendered=amounts.reduce((sum,amount)=>sum.plus(amount),D(0));
  const nonCash=legs.reduce((sum,leg,index)=>leg.method==="CASH"?sum:sum.plus(amounts[index]),D(0));
  if(tendered.lt(total))throw new Error("الأجور الفورية تحتاج قبض قيمتها كاملة؛ أكمل مبلغ القبض أولاً");
  if(nonCash.gt(total))throw new Error("القبض غير النقدي يتجاوز قيمة الأجور؛ الباقي يخرج من النقد فقط");
  let cashLeft=total.minus(nonCash);
  const chargePayments:Array<{paymentIndex:number;amount:string}>=[];
  const payments=legs.map((leg,paymentIndex)=>{
    const raw=amounts[paymentIndex],applied=leg.method==="CASH"?(raw.gt(cashLeft)?cashLeft:raw):raw;
    if(leg.method==="CASH")cashLeft=cashLeft.minus(applied);
    if(applied.gt(0))chargePayments.push({paymentIndex,amount:applied.toFixed(2)});
    return {...leg,amount:raw.minus(applied).toFixed(2)};
  });
  return {payments,chargePayments};
}
