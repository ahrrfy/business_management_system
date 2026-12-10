import Decimal from "decimal.js";

/** Extra allocations are outside goods-only payment amounts, like held delivery. */
export interface CheckoutServiceCharge {
  description: string;
  amount: string;
}
export interface CheckoutApprovedChargeAllocation {
  chargeId: number;
  expectedVersion: number;
  amount: string;
}
export interface CheckoutChargePayment {
  paymentIndex: number;
  amount: string;
}
export interface CheckoutChargesInput {
  serviceCharges?: CheckoutServiceCharge[];
  approvedChargeAllocations?: CheckoutApprovedChargeAllocation[];
  chargePayments?: CheckoutChargePayment[];
}
export interface CheckoutChargeAllocation {
  chargeId: number;
  paymentId: number;
  receiptId: number;
  paymentIndex: number;
  amount: string;
}
export interface CheckoutReceiptAllocation {
  receiptId: number;
  paymentIndex: number;
  method: string;
  amount: string;
  reference: string | null;
  kind: "GOODS" | "DEPOSIT" | "SERVICE" | "CHARGE" | "HELD_DELIVERY";
}
export interface CheckoutChargesResult {
  chargeAllocations: CheckoutChargeAllocation[];
  checkoutReceipts: CheckoutReceiptAllocation[];
  checkoutPaymentSummary: {
    tenderedAmount: string;
    appliedAmount: string;
    changeAmount: string;
  };
}

export type MoneyInput = Decimal.Value | null | undefined;

export interface CombinedUpfrontSplitInput {
  goodsDue: MoneyInput;
  extraTotal: MoneyInput;
  paidNow: MoneyInput;
}

export interface CombinedUpfrontSplitResult {
  goodsDue: string;
  extraTotal: string;
  combinedTotal: string;
  paidNow: string;
  appliedTotal: string;
  changeAmount: string;
  upfrontGoods: string;
  upfrontExtra: string;
  remainingGoods: string;
  remainingExtra: string;
  remainingTotal: string;
  mode: "ZERO_UPFRONT" | "PARTIAL_UPFRONT" | "FULL_UPFRONT";
}

