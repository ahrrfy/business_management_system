import { NOT_ADMIN_ERR_MSG, TWO_FACTOR_REQUIRED_ROLES, UNAUTHED_ERR_MSG } from "@shared/const";
import { GENERIC_INTERNAL_AR, mysqlCodeFrom, toArabicMessage } from "@shared/errorMap.ar";
import { appErrorMessage } from "@shared/errors";
import { canCheckReceptionDuplicates } from "@shared/receptionDuplicateOrders";
import {
  AI_PROVIDER_ERROR_CATEGORIES,
  type AiProviderErrorCategory,
} from "@shared/productContentAi";
import { canSeeCost as _canSeeCost, canUseDigitalCardsSellingStation, hasModuleAccess, levelSatisfies, moduleAccessAllowed, resolvePermissions, type AccessLevel, type RoleKey, type PermissionMap } from "@shared/permissions";
import {
  type AtomicPermissionKey,
  type AtomicPermissionsMap,
  ATOMIC_PERMISSION_DEFINITIONS,
} from "@shared/atomicPermissions";
import { initTRPC, TRPCError } from "@trpc/server";
import { withStorefrontProcedureWork } from "./middleware/storefrontAdmission";
import { canViewOperationData, getOperationPermission, hasOperationPolicy, operationDecision, operationRecordScope, type OperationUser } from "@shared/operationPermissions";
import {
  assertCostAuthorized,
  assertOperationAuthorized,
  canonicalOperationAllowed,
  canSeeCostForUser,
} from "./operationAuthorization";
import superjson from "superjson";
import type { TrpcContext } from "./context";
import { isCryptoReady } from "./services/cryptoService";
import { assertDirectPrintBridgeAuthorized } from "./services/invoicePrintAuthorization";
import { canCrossBranches } from "./lib/branchAuthority";
import { logger } from "./logger";
import { isFinancialMutation } from "@shared/financialRealtime";
import { scheduleFinancialRefresh, withFinancialRefreshScope } from "./realtime/financialRefresh";
import {
  ambientAuditContextFromRequest,
  runWithAmbientAuditContext,
} from "./services/ambientAuditContext";
import {
  automaticActorForProcedure,
  buildAutomaticAuditData,
  logAudit,
  withMutationAuditScope,
} from "./services/auditService";

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error, ctx, path }) {
    let arabic = toArabicMessage({
      trpcCode: error.code,
      originalMessage: error.message,
      cause: error.cause,
    });
    const correlationId = (ctx?.req as { id?: string } | undefined)?.id ?? null;
    if (error.code === "INTERNAL_SERVER_ERROR") {
      logger.error({ err: error.cause ?? error, path, correlationId }, `tRPC error: ${path}`);
      // ترقية تشخيصية (١٥/٧/٢٦): الخطأ غير المتوقّع يحمل رمز متابعة يطابق سطر الخطأ في
      // سجلّ الخادم (genReqId في index.ts) — المستخدم يرسله للدعم فيُحدَّد موضع الخطأ فوراً.
      // يُلحق بالرسالة العامة فقط: رفض قواعد الأعمال (Error عربي من الخدمات يصعد INTERNAL)
      // رسالتُه مفهومة بذاتها، وإلحاق الرمز به يحوّل رفضاً سليماً لبلاغ عطل (alert fatigue).
      if (correlationId && arabic === GENERIC_INTERNAL_AR) {
        arabic += `\nرمز المتابعة: ${correlationId} — أرسله للدعم لتحديد موضع الخطأ في سجلّ الخادم.`;
      }
    } else if (error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED") {
      // F5 (تدقيق ١٤/٦/٢٦): محاولات التجاوز الفاشلة كانت تمرّ صامتة ⇒ لا أثر forensic.
      // نُسجِّل في pino البنيوي (best-effort، خفيف، بلا i/o إضافي على القاعدة).
      // إن لزم لاحقاً سجلٌّ دائم: interceptor مستقلّ يكتب في auditLogs (errorFormatter sync).
      logger.warn(
        { path, correlationId, userId: ctx?.user?.id ?? null, role: ctx?.user?.role ?? null, code: error.code, message: error.message },
        `authz denied: ${path}`,
      );
    }
    // dbCode: رمز خطأ MySQL (إن وُجد) — يتيح للواجهة تمييز نوع الفشل برمجياً (تكرار/قفل/اتصال).
    // providerCategory: فئةُ خطأ مزوّد الذكاء (MODEL_NOT_FOUND/SAFETY/QUOTA/...) — يتيح للعميل
    // إظهار رسالةٍ خاصّةٍ بالفئة (AI_PROVIDER_ERROR_PRESENTATION) بدل رسالةٍ عامّة، بلا تسريب
    // نصّ الخادم الخام (السلامة محفوظة). راجع productContentAiService.ts → AiProviderError.
    return {
      ...shape,
      message: arabic,
      data: {
        ...shape.data,
        correlationId,
        dbCode: mysqlCodeFrom(error.cause),
        providerCategory: providerCategoryFrom(error.cause),
      },
    };
  },
});

const AI_PROVIDER_CATEGORY_SET = new Set<string>(AI_PROVIDER_ERROR_CATEGORIES);

/** يستخرج AiProviderErrorCategory من سلسلة cause (يمشي حتى ٥ مستويات). Duck-typing بلا استيرادٍ
 *  متبادل بين server/trpc.ts وproductContentAiService.ts (الأخير يُنشئ AiProviderError داخلياً). */
function providerCategoryFrom(cause: unknown): AiProviderErrorCategory | null {
  let e: any = cause;
  for (let i = 0; i < 5 && e; i++) {
    if (
      e?.name === "AiProviderError" &&
      typeof e.category === "string" &&
      AI_PROVIDER_CATEGORY_SET.has(e.category)
    ) {
      return e.category as AiProviderErrorCategory;
    }
    e = e?.cause;
  }
  return null;
}

export const router = t.router;
export const middleware = t.middleware;
/**
 * العقد العام لتتبّع الحركات: كل mutation ناجحة، وكل محاولة فاشلة لمستخدم موثّق، تحصل على أثرٍ
 * آمن إن لم تكتب سجلاً متخصصاً. رفض الطلب العام قبل المصادقة يبقى في سجلّ الأمن المحدود المعدّل
 * ولا يتحول إلى INSERT لكل عنصر batch؛ مسارات الدخول والقنوات العامة الحساسة تسجل رفضها صراحةً.
 */
const PUBLIC_AUTH_ENTRY_PATHS = new Set<string>([
  "auth.login",
  "auth.loginNative",
  "auth.twoFactorVerify",
  "auth.verify2FA",
  "auth.verify2FANative",
  "auth.resetPasswordWithToken",
  "auth.completePasswordReset",
  "auth.requestPasswordReset",
  "auth.forgotPassword",
  "auth.registerDevice",
]);

/**
 * مسارات المتجر العامة المعرّفة تقنياً كـ `.mutation()` (لإبقاء التوكن/السلة في POST body خارج
 * سجلات عناوين nginx أو لتسجيل نقرات قياس مجمّعة بلا هوية)، لكنها قراءات/تسعيرات/قياس فقط بلا أي
 * أثر مالي أو محاسبي أو تشغيلي. تُعفى حصراً من جدول `auditLogs` المحاسبي بينما تبقى كافة إجراءات
 * الطلبات والإلغاء وتوثيق الهوية والمراجعات والمشاركة وإجراءات الموظفين مدقّقةً بنسبة 100%.
 */
const PUBLIC_STOREFRONT_AUDIT_EXEMPT_PATHS = new Set<string>([
  "storefront.quoteOrderPrivate",
  "storefront.trackOrderByToken",
  "storefront.trackQuoteRequestByToken",
  "storefront.trackBanner",
  "storefront.trackConversion",
  "storefront.trackRecommendationClick",
  "storefront.resolveLocationUrl",
]);

/**
 * مسارات أقفال الواجهة العابرة، والمعاينات غير الكاتبة، وعلامات قراءة التنبيهات، ونبضات سجل الطباعة
 * (الموثّقة بنيوياً في `documentPrintEvents`). يُكتَم لها السطر العام الاحتياطي `rpc.*` عند النجاح فقط
 * منعاً لتضخّم `auditLogs` بنبضات عابرة، بينما يبقى كل فشل أو رفض صلاحية مدقَّقاً بنسبة 100%.
 */
export const EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS = new Set<string>([
  "productStudio.acquireOrCheckLock",
  "productStudio.heartbeatLock",
  "productStudio.releaseLock",
  "workOrders.acquireOrCheckLock",
  "workOrders.heartbeatLock",
  "workOrders.releaseLock",
  "priceWaves.preview",
  "superApp.markNotificationRead",
  "superApp.markAllNotificationsRead",
  "notifications.markRead",
  "notifications.markAllRead",
  "delivery.documents.prepareShipmentPrintBundle",
  "printAudit.requestPurchase",
  "printAudit.outcomePurchase",
  "printAudit.requestTreasury",
  "printAudit.outcomeTreasury",
  "printAudit.requestReport",
  "printAudit.outcomeReport",
]);

const auditMutationOperation = t.middleware(async ({ ctx, type, path, input, getRawInput, next }) => {
  return runWithAmbientAuditContext(
    ambientAuditContextFromRequest(ctx.req, { user: ctx.user, sessionId: ctx.sessionId }),
    () =>
      withStorefrontProcedureWork(ctx.req, ctx.res, path, ctx.user != null, async () => {
        if (
          type !== "mutation" ||
          PUBLIC_STOREFRONT_AUDIT_EXEMPT_PATHS.has(path)
        ) {
          return next();
        }

        // الجذر يسبق محلّل input في سلسلة tRPC؛ نقرأ الخام المخبّأ كي لا نفقد معرّف هدف update/delete.
        const auditInput = input === undefined ? await getRawInput() : input;
        const refresh = await withFinancialRefreshScope(() => withMutationAuditScope(() => next()));
        const { value: result, specializedAuditWritten } = refresh.value;
        // Branch-bound returns cannot affect a foreign branch. Owners/admins and
        // composite workflows (e.g. transfers) retain the company-wide fallback.
        const scopedReturn = path.startsWith("returns.") && ctx.user != null && !canCrossBranches(ctx.user);
        if (result.ok && isFinancialMutation(path) && (!scopedReturn || !refresh.scheduled)) {
          scheduleFinancialRefresh(scopedReturn && ctx.user?.branchId != null
            ? Number(ctx.user.branchId) : null);
        }
        const isPublicAuthEntry = PUBLIC_AUTH_ENTRY_PATHS.has(path);
        // فشل المستخدم الموثّق يُسجّل دائماً: قد يكون logAuditTx قد عُلّم ثم تراجعت معاملته.
        // الفشل غير الموثّق لا يكتب سطراً عاماً كي لا يتحول رفض batch رخيص إلى تضخيم I/O عن بُعد.
        const shouldWriteAutomatic = result.ok ? !specializedAuditWritten : ctx.user != null && !isPublicAuthEntry;
        if (shouldWriteAutomatic && !(result.ok && EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.has(path))) {
          const outcome = result.ok ? "SUCCESS" : "FAILURE";
          const actorId = isPublicAuthEntry ? null : (ctx.user?.id ?? null);
          const auditCtx = isPublicAuthEntry || actorId == null ? { ...ctx, user: null } : ctx;
          const failureError = result.ok
            ? undefined
            : {
                code: result.error.code || "INTERNAL_SERVER_ERROR",
                messageAr: toArabicMessage({
                  trpcCode: result.error.code,
                  originalMessage: result.error.message,
                  cause: result.error.cause,
                })
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 300),
              };
          await logAudit(
            auditCtx,
            buildAutomaticAuditData(path, auditInput, result.ok ? result.data : undefined, {
              outcome,
              actor: isPublicAuthEntry
                ? automaticActorForProcedure(path, false)
                : automaticActorForProcedure(path, ctx.user != null),
              error: failureError,
            }),
          );
        }
        return result;
      }),
  );
});

const DELIVERY_PAYLOAD_OPERATION_PATHS = new Set([
  "sales.create",
  "workOrders.receptionCheckout",
]);

