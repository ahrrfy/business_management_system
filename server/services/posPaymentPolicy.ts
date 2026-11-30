import { TRPCError } from "@trpc/server";
import {
  isPosPaymentMethodEnabled,
  posPaymentRejectionMessage,
  type PosEnabledPaymentMethod,
} from "@shared/posPaymentPolicy";

/**
 * الحارس الحاكم لمنافذ البيع والكاشير والاستقبال: يقبل النقد والبطاقة فقط، بينما
 * تبقى سندات القبض والصرف الإدارية محكومة بسياسة `assertInboundPaymentMethodEnabled`.
 */
export function assertPosPaymentMethodEnabled(
  method: string | null | undefined,
): asserts method is PosEnabledPaymentMethod {
  if (!isPosPaymentMethodEnabled(method)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: posPaymentRejectionMessage(method),
    });
  }
}