export interface CombinedPaymentLegInput {
  method: string;
  amount: MoneyInput;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface CombinedPaymentLegAllocation<
  T extends CombinedPaymentLegInput = CombinedPaymentLegInput,
> {
  paymentIndex: number;
  leg: T;
  totalAmount: string;
  goodsAmount: string;
  chargeAmount: string;
}

export interface CombinedMultiLegAllocationResult<
  T extends CombinedPaymentLegInput = CombinedPaymentLegInput,
> {
  split: CombinedUpfrontSplitResult;
  allocations: Array<CombinedPaymentLegAllocation<T>>;
  goodsLegs: Array<Omit<T, "amount"> & { amount: string; paymentIndex: number }>;
  chargePayments: CheckoutChargePayment[];
}

export interface InvoiceExtraChargePaymentLeg {
  method: string;
  amount: string | number;
  reference?: string | null;
  paymentIndex?: number | null;
}

export interface InvoiceExtraChargesSummary {
  total: string | number;
  refundedTotal?: string | number | null;
  paidAmount?: string | number | null;
  unpaidAmount?: string | number | null;
  lines: Array<{ description: string; amount: string | number }>;
  payments?: InvoiceExtraChargePaymentLeg[] | null;
}

export interface PrintedPaymentLeg {
  method: string;
  amount: string;
  reference: string | null;
}

export interface ResolvePrintedExtraChargesTotalsInput {
  goodsTotal: string | number;
  goodsCurrentTotal?: string | number | null;
  goodsPaid?: string | number | null;
  goodsRemaining?: string | number | null;
  courierGoodsDue?: string | number | null;
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  isDead?: boolean;
  paymentMethod?: string | null;
  paymentLegs?: Array<{
    method: string;
    amount: string | number;
    reference?: string | null;
    paymentIndex?: number | null;
  }> | null;
  extraCharges?: InvoiceExtraChargesSummary | null;
  formatMethod?: (rawMethod: string) => string;
}

export interface ResolvedPrintedExtraChargesTotals {
  hasExtraCharges: boolean;
  extraTotal: string;
  extraRefunded: string;
  extraPaid: string;
  extraUnpaid: string;
  combinedTotal: string;
  combinedCurrentTotal: string;
  combinedPaid: string | null;
  combinedRemaining: string;
  combinedCourierDue: string;
  combinedPaymentMethod: string | null;
  combinedPaymentLegs: PrintedPaymentLeg[] | null;
}

function toMoneyDec(raw: MoneyInput): Decimal {
  if (raw == null) return new Decimal(0);
  if (raw instanceof Decimal) {
    return raw.isFinite() ? raw : new Decimal(0);
  }
  const text = String(raw).trim();
  if (!text) return new Decimal(0);
  try {
    const parsed = new Decimal(text);
    return parsed.isFinite() ? parsed : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function fmtDec2(value: Decimal): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function round2Dec(raw: MoneyInput): Decimal {
  return Decimal.max(0, toMoneyDec(raw)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Deterministic Hamilton largest-remainder proportional allocator to `0.01` IQD.
 * Guarantees:
 * - `Σ result[i] === target` (unless all weights are zero, in which case all `"0.00"`).
 * - Whenever `0 <= target <= Σ weights`, `0 <= result[i] <= weights[i]` for every `i`.
 * - Tie-break order for remainder cents: larger fractional remainder -> larger weight -> earlier index.
 */
export function allocateProportionally(
  totalToAllocate: MoneyInput,
  weights: ReadonlyArray<MoneyInput>,
): string[] {
  if (weights.length === 0) return [];
  const targetD = round2Dec(totalToAllocate);
  const weightDs = weights.map((w) => round2Dec(w));
  const sumWeightsD = weightDs.reduce((sum, w) => sum.plus(w), new Decimal(0));

  if (targetD.isZero() || sumWeightsD.isZero()) {
    return weightDs.map(() => "0.00");
  }
  if (targetD.eq(sumWeightsD)) {
    return weightDs.map((w) => w.toFixed(2));
  }

  const rows = weightDs.map((weight, index) => {
    if (weight.isZero()) {
      return {
        index,
        weight,
        floored: new Decimal(0),
        fraction: new Decimal(0),
      };
    }
    const exact = targetD.mul(weight).div(sumWeightsD);
    const floored = exact.toDecimalPlaces(2, Decimal.ROUND_DOWN);
    return {
      index,
      weight,
      floored,
      fraction: exact.minus(floored),
    };
  });

  const flooredSum = rows.reduce((sum, r) => sum.plus(r.floored), new Decimal(0));
  let remainderCents = targetD
    .minus(flooredSum)
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();

  const ranked = rows
    .filter((r) => r.weight.gt(0))
    .sort((a, b) => {
      const fracCmp = b.fraction.comparedTo(a.fraction);
      if (fracCmp !== 0) return fracCmp;
      const weightCmp = b.weight.comparedTo(a.weight);
      if (weightCmp !== 0) return weightCmp;
      return a.index - b.index;
    });

  const allocations = rows.map((r) => r.floored);
  let cursor = 0;
  while (remainderCents > 0 && ranked.length > 0) {
    const targetRow = ranked[cursor % ranked.length]!;
    allocations[targetRow.index] = allocations[targetRow.index]!.plus("0.01");
    remainderCents -= 1;
    cursor += 1;
  }

  return allocations.map((a) => fmtDec2(a));
}

/**
 * Pure unified upfront split across goods and extra charges:
 * - Zero upfront (`paidNow <= 0`): `0.00` goods / `0.00` extra; full amounts remain collectible.
 * - Full upfront (`paidNow >= goodsDue + extraTotal`): `goodsDue` / `extraTotal` with `changeAmount`.
 * - Partial upfront (`0 < paidNow < combinedTotal`): deterministic proportional split to `0.01` IQD
 *   so `upfrontGoods + upfrontExtra === paidNow` and neither component is silently over-collected.
 */
export function allocateCombinedUpfrontSplit(
  input: CombinedUpfrontSplitInput,
): CombinedUpfrontSplitResult {
  const goodsDueD = round2Dec(input.goodsDue);
  const extraTotalD = round2Dec(input.extraTotal);
  const combinedTotalD = goodsDueD.plus(extraTotalD);
  const paidNowD = round2Dec(input.paidNow);

  if (paidNowD.isZero() || combinedTotalD.isZero()) {
    return {
      goodsDue: fmtDec2(goodsDueD),
      extraTotal: fmtDec2(extraTotalD),
      combinedTotal: fmtDec2(combinedTotalD),
      paidNow: fmtDec2(paidNowD),
      appliedTotal: "0.00",
      changeAmount: fmtDec2(paidNowD),
      upfrontGoods: "0.00",
      upfrontExtra: "0.00",
      remainingGoods: fmtDec2(goodsDueD),
      remainingExtra: fmtDec2(extraTotalD),
      remainingTotal: fmtDec2(combinedTotalD),
      mode: "ZERO_UPFRONT",
    };
  }

  if (paidNowD.gte(combinedTotalD)) {
    return {
      goodsDue: fmtDec2(goodsDueD),
      extraTotal: fmtDec2(extraTotalD),
      combinedTotal: fmtDec2(combinedTotalD),
      paidNow: fmtDec2(paidNowD),
      appliedTotal: fmtDec2(combinedTotalD),
      changeAmount: fmtDec2(paidNowD.minus(combinedTotalD)),
      upfrontGoods: fmtDec2(goodsDueD),
      upfrontExtra: fmtDec2(extraTotalD),
      remainingGoods: "0.00",
      remainingExtra: "0.00",
      remainingTotal: "0.00",
      mode: "FULL_UPFRONT",
    };
  }

  let upfrontGoodsD: Decimal;
  let upfrontExtraD: Decimal;
  if (extraTotalD.isZero()) {
    upfrontGoodsD = paidNowD;
    upfrontExtraD = new Decimal(0);
  } else if (goodsDueD.isZero()) {
    upfrontGoodsD = new Decimal(0);
    upfrontExtraD = paidNowD;
  } else {
    const [goodsShare, extraShare] = allocateProportionally(paidNowD, [
      goodsDueD,
      extraTotalD,
    ]);
    upfrontGoodsD = toMoneyDec(goodsShare);
    upfrontExtraD = toMoneyDec(extraShare);
  }

  const remainingGoodsD = Decimal.max(0, goodsDueD.minus(upfrontGoodsD));
  const remainingExtraD = Decimal.max(0, extraTotalD.minus(upfrontExtraD));
  const remainingTotalD = Decimal.max(0, combinedTotalD.minus(paidNowD));

  return {
    goodsDue: fmtDec2(goodsDueD),
    extraTotal: fmtDec2(extraTotalD),
    combinedTotal: fmtDec2(combinedTotalD),
    paidNow: fmtDec2(paidNowD),
    appliedTotal: fmtDec2(paidNowD),
    changeAmount: "0.00",
    upfrontGoods: fmtDec2(upfrontGoodsD),
    upfrontExtra: fmtDec2(upfrontExtraD),
    remainingGoods: fmtDec2(remainingGoodsD),
    remainingExtra: fmtDec2(remainingExtraD),
    remainingTotal: fmtDec2(remainingTotalD),
    mode: "PARTIAL_UPFRONT",
  };
}

/**
 * Allocates `upfrontExtra` across real non-zero payment legs using post-change applied amounts so:
 * - Zero upfront emits empty `goodsLegs` and `chargePayments` (never synthetic `0.00` CASH legs).
 * - In `allocations[i]`, `goodsAmount` is the net applied goods (`Σ goodsAmount === split.upfrontGoods`),
 *   `chargeAmount` is the charge portion (`Σ chargeAmount === split.upfrontExtra`), and
 *   `totalAmount` is the post-change applied amount (`goodsAmount + chargeAmount === totalAmount`).
 * - In `goodsLegs[i]`, `CASH` legs preserve any deducted cash change (`goodsAmount + cashChangeDeducted`)
 *   so `Σ goodsLegs === split.upfrontGoods + cashChange` and `goodsLegs[i] + chargePayments[i] === leg[i].amount`
 *   for `createSaleInTxInner` / `composeCheckoutChargesInTx` without producing `0.00` tendered CASH legs.
 */
export function allocateCombinedPaymentLegs<T extends CombinedPaymentLegInput>(input: {
  goodsDue: MoneyInput;
  extraTotal: MoneyInput;
  legs: ReadonlyArray<T>;
}): CombinedMultiLegAllocationResult<T> {
  const activeLegs = input.legs
    .map((leg) => ({ leg, amountD: round2Dec(leg.amount) }))
    .filter((item) => item.amountD.gt(0));

  const tenderedD = activeLegs.reduce(
    (sum, item) => sum.plus(item.amountD),
    new Decimal(0),
  );
  const split = allocateCombinedUpfrontSplit({
    goodsDue: input.goodsDue,
    extraTotal: input.extraTotal,
    paidNow: tenderedD,
  });

  if (split.mode === "ZERO_UPFRONT" || activeLegs.length === 0) {
    return {
      split,
      allocations: [],
      goodsLegs: [],
      chargePayments: [],
    };
  }

  const appliedLegAmounts = activeLegs.map((item) => item.amountD);
  const cashChangeDeductedD = activeLegs.map(() => new Decimal(0));
  let remainingChangeD = toMoneyDec(split.changeAmount);
  if (remainingChangeD.gt(0)) {
    for (let i = activeLegs.length - 1; i >= 0 && remainingChangeD.gt(0); i--) {
      if (activeLegs[i]!.leg.method === "CASH") {
        const deduct = Decimal.min(appliedLegAmounts[i]!, remainingChangeD);
        appliedLegAmounts[i] = appliedLegAmounts[i]!.minus(deduct);
        cashChangeDeductedD[i] = cashChangeDeductedD[i]!.plus(deduct);
        remainingChangeD = remainingChangeD.minus(deduct);
      }
    }
    for (let i = activeLegs.length - 1; i >= 0 && remainingChangeD.gt(0); i--) {
      const deduct = Decimal.min(appliedLegAmounts[i]!, remainingChangeD);
      appliedLegAmounts[i] = appliedLegAmounts[i]!.minus(deduct);
      remainingChangeD = remainingChangeD.minus(deduct);
    }
  }

  const upfrontExtraD = toMoneyDec(split.upfrontExtra);
  const chargeShares = upfrontExtraD.gt(0)
    ? allocateProportionally(upfrontExtraD, appliedLegAmounts)
    : activeLegs.map(() => "0.00");

  const allocations: Array<CombinedPaymentLegAllocation<T>> = [];
  const goodsLegs: Array<Omit<T, "amount"> & { amount: string; paymentIndex: number }> = [];
  const chargePayments: CheckoutChargePayment[] = [];

  for (let i = 0; i < activeLegs.length; i++) {
    const { leg } = activeLegs[i]!;
    const appliedD = appliedLegAmounts[i]!;
    const chargeD = toMoneyDec(chargeShares[i]!);
    const goodsD = Decimal.max(0, appliedD.minus(chargeD));
    const totalAmount = fmtDec2(appliedD);
    const goodsAmount = fmtDec2(goodsD);
    const goodsTenderAmount = fmtDec2(goodsD.plus(cashChangeDeductedD[i]!));
    const chargeAmount = fmtDec2(chargeD);

    allocations.push({
      paymentIndex: i,
      leg,
      totalAmount,
      goodsAmount,
      chargeAmount,
    });
    goodsLegs.push({
      ...leg,
      amount: goodsTenderAmount,
      paymentIndex: i,
    });
    if (chargeD.gt(0)) {
      chargePayments.push({
        paymentIndex: i,
        amount: chargeAmount,
      });
    }
  }

  return {
    split,
    allocations,
    goodsLegs,
    chargePayments,
  };
}

/**
 * Pure Decimal resolver for printed/displayed invoice totals when checkout extra charges exist.
 * Determines `extraPaid` in strict priority:
 * 1) Explicit `extraCharges.paidAmount != null`
 * 2) Explicit `extraCharges.payments !== undefined` (`payments: []` resolves to `0.00`)
 * 3) Legacy fallback (`rawExtraTotal`) ONLY when both `paidAmount` and `payments` are `undefined`.
 */
export function resolvePrintedExtraChargesTotals(
  input: ResolvePrintedExtraChargesTotalsInput,
): ResolvedPrintedExtraChargesTotals {
  const goodsTotalD = Decimal.max(0, toMoneyDec(input.goodsTotal));
  const isDead = Boolean(input.isDead);
  const goodsCurrentD =
    input.goodsCurrentTotal != null
      ? Decimal.max(0, toMoneyDec(input.goodsCurrentTotal))
      : isDead
        ? new Decimal(0)
        : goodsTotalD;
  const goodsPaidD = Decimal.max(0, toMoneyDec(input.goodsPaid));
  const goodsRemainingD = isDead
    ? new Decimal(0)
    : input.goodsRemaining != null
      ? Decimal.max(0, toMoneyDec(input.goodsRemaining))
      : Decimal.max(0, goodsCurrentD.minus(goodsPaidD));
  const isPureCredit =
    input.paymentMode === "CREDIT" && input.collectCreditOnDelivery !== true;
  const courierGoodsDueD =
    isDead || isPureCredit
      ? new Decimal(0)
      : input.courierGoodsDue != null
        ? Decimal.max(0, toMoneyDec(input.courierGoodsDue))
        : goodsRemainingD;

  const rawExtraTotalD = Decimal.max(0, toMoneyDec(input.extraCharges?.total));
  const hasExtraCharges = rawExtraTotalD.gt(0);

  if (!hasExtraCharges) {
    const passthroughLegs = input.paymentLegs
      ? input.paymentLegs
          .filter((l) => toMoneyDec(l.amount).gt(0))
          .map((l) => ({
            method: l.method,
            amount: fmtDec2(toMoneyDec(l.amount)),
            reference: l.reference ?? null,
          }))
      : null;
    return {
      hasExtraCharges: false,
      extraTotal: "0.00",
      extraRefunded: "0.00",
      extraPaid: "0.00",
      extraUnpaid: "0.00",
      combinedTotal: fmtDec2(goodsTotalD),
      combinedCurrentTotal: isDead ? "0.00" : fmtDec2(goodsCurrentD),
      combinedPaid: input.goodsPaid == null ? null : fmtDec2(goodsPaidD),
      combinedRemaining: fmtDec2(goodsRemainingD),
      combinedCourierDue: fmtDec2(courierGoodsDueD),
      combinedPaymentMethod: input.paymentMethod ?? null,
      combinedPaymentLegs:
        passthroughLegs && passthroughLegs.length > 1 ? passthroughLegs : null,
    };
  }

  const extraRefundedD = Decimal.min(
    rawExtraTotalD,
    Decimal.max(0, toMoneyDec(input.extraCharges?.refundedTotal)),
  );
  const extraCurrentD = Decimal.max(0, rawExtraTotalD.minus(extraRefundedD));
  const fmtM = (m: string) => (input.formatMethod ? input.formatMethod(m) : m);
  const extraPays = (input.extraCharges?.payments ?? [])
    .filter((p) => toMoneyDec(p.amount).gt(0))
    .map((p) => ({
      method: fmtM(p.method),
      amountD: toMoneyDec(p.amount),
      reference: p.reference ?? null,
      paymentIndex: p.paymentIndex ?? null,
    }));

  let extraPaidD: Decimal;
  if (input.extraCharges?.paidAmount != null) {
    extraPaidD = Decimal.min(
      rawExtraTotalD,
      Decimal.max(0, toMoneyDec(input.extraCharges.paidAmount)),
    );
  } else if (input.extraCharges?.payments !== undefined) {
    const paidFromLegs = extraPays.reduce(
      (sum, leg) => sum.plus(leg.amountD),
      new Decimal(0),
    );
    extraPaidD = Decimal.min(rawExtraTotalD, paidFromLegs);
  } else {
    extraPaidD = rawExtraTotalD;
  }

  const extraUnpaidD = isDead
    ? new Decimal(0)
    : Decimal.max(0, extraCurrentD.minus(extraPaidD));

  const combinedTotal = fmtDec2(goodsTotalD.plus(rawExtraTotalD));
  const combinedCurrentTotal = isDead
    ? "0.00"
    : fmtDec2(goodsCurrentD.plus(extraCurrentD));
  const combinedPaid = fmtDec2(goodsPaidD.plus(extraPaidD));
  const combinedRemainingD = isDead
    ? new Decimal(0)
    : Decimal.max(0, goodsRemainingD.plus(extraUnpaidD));
  const combinedCourierDueD =
    isDead || isPureCredit
      ? new Decimal(0)
      : Decimal.max(0, courierGoodsDueD.plus(extraUnpaidD));

  const workingLegs: Array<{
    method: string;
    amountD: Decimal;
    reference: string | null;
    paymentIndex: number | null;
  }> = (input.paymentLegs ?? [])
    .filter((l) => toMoneyDec(l.amount).gt(0))
    .map((l) => ({
      method: l.method,
      amountD: toMoneyDec(l.amount),
      reference: l.reference ?? null,
      paymentIndex: l.paymentIndex ?? null,
    }));

  const cleanInputMethod =
    input.paymentMethod &&
    input.paymentMethod.trim() !== "" &&
    input.paymentMethod.trim() !== "—" &&
    input.paymentMethod !== "موضح في تفصيل الدفعات"
      ? input.paymentMethod
      : null;

  const insertLegOrdered = (newLeg: {
    method: string;
    amountD: Decimal;
    reference: string | null;
    paymentIndex: number | null;
  }) => {
    if (newLeg.paymentIndex != null) {
      const insertAt = workingLegs.findIndex(
        (l) => l.paymentIndex != null && l.paymentIndex > newLeg.paymentIndex!,
      );
      if (insertAt >= 0) {
        workingLegs.splice(insertAt, 0, newLeg);
        return;
      }
    }
    workingLegs.push(newLeg);
  };

  if (workingLegs.length > 0) {
    const hasExplicitLegIndices = workingLegs.some((l) => l.paymentIndex != null);
    if (extraPays.length > 0 && extraPaidD.gt(0)) {
      for (const ep of extraPays) {
        const epRef = ep.reference?.trim() ? ep.reference : null;
        if (epRef) {
          const exactRefMatch = workingLegs.find(
            (l) => l.method === ep.method && l.reference === epRef,
          );
          if (exactRefMatch) {
            exactRefMatch.amountD = exactRefMatch.amountD.plus(ep.amountD);
            continue;
          }
        }
        if (hasExplicitLegIndices) {
          const explicitIdxMatch =
            ep.paymentIndex != null
              ? workingLegs.find(
                  (l) =>
                    l.paymentIndex === ep.paymentIndex &&
                    l.method === ep.method &&
                    (!epRef || !l.reference || l.reference === epRef),
                )
              : undefined;
          if (explicitIdxMatch) {
            explicitIdxMatch.amountD = explicitIdxMatch.amountD.plus(ep.amountD);
            if (!explicitIdxMatch.reference && epRef) {
              explicitIdxMatch.reference = epRef;
            }
          } else {
            insertLegOrdered({
              method: ep.method,
              amountD: ep.amountD,
              reference: epRef,
              paymentIndex: ep.paymentIndex,
            });
          }
          continue;
        }
        const idx = ep.paymentIndex;
        if (
          idx != null &&
          idx >= 0 &&
          idx < workingLegs.length &&
          workingLegs[idx]!.method === ep.method &&
          (!epRef ||
            !workingLegs[idx]!.reference ||
            workingLegs[idx]!.reference === epRef)
        ) {
          workingLegs[idx]!.amountD = workingLegs[idx]!.amountD.plus(ep.amountD);
          if (!workingLegs[idx]!.reference && epRef) {
            workingLegs[idx]!.reference = epRef;
          }
          continue;
        }
        const unrefMatch = workingLegs.find(
          (l) => l.method === ep.method && l.reference == null,
        );
        if (unrefMatch) {
          unrefMatch.amountD = unrefMatch.amountD.plus(ep.amountD);
          if (!unrefMatch.reference && epRef) unrefMatch.reference = epRef;
        } else {
          workingLegs.push({
            method: ep.method,
            amountD: ep.amountD,
            reference: epRef,
            paymentIndex: ep.paymentIndex,
          });
        }
      }
    } else if (extraPaidD.gt(0)) {
      workingLegs[0]!.amountD = workingLegs[0]!.amountD.plus(extraPaidD);
    }
  } else if (extraPays.length > 0 && extraPaidD.gt(0)) {
    if (goodsPaidD.gt(0) && cleanInputMethod) {
      workingLegs.push({
        method: fmtM(cleanInputMethod),
        amountD: goodsPaidD,
        reference: null,
        paymentIndex: null,
      });
    }
    for (const ep of extraPays) {
      const epRef = ep.reference?.trim() ? ep.reference : null;
      const match = workingLegs.find(
        (l) =>
          l.method === ep.method &&
          (l.reference == null || epRef == null || l.reference === epRef),
      );
      if (match) {
        match.amountD = match.amountD.plus(ep.amountD);
        if (!match.reference && epRef) match.reference = epRef;
      } else {
        workingLegs.push({
          method: ep.method,
          amountD: ep.amountD,
          reference: epRef,
          paymentIndex: ep.paymentIndex,
        });
      }
    }
  }

  let combinedPaymentLegs: PrintedPaymentLeg[] | null = null;
  let combinedPaymentMethod: string | null = input.paymentMethod ?? null;

  if (workingLegs.length > 1) {
    combinedPaymentLegs = workingLegs.map((l) => ({
      method: l.method,
      amount: fmtDec2(l.amountD),
      reference: l.reference,
    }));
    const distinctMethods = new Set(workingLegs.map((l) => l.method)).size;
    if (!cleanInputMethod) {
      combinedPaymentMethod =
        distinctMethods > 1 ? "مختلطة" : workingLegs[0]!.method;
    } else if (distinctMethods > 1 && cleanInputMethod !== "مختلطة") {
      combinedPaymentMethod = "مختلطة";
    } else {
      combinedPaymentMethod = cleanInputMethod;
    }
  } else if (workingLegs.length === 1) {
    const soleMethod = workingLegs[0]!.method;
    const formattedInputMethod = cleanInputMethod ? fmtM(cleanInputMethod) : null;
    if (extraPaidD.isZero()) {
      combinedPaymentMethod = cleanInputMethod ?? soleMethod;
    } else if (goodsPaidD.isZero() && goodsTotalD.gt(0) && !isDead) {
      if (!cleanInputMethod) {
        const deferredLabel =
          input.paymentMode === "COD" || input.collectCreditOnDelivery === true
            ? "دفع عند الاستلام (COD)"
            : "آجل";
        combinedPaymentMethod = `${soleMethod} · ${deferredLabel}`;
      } else if (
        cleanInputMethod !== soleMethod &&
        formattedInputMethod !== soleMethod
      ) {
        combinedPaymentMethod = `${soleMethod} · ${cleanInputMethod}`;
      } else {
        combinedPaymentMethod = soleMethod;
      }
    } else if (
      !cleanInputMethod ||
      formattedInputMethod === soleMethod
    ) {
      combinedPaymentMethod = soleMethod;
    } else if (
      combinedRemainingD.gt(0) &&
      !isDead &&
      cleanInputMethod !== soleMethod
    ) {
      combinedPaymentMethod = `${soleMethod} · ${cleanInputMethod}`;
    } else {
      combinedPaymentMethod = cleanInputMethod;
    }
  }

  return {
    hasExtraCharges: true,
    extraTotal: fmtDec2(rawExtraTotalD),
    extraRefunded: fmtDec2(extraRefundedD),
    extraPaid: fmtDec2(extraPaidD),
    extraUnpaid: fmtDec2(extraUnpaidD),
    combinedTotal,
    combinedCurrentTotal,
    combinedPaid,
    combinedRemaining: fmtDec2(combinedRemainingD),
    combinedCourierDue: fmtDec2(combinedCourierDueD),
    combinedPaymentMethod,
    combinedPaymentLegs,
  };
}