/** الجذر الوحيد لبناء الإجراءات؛ يحرسه اختبار عقدي كي لا تظهر mutation خارج التدقيق العام. */
const auditedProcedure = t.procedure.use(auditMutationOperation).use(async ({ ctx, path, getRawInput, next }) => {
  assertOperationAuthorized(ctx.user, path);
  // These sales and reception paths compose delivery assignment in the same transaction. Their nested
  // payload must not gain an independently revoked delivery operation.
  if (DELIVERY_PAYLOAD_OPERATION_PATHS.has(path) && ctx.user && hasOperationPolicy(ctx.user)) {
    const raw = await getRawInput();
    if (raw && typeof raw === "object" && "delivery" in raw && raw.delivery != null) {
      const hasCarrierSale = path === "sales.create" ||
        ("regularSale" in raw && raw.regularSale != null) ||
        ("printSale" in raw && raw.printSale != null);
      if (hasCarrierSale) assertOperationAuthorized(ctx.user, "delivery.dispatchInvoice");
    }
  }
  return next({ ctx });
});

export const publicProcedure = auditedProcedure;

// بوابة رمز استعادة كلمة المرور: تظل عامة لأن صاحب الحساب خارج الجلسة، لكنها لا تمرر
// أي طلب إلى قاعدة البيانات ما لم يحمل الشكل المشفّر الكامل للرمز أحادي الاستخدام.
// التحقق الحاسم (hash/expiry/replay/attempts) يبقى ذرياً داخل passwordResetService.
const requirePasswordResetTokenShape = t.middleware(async ({ getRawInput, next }) => {
  const input = (await getRawInput()) as { token?: unknown; identifier?: unknown } | null;
  const token = typeof input?.token === "string" ? input.token.trim() : "";
  const isPr1 = /^PR1-[A-Za-z0-9_-]{16}-[A-Za-z0-9_-]{43}$/.test(token);
  const isSixDigit = /^\d{6}$/.test(token);
  const identifier = typeof input?.identifier === "string" ? input.identifier.trim() : "";
  if (!token || (!isPr1 && !isSixDigit) || (isSixDigit && !identifier)) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "تعذّرت إعادة تعيين كلمة المرور. تحقّق من الرمز أو اطلب رمزاً جديداً من المدير.",
    });
  }
  return next();
});

export const passwordResetTokenProcedure = auditedProcedure.use(requirePasswordResetTokenShape);

// ─── M9 (تدقيق ٣/٨): إلزام 2FA خادمياً للمدير/المشرف ─────────────────────────
// كانت راية `mustEnroll2FA` توجيهاً واجهياً فقط (ForceTwoFactorEnroll يحجب الشاشة)، فعميلٌ
// غير قياسيّ أو استدعاء API مباشر يتجاهلها ويعمل بكامل الصلاحية بلا عاملٍ ثانٍ. الآن يُحجب أي
// إجراء (عدا مسارات التفعيل) لدور مُلزَم لم يُفعّل 2FA — خادمياً — عبر البوّابات الأربع أدناه.
//
// 🛟 بوّابات إنقاذ الأدمن (منع القفل الدائم خارج الحساب):
//   ١) مسارات التفعيل/الحالة مُستثناة دائماً ⇒ الحساب يُصلِح نفسه بالتفعيل بلا أي وصولٍ آخر.
//   ٢) `isCryptoReady()=false` (لا مفتاح تشفير) ⇒ لا إنفاذ (لا يمكن تفعيل 2FA أصلاً).
//   ٣) مفتاح إيقافٍ بيئيّ `TWO_FACTOR_ENFORCEMENT=off` ⇒ يُعطّل الإنفاذ كلياً (مخرج المالك عند طارئ).
//   + إنقاذ الأدمن القائم `users.resetTwoFactor` (أدمن يصفّر 2FA لمستخدمٍ آخر).
// المسارات المُستثناة تطابق ما يستدعيه ForceTwoFactorEnroll (setupStart/Confirm) + قراءة الحالة.
const TWO_FACTOR_EXEMPT_PATHS = new Set<string>([
  "auth.twoFactorSetupStart",
  "auth.twoFactorSetupConfirm",
  "auth.twoFactorStatus",
  "auth.changePassword",
]);

export function isTwoFactorEnforcementActive(): boolean {
  const raw = process.env.TWO_FACTOR_ENFORCEMENT?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return false; // بوّابة إنقاذ ٣
  if (raw === "on" || raw === "1" || raw === "true") return true;
  if (!isCryptoReady()) return false; // بوّابة إنقاذ ٢: لا مفتاح تشفير مضبوط ولا إلزام صريح ⇒ لا إنفاذ يمنع التفعيل
  return true;
}

/** هل يجب على هذا المستخدم تفعيل 2FA قبل استعمال النظام؟ (يطابق `mustEnroll2FA` في authRouter.me). */
export function twoFactorEnrollmentRequired(user: { role: string; totpEnabledAt?: Date | string | null }): boolean {
  if (!isTwoFactorEnforcementActive()) return false;
  if (!TWO_FACTOR_REQUIRED_ROLES.includes(user.role)) return false;
  if (!isCryptoReady()) return true;
  return !user.totpEnabledAt;
}

/** يرمي FORBIDDEN إن كان الإجراء غير مُستثنى ودورُ المستخدم مُلزَمٌ بـ2FA ولم يُفعّلها. */
function assertTwoFactorEnrolled(user: { role: string; totpEnabledAt?: Date | string | null }, path: string): void {
  if (TWO_FACTOR_EXEMPT_PATHS.has(path)) return; // بوّابة إنقاذ ١
  if (!isTwoFactorEnforcementActive()) return;
  if (!TWO_FACTOR_REQUIRED_ROLES.includes(user.role)) return;
  if (!isCryptoReady()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "خدمة المصادقة الثنائية (2FA) غير مهيأة تشفيرياً",
        why: "مفتاح التشفير (INTEGRATIONS_ENCRYPTION_KEY) غير مضبوط بينما سياسة المصادقة الثنائية إلزامية لهذا الدور.",
        doThis: "اضبط INTEGRATIONS_ENCRYPTION_KEY في بيئة الخادم لإتمام التحقق من المصادقة الثنائية.",
      }),
    });
  }
  if (twoFactorEnrollmentRequired(user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "يلزم تفعيل المصادقة الثنائية (2FA) للمتابعة — سياسة إلزامية لهذا الدور.",
    });
  }
}

const PASSWORD_CHANGE_EXEMPT_PATHS = new Set<string>([
  ...Array.from(PUBLIC_AUTH_ENTRY_PATHS),
  "auth.me",
  "auth.logout",
  "auth.changePassword",
  "auth.mySessions",
  "auth.revokeSession",
  "auth.revokeMySessions",
  "auth.twoFactorStatus",
  "auth.twoFactorSetupStart",
  "auth.twoFactorSetupConfirm",
  "auth.twoFactorRegenerateCodes",
]);

function assertPasswordChanged(
  user: { mustChangePassword?: boolean | null },
  path: string,
): void {
  if (!user.mustChangePassword) return;
  if (PASSWORD_CHANGE_EXEMPT_PATHS.has(path)) return;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: "يلزم تغيير كلمة المرور المؤقتة قبل المتابعة",
      why: "حسابك مسجل حاليا بكلمة مرور مؤقتة لا تتيح تشغيل شاشات النظام قبل استبدالها",
      doThis: "انتقل الى صفحة حسابي وعين كلمة مرور دائمة جديدة ثم تابع عملك",
    }),
  });
}

export function assertSessionSecurityReady(
  user: { role: string; mustChangePassword?: boolean | null; totpEnabledAt?: Date | string | null },
  path: string,
): void {
  assertPasswordChanged(user, path);
  assertTwoFactorEnrolled(user, path);
}

export type StaffSessionReadinessUser = {
  role: string;
  openId?: string | null;
  isActive?: boolean | null;
  mustChangePassword?: boolean | null;
  totpEnabledAt?: Date | string | null;
  roleLockedByInactiveCustomRole?: boolean | null;
  studioShellOnly?: boolean | null;
};

/**
 * هل جلسة الموظف مكتملة الجاهزية الأمنية لتلقّي امتيازات الموظفين في المسارات المختلطة (عام + موظف)؟
 * تمنع تسرب امتيازات الموظف إلى جلسات قيد تغيير كلمة المرور أو إلزام 2FA أو دور مخصص معطّل أو حسابات المصوّر المؤقتة.
 */
export function isReadyStaffSession<T extends StaffSessionReadinessUser>(
  user: T | null | undefined,
): user is T {
  if (!user) return false;
  if (user.isActive === false) return false;
  if (user.mustChangePassword) return false;
  if (twoFactorEnrollmentRequired(user)) return false;
  if (user.roleLockedByInactiveCustomRole) return false;
  if (user.studioShellOnly) return false;
  if (typeof user.openId === "string" && user.openId.startsWith("studio-temp:")) return false;
  return true;
}

const requireUser = t.middleware(async ({ ctx, next, path }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  assertSessionSecurityReady(ctx.user, path);
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const protectedProcedure = auditedProcedure.use(requireUser);

/** Hardware transport authority is independent of invoice print/reprint authority. */
export const directPrintBridgeProcedure = protectedProcedure.use(({ ctx, next }) => {
  assertDirectPrintBridgeAuthorized(ctx.user);
  return next({ ctx });
});

/**
 * بوابة المالك الموثّق. هذه قراءة مبكرة لراية الجلسة لتحسين الرفض عند حدود API؛
 * العمليات المالية الحساسة ملزمة بإعادة قراءة isOwner/isActive داخل معاملتها نفسها.
 */
const requireOwnerSession = t.middleware(async ({ ctx, next }) => {
  if (!ctx.user || ctx.user.isOwner !== true) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "هذا الإجراء يتطلب حساب مالك نشطاً",
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const ownerProcedure = protectedProcedure.use(requireOwnerSession);

/**
 * حدّ قراءة المتجر العام: يبقى بلا جلسة عميل عمداً، لكنه لا يصلح إلا تحت namespace
 * storefront الذي تحميه حدود المعدّل العامة في server/index.ts. الإجراءات الكاتبة لا تستخدمه.
 */
const requireStorefrontPublicPath = t.middleware(({ path, next }) => {
  if (!path.startsWith("storefront.")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "مسار متجر عام غير صالح" });
  }
  return next();
});

export const storefrontPublicReadProcedure = auditedProcedure.use(requireStorefrontPublicPath);

/**
 * كتابة المتجر العامة المنخفضة المخاطر فقط: الحماية الإلزامية تبقى داخل كل معالج
 * (Firebase ID token، Turnstile أحادي الاستخدام، أو رمز جهاز Expo مضبوط) مع حد المعدل
 * الشامل لمسار storefront في index.ts. لا تُستعمل للبيانات الإدارية أو التسعير أو البيع المالي.
 */
export const storefrontPublicWriteProcedure = auditedProcedure.use(requireStorefrontPublicPath);

/**
 * Self-service boundary for the mobile workspace. Handlers using this
 * procedure must derive the subject from ctx.user and must not accept a
 * caller-supplied user or employee identifier.
 */
export const selfServiceProcedure = protectedProcedure;

/**
 * Permission-aware aggregation boundary for the super-app BFF. It does not
 * grant a module permission by itself: every handler must resolve the current
 * user's permission map and keep all records branch-scoped.
 */
export const superAppProcedure = protectedProcedure;

/**
 * بوابة خدمة ذاتية لمكلّف جرد بحساب النظام. لا تمنح هذه البوابة وصولاً عاماً
 * إلى وحدة المخزون؛ كل handler يستعملها ملزم بربط القراءة/الكتابة بـ userId
 * للتكليف نفسه (مثال: countPortalRouter.mine).
 */
export const stocktakeAssignmentProcedure = protectedProcedure;

const requireAdmin = t.middleware(async ({ ctx, next, path }) => {
  if (!ctx.user || ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
  }
  assertSessionSecurityReady(ctx.user, path);
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const adminProcedure = auditedProcedure.use(requireAdmin);

// ─── تفويض الأدوار (RBAC) ───────────────────────────────────────────────
const FORBIDDEN_MSG = "صلاحيات غير كافية لهذا الإجراء.";

// canCrossBranches: مصدر الحقيقة في server/lib/branchAuthority.ts (وحدة ورقة بلا دورات استيراد).
// نُعيد تصديره هنا ليستورده كودُ الراوترات من "../trpc" كالمعتاد. قرار المالك ١٢/٨: عزل مدير الفرع.
export { canCrossBranches };

export function requireRole(...allowed: string[]) {
  return t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    if (!canonicalOperationAllowed(ctx.user, path) && ctx.user.role !== "admin" && !allowed.includes(ctx.user.role)) {
      throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  });
}

/**
 * إنفاذ الصلاحية الذرية الدقيقة على مستوى الخادم (Atomic Permission Gate):
 * يتحقق مباشرة من خريطة الصلاحيات الذرية المحلولة للمستخدم (resolvedAtomicPermissions).
 * يفشل مغلقاً (FORBIDDEN) إذا كانت الصلاحية الذرية غير ممنوحة.
 */
export function requireAtomicPermission(key: AtomicPermissionKey) {
  return t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    if (canonicalOperationAllowed(ctx.user, path)) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const atomic = (ctx.user as any).resolvedAtomicPermissions as AtomicPermissionsMap | undefined;
    if (atomic && atomic[key] === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "إجراء غير مصرّح به",
          why: `صلاحية المفتاح الذري (${key}) محظورة لحسابك`,
          doThis: "راجع مسؤول النظام أو المشرف لتوسيع صلاحياتك",
        }),
      });
    }
    if (ctx.user.role === "admin") {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (atomic) {
      if (atomic[key] !== true) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "إجراء غير مصرّح به",
            why: `صلاحية المفتاح الذري (${key}) غير ممنوحة لحسابك`,
            doThis: "راجع مسؤول النظام أو مدير الفرع لتوسيع صلاحياتك",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    // Fallback توافقي عند غياب الخريطة الذرية
    const def = ATOMIC_PERMISSION_DEFINITIONS.find((d) => d.key === key);
    if (def) {
      const override = (ctx.user as any).permissionsOverride as Record<string, AccessLevel> | null;
      const map = resolvePermissions(ctx.user.role as RoleKey, override);
      const level = map[def.legacyModule] ?? "NONE";
      const needsFull =
        def.standardAction === "create" ||
        def.standardAction === "edit" ||
        def.standardAction === "cancel" ||
        def.standardAction === "approve";
      const allowed = level === "FULL" || (!needsFull && level === "READ");
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "إجراء غير مصرّح به",
            why: `صلاحية الوحدة الكلاسيكية غير كافية للمفتاح (${key})`,
            doThis: "راجع مسؤول النظام أو مدير الفرع لتوسيع صلاحياتك",
          }),
        });
      }
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  });
}

