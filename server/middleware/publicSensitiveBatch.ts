/**
 * نقاط المصادقة والتحقق الحرجة التي لا يجوز خلطها إطلاقاً في دفعة tRPC متعددة العمليات (EDGE-03 / APP-04):
 * خلط إجراء مصادقة فاشل مع إجراء قراءة ناجح يعيد HTTP 207 ويسمح بتضخيم محاولات التخمين عبر batch.
 */
const ISOLATED_SENSITIVE_PROCEDURES: ReadonlySet<string> = new Set([
  "auth.login",
  "auth.twoFactorVerify",
  "auth.resetPasswordWithToken",
  "auth.twoFactorSetupStart",
  "platformAdmin.login",
  "count.auth",
  "kiosk.deviceLogin",
  "kiosk.banner",
  "periodLock.unlock",
  "system.assertPassword",
  "recruitment.submit",
]);

/**
 * نقاط tRPC العامة التي تُغيّر حالة أو تُسهّل الاستنزاف لا تقبل أكثر من عملية واحدة في HTTP batch.
 * حد المعدّل في Express يحسب الطلبات؛ من دون هذا الحارس تصبح الدفعة وسيلة لمضاعفة المحاولات.
 */
const PUBLIC_SENSITIVE_PROCEDURES: ReadonlySet<string> = new Set([
  ...Array.from(ISOLATED_SENSITIVE_PROCEDURES),
  "storefront.createOrder",
  "storefront.createQuoteRequest",
  "storefront.quoteOrder",
  "storefront.quoteOrderPrivate",
  "storefront.trackBanner",
  "storefront.trackConversion",
  "storefront.trackOrder",
  "storefront.trackOrderPrivate",
  "storefront.trackOrderByToken",
  "storefront.trackQuoteRequestPrivate",
  "storefront.trackQuoteRequestByToken",
  "storefront.acceptQuoteRequestPrivate",
  "storefront.acceptQuoteRequestByToken",
  "storefront.requestFirstOrderCoupon",
  "storefront.cancelOrderPrivate",
  "storefront.cancelOrderByToken",
  // كتابات/قراءات عامة تُضخَّم ×20 بالدفعة: كل نداء قد يكتب صفاً أو يكشف سعراً ومخزوناً.
  "storefront.shelfLookup",
  "storefront.labelSummary",
  "storefront.resolveLocationUrl",
  "storefront.trackRecommendationClick",
  "storefront.trackPushInteraction",
  "storefront.claimFirebaseCustomer",
  "storefront.submitPublicProductReview",
  "storefront.createWishlistShare",
  "storefront.createCartShare",
  "storefront.registerPushDevice",
  "storefront.deleteMe",
  "storefront.requestAccountDeletion",
  "storefront.uploadCustomizationAsset",
  "storefront.redeemLoyaltyPoints",
]);

const CANONICAL_PROCEDURE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/;

/**
 * يفحص المسار الخام قبل أن يفكّ Express/tRPC percent-encoding. أي ترميز أو slash إضافي أو
 * حبيبة فارغة يُرفض؛ وإلا نحصل على أسماء إجراءات كاملة يمكن مطابقتها دون substring.
 */
export function parseCanonicalTrpcProcedures(path: string): string[] | null {
  if (!path.startsWith("/") || path.includes("%") || path.slice(1).includes("/")) return null;
  const raw = path.slice(1);
  if (!raw) return null;
  const procedures = raw.split(",");
  if (!procedures.length || procedures.some((procedure) => !CANONICAL_PROCEDURE.test(procedure))) {
    return null;
  }
  return procedures;
}

/** true عندما يحوي مسار tRPC batch أكثر من عملية عامة حساسة أو يخلط بوابة مصادقة/تحقق مع عمليات أخرى. */
export function hasOverfilledPublicSensitiveBatch(path: string): boolean {
  const procedures = parseCanonicalTrpcProcedures(path);
  if (!procedures) return true;
  if (procedures.length === 1) return false;
  if (procedures.some((procedure) => ISOLATED_SENSITIVE_PROCEDURES.has(procedure))) {
    return true;
  }
  const sensitiveCount = procedures.filter((procedure) => PUBLIC_SENSITIVE_PROCEDURES.has(procedure)).length;
  return sensitiveCount > 1;
}
