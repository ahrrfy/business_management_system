/**
 * barcodeRouter — tRPC router للتحقق من توقيع QR وخدمات الباركود.
 *
 * verify: إجراء عام (public) يتحقق من أي payload QR مُولَّدة بـ barcodeService.
 * استخدام نموذجي:
 *   - موظف يمسح QR → ماسح يرسل payload → يتحقق → ينتقل للمستند
 *   - عميل يمسح بهاتفه → تطبيق يعرض نتيجة التحقق
 */

import { z } from "zod";
import { canSeeCostForUser, publicProcedure, router } from "../trpc";
import { canCrossBranches } from "../lib/branchAuthority";
import { resolveBranchDisplayName, verifyPayload } from "../services/barcodeService";

/** تعمية اسم الطرف للزائر العام غير المصادَق (الحرف الأول من كل كلمة + نجوم). */
export function maskPublicPartyName(rawName: string | null | undefined): string | undefined {
  const trimmed = rawName?.trim();
  if (!trimmed) return undefined;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  return words
    .map((word) => {
      const firstChar = Array.from(word)[0] ?? "";
      return firstChar ? `${firstChar}***` : "***";
    })
    .join(" ");
}

const verifyInputSchema = z.object({
  payload: z.string().max(1000).optional(),
  ref: z.string().max(1000).optional(),
  id: z.string().max(1000).optional(),
  number: z.string().max(1000).optional(),
});

export const barcodeRouter = router({
  /**
   * يتحقق من payload QR أو مرجع المستند ويُعيد نوع المستند وبياناته إن كان صالحاً.
   * publicProcedure: لا تسجيل دخول مطلوب (العميل يمسح بهاتفه بدون حساب).
   * يقبل بصيغة مرنة { payload?: string, ref?: string, id?: string } أو { payload: string }.
   */
  verify: publicProcedure
    // §٧ Input bounds: payload QR عمليّاً <١٠٠ خانة (TYPE|number|date|amount|branchId|hmac).
    // الحدّ الأقصى ١٠٠٠ يحمي من DoS بحمولة عملاقة على إجراء عام بلا مصادقة.
    .input(verifyInputSchema)
    .query(async ({ input, ctx }) => {
      try {
        const code =
          ("payload" in input && input.payload?.trim()) ||
          ("ref" in input && input.ref?.trim()) ||
          ("id" in input && input.id?.trim()) ||
          ("number" in input && input.number?.trim()) ||
          "";

        if (!code) {
          return { valid: false };
        }

        const user = ctx.user;
        const result = await verifyPayload(code, {
          allowUnsignedDbFallback: Boolean(user),
          branchScopeId:
            user && !canCrossBranches(user) ? (user.branchId ?? -1) : null,
          allowPurchaseOrders: Boolean(user && canSeeCostForUser(user)),
        });

        const branchName = result.valid
          ? await resolveBranchDisplayName(result.branchId)
          : undefined;

        if (!user) {
          const { branchId: _internalBranchId, ...publicSafe } = result;
          return {
            ...publicSafe,
            ...(branchName ? { branchName } : {}),
            customerName: maskPublicPartyName(result.customerName),
          };
        }

        return {
          ...result,
          ...(branchName ? { branchName } : {}),
        };
      } catch {
        return { valid: false };
      }
    }),
});