/** إنفاذ وحدة بمستوى وصول — يستخدم الخريطة المحسوبة (قالب + override). */
export function requireModule(moduleKey: string, minLevel: AccessLevel) {
  return t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    const isRefundRailPreflight =
      moduleKey === "treasury" &&
      minLevel === "READ" &&
      (path === "refundRails.preflight" || path === "preflight");
    const isCustomizableRecipeLineOptions =
      moduleKey === "products" &&
      minLevel === "READ" &&
      (path === "production.recipes.customizableLineOptions" ||
        path === "recipes.customizableLineOptions");
    const canonicalPath = isRefundRailPreflight
      ? "refundRails.preflight"
      : isCustomizableRecipeLineOptions
        ? "production.recipes.customizableLineOptions"
        : path;
    if (canonicalOperationAllowed(ctx.user, canonicalPath)) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (ctx.user.role === "admin") {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const override = (ctx.user as any).permissionsOverride as Record<string, AccessLevel> | null;
    const map = resolvePermissions(ctx.user.role as RoleKey, override);
    const level = map[moduleKey] ?? "NONE";
    const stationCatalogReadAllowed =
      isCustomizableRecipeLineOptions &&
      (["workorders", "pos", "sales"] as const).some((stationKey) => {
        const stationLevel = map[stationKey] ?? "NONE";
        return stationLevel === "FULL" || stationLevel === "READ";
      });
    const isGiftCancelByDigitalWriter =
      moduleKey === "gifts" &&
      minLevel === "FULL" &&
      (path === "gifts.cancelGift" || path === "cancelGift") &&
      (map["digital_cards"] ?? "NONE") === "FULL";
    const allowed =
      level === "FULL" ||
      (minLevel === "READ" && level === "READ") ||
      stationCatalogReadAllowed ||
      isGiftCancelByDigitalWriter ||
      (isRefundRailPreflight && returnOperationsAllowed(ctx.user));
    if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  });
}

/**
 * بوّابة الوحدة الموحّدة (٦/٧/٢٦) — إصلاح «فتحتُ صلاحيات لحساب ولم تُطبَّق»:
 * كانت requireRole تُنفَّذ قبل requireModule وترفض أي دور خارج قائمتها حتى لو مُنح
 * الوحدة صراحةً عبر مصفوفة الصلاحيات (override فردي أو دور مخصّص) ⇒ المنح ميت.
 * القاعدة الآن (moduleAccessAllowed في shared/permissions — مشتركة مع الواجهة):
 * admin يمرّ؛ دور القائمة يمرّ إن حقّقت خريطته المحلولة المستوى (F2 كما هو)؛
 * دور خارج القائمة يمرّ فقط بمنح **صريح** للوحدة بالمستوى المطلوب.
 * ملاحظة أمنية: المنح الصريح FULL يفتح كل إجراءات الوحدة (بما فيها ما كان مديرياً
 * كالإلغاءات) — هذا هو معنى «كامل» المعروض للمالك في المصفوفة، والمنح قرار أدمن.
 */
export function requireModuleGate(allowedRoles: readonly string[], moduleKey: string, minLevel: AccessLevel) {
  return t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    if (canonicalOperationAllowed(ctx.user, path)) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (ctx.user.role === "admin") {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }

    const override = (ctx.user as { permissionsOverride?: unknown }).permissionsOverride as
      | Record<string, AccessLevel>
      | null
      | undefined;
    const gateAllowed = moduleAccessAllowed(ctx.user.role, override, moduleKey, minLevel, allowedRoles);
    if (!gateAllowed) {
      throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  });
}

/** إدارة هويات المستخدمين: admin فعلي + بوابة users/FULL صريحة لأدوات الجرد الساكن. */
export const usersAdminProcedure = auditedProcedure
  .use(requireAdmin)
  .use(requireModuleGate(["admin"], "users", "FULL"));

/** إعدادات حاكمة على مستوى الشركة: admin فعلي + settings/FULL + 2FA، لا مدير فرع ولو مُنح override. */
export const settingsAdminProcedure = auditedProcedure
  .use(requireAdmin)
  .use(requireModuleGate(["admin"], "settings", "FULL"));

/** قراءة الهوية المؤسسية للمنشأة: متاحة لجميع مستخدمي المنشأة المصادق عليهم (تُستعمل في ترويسات الطباعة والمستندات وواجهة التطبيق). */
export const companyProfileReadProcedure = protectedProcedure;

/** عمليات إدارية/مالية: المدير فأعلى (توافق خلفي كامل). */
export const managerProcedure = auditedProcedure.use(requireRole("manager"));

/**
 * RBAC-REPORTS (تدقيق ٢/٧ + ٦/٧): بوّابة الوحدة الموحّدة على التقارير — تُعامَل «reports»
 * كأي وحدة أخرى عبر requireModuleGate: الأدوار المالية القالبية (manager/accountant/auditor)
 * تمرّ بخريطتها، وأي دور آخر يمرّ **بمنحٍ صريح** فقط (override reports≥READ) — يفتح شكوى المالك
 * «فتحتُ الصلاحية ولم تُطبَّق».
 * ⚠️ حاسم: لا نُسقِط بوّابة الدور إلى requireModule العاري — إذ يفتح ذلك تقارير التكلفة/الربح
 * (P&L/الأستاذ/تقييم المخزون) لقوالب warehouse/purchasing/user (reports=READ، canSeeCost=false)
 * فيخرق ثابت «حجب التكلفة عن غير أدواره» (§٥، مراجعة عدائية ٦/٧). القائمة تُبقي القالب الافتراضي
 * لتلك الأدوار محجوباً، ويظلّ المنح الصريح قرار المالك الواعي (لا وحدة «تكلفة» منفصلة في المصفوفة).
 */
export const reportViewerProcedure = auditedProcedure
  .use(requireModuleGate(["manager", "accountant", "auditor"], "reports", "READ"))
  .use(async ({ ctx, getRawInput, next }) => {
    // عزل الفرع: المالك/الأدمن يعبُران أي فرع؛ غير العابر (بما فيه مدير الفرع) يُرفَض إن طلب فرعاً
    // غير فرعه (أثر forensic صريح بدل قصٍّ صامت) — مرآةٌ لِمنطق managerBranchScopedProcedure.
    const canCross = Boolean(ctx.user && canCrossBranches(ctx.user));
    if (!ctx.user || canCross) {
      return next({
        ctx: {
          ...ctx,
          canCrossBranches: true,
          scopedBranchId: undefined as number | undefined,
        },
      });
    }
    if (ctx.user.branchId == null) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عرض التقارير",
          why: "حسابك غير مرتبط بفرع مُسنَد",
          doThis: "راجع الإدارة لإسناد فرع لحسابك ثم أعد المحاولة",
        }),
      });
    }
    const userBranchId = Number(ctx.user.branchId);
    const raw = (await getRawInput()) as { branchId?: number | string | null } | undefined;
    const requestedBranch = raw?.branchId;
    if (requestedBranch != null && Number(requestedBranch) !== userBranchId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن قراءة بيانات فرع آخر" });
    }
    return next({
      ctx: {
        ...ctx,
        canCrossBranches: false,
        scopedBranchId: userBranchId,
      },
    });
  });
