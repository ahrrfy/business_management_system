/** Refund rail is explicit: cash, original card, or customer account credit note. */
export type DigitalRefundMethod = "CASH" | "CARD" | "CUSTOMER_CREDIT";
export type DigitalRefundStage = "RESERVE" | "RELEASE" | "EVIDENCE" | "EXECUTE";
export type DigitalRefundTender =
  | { method: "CASH"; cashBucket?: "DRAWER" | "TREASURY"; shiftId?: number }
  | { method: "CARD"; reference: string; confirmed: true }
  | { method: "CUSTOMER_CREDIT" };

export type DigitalCardRefundControl =
  | { stage: "RESERVE"; expectedAmount: string }
  | { stage: "EVIDENCE"; tender: DigitalRefundTender }
  | { stage: "RELEASE"; noRefundConfirmed: true; reason: string; grantToken?: string };

export const DIGITAL_PARTIAL_SETTLEMENT = "SETTLE_PARTIAL" as const;

export function digitalRefundMethodAllowed(originalMethod: string, refundMethod: string, hasCustomer = true): boolean {
  if (!["CASH", "CARD", "CREDIT"].includes(originalMethod)) return false;
  if (refundMethod === "CUSTOMER_CREDIT") return hasCustomer;
  return refundMethod === "CASH" || (originalMethod === "CARD" && refundMethod === "CARD");
}
