import {
  INBOUND_CHECK_DISABLED_MESSAGE,
  INBOUND_TELECOM_DISABLED_MESSAGE,
} from "./inboundPaymentPolicy";

/** طرق الدفع المسموح بها في كافة شاشات الكاشير والاستقبال والمبيعات المباشرة: النقد والبطاقة فقط. */
export const POS_ENABLED_PAYMENT_METHODS = ["CASH", "CARD"] as const;

export type PosEnabledPaymentMethod = (typeof POS_ENABLED_PAYMENT_METHODS)[number];

export const POS_EXTERNAL_PAYMENT_METHODS = ["CARD"] as const;

export type PosExternalPaymentPolicyMethod = (typeof POS_EXTERNAL_PAYMENT_METHODS)[number];

export const POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE =
  "طريقة الدفع هذه غير متاحة في الكاشير؛ استخدم النقد أو البطاقة فقط.";

/** ما يراه الكاشير قبل تثبيت المحاولة: البوّابة الحقيقية للدفع غير النقدي. */
export const POS_EXTERNAL_PAYMENT_PROOF_HINT =
  "الدفع بالبطاقة يتطلّب رقم إيصال الجهاز وتأكيداً خادمياً قبل إتمام البيع.";

export function isPosExternalPaymentMethod(method: string | null | undefined): method is PosExternalPaymentPolicyMethod {
  return POS_EXTERNAL_PAYMENT_METHODS.includes(method as PosExternalPaymentPolicyMethod);
}

/** fail-closed على كل ما هو خارج النقد والبطاقة في منافذ البيع والكاشير. */
export function isPosPaymentMethodEnabled(method: string | null | undefined): method is PosEnabledPaymentMethod {
  return POS_ENABLED_PAYMENT_METHODS.includes(method as PosEnabledPaymentMethod);
}

export function posPaymentRejectionMessage(method: string | null | undefined): string {
  if (method === "TELECOM") return INBOUND_TELECOM_DISABLED_MESSAGE;
  if (method === "CHECK") return INBOUND_CHECK_DISABLED_MESSAGE;
  return POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE;
}