export const managerBranchScopedProcedure = managerProcedure.use(async ({ ctx, getRawInput, next }) => {
  if (canCrossBranches(ctx.user)) return next({ ctx });
  // G7 (تدقيق ٢٣/٦/٢٦): `input` في middleware يَأتي parsed بعد `.input()` فقط. هذا middleware
  // يُسجَّل قبل `.input()` ⇒ `input` كان `undefined` دائماً والفحص يَمرّ صامتاً ⇒ المدير يَطلب
  // فرع آخر فيُعاد له بيانات فرعه (لا تَسريب فعلي بفضل scopedBranchId في الـhandler، لكن لا
  // FORBIDDEN forensic). `getRawInput()` يَصل للحمولة الخام قبل التحليل ⇒ الفحص يَعمل بحقّ.
  const raw = (await getRawInput()) as { branchId?: number | string | null } | undefined;
  const requestedBranch = raw?.branchId;
  if (requestedBranch != null && Number(requestedBranch) !== Number(ctx.user.branchId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "مدير الفرع لا يَستطيع قراءة بيانات فرع آخر" });
  }
  return next({ ctx });
});
// G3 (تدقيق ١٩/٦/٢٦): الكاشير والمخزن **يجب** أن يكون لهما فرع مُسنَد — لا معنى
// لتشغيل وردية/استلام بضاعة بلا فرع. كان غياب الفحص يتفاعل مع `?? 1` في الراوترات
// فيصبح المستخدم بلا فرع يكتب صامتاً على الفرع رقم ١ (IDOR). **المالك/الأدمن وحدهما**
// مستثنيان (عبور الفروع)؛ مدير الفرع صار مقيَّداً بفرعه — قرار المالك ١٢/٨/٢٦.
const requireOwnBranch = t.middleware(async ({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  // المالك/الأدمن يعبُران الفروع. قرار المالك ١٢/٨: مدير الفرع لم يعُد عابراً — يسقط لفحص «فرعٌ مُسنَد»
  // كالكاشير. **فرضُ فرعه في الكتابة يتمّ داخل الـhandler** (elevated=admin في كل مسار) لا هنا؛ لا نرفض
  // input.branchId الأجنبيّ في هذه البوّابة حفاظاً على سلوك «القصر الصامت على الفرع» القائم للكاشير/المخزن
  // (رفضٌ هنا كان يكسر تدفّقاتٍ مشروعة تمرّر branchId الجهاز — كاشير الأوفلاين/فتح الوردية).
  if (canCrossBranches(ctx.user)) return next({ ctx: { ...ctx, user: ctx.user } });
  if (ctx.user.branchId == null) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/** عمليات البيع/الصندوق: الكاشير فأعلى (مع فحص branchId إلزامي لغير المدير). */
export const cashierProcedure = auditedProcedure.use(requireRole("cashier", "manager")).use(requireOwnBranch);
/** عمليات المخزون: أمين المخزن فأعلى (مع فحص branchId إلزامي لغير المدير). */
export const warehouseProcedure = auditedProcedure.use(requireRole("warehouse", "manager")).use(requireOwnBranch);
// ش٢: حُذف `workOrderExecProcedure` (المفرد) — كان مُصدَّراً ميّتاً (مرجعه الوحيد تعليقٌ في
// workOrderRouter.ts:391، صفر استعمال فعليّ). المستعمَل هو `workordersExecProcedure` (الجمع، عبر
// moduleProcedure/workorders). إبقاء ميّتٍ يمنح cashier/print_operator وصولاً ثابتاً يتجاوز خريطة
// workorders = خطرُ ربطٍ مستقبليّ صامت يخرق النموذج الموحّد.

/** هل يُسمح لهذا الدور برؤية التكلفة/هامش الربح؟ (يشمل المحاسب الآن). */
export const canSeeCost = (role: string) => _canSeeCost(role);

export { assertCostAuthorized, canSeeCostForUser };

/**
 * هل يُسمح لهذا المستخدم برؤية أرقام التقارير المالية (AR/إيراد)؟ — **نفس بوّابة**
 * `reportViewerProcedure` بالضبط عبر `moduleAccessAllowed` (قائمة manager/accountant/auditor +
 * منح صريح reports≥READ لأي دور آخر). مستعملة حين يكون endpoint نفسه متاحاً للجميع لكن **جزءاً**
 * من حمولته ماليّاً يجب حجبه عن أدوار reports=NONE (dashboardMetrics: overdueAR/salesPulse) —
 * فلا نُسقِط الإجراء كلّه إلى reportViewerProcedure (يُخفي lowStock التشغيليّ عن الكاشير/المخزن).
 * ملاحظة أمنية: هذا قرار خادميّ — الواجهة تعيد الفحص نفسه لإخفاء البطاقة، لكن الخادم هو الحاجز.
 */
export function canViewReports(user: OperationUser): boolean {
  if (hasOperationPolicy(user)) {
    return ["reports.dashboardMetrics", "reports.treasurySummary", "reports.financialPosition", "reports.profitAndLoss", "reports.salesReport"]
      .some((path) => canonicalOperationAllowed(user, path) === true);
  }
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  return moduleAccessAllowed(user.role, override, "reports", "READ", ["manager", "accountant", "auditor"]);
}

// ─── عزل الفروع (منع IDOR عبر branchId) ─────────────────────────────────
// F1 (تدقيق ١٤/٦/٢٦): استُبدِل magic value `-1` برميٍ صريح لـFORBIDDEN حين يحاول
// مستخدم غير-elevated الوصول وهو بلا فرع مُسنَد. كان `-1` يجعل الاستعلامات تُرجع
// `[]` صامتاً (المستخدم يرى «لا بيانات» بدل «ممنوع») ⇒ لا أثر forensic + سلوك مضلّل.
// الآن: المسار آمن، والـauthz failure يُسجَّل في pino عبر errorFormatter (F5).
export const branchScopedProcedure = protectedProcedure.use(({ ctx, next, path }) => {
  // قرار المالك (١٢/٨/٢٦): عزل مدير الفرع. **فصلُ مُسنَدَين** كانا مدموجَين في «elevated» واحد:
  //   • crossBranch (عبور الفروع) = المالك/الأدمن فقط ⇒ scopedBranchId=null (كلّ الفروع).
  //     كان المدير هنا ⇒ يرى كلّ الفروع؛ الآن يُقيَّد بفرعه المُسنَد (scopedBranchId=فرعه).
  //   • supervisor (يرى كلّ سجلّات فرعه لا ما أنشأه هو فقط) = المالك/الأدمن **والمدير**.
  const crossBranch = canCrossBranches(ctx.user);
  const operation = getOperationPermission(path);
  const supervisor =
    hasOperationPolicy(ctx.user) &&
    !ctx.user.isOwner &&
    operation?.supportsRecordScope === true
      ? operationRecordScope(ctx.user, path) === "BRANCH"
      : crossBranch ||
        ctx.user.role === "manager" ||
        ctx.user.role === "accountant" ||
        ctx.user.role === "auditor";
  if (!crossBranch && ctx.user.branchId == null) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
  }
  const scopedBranchId = crossBranch ? null : Number(ctx.user.branchId);
  // ─── عزل سجلّات الموظف («يرى ما يخصّه فقط») — سياسة المالك (٢٤/٦/٢٦) ───
  // غير المشرفين (كاشير/مندوب/فني…) يرون ما أنشأوه فقط في القوائم الترانزاكشنية
  // (فواتير/عروض/مصروفات/حركات مخزون/أوامر شغل). المالك/الأدمن/المدير = null = كلّ سجلّات النطاق
  // (المدير مشرفُ فرعه فيرى سجلّات موظّفيه داخل فرعه). لا يشمل الكتالوج المشترك (منتجات/عملاء/موردون).
  const scopedOwnerId = supervisor ? null : Number(ctx.user.id);
  return next({ ctx: { ...ctx, scopedBranchId, scopedOwnerId } });
});

// ─── F2 (تدقيق ٢/٧) + بوّابة المنح الصريح (٦/٧) — إجراءات module-gated ─────────
// F2: خريطة الدور (قالب + override) تُنفَّذ على أدوار القائمة (override مُقيِّد يُطاع).
// ٦/٧: أي دور خارج القائمة مُنح الوحدة **صراحةً** بالمستوى المطلوب يمرّ أيضاً
// (requireModuleGate أعلاه) — كان requireRole يرفضه قبل استشارة المنح إطلاقاً.
// توسيعات قوائم مستهدفة (وعود قوالب كانت مكسورة): purchasing⇐المشتريات/الموردون،
// accountant⇐الخزينة/إدخال المصروفات، sales_rep⇐كتابة العملاء الأساسية،
// warehouse⇐كتابة الموردين. الاصطلاح: query ⇒ READ، mutation ⇒ FULL.

/** بوّابة وحدة + إلزام فرع مُسنَد لغير admin/manager (G3) — الأساس لكل إجراءات الكتابة أدناه. */
function moduleProcedure(allowedRoles: readonly string[], moduleKey: string, minLevel: AccessLevel) {
  return auditedProcedure.use(requireModuleGate(allowedRoles, moduleKey, minLevel)).use(requireOwnBranch);
}

// pos (نقطة بيع خدمات الطباعة — printPos)
export const posCashierProcedure = moduleProcedure(["cashier", "manager"], "pos", "FULL");
// sales
export const salesReadProcedure = branchScopedProcedure.use(requireModule("sales", "READ"));
export const salesCashierProcedure = moduleProcedure(["cashier", "manager"], "sales", "FULL");
export const salesManagerProcedure = moduleProcedure(["manager"], "sales", "FULL");

/**
 * التحقق من صلاحية كاشير الاستقبال أو التجزئة أو الطباعة لتنفيذ المرتجعات والإلغاء:
 * تقبل كاشير المبيعات (sales: FULL) أو كاشير/مشغّل محطة الاستقبال (workorders: FULL) أو كاشير خدمات الطباعة (pos: FULL).
 */
export function returnOperationsAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
  atomicPermissions?: unknown;
  resolvedAtomicPermissions?: AtomicPermissionsMap;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  const salesAllowed = moduleAccessAllowed(user.role, override, "sales", "FULL", ["cashier", "manager"]);
  const receptionAllowed = moduleAccessAllowed(user.role, override, "workorders", "FULL", ["cashier", "manager", "print_operator"]);
  const printPosAllowed = moduleAccessAllowed(user.role, override, "pos", "FULL", ["cashier", "manager", "print_operator"]);
  const moduleAllowed = salesAllowed || receptionAllowed || printPosAllowed;
  const atomic =
    user.resolvedAtomicPermissions ??
    (user.atomicPermissions as Record<string, boolean> | null | undefined);
  if (atomic) {
    const rawAtomic = user.atomicPermissions as Record<string, boolean> | null | undefined;
    const roleAtomic = (user as { customRoleAtomicPermissions?: Record<string, boolean> | null }).customRoleAtomicPermissions;
    const hasCustomRole = Boolean(
      (user as { customRoleKey?: string | null; customRoleId?: number | null }).customRoleKey ||
        (user as { customRoleId?: number | null }).customRoleId,
    );
    const isBridgedLegacyStation =
      !hasCustomRole &&
      (user.role === "user" || user.role === "print_operator") &&
      moduleAllowed;
    const returnRevoked = isBridgedLegacyStation
      ? rawAtomic?.["pos.return.create"] === false
      : hasCustomRole && roleAtomic !== undefined
        ? rawAtomic?.["pos.return.create"] === false || roleAtomic?.["pos.return.create"] === false
        : atomic["pos.return.create"] === false;
    const voidRevoked = isBridgedLegacyStation
      ? rawAtomic?.["pos.invoice.void"] === false
      : hasCustomRole && roleAtomic !== undefined
        ? rawAtomic?.["pos.invoice.void"] === false || roleAtomic?.["pos.invoice.void"] === false
        : atomic["pos.invoice.void"] === false;
    if (returnRevoked && voidRevoked) {
      return false;
    }
  }
  return moduleAllowed;
}

/**
 * إجراء المرتجعات الموحّد (كاشير مبيعات أو مشغّل استقبال أو كاشير طباعة بفرع مُسنَد).
 * يمنح الوصول لمسارات المرتجعات والإلغاء لفواتير الفرع.
 */
export const returnsProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (canonicalOperationAllowed(ctx.user, path)) {
        assertSessionSecurityReady(ctx.user, path);
        return next({ ctx: { ...ctx, user: ctx.user } });
      }
      if (!returnOperationsAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر الوصول لعمليات المرتجعات",
            why: "صلاحيات غير كافية لهذا الإجراء — يتطلب صلاحية كاشير المبيعات أو مشغّل الاستقبال أو كاشير الطباعة",
            doThis: "تأكد من تسجيل الدخول بحساب كاشير (تجزئة، استقبال، أو طباعة) أو راجع مدير الفرع",
          }),
        });
      }
      const atomic =
        ((ctx.user as any).resolvedAtomicPermissions as AtomicPermissionsMap | undefined) ??
        ((ctx.user as any).atomicPermissions as Record<string, boolean> | null | undefined);
      const rawAtomic = (ctx.user as any).atomicPermissions as Record<string, boolean> | null | undefined;
      const roleAtomic = (ctx.user as any).customRoleAtomicPermissions as Record<string, boolean> | null | undefined;
      const hasCustomRole = Boolean(
        (ctx.user as { customRoleKey?: string | null; customRoleId?: number | null }).customRoleKey ||
          (ctx.user as { customRoleId?: number | null }).customRoleId,
      );
      const isBridgedLegacyStation =
        !hasCustomRole &&
        (ctx.user.role === "user" || ctx.user.role === "print_operator");
      if (atomic) {
        const voidRevoked = isBridgedLegacyStation
          ? rawAtomic?.["pos.invoice.void"] === false
          : hasCustomRole && roleAtomic !== undefined
            ? rawAtomic?.["pos.invoice.void"] === false || roleAtomic?.["pos.invoice.void"] === false
            : atomic["pos.invoice.void"] === false;
        if (path?.endsWith("cancel") && voidRevoked) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "إلغاء الفاتورة غير مصرّح به",
              why: "تم حظر صلاحية إلغاء الفواتير (pos.invoice.void) لحسابك صراحة",
              doThis: "راجع مسؤول النظام أو المشرف لإلغاء الفاتورة",
            }),
          });
        }
        const returnRevoked = isBridgedLegacyStation
          ? rawAtomic?.["pos.return.create"] === false
          : hasCustomRole && roleAtomic !== undefined
            ? rawAtomic?.["pos.return.create"] === false || roleAtomic?.["pos.return.create"] === false
            : atomic["pos.return.create"] === false;
        if (
          (path?.endsWith("create") || path?.includes("Refund") || path?.includes("Return")) &&
          returnRevoked
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "إصدار المرتجع غير مصرّح به",
              why: "تم حظر صلاحية إنشاء المرتجعات (pos.return.create) لحسابك صراحة",
              doThis: "راجع مسؤول النظام أو المشرف لإصدار المرتجع",
            }),
          });
        }
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);

