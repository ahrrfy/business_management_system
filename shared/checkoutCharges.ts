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

export interface InvoiceExtraChargePaymentLeg {
  method: string;
  amount: string | number;
  reference?: string | null;
  paymentIndex?: number | null;
}

export interface InvoiceExtraChargesSummary {
  total: string | number;
  refundedTotal?: string | number | null;
  lines: Array<{ description: string; amount: string | number }>;
  payments?: InvoiceExtraChargePaymentLeg[] | null;
}

export interface PrintedPaymentLeg {
  method: string;
  amount: string;
  reference: string | null;
}

function toMoneyDec(raw: string | number | null | undefined): Decimal {
  if (raw == null) return new Decimal(0);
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

/**
 * Pure Decimal resolver for printed/displayed invoice totals when checkout extra charges exist.
 * Keeps underlying `invoices.total`, `remainingAmount`, and courier COD goods math untouched,
 * while producing the combined Grand Total, combined Current Total, combined Paid amount,
 * and merged Payment Legs for receipts, A4 invoices, reprints, and official PDFs.
 */
export function resolvePrintedExtraChargesTotals(input: {
  goodsTotal: string | number;
  goodsCurrentTotal?: string | number | null;
  goodsPaid?: string | number | null;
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
}) {
  const goodsTotalD = toMoneyDec(input.goodsTotal);
  const isDead = Boolean(input.isDead);
  const goodsCurrentD =
    input.goodsCurrentTotal != null
      ? toMoneyDec(input.goodsCurrentTotal)
      : isDead
        ? new Decimal(0)
        : goodsTotalD;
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
      combinedTotal: fmtDec2(goodsTotalD),
      combinedCurrentTotal: isDead ? "0.00" : fmtDec2(goodsCurrentD),
      combinedPaid:
        input.goodsPaid == null ? null : fmtDec2(Decimal.max(0, toMoneyDec(input.goodsPaid))),
      combinedPaymentMethod: input.paymentMethod ?? null,
      combinedPaymentLegs:
        passthroughLegs && passthroughLegs.length > 1 ? passthroughLegs : null,
    };
  }

  const extraRefundedD = Decimal.min(
    rawExtraTotalD,
    Decimal.max(0, toMoneyDec(input.extraCharges?.refundedTotal)),
  );
  const extraNetActiveD = rawExtraTotalD.minus(extraRefundedD);
  const goodsPaidD = Decimal.max(0, toMoneyDec(input.goodsPaid));
  const combinedTotal = fmtDec2(goodsTotalD.plus(rawExtraTotalD));
  const combinedCurrentTotal = isDead
    ? "0.00"
    : fmtDec2(goodsCurrentD.plus(extraNetActiveD));
  const combinedPaid = fmtDec2(goodsPaidD.plus(rawExtraTotalD));

  const fmtM = (m: string) => (input.formatMethod ? input.formatMethod(m) : m);
  const extraPays = (input.extraCharges?.payments ?? [])
    .filter((p) => toMoneyDec(p.amount).gt(0))
    .map((p) => ({
      method: fmtM(p.method),
      amountD: toMoneyDec(p.amount),
      reference: p.reference ?? null,
      paymentIndex: p.paymentIndex ?? null,
    }));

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
    if (extraPays.length > 0) {
      for (const ep of extraPays) {
        const epRef = ep.reference?.trim() ? ep.reference : null;
        // 1) Exact non-empty reference match always wins over array position
        if (epRef) {
          const exactRefMatch = workingLegs.find(
            (l) => l.method === ep.method && l.reference === epRef,
          );
          if (exactRefMatch) {
            exactRefMatch.amountD = exactRefMatch.amountD.plus(ep.amountD);
            continue;
          }
        }
        // 2) When workingLegs preserve original paymentIndex (e.g. filtered Reception allocations),
        //    match strictly by original paymentIndex rather than shifted array position.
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
        // 3) Unindexed legs (POS / PrintPOS / sales.get): only use positional merge if references do not conflict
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
    } else {
      workingLegs[0]!.amountD = workingLegs[0]!.amountD.plus(rawExtraTotalD);
    }
  } else if (extraPays.length > 0) {
    if (goodsPaidD.gt(0) && cleanInputMethod) {
      workingLegs.push({
        method: cleanInputMethod,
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
      combinedPaymentMethod = distinctMethods > 1 ? "مختلطة" : workingLegs[0]!.method;
    } else if (
      distinctMethods > 1 &&
      cleanInputMethod !== "مختلطة"
    ) {
      combinedPaymentMethod = "مختلطة";
    } else {
      combinedPaymentMethod = cleanInputMethod;
    }
  } else if (workingLegs.length === 1) {
    const soleMethod = workingLegs[0]!.method;
    if (goodsPaidD.isZero() && goodsTotalD.gt(0) && !isDead) {
      if (!cleanInputMethod) {
        combinedPaymentMethod = `${soleMethod} (للأجور) · آجل`;
      } else if (cleanInputMethod !== soleMethod) {
        combinedPaymentMethod = `${soleMethod} (للأجور) · ${cleanInputMethod}`;
      } else {
        combinedPaymentMethod = soleMethod;
      }
    } else if (!cleanInputMethod) {
      combinedPaymentMethod = soleMethod;
    } else {
      combinedPaymentMethod = cleanInputMethod;
    }
  }

  return {
    hasExtraCharges: true,
    extraTotal: fmtDec2(rawExtraTotalD),
    extraRefunded: fmtDec2(extraRefundedD),
    combinedTotal,
    combinedCurrentTotal,
    combinedPaid,
    combinedPaymentMethod,
    combinedPaymentLegs,
  };
}
