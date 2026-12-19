import { D } from "@/lib/money";

export interface ShiftRecountEvalInput {
  expectedCash: string | null;
  oldCountedCash: string | null;
  countedCashInput: string;
  breakdown: Record<number, number>;
  useCounter: boolean;
  recountReason: string;
  isPending: boolean;
}

export function evaluateShiftRecountState(input: ShiftRecountEvalInput) {
  const expected = D(input.expectedCash ?? "0");
  const oldCounted = D(input.oldCountedCash ?? "0");
  const trimmed = input.countedCashInput.trim();
  const nextCounted = trimmed !== "" ? D(trimmed) : null;
  const nextVariance = nextCounted != null ? nextCounted.minus(expected) : null;
  const delta = nextCounted != null ? nextCounted.minus(oldCounted) : null;
  const hasVariance = nextVariance != null && nextVariance.abs().gt("0.005");

  const breakdownEntries = Object.entries(input.breakdown).filter(
    ([, qty]) => Number(qty) > 0,
  );
  const breakdownTotal = breakdownEntries.reduce(
    (sum, [denom, qty]) => sum.plus(D(Number(denom)).times(qty)),
    D(0),
  );
  const hasMatchingBreakdown =
    breakdownEntries.length > 0 &&
    nextCounted != null &&
    breakdownTotal.eq(nextCounted);
  const requiresBreakdown =
    hasVariance && nextCounted != null && nextCounted.gt(0);
  const needsBreakdown = requiresBreakdown && !hasMatchingBreakdown;

  // وضع الإدخال محكوم حصراً بـ useCounter ولا ينقلب تلقائياً مع تغير hasVariance أثناء الكتابة أو العدّ
  const activeInputMode: "counter" | "direct" = input.useCounter
    ? "counter"
    : "direct";

  const serializedBreakdown = hasMatchingBreakdown
    ? Object.fromEntries(breakdownEntries.map(([k, v]) => [String(k), v]))
    : undefined;

  const canSubmit =
    nextCounted != null &&
    nextCounted.gte(0) &&
    delta != null &&
    !delta.isZero() &&
    input.recountReason.trim().length >= 5 &&
    !needsBreakdown &&
    !input.isPending;

  return {
    expected,
    oldCounted,
    nextCounted,
    nextVariance,
    delta,
    hasVariance,
    hasMatchingBreakdown,
    requiresBreakdown,
    needsBreakdown,
    activeInputMode,
    serializedBreakdown,
    canSubmit,
  };
}