export const returnsCashierProcedure = returnsProcedure;
export const salesOrReceptionCashierProcedure = returnsProcedure;

export function sellingStationAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  return (
    moduleAccessAllowed(user.role, override, "sales", "FULL", ["cashier", "manager"]) ||
    moduleAccessAllowed(user.role, override, "workorders", "FULL", ["cashier", "manager", "print_operator"]) ||
    moduleAccessAllowed(user.role, override, "pos", "FULL", ["cashier", "manager", "print_operator"])
  );
}

export const sellingStationProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (!canonicalOperationAllowed(ctx.user, path) && !sellingStationAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر طلب اعتماد المدير",
            why: FORBIDDEN_MSG,
            doThis: "سجّل الدخول بحساب كاشير نشط (تجزئة أو استقبال أو طباعة) أو مدير الفرع",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);

export function returnsReadAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
  atomicPermissions?: unknown;
  resolvedAtomicPermissions?: AtomicPermissionsMap;
}): boolean {
  if (user.role === "admin") return true;
  if (returnOperationsAllowed(user)) return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  return moduleAccessAllowed(user.role, override, "sales", "READ", [
    "manager",
    "accountant",
    "auditor",
    "cashier",
  ]);
}

export const returnsReadProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (!canonicalOperationAllowed(ctx.user, path) && !returnsReadAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض سجل المرتجعات",
            why: FORBIDDEN_MSG,
            doThis: "تأكد من امتلاك صلاحية المبيعات أو محطة الكاشير أو المراجعة المالية",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);

export function quotationsWriteAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  if (override?.sales === "NONE") return false;
  return (
    moduleAccessAllowed(user.role, override, "sales", "FULL", ["manager"]) ||
    (hasModuleAccess(user.role, override, "sales", "READ") &&
      moduleAccessAllowed(user.role, override, "crm", "FULL", ["manager", "sales_rep"]))
  );
}

export const quotationsWriteProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (!canonicalOperationAllowed(ctx.user, path) && !quotationsWriteAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إدارة عرض السعر",
            why: FORBIDDEN_MSG,
            doThis: "يتطلب الإجراء صلاحية مدير المبيعات أو مندوب المبيعات المخوّل بإدارة الزبائن",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);
/**
 * طلب تصحيح فاتورة من محرّر البيع: مبيعات FULL، أو محطة استقبال workorders:FULL، مع
 * products:READ لأن المحرّر الأصلي يحمّل وحدات الكتالوج وأسعاره لإعادة بناء السطور.
 * لا تمنح هذه البوابة إنشاء بيعٍ مباشر؛ استعمالها محصور بنقاط التصحيح ومحاولة فرق الدفع.
 * branchScoped يضيف عزل الفرع والموظف، وinvoiceCorrectionScope يقصّ موظف الاستقبال على
 * فواتير ورديات RECEPTION حصراً داخل الخدمة نفسها.
 */
export const salesCorrectionProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: appErrorMessage({
          what: "تعذّر فتح تعديل الفاتورة",
          why: UNAUTHED_ERR_MSG,
          doThis: "سجّل الدخول ثم أعد فتح شاشة الاستقبال أو المبيعات",
        }),
      });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const map = resolvePermissions(ctx.user.role as RoleKey, override);
    const salesFull = map.sales === "FULL";
    const receptionFull = map.workorders === "FULL";
    const productsReadable = map.products === "READ" || map.products === "FULL";
    const delegated = canonicalOperationAllowed(ctx.user, path);
    if (!delegated && ctx.user.role !== "admin" && (!productsReadable || (!salesFull && !receptionFull))) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر فتح تعديل الفاتورة",
          why: FORBIDDEN_MSG,
          doThis: "اطلب من المدير منحك وصول المبيعات الكامل أو صلاحية الاستقبال، مع قراءة المنتجات",
        }),
      });
    }
    assertTwoFactorEnrolled(ctx.user, path);
    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
        invoiceCorrectionScope:
          delegated || salesFull || ctx.user.role === "admin"
            ? ("sales" as const)
            : ("reception" as const),
      },
    });
  }),
);

/**
 * محاولة وتأكيد الدفع الإلكتروني الخارجي لـ sales.initiateExternalPayment / confirmExternalPayment:
 * - مبيعات FULL أو admin/delegated ⇒ scope = "sales" (POS و SALES_COLLECTION)
 * - محطة استقبال workorders:FULL مع products:READ/FULL ⇒ scope = "collection_only" (SALES_COLLECTION فقط)
 * - مندوبي المبيعات reservations:FULL || crm:FULL مع products:READ/FULL ⇒ scope = "collection_only" (SALES_COLLECTION فقط)
 */
export const salesExternalPaymentProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: appErrorMessage({
          what: "تعذّر بدء الدفع الإلكتروني",
          why: UNAUTHED_ERR_MSG,
          doThis: "سجّل الدخول ثم أعد المحاولة",
        }),
      });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const map = resolvePermissions(ctx.user.role as RoleKey, override);
    const salesFull = map.sales === "FULL";
    const receptionFull = map.workorders === "FULL";
    const repCollection = map.reservations === "FULL" || map.crm === "FULL";
    const productsReadable = map.products === "READ" || map.products === "FULL";
    const delegated = canonicalOperationAllowed(ctx.user, path);
    const allowed =
      delegated ||
      ctx.user.role === "admin" ||
      salesFull ||
      (productsReadable && (receptionFull || repCollection));
    if (!allowed) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تنفيذ الدفع الإلكتروني",
          why: FORBIDDEN_MSG,
          doThis: "يتطلب الإجراء صلاحية المبيعات الكاملة أو الاستقبال أو الحجوزات والعملاء مع قراءة المنتجات",
        }),
      });
    }
    assertTwoFactorEnrolled(ctx.user, path);
    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
        externalPaymentScope:
          ctx.user.role === "admin" ||
          salesFull ||
          canonicalOperationAllowed(ctx.user, "sales.create")
            ? ("sales" as const)
            : ("collection_only" as const),
      },
    });
  }),
);
/**
 * مقارنة طلب التصحيح في شاشة الاعتماد: مراجع المبيعات لا يحتاج صلاحية كتالوج مستقلة،
 * بينما موظف الاستقبال الذي يراجع طلبه يبقى محتاجاً قراءة المنتجات كما في شاشة التحرير.
 */
export const salesCorrectionComparisonProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const map = resolvePermissions(ctx.user.role as RoleKey, override);
    const salesFull = map.sales === "FULL";
    const receptionWithCatalog = map.workorders === "FULL"
      && (map.products === "READ" || map.products === "FULL");
    const delegated = canonicalOperationAllowed(ctx.user, path);
    if (!delegated && ctx.user.role !== "admin" && !salesFull && !receptionWithCatalog) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر فتح مقارنة التعديل",
          why: FORBIDDEN_MSG,
          doThis: "اطلب صلاحية اعتماد المبيعات أو صلاحية الاستقبال مع قراءة المنتجات",
        }),
      });
    }
    assertTwoFactorEnrolled(ctx.user, path);
    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
        invoiceCorrectionScope:
          delegated || salesFull || ctx.user.role === "admin"
            ? ("sales" as const)
            : ("reception" as const),
      },
    });
  }),
);
// عرض/طباعة فاتورةٍ واحدة (طلب المالك — خدمة العملاء تطبع/تعيد طباعة فواتيرها): يسمح بـsales≥READ
// **أو** صلاحية الاستقبال (workorders:FULL). مشغّل الاستقبال يُنشئ الفواتير فيطبعها، بلا فتح وحدة
// المبيعات كاملةً (عروض الأسعار تبقى محميّة على salesReadProcedure). محميّة بالفرع (branchScoped +
// فلتر الفرع داخل الاستعلام يُرجِع null لفاتورة فرعٍ آخر ⇒ لا IDOR). دورٌ-محايد: يعمل لأيّ دور استقبال.
export function invoiceViewScopeForUser(
  user: OperationUser,
  path = "sales.get",
): InvoiceScope | null {
  if (user.role === "admin" || user.isOwner) return "sales";
  if (hasOperationPolicy(user)) {
    if (!canonicalOperationAllowed(user, path)) return null;
    if (
      canonicalOperationAllowed(user, "sales.get") &&
      operationRecordScope(user, "sales.get") === "BRANCH"
    ) {
      return "sales";
    }
    const holder = user as {
      customRoleKey?: string | null;
      persistedPermissionsOverride?: Record<string, AccessLevel> | null;
    };
    if (
      user.role === "manager" ||
      user.role === "accountant" ||
      user.role === "auditor" ||
      canonicalOperationAllowed(user, "sales.create") ||
      canonicalOperationAllowed(user, "reports.salesReport")
    ) {
      return "sales";
    }
    if (holder.customRoleKey === "reception_clerk") return "reception";
    if (holder.customRoleKey === "print_cashier") return "print";
    if (canonicalOperationAllowed(user, "quotations.list")) return "sales";
    if (
      canonicalOperationAllowed(user, "workOrders.receptionCheckout") ||
      canonicalOperationAllowed(user, "workOrders.list")
    ) {
      return "reception";
    }
    if (canonicalOperationAllowed(user, "printPos.createSale")) return "print";
    return "sales";
  }
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  const map = resolvePermissions(user.role as RoleKey, override);
  if (map.sales === "FULL" || map.sales === "READ") return "sales";
  if (map.workorders === "FULL") return "reception";
  // ١٨/٨: كاشير الطباعة (`pos:FULL`, `sales:NONE`) لم يكن يفتح **حتى فاتورته المفردة** — نطاقه
  // كان null. نطاقٌ ثالثٌ يحصره في فواتير وردية PRINT_SERVICES: يرى ما أصدره، ولا يُفتَح له
  // بابٌ على مبيعات التجزئة ولا على عروض الأسعار (تبقى على salesReadProcedure).
  if (map.pos === "FULL") return "print";
  return null;
}

/**
 * نطاق قناة الفاتورة لعمليات التحري والمسح في المرتجعات:
 * يحصر كاشير الاستقبال (`reception_clerk` أو `workorders:FULL` دون `sales:FULL`) في فواتير الاستقبال،
 * وكاشير الطباعة (`print_cashier` أو `pos:FULL` دون `sales:FULL` و`workorders:FULL`) في فواتير الطباعة،
 * فلا تُسرد فواتير التجزئة والقنوات الأخرى عبر `forensicTrace`.
 */
