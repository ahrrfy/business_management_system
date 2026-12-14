import { D, round2 } from "@/lib/money";
import { isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";

export type TenderMethod = "CASH" | "CARD" | "TRANSFER" | "WALLET";
export type SplitTenderChannel =
  | "POS"
  | "RECEPTION"
  | "SALES_COLLECTION"
  | "DELIVERY_COLLECTION"
  | "VOUCHER";
export type TenderProof = {
  attemptId: number | null;
  requestId: string;
  deviceId: string;
  fingerprint: string;
  confirmed: boolean;
};
export type TenderPart = {
  id: string;
  method: TenderMethod;
  amount: string;
  reference: string;
  proof: TenderProof | null;
};
export type TenderPayment = {
  method: TenderMethod;
  amount: string;
  externalPaymentAttemptId?: number;
  externalPaymentDeviceId?: string;
};

export function tenderAmount(value: string) {
  try {
    const amount = D(value || 0);
    return amount.isFinite() && amount.gte(0) ? round2(amount) : D(0);
  } catch {
    return D(0);
  }
}
export function tenderFingerprint(
  branchId: number,
  channel: SplitTenderChannel,
  part: Pick<TenderPart, "method" | "amount" | "reference">,
  additionalAmount = "0",
) {
  return `${channel}|${branchId}|${part.method}|${tenderAmount(part.amount).plus(tenderAmount(additionalAmount)).toFixed(2)}|${part.reference.trim().toUpperCase()}`;
}
export function tenderTotals(parts: TenderPart[], due: string) {
  const tendered = parts.reduce(
    (sum, part) => sum.plus(tenderAmount(part.amount)),
    D(0),
  );
  const nonCash = parts
    .filter((p) => p.method !== "CASH")
    .reduce((sum, p) => sum.plus(tenderAmount(p.amount)), D(0));
  const expected = tenderAmount(due);
  return {
    tendered,
    nonCash,
    applied: tendered.gt(expected) ? expected : tendered,
    change: tendered.gt(expected) ? tendered.minus(expected) : D(0),
    remaining: expected.gt(tendered) ? expected.minus(tendered) : D(0),
  };
}
export function remainingTenderPart(
  parts: TenderPart[],
  due: string,
  id: string,
) {
  const others = parts
    .filter((p) => p.id !== id)
    .reduce((sum, p) => sum.plus(tenderAmount(p.amount)), D(0));
  const remaining = tenderAmount(due).minus(others);
  return remaining.gt(0) ? remaining.toFixed(2) : "0.00";
}
export function extraForLeg(
  parts: readonly Pick<TenderPart, "method">[],
  index: number,
  additionalFirstPaymentAmount = "0",
  additionalFirstNonCashAmount = "0",
): string {
  const firstExtra = index === 0 ? tenderAmount(additionalFirstPaymentAmount) : D(0);
  const firstNonCashIdx = parts.findIndex((p) => p.method !== "CASH");
  const nonCashExtra =
    index === firstNonCashIdx && firstNonCashIdx >= 0
      ? tenderAmount(additionalFirstNonCashAmount)
      : D(0);
  return firstExtra.plus(nonCashExtra).toFixed(2);
}
export function tenderProblem(
  parts: TenderPart[],
  due: string,
  branchId: number,
  channel: SplitTenderChannel,
  additionalFirstPaymentAmount = "0",
  additionalFirstNonCashAmount = "0",
): string | null {
  if (!parts.length) return null;
  if (parts.length > 10) return "الحد الأقصى عشر دفعات للفاتورة.";
  if (
    tenderAmount(additionalFirstNonCashAmount).gt(0) &&
    !parts.some((p) => p.method !== "CASH")
  ) {
    return "شمول أجرة التوصيل بالبطاقة يتطلب دفعة بطاقة واحدة على الأقل.";
  }
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!isPosPaymentMethodEnabled(part.method))
      return "طريقة الدفع غير متاحة حالياً.";
    if (!tenderAmount(part.amount).gt(0))
      return `أدخل مبلغاً موجباً للدفعة ${index + 1}.`;
    if (
      part.method !== "CASH" &&
      (!part.reference.trim() ||
        !part.proof?.confirmed ||
        !Number.isInteger(part.proof.attemptId) ||
        (part.proof.attemptId ?? 0) <= 0 ||
        part.proof.fingerprint !==
          tenderFingerprint(
            branchId,
            channel,
            part,
            extraForLeg(parts, index, additionalFirstPaymentAmount, additionalFirstNonCashAmount),
          ))
    )
      return `أكّد نجاح الدفعة ${index + 1} بالمرجع والمبلغ الحاليين.`;
  }
  const total = tenderTotals(parts, due);
  const attempts = parts
    .filter((p) => p.method !== "CASH")
    .map((p) => p.proof!.attemptId);
  if (new Set(attempts).size !== attempts.length)
    return "كل دفعة غير نقدية تحتاج عملية مؤكدة مستقلة؛ لا تكرر العملية نفسها في دفعتين.";
  if (total.nonCash.gt(tenderAmount(due)))
    return "الدفعات غير النقدية تتجاوز المستحق؛ الفكة تخرج من النقد فقط.";
  return null;
}
export function tenderPayments(parts: TenderPart[]): TenderPayment[] {
  return parts.map((part) => ({
    method: part.method,
    amount: tenderAmount(part.amount).toFixed(2),
    ...(part.method !== "CASH"
      ? {
          externalPaymentAttemptId: part.proof?.attemptId ?? undefined,
          externalPaymentDeviceId: part.proof?.deviceId,
        }
      : {}),
  }));
}
export function tenderPaymentsWithReference(
  parts: TenderPart[],
): Array<TenderPayment & { reference?: string }> {
  return parts.map((part) => ({
    method: part.method,
    amount: tenderAmount(part.amount).toFixed(2),
    ...(part.method !== "CASH"
      ? {
          ...(part.reference.trim() ? { reference: part.reference.trim() } : {}),
          externalPaymentAttemptId: part.proof?.attemptId ?? undefined,
          externalPaymentDeviceId: part.proof?.deviceId,
        }
      : {}),
  }));
}
export type AppliedTenderLeg = {
  method: "CASH" | "CARD";
  amount: string;
  reference?: string;
  externalPaymentAttemptId?: number;
  externalPaymentDeviceId?: string;
};
export function appliedTenderPayments(
  parts: TenderPart[],
  due: string,
): { legs: AppliedTenderLeg[]; appliedAmount: string; singleLeg: AppliedTenderLeg | null } {
  const raw = tenderPaymentsWithReference(parts);
  const totals = tenderTotals(parts, due);
  let remChange = totals.change;
  const legs: AppliedTenderLeg[] = [];
  for (const leg of raw) {
    if (leg.method === "CASH" && remChange.gt(0)) {
      const legD = D(leg.amount);
      const deduct = legD.gt(remChange) ? remChange : legD;
      remChange = round2(remChange.minus(deduct));
      const net = round2(legD.minus(deduct));
      if (net.gt(0)) legs.push({ method: "CASH", amount: net.toFixed(2) });
    } else {
      legs.push({
        method: leg.method === "CARD" ? "CARD" : "CASH",
        amount: leg.amount,
        ...(leg.reference ? { reference: leg.reference } : {}),
        ...(leg.externalPaymentAttemptId != null
          ? { externalPaymentAttemptId: leg.externalPaymentAttemptId }
          : {}),
        ...(leg.externalPaymentDeviceId
          ? { externalPaymentDeviceId: leg.externalPaymentDeviceId }
          : {}),
      });
    }
  }
  return {
    legs,
    appliedAmount: round2(totals.applied).toFixed(2),
    singleLeg: legs.length === 1 ? legs[0]! : null,
  };
}
