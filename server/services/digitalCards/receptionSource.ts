import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "../../../shared/errors";
import { money, roundCashIQD, toDbMoney } from "../money";

const nonNegMoney = z.string().regex(/^\d+(\.\d{1,2})?$/);

export const receptionDeliverySourceSchema = z.object({
  partyId: z.number().int().positive().nullish(),
  assignedUserId: z.number().int().positive().nullish(),
  fee: nonNegMoney.nullish(),
  feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).optional(),
  recipientName: z.string().trim().max(200).nullish(),
  recipientPhone: z.string().trim().max(30).nullish(),
  address: z.string().trim().max(500).nullish(),
  governorate: z.string().trim().max(100).nullish(),
  externalTrackingRef: z.string().trim().max(120).nullish(),
}).strict();

const receptionSourceSchema = z.object({
  version: z.literal(1),
  contactName: z.string().trim().max(200).nullish(),
  contactPhone: z.string().trim().max(25).nullish(),
  cashRoundIQD: z.boolean().default(false),
  paymentMode: z.enum(["PREPAID", "COD", "CREDIT"]).optional(),
  depositAmount: nonNegMoney.optional(),
  deliveryFeeHeld: nonNegMoney.nullish(),
  delivery: receptionDeliverySourceSchema.nullish(),
}).strict();

export type ReceptionDigitalSource = z.infer<typeof receptionSourceSchema>;

export function isCapturedReceptionCash(paymentMethod: string, checkout: { sourceType?: string; sourcePayload?: unknown } | null) {
  const source = checkout?.sourcePayload as Partial<ReceptionDigitalSource> | null | undefined;
  if (
    paymentMethod !== "CASH" ||
    checkout?.sourceType !== "RECEPTION" ||
    source == null ||
    typeof source !== "object" ||
    !("version" in source) ||
    source.version !== 1
  ) {
    return false;
  }
  if (source.paymentMode === "CREDIT") return false;
  if (source.depositAmount != null && money(source.depositAmount).lte(0)) return false;
  return true;
}

export function parseReceptionSource(value: unknown, paymentMethod: string): ReceptionDigitalSource {
  const parsed = receptionSourceSchema.safeParse(value);
  if (!parsed.success || !["CASH", "CARD", "CREDIT"].includes(paymentMethod)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذّر إعداد بيع الكروت من الاستقبال",
      why: "عقد الاستقبال غير صالح أو يحمل طريقة دفع غير مدعومة",
      doThis: "حدّث الشاشة وأعد إعداد البيع نقداً أو ببطاقة أو بالآجل؛ إن صدرت الكروت فاستعمل المراجعة دون إعادة إصدارها",
    }) });
  }
  const data = parsed.data;
  const mode = data.paymentMode ?? (data.delivery ? "COD" : "PREPAID");
  const hasMeaningfulDelivery =
    data.delivery != null &&
    Boolean(
      data.delivery.partyId != null ||
      data.delivery.assignedUserId != null ||
      data.delivery.fee != null ||
      data.delivery.feeCollection != null ||
      data.delivery.recipientName?.trim() ||
      data.delivery.recipientPhone?.trim() ||
      data.delivery.address?.trim() ||
      data.delivery.governorate?.trim() ||
      data.delivery.externalTrackingRef?.trim(),
    );
  if (
    (paymentMethod !== "CASH" && data.cashRoundIQD) ||
    (mode !== "PREPAID" && data.cashRoundIQD) ||
    (paymentMethod === "CREDIT" && (mode !== "CREDIT" || data.delivery != null || money(data.depositAmount ?? "0").gt(0))) ||
    (paymentMethod !== "CREDIT" && mode === "CREDIT") ||
    (data.delivery != null && !hasMeaningfulDelivery) ||
    (mode === "COD" && (!hasMeaningfulDelivery || data.depositAmount == null || money(data.depositAmount).lte(0)))
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذّر إعداد بيع الكروت من الاستقبال",
      why: "عقد الاستقبال يحمل طريقة دفع أو تقريباً أو توصيلاً غير متوافقين",
      doThis: "حدّث الشاشة وأعد إعداد البيع؛ التوصيل بالدفع عند الاستلام يتطلب عربوناً مدفوعاً نقداً أو ببطاقة",
    }) });
  }
  return { ...data, paymentMode: mode };
}

/** Channel is selected from the validated business source, never from an arbitrary client value. */
export function digitalPaymentChannel(sourceType?: string | null): "POS" | "PRINT_POS" {
  return sourceType === "RECEPTION" ? "PRINT_POS" : "POS";
}

export function receptionIntentTotal(rawTotal: string, source: ReceptionDigitalSource | null): string {
  return toDbMoney(source?.cashRoundIQD ? roundCashIQD(rawTotal) : rawTotal);
}

type PublicIntentInput = {
  id: number; branchId: number; shiftId: number | null; createdBy: number; status: string;
  paymentMethod: string; expectedTotal: string; clientRequestId: string; expiresAt: Date;
  invoiceId: number | null; externalPaymentAttemptId?: number | null; externalPaymentDeviceId?: string | null;
  checkoutSnapshot?: { customerId?: number | null; priceTier?: string; sourceType?: string } | null;
};

/** Cost/approval/capability snapshots remain server-only, including when the caller owns the intent. */
export function publicDigitalIntent<T extends PublicIntentInput>(intent: T) {
  return {
    id: intent.id, branchId: intent.branchId, shiftId: intent.shiftId, createdBy: intent.createdBy,
    status: intent.status, paymentMethod: intent.paymentMethod, expectedTotal: intent.expectedTotal,
    clientRequestId: intent.clientRequestId, expiresAt: intent.expiresAt, invoiceId: intent.invoiceId,
    externalPaymentAttemptId: intent.externalPaymentAttemptId ?? null,
    externalPaymentDeviceId: intent.externalPaymentDeviceId ?? null,
    customerId: intent.checkoutSnapshot?.customerId ?? null,
    priceTier: intent.checkoutSnapshot?.priceTier ?? null,
    sourceType: intent.checkoutSnapshot?.sourceType ?? "POS",
  };
}