export function returnInvoiceScopeForUser(
  user: OperationUser,
  path = "returns.forensicTrace",
): InvoiceScope | null {
  if (user.role === "admin" || user.isOwner) return "sales";
  if (hasOperationPolicy(user) && !canonicalOperationAllowed(user, path)) return null;
  // Explicit branch-wide invoice access also applies when opening that invoice
  // for an already granted return action; station channels must not re-hide it.
  if (hasOperationPolicy(user) && canonicalOperationAllowed(user, "sales.get") &&
    operationRecordScope(user, "sales.get") === "BRANCH") return "sales";
  const persistedHolder = user as {
    persistedPermissionsOverride?: Record<string, AccessLevel> | null;
    customRoleKey?: string | null;
  };
  const override =
    persistedHolder.persistedPermissionsOverride !== undefined
      ? persistedHolder.persistedPermissionsOverride
      : (user.permissionsOverride as Record<string, AccessLevel> | null | undefined);
  if (
    moduleAccessAllowed(user.role, override, "sales", "FULL", ["cashier", "manager"]) ||
    canonicalOperationAllowed(user, "sales.create")
  ) {
    return "sales";
  }
  const customKey = persistedHolder.customRoleKey;
  if (customKey === "reception_clerk") return "reception";
  if (customKey === "print_cashier") return "print";
  if (customKey === "retail_cashier" && override?.sales !== "NONE") return "sales";
  if (moduleAccessAllowed(user.role, override, "workorders", "FULL", ["cashier", "manager", "print_operator"])) {
    return "reception";
  }
  if (moduleAccessAllowed(user.role, override, "sales", "READ", ["cashier", "manager", "accountant"])) {
    return "sales";
  }
  if (moduleAccessAllowed(user.role, override, "pos", "FULL", ["cashier", "manager", "print_operator"])) {
    return "print";
  }
  return invoiceViewScopeForUser(user, path);
}

/**
 * نطاق رؤية الفواتير — ثلاثة أوجه لبابٍ واحد:
 *  · `sales`     — وحدة المبيعات (مدير/محاسب/كاشير تجزئة/موظف استقبال بعد 0148): بلا حصر قناة.
 *  · `reception` — صلاحية الاستقبال (`workorders:FULL`): فواتير وردية RECEPTION وحدها.
 *  · `print`     — كاشير الطباعة (`pos:FULL`): فواتير وردية PRINT_SERVICES وحدها.
 */
export type InvoiceScope = "sales" | "reception" | "print";

/**
 * بوّابة **قوائم** الفواتير (١٨/٨) — كانت البوّابة المزدوجة مُطبَّقةً على المستند المفرد
 * (`invoiceViewProcedure`) ولم تُطبَّق قطّ على قائمة: `sales.list` على `salesReadProcedure`
 * وحده ⇒ فنّي المطبعة وكاشير الطباعة (`sales:NONE`) يتلقّون ٤٠٣، وموظف الاستقبال يمرّ بحكم
 * منحةٍ لاحقة (هجرة 0148) لا بحكم التصميم. الآن القائمة والمستند على **نفس المفردة**، ونطاقُ
 * القائمة يُحقن في السياق فتُقصّه شروط الاستعلام (مرآة `sales.get` حرفياً).
 *
 * البديل المرفوض: منح `sales:READ` لأدوار الطباعة عبر هجرةٍ كـ0148 — يفتح **عروض الأسعار**
 * (`quotationRouter` جالسٌ على `salesReadProcedure`) وهو تسريبٌ أُغلق عمداً.
 */
export const invoiceListProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    const invoiceListScope = invoiceViewScopeForUser(ctx.user, path);
    if (!invoiceListScope) throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    return next({ ctx: { ...ctx, user: ctx.user, invoiceListScope } });
  }),
);

export const invoiceViewProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    if (!invoiceViewScopeForUser(ctx.user, path)) {
      throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    }
    return next({ ctx: { ...ctx, user: ctx.user } });
  }),
);
// purchases — «مسؤول مشتريات» قالبه purchases=FULL ووصفه المعلن «أوامر شراء وموردون».
export const purchasesReadProcedure = branchScopedProcedure.use(requireModule("purchases", "READ"));
export const purchasesManagerProcedure = moduleProcedure(["manager", "purchasing"], "purchases", "FULL");

export const supplierPaymentsSharedQueueProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    const opUser = ctx.user as OperationUser;
    if (ctx.user.role === "admin" || ctx.user.isOwner) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (hasOperationPolicy(opUser)) {
      const allowed =
        operationDecision(opUser, path).allowed ||
        operationDecision(opUser, "supplierPayments.decidePayment").allowed ||
        operationDecision(opUser, "supplierPayments.decideRefund").allowed;
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر الوصول لطابور دفعات الموردين",
            why: "لا يحمل حسابك تفويض اعداد دفعات المشتريات ولا تفويض مراجعة الخزينة",
            doThis: "اطلب من مسؤول النظام تفعيل صلاحية المشتريات او صلاحية اعتماد الخزينة",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const purchasesAllowed = moduleAccessAllowed(
      ctx.user.role,
      override,
      "purchases",
      "FULL",
      ["manager", "purchasing"],
    );
    const treasuryAllowed = moduleAccessAllowed(
      ctx.user.role,
      override,
      "treasury",
      "FULL",
      ["manager", "accountant"],
    );
    if (!purchasesAllowed && !treasuryAllowed) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر الوصول لطابور دفعات الموردين",
          why: "يتطلب الاجراء صلاحية المشتريات الكاملة او صلاحية الخزينة الكاملة للمحاسب والمدير",
          doThis: "راجع مسؤول النظام لمنحك صلاحية المشتريات او الخزينة المناسبة",
        }),
      });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  }),
);

export const supplierPaymentsSharedSourcesProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    const opUser = ctx.user as OperationUser;
    if (ctx.user.role === "admin" || ctx.user.isOwner) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (hasOperationPolicy(opUser)) {
      const allowed =
        operationDecision(opUser, path).allowed ||
        operationDecision(opUser, "supplierPayments.decidePayment").allowed ||
        operationDecision(opUser, "supplierPayments.decideRefund").allowed;
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر قراءة مصادر دفعات الموردين",
            why: "حسابك غير مفوض بقراءة فواتير وسندات سداد الموردين",
            doThis: "اطلب صلاحية قراءة المشتريات او مراجعة دفعات الموردين من مسؤول النظام",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const purchasesRead = hasModuleAccess(ctx.user.role, override, "purchases", "READ");
    const treasuryFull = moduleAccessAllowed(
      ctx.user.role,
      override,
      "treasury",
      "FULL",
      ["manager", "accountant"],
    );
    if (!purchasesRead && !treasuryFull) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر قراءة مصادر دفعات الموردين",
          why: "يتطلب الاجراء صلاحية قراءة المشتريات او صلاحية الخزينة الكاملة",
          doThis: "اطلب منح صلاحية قراءة المشتريات او الخزينة من مسؤول النظام",
        }),
      });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  }),
);

export function supplierInvoiceApprovalAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  if (override?.purchases === "NONE") return false;
  return (
    moduleAccessAllowed(user.role, override, "purchases", "FULL", ["manager", "purchasing"]) ||
    (hasModuleAccess(user.role, override, "purchases", "READ") &&
      moduleAccessAllowed(user.role, override, "treasury", "FULL", ["accountant"]))
  );
}

export const supplierInvoiceApprovalProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (!canonicalOperationAllowed(ctx.user, path) && !supplierInvoiceApprovalAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر الوصول لمطابقة واعتماد فواتير الموردين",
            why: FORBIDDEN_MSG,
            doThis: "يتطلب الإجراء صلاحية المشتريات أو صلاحية المحاسب والخزينة",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);
// inventory (يشمل production/stocktake — كلاهما يُحرّك المخزون)
export const inventoryReadProcedure = branchScopedProcedure.use(requireModule("inventory", "READ"));
export const inventoryWarehouseProcedure = moduleProcedure(["warehouse", "manager"], "inventory", "FULL");
export const inventoryManagerProcedure = moduleProcedure(["manager"], "inventory", "FULL");
/** إنقاذ مخزني شديد الحساسية: بوابة inventory:FULL ثم admin و2FA مركزياً. */
export const inventoryAdminProcedure = inventoryManagerProcedure.use(requireAdmin);
/** طلبات الإقفال الشهري/السنوي: مديرٌ ذو reports:FULL (مع احترام السحب/المنح الصريحين). عمليةٌ **شركةٌ
 *  لا فرع** ⇒ بلا requireOwnBranch (كان moduleProcedure يُلزم فرعاً بعد عزل مدير الفرع ١٢/٨، فيُرفَض
 *  مديرٌ بلا فرع من إقفالٍ لا يخصّ فرعاً بعينه — قرار المالك ١٢/٨ يخصّ عمليات الفرع لا الإقفال الشركيّ). */
export const reportsManagerProcedure = protectedProcedure
  .use(requireModuleGate(["manager"], "reports", "FULL"))
  .use(async ({ ctx, next }) => {
    // الأدوار القياسية (admin/manager) تعبُر بلا فرع — الإقفال شركيٌّ لا يخصّ فرعاً (متّسقٌ مع قرار
    // المالك ١٢/٨: العزل لعمليات الفرع لا للإقفال الشركيّ)؛ دورٌ غير قياسيّ مُنِح reports:FULL صراحةً
    // يبقى مقيَّداً بفرعٍ مُسنَد (تصميم #565 — منحُ التقارير لا يوسّع الحدَّ الفرعيّ لغير المدير).
    if (ctx.user.role === "admin" || ctx.user.role === "manager") return next({ ctx });
    if (ctx.user.branchId == null) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
    }
    return next({ ctx });
  });
/** اعتماد/رفض الإقفال: بوابة reports:FULL ثم admin و2FA مركزياً. */
export const reportsAdminProcedure = reportsManagerProcedure.use(requireAdmin);

/** إنشاء القيود اليومية اليدوية والتسويات: مدير أو محاسب ذو reports:FULL. */
export const journalWriteProcedure = protectedProcedure
  .use(requireModuleGate(["manager", "accountant"], "reports", "FULL"))
  .use(async ({ ctx, getRawInput, next }) => {
    if (canCrossBranches(ctx.user)) {
      return next({
        ctx: {
          ...ctx,
          canCrossBranches: true,
          scopedBranchId: undefined as number | undefined,
        },
      });
    }
    if (ctx.user.branchId == null) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكن تسجيل القيد لعدم وجود فرع مسند",
          why: "المستخدم الحالي غير مرتبط بفرع نظامي محدد لإسناد أثر القيد.",
          doThis: "قم بإسناد فرع لحسابك من إدارة الموظفين أو راجع مدير النظام.",
        }),
      });
    }
    const userBranchId = Number(ctx.user.branchId);
    const raw = (await getRawInput()) as { branchId?: number | string | null } | undefined;
    const requestedBranch = raw?.branchId;
    if (requestedBranch != null && Number(requestedBranch) !== userBranchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكن تسجيل قيد يدوي لفرع آخر",
          why: "صلاحيتك المحاسبية مقيّدة بفرعك المسند ولا تخوّلك الترحيل على فرع آخر.",
          doThis: "سجّل القيد على فرعك الحالي أو راجع الإدارة العامة.",
        }),
      });
    }
    return next({
      ctx: {
        ...ctx,
        canCrossBranches: false,
        scopedBranchId: userBranchId,
      },
    });
  });
// أسماء توافقية للراوترات القائمة؛ قراءة ملفات وبحث العملاء متاحة لـ CRM ومحطات نقاط البيع والمبيعات.
/**
 * هل يُسمح لهذا المستخدم بقراءة والبحث عن العملاء في نقاط البيع والعمليات؟
 * يقبل:
 *  - مدير النظام (admin)
 *  - من يملك crm >= READ (البوّابة القياسية لإدارة العملاء)
 *  - من يملك sales >= READ (كاشير ومبيعات التجزئة)
 *  - من يملك pos >= READ (كاشير خدمات الطباعة)
 *  - من يملك workorders >= READ (كاشير واستقبال أوامر الشغل)
 *  - الأدوار التشغيلية التي تحتاج اختيار عميل: cashier, manager, sales_rep, print_operator, accountant
 */
export function customerReadAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;

  // 1. حظر صريح للأدوار الإدارية وغير المحطية عند حجب العملاء:
  // إذا تم حجب وحدة العملاء صراحةً (customers: "NONE") لدور غير كاشير المحطات (كالمدير والمحاسب ومندوب المبيعات)،
  // فيُحجب الوصول منعاً للالتفاف عبر صلاحيات القالب الأصلية (F2 Module Enforce).
  if (override?.["customers"] === "NONE" && user.role !== "cashier" && user.role !== "print_operator") {
    return false;
  }

  // 2. فحص صلاحيات استعراض وبحث بيانات العملاء:
  // يمرّ أي مستخدم يملك صلاحية صريحة بقراءة العملاء أو ينتمي لأي من بوابات ومحطات نقاط البيع
  // (التجزئة، خدمات الطباعة، استقبال أوامر الشغل) أو إدارة علاقات العملاء (CRM).
  if (levelSatisfies(override?.["customers"], "READ")) return true;
  if (moduleAccessAllowed(user.role, override, "crm", "READ", ["cashier", "manager", "sales_rep", "accountant", "auditor"])) return true;
  if (moduleAccessAllowed(user.role, override, "sales", "READ", ["cashier", "manager", "sales_rep"])) return true;
  if (moduleAccessAllowed(user.role, override, "pos", "READ", ["cashier", "manager", "print_operator"])) return true;
  if (moduleAccessAllowed(user.role, override, "workorders", "READ", ["cashier", "manager", "print_operator"])) return true;

  return false;
}

export const customersReadProcedure = protectedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: appErrorMessage({
          what: "يجب تسجيل الدخول أولاً",
          why: UNAUTHED_ERR_MSG,
          doThis: "سجّل الدخول ثم أعد المحاولة",
        }),
      });
    }
    if (!canonicalOperationAllowed(ctx.user, path) && !customerReadAllowed(ctx.user)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر استعراض بيانات العملاء",
          why: FORBIDDEN_MSG,
          doThis: "تأكد من امتلاك صلاحية نقاط البيع أو المبيعات أو إدارة العملاء",
        }),
      });
    }
    return next({ ctx: { ...ctx, user: ctx.user } });
  }),
);
// print_operator (٧/٨): مرآة POS_STATION_GATES.RECEPTION بالضبط (shared/permissions.ts) — نفس
// الدور الذي يفتح محطة الاستقبال فعلياً (كاشير/مدير/فنّي المطبعة) يحتاج إنشاء عميلٍ من طلب قناة
// (واتساب/انستغرام/تيك توك/اتصال) دون رفض FORBIDDEN — كان مفقوداً هنا رغم وجوده في CHANNEL_READ_ROLES
// وبوّابة محطة الاستقبال، فيرى الموظّف القناة ولا يقدر يحفظ عميلها.
export const customersCashierProcedure = moduleProcedure(["cashier", "manager", "sales_rep", "print_operator"], "crm", "FULL");
export const customersManagerProcedure = moduleProcedure(["manager", "sales_rep"], "crm", "FULL");

// (١٢/٨، اصلاح عاجل بطلب المالك): بوّابةُ إنشاء العميل من محطة الاستقبال — تقبل مَن يملك
// crm=FULL (البوّابة القياسية) أو workorders=FULL (بوّابة محطة الاستقبال). السبب: كاشير
// الاستقبال يستقبل طلبات الزبائن ويحتاج حتماً إلى ربطها بسجلٍّ دائم لإكمال الطلب/الحجز/التسليم؛
// وأدوار الاستقبال المخصّصة (حين تُعدَّل crm يدوياً إلى READ) كانت تنكسر رغم إبقاء workorders=FULL.
// هذا هو نفس تعايُش (sales‖workorders) في invoiceViewProcedure أعلاه — قرارٌ متعمَّد بأنّ الوصول
// لمحطة الاستقبال يستتبع القدرة على حفظ عميلها.
export function userHasCrmWriteAccess(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  if (levelSatisfies(override?.["customers"], "FULL")) return true;
  return moduleAccessAllowed(user.role, override, "crm", "FULL", ["cashier", "manager", "sales_rep", "print_operator"]);
}

export function customerReceptionCreateAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  if (userHasCrmWriteAccess(user)) return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  return moduleAccessAllowed(user.role, override, "workorders", "FULL", ["cashier", "manager", "print_operator"]);
}

export const customersReceptionCreateProcedure = branchScopedProcedure.use(
  t.middleware(async ({ ctx, next, path }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
    if (!canonicalOperationAllowed(ctx.user, path) && !customerReceptionCreateAllowed(ctx.user)) {
      throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
    }
    return next({ ctx: { ...ctx, user: ctx.user } });
  }),
);

// CRM هو مالك رحلة العميل؛ تبقى وحدات المبيعات/القنوات/الخزينة مزوّدات أحداث عبر حدود واضحة.
export const crmReadProcedure = branchScopedProcedure.use(requireModule("crm", "READ"));
export const crmWriteProcedure = moduleProcedure(["cashier", "manager", "sales_rep"], "crm", "FULL");
export const campaignsReadProcedure = branchScopedProcedure.use(requireModule("campaigns", "READ"));
export const campaignsManagerProcedure = moduleProcedure(["manager"], "campaigns", "FULL");
export const collectionsReadProcedure = branchScopedProcedure.use(requireModule("collections", "READ"));
export const collectionsManagerProcedure = moduleProcedure(["manager", "accountant"], "collections", "FULL");

// المتجر الإلكتروني (وحدة store): قراءة الطلبات/البنرات، تثبيت الطلبات وطباعة الملصقات (تشغيلي)،
// وإدارة البنرات/الإعدادات (مديري). branchScopedProcedure للقراءة ⇒ عزل فرع لغير المرتفعين.
export const storeReadProcedure = branchScopedProcedure.use(requireModule("store", "READ"));
export const storeFulfillProcedure = moduleProcedure(["manager", "cashier", "sales_rep"], "store", "FULL");
// الإرسال (فاتورة COD + خصم مخزون + إسناد مندوب) يستعمل storeManagerProcedure: المدير يُقرّ
// ائتمان COD المؤقّت للزبون النقدي (managerOverrideByUserId يجب أن يكون مديراً مُتحقَّقاً).
export const storeManagerProcedure = moduleProcedure(["manager"], "store", "FULL");
// courier (١٢/٧): شاشة المندوب الذاتية «توصيلاتي» — القراءة/التأكيد يحلّان partyId من ctx.user
// (deliveryParties.userId) لا من الفرع. **بلا requireOwnBranch** عمداً: العزل بالمندوب (userId) لا
// بالفرع، والمندوب قد يخدم عدّة فروع (عابرٌ لفروع طلباته) فيُنشأ أحياناً بلا فرع مُسنَد — فرضُ الفرع
// كان يقفل الميزة كلّها عليه (مراجعة عدائية ١٢/٧). الدور courier فقط (admin يعبُر البوّابة لكنه بلا
// جهة مرتبطة ⇒ النقاط الذاتية تعيد linked:false برشاقة).
export const courierProcedure = auditedProcedure.use(requireModuleGate(["courier"], "courier", "FULL"));
// قراءات مركز التوصيل (/delivery) — مقيّدة بوحدة store: كل مستعملي الشاشة (manager/cashier FULL،
// accountant/auditor READ، admin يعبُر) يملكون store≥READ، بينما courier=NONE ⇒ محجوبٌ من قراءة
// عهدة/بيانات جهات أخرى وPII زبائن الإرساليات (مراجعة عدائية ١٢/٧: branchScoped وحده لا يستشير
// خريطة الصلاحيات فيسرّبها لأي مستخدم مصادَق ذي فرع). branchScoped ⇒ يبقى scopedBranchId للعزل.
export const deliveryReadProcedure = branchScopedProcedure.use(requireModule("store", "READ"));
// Supervisory delivery mutations are part of the store/delivery back office,
// but must still honor explicit module grants and branch scope. Keep the cash
// operation narrower than storeFulfillProcedure: only cashier/manager may pay
// a courier fee from a drawer.
export const deliveryManagerProcedure = moduleProcedure(["manager"], "store", "FULL");
/** عمليات توصيل شديدة الحساسية: بوابة store:FULL ثم admin و2FA مركزياً. */
export const deliveryAdminProcedure = deliveryManagerProcedure.use(requireAdmin);
export const deliveryCashierProcedure = moduleProcedure(["cashier", "manager"], "store", "FULL");
export const deliveryExternalPaymentProcedure = moduleProcedure(["cashier", "manager", "sales_rep"], "store", "FULL");

export function deliverySettlementAllowed(user: {
  role: string;
  permissionsOverride?: unknown;
}): boolean {
  if (user.role === "admin") return true;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  if (override?.store === "NONE") return false;
  return (
    moduleAccessAllowed(user.role, override, "store", "FULL", ["cashier", "manager"]) ||
    (hasModuleAccess(user.role, override, "store", "READ") &&
      moduleAccessAllowed(user.role, override, "treasury", "FULL", ["accountant"]))
  );
}

export const deliverySettlementProcedure = auditedProcedure
  .use(
    t.middleware(async ({ ctx, next, path }) => {
      if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
      if (!canonicalOperationAllowed(ctx.user, path) && !deliverySettlementAllowed(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تنفيذ تسوية جهة التوصيل",
            why: FORBIDDEN_MSG,
            doThis: "يتطلب الإجراء صلاحية التوصيل الكاملة للكاشير/المدير أو صلاحية الخزينة للمحاسب",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }),
  )
  .use(requireOwnBranch);
// suppliers — القراءة بالخريطة وحدها (كالعملاء): قوالب warehouse/purchasing/auditor/user تعِد
// بها وكان managerProcedure يصدّها. الكتابة: warehouse/purchasing قالباهما FULL.
export const suppliersReadProcedure = protectedProcedure.use(requireModule("suppliers", "READ"));
export const suppliersManagerProcedure = moduleProcedure(["manager", "warehouse", "purchasing"], "suppliers", "FULL");
// بضاعة الأمانة «consignments» (ش٢): سندات الإيداع/السحب — أمين المخزن يسجّلها (استلام فعليّ) + المدير + المحاسب.
// مقصورة على الفرع (requireOwnBranch عبر moduleProcedure) — السند لفرعه؛ admin يعبر عبر البوّابة.
export const consignmentWriteProcedure = moduleProcedure(["warehouse", "manager", "accountant"], "consignments", "FULL");
// القراءة مقصورة بالفرع (تدقيق ٢٥/٧): كانت protectedProcedure عاريةً ⇒ أيّ مستخدم بصلاحية consignments READ
// يقرأ سندات كلّ الفروع (تسريب PII المودِع عبر get + قوائم عبر-الفرعية)، بينما الكتابة تفرض requireOwnBranch.
// branchScopedProcedure يوفّر scopedBranchId (null لـadmin/manager، فرع المستخدم لغيرهم) فتتماثل القراءة مع الكتابة.
export const consignmentReadProcedure = branchScopedProcedure.use(requireModule("consignments", "READ"));
// products (catalog)
export const productsReadProcedure = protectedProcedure.use(requireModule("products", "READ"));
export const productsManagerProcedure = moduleProcedure(["manager"], "products", "FULL");
// forPurchase (بحث منتجات جانب الشراء — يكشف التكلفة): مسؤول الشراء يبني الفاتورة، وأمين المخزن
// يحتاج قراءة بيانات الوحدة/التكلفة لأعمال الجرد والتحقيق. قراءة فقط،
// ومحصور بأدوار الشراء + المدير ⇒ لا تتسرّب التكلفة للكاشير/المندوب/المستخدم العام.
export const productsPurchaseProcedure = moduleProcedure(["manager", "warehouse", "purchasing"], "products", "READ");
// استوديو المنتجات وحدة مستقلة: العامل يقرأ/يكتب الصور والمحتوى المقترح فقط، ولا يعبر بوابة
// products التي تكشف السعر/التكلفة/المخزون. المدير يملك الإسناد والاعتماد النهائي.
export const productStudioReadProcedure = branchScopedProcedure.use(requireModule("productStudio", "READ"));
export const productStudioWriteProcedure = branchScopedProcedure.use(requireModule("productStudio", "FULL"));
// الاعتماد/الرفض/الإسناد سلطة إشرافية فعلية: منح FULL لموظف يفتح أدوات التنفيذ فقط ولا يحوّله
// إلى مدير. خدمة الاستوديو تعيد الفحص أيضاً؛ هذه البوابة تمنع حتى بلوغها وتوحّد عقد الواجهة.
export const productStudioManagerProcedure = managerProcedure.use(requireModule("productStudio", "FULL"));
/**
 * إعدادات مزوّد الصور المدفوع (حصص الفروع): بوّابة `productStudio:FULL` **ثمّ** admin —
 * نظيرُ `inventoryAdminProcedure`. لماذا لا `adminProcedure` عارياً: سلطةٌ بلا بوّابة وحدة
 * لا تظهر في خريطة الصلاحيات ولا يمكن سحبُها بمنحٍ صريح، ويرفضها حارس CI التفاضليّ.
 *
 * وبلا `requireOwnBranch`: العملية **شركةٌ لا فرع** (تضبط حصص كل الفروع معاً)، فإلزامُ
 * فرعٍ مُسنَد يرفض مديراً عاماً بلا فرع — نفس علّة الإقفال الشهريّ ونفس علاجها.
 */
export const productStudioAdminProcedure = protectedProcedure
  .use(requireModuleGate(["manager"], "productStudio", "FULL"))
  .use(requireAdmin);
// expenses — «محاسب» قالبه expenses=FULL ⇒ يدخل بوّابة الإدخال (الإلغاء يبقى مديرياً).
export const expensesReadProcedure = branchScopedProcedure.use(requireModule("expenses", "READ"));
export const expensesCashierProcedure = moduleProcedure(["cashier", "manager", "accountant"], "expenses", "FULL");
export const expensesManagerProcedure = moduleProcedure(["manager"], "expenses", "FULL");
export const expensesAccountantProcedure = moduleProcedure(["manager", "accountant"], "expenses", "FULL");
/**
 * فئات المصروفات — بياناتٌ مرجعية عامّة (الجدول بلا `branchId`)، فلا معنى لاشتراط فرعٍ مُسنَد
 * ولا لعزلٍ فرعيّ. القراءة بخريطة الوحدة وحدها كي يراها **كل من يُنشئ مصروفاً** (الكاشير منهم،
 * وقالبه expenses=FULL) وإلّا ظهر له منتقٍ فارغ؛ والكتابة بقائمة الإدارة (مدير/محاسب) + المنح
 * الصريح. نظير `treasuryGlobal*` لفئات السندات — راجع تعليقها لسبب فصل «العامّ» عن المقصور بالفرع.
 */
export const expensesGlobalReadProcedure = protectedProcedure.use(requireModule("expenses", "READ"));
export const expensesGlobalProcedure = auditedProcedure.use(
  requireModuleGate(["manager", "accountant"], "expenses", "FULL"),
);
// workorders (خدمة العملاء)
export const workordersReadProcedure = branchScopedProcedure.use(requireModule("workorders", "READ"));
export const workordersCashierProcedure = moduleProcedure(["cashier", "manager"], "workorders", "FULL");
export const workordersExecProcedure = moduleProcedure(["cashier", "manager", "print_operator"], "workorders", "FULL");
/** Read-only duplicate advice for existing reception execution or store fulfillment authority. */
export const receptionDuplicateReadProcedure = branchScopedProcedure.use(({ ctx, next, path }) => {
  const override = (ctx.user as { permissionsOverride?: PermissionMap | null }).permissionsOverride ?? null;
  if (!canonicalOperationAllowed(ctx.user, path) && !canCheckReceptionDuplicates(ctx.user.role, override)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر فحص تشابه الطلبات",
        why: "الحساب لا يملك صلاحية تنفيذ الاستقبال أو تجهيز طلبات المتجر",
        doThis: "راجع مسؤول الفرع لمنح صلاحية الاستقبال أو تجهيز المتجر قبل المتابعة",
      }),
    });
  }
  return next({ ctx });
});
export const workordersManagerProcedure = moduleProcedure(["manager"], "workorders", "FULL");
/**
 * **الإلغاءُ المباشر لأمر الشغل** — مدير **أو فنّي مطبعة** (قرار المالك ١/٩/٢٦: الفنّي أوّلُ من
 * يتحدّث مع العميل وإليه يتّصل ليُلغي). والحدُّ الفاصل بعد البوّابة هو **المال**: الخدمة ترفض
 * أيَّ إلغاءٍ مباشر فيه عربونٌ أو مقبوضٌ أو أمانةُ أجرة، أو بدأ إنتاجُه.
 *
 * ⛔ **الكاشير ليس منها عمداً**: مساره `requestControl` كما كان قبل هذه الشريحة. توسيعُه إلى
 * `workordersExecProcedure` كان سيسحبه معه صامتاً وينقض عقد RBAC المُختبَر («الكاشير ممنوع من
 * العمليات الإدارية: لا يلغي أمر شغل») — والمالكُ طلب صلاحيةً للفنّي لا إعادةَ توزيعٍ للسلطة.
 * والبوّابةُ هنا لا في الخدمة وحدها: عقدُ RBAC يتوقّع `FORBIDDEN` **قبل** تحقّق المدخلات.
 */
export const workordersDirectCancelProcedure = moduleProcedure(["manager", "print_operator"], "workorders", "FULL");

// ─── F7 (تدقيق ٢/٧): بوّابات الوحدة المالية «treasury» ─────────────────────────
// «محاسب» قالبه treasury=FULL ووصفه المعلن يشمل الخزينة والسندات — كان مصدوداً.
// **الورديات بمستوى READ** لأن قالب cashier treasury=READ (فتح/إغلاق الوردية سلوك كاشير قائم).
export const treasuryManagerProcedure = moduleProcedure(["manager", "accountant"], "treasury", "FULL");
export const treasuryManagerReadProcedure = moduleProcedure(["manager", "accountant"], "treasury", "READ");
export const treasuryReadProcedure = branchScopedProcedure.use(requireModule("treasury", "READ"));
export const treasuryCashierProcedure = moduleProcedure(["cashier", "manager"], "treasury", "READ");
/**
 * قائمة مستلمي عهد النقد تخدم الكاشير عند إغلاق الوردية، وتخدم المدير أو
 * المحاسب عند إعادة إسناد عهدة معلّقة. فصلها عن بوابة الكاشير يمنع توسيع
 * بقية طفرات الوردية للمحاسب، مع إبقاء المنح الصريح وعزل الفرع.
 */
export const treasuryHandoverRecipientsProcedure = moduleProcedure(
  ["cashier", "manager", "accountant"],
  "treasury",
  "READ",
);
/**
 * بيانات مرجعية عامّة للخزينة (فئات السندات) — **بلا اشتراط فرعٍ مُسنَد**.
 *
 * `moduleProcedure` يُلحق `requireOwnBranch` بكل إجراءاته، وهو الصواب لكل ما يمسّ صندوق فرعٍ
 * أو سنداً. لكن `voucherCategories` جدولٌ عالميّ بلا عمود `branchId` أصلاً؛ فربطُ إدارته
 * بالفرع كان يمنع محاسب الإدارة (بلا فرعٍ مُسنَد — وهو وضعٌ مشروع: يخدم الفرعين) من إنشاء
 * فئةٍ أو تعديلها برسالة «لا فرع مُسنَد لهذا المستخدم»، بينما نفس الحساب يقرأ/يكتب في وحدة
 * الخزينة. البوّابة الأمنية نفسها (treasury FULL/READ لـmanager/accountant + منح صريح) بلا
 * تخفيف — الفارق الوحيد إسقاطُ شرطٍ لا معنى له لبيانات غير مقصورة بفرع.
 * ⚠️ لا تستعملها لأيّ إجراءٍ يقرأ/يكتب `receipts` (المعالجة التاريخية والدمج يبقيان مقصورين).
 */
export const treasuryGlobalProcedure = auditedProcedure.use(
  requireModuleGate(["manager", "accountant"], "treasury", "FULL"),
);
export const treasuryGlobalReadProcedure = auditedProcedure.use(
  requireModuleGate(["manager", "accountant"], "treasury", "READ"),
);

// ─── الأهداف والعمولات «commissions» — خطط/أهداف شهرية/تشغيلات عمولات البائعين ───
// الكتابة (خطط/إسناد/أهداف/احتساب/اعتماد) مديرية بقالبها + منح صريح عبر البوّابة
// الموحّدة؛ القراءة بالخريطة (accountant/auditor قالباهما READ). العرض الذاتي «أدائي»
// لا يمرّ من هاتين البوّابتين إطلاقاً — protectedProcedure بهوية ctx.user حصراً
// (بلا مدخل employeeId) داخل راوتر الوحدة، اتّساقاً مع عزل scopedOwnerId.
export const commissionsManagerProcedure = moduleProcedure(["manager"], "commissions", "FULL");
export const commissionsReadProcedure = protectedProcedure.use(requireModule("commissions", "READ"));

// ─── البطاقات الرقمية والاشتراكات «digital_cards» ────────────────────────────
// قالب الوحدة يمنح الكاشير READ **لأجل شبكة بطاقات نقطة البيع** (pos.* — بلا تكلفة ولا هامش
// ولا رصيد محفظة)، لا لأجل شاشة الإعداد. لذلك بوّابتان مختلفتان للقراءة:
//   • Pos: requireModule العاري (أي حامل digital_cards≥READ، الكاشير منهم).
//   • AdminRead: قائمة manager/accountant/auditor عبر البوّابة الموحّدة ⇒ الكاشير محجوب
//     (قالبه READ لا يضعه في القائمة، ولا يعبُر إلا بمنح **صريح** — قرار أدمن واعٍ).
// الكتابة (إنشاء/تعديل مزوّد أو محفظة أو بطاقة، ونشر السعر) مديرية حصراً — §١١ من وثيقة التصميم.
/**
 * Digital-card selling is available from the two selling stations: retail and
 * reception. The print-services station remains outside this gate, while the
 * independent digital_cards module gate below still applies.
 */
const requireDigitalCardsSellingStation = t.middleware(async ({ ctx, next, path }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  const override = (ctx.user as { permissionsOverride?: unknown }).permissionsOverride as
    | Record<string, AccessLevel>
    | null
    | undefined;
  if (!canonicalOperationAllowed(ctx.user, path) && !canUseDigitalCardsSellingStation(ctx.user.role, override)) {
    throw new TRPCError({ code: "FORBIDDEN", message: FORBIDDEN_MSG });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const digitalCardsPosProcedure = branchScopedProcedure
  .use(requireModule("digital_cards", "READ"))
  .use(requireDigitalCardsSellingStation);
export const digitalCardsAdminReadProcedure = branchScopedProcedure.use(
  requireModuleGate(["manager", "accountant", "auditor"], "digital_cards", "READ")
);
export const digitalCardsManagerProcedure = moduleProcedure(["manager"], "digital_cards", "FULL");

// ─── priceSanity L2 — تدقيق شذوذ الكتالوج ──────────────────────────────────
// القراءة: manager/accountant/auditor (نفس بوّابة التقارير). الكتابة (markIntentional/markIgnored):
// manager فقط — الاستثناءات قرارٌ إداريّ.
export const catalogAnomaliesReadProcedure = protectedProcedure.use(
  requireModuleGate(["manager", "accountant", "auditor"], "catalogAnomalies", "READ")
);
export const catalogAnomaliesManagerProcedure = moduleProcedure(["manager"], "catalogAnomalies", "FULL");

// ─── إعلانات الموظفين «announcements» — الإدارة تنشئ/تستهدف/تتابع الإقرار ────────────
// الإنشاء والإدارة مديريّ (manager+ أو منح صريح announcements:FULL)؛ القراءة الذاتيّة للموظف
// (mine/markRead/acknowledge) تمرّ عبر protectedProcedure داخل الراوتر — أيّ موظف مصادَق يقرأ
// إعلاناته المستهدَفة فقط (الحارس في الخدمة يتحقّق من الجمهور، منعاً لـIDOR).
export const announcementsManagerProcedure = moduleProcedure(["manager"], "announcements", "FULL");
// القراءة الإدارية (قائمة/تفاصيل/إحصاء القرّاء): announcements≥READ — يشمل المدقّق (auditor READ) للرقابة.
export const announcementsReadProcedure = protectedProcedure.use(requireModule("announcements", "READ"));
