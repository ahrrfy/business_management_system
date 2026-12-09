// تسجيل التدقيق (auditLogs) — يكتب «من فعل ماذا، متى، من أين» لكل عملية حسّاسة.
// السبب (مراجعة ٧/٦): الجدول معرَّف في المخطّط ولا يُكتب فيه سطر ⇒ صفر مساءلة.
//
// التصميم: best-effort على مستوى الراوتر (لا يُلَفّ في tx العملية لتجنّب تمرير ctx
// عبر كل الخدمات). فشل التسجيل لا يكسر العملية إطلاقاً (يُسجَّل تحذيراً فقط).
import { auditLogs } from "../../drizzle/schema";
import type { TrpcContext } from "../context";
import { getDb } from "../db";
import { logger } from "../logger";
import type { Tx } from "../db";
import {
  ambientAuditContextFromRequest,
  auditScreenPath,
  getAmbientAuditContext,
  normalizedScreenPath,
  noteAuditWrite,
  noteIdempotentAuditReplay,
  positiveBranchId,
  runWithAmbientAuditContext,
  sanitizeShortToken,
  sanitizeUserAgent,
  withMutationAuditScope,
  type AmbientAuditContext,
} from "./ambientAuditContext";

export {
  ambientAuditContextFromRequest,
  auditScreenPath,
  getAmbientAuditContext,
  noteIdempotentAuditReplay,
  runWithAmbientAuditContext,
  withMutationAuditScope,
  type AmbientAuditContext,
};

export type AuditErrorDescriptor = {
  code: string;
  messageAr: string;
};

export type AuditData = {
  action: string; // مثل "sale.create" / "product.update" / "inventory.transfer"
  entityType: string; // مثل "invoice" / "product" / "stock"
  entityId?: string | number | null;
  oldValue?: unknown;
  newValue?: unknown;
  /** منفّذ غير تابع لجدول users: عامل النظام، جهاز، مزوّد خارجي، أو سجل قديم. */
  actor?: AuditActorDescriptor;
  /** فرع معلوم من قناة خارجية/جهاز حتى مع غياب مستخدم جلسة. */
  branchId?: number | null;
  /** نجاح أو فشل المحاولة؛ الافتراضي SUCCESS للسجلات المتخصصة القديمة. */
  outcome?: "SUCCESS" | "FAILURE";
  /** مسار شاشة صريح؛ وإلا يُشتق من Referer مطابق لمضيف الطلب ومن دون query أو بيانات حساسة. */
  screenPath?: string | null;
  /** سبب الفشل المعرّب والمعقّم عند outcome === "FAILURE". */
  error?: AuditErrorDescriptor | null;
  /** للسجلات الحاكمة التي تُقرأ لاحقاً كدليل حالة/إعادة (مثل تقريب المرتجعات وتخصيص الدفعات): يُعقّم الأسرار والصور مع الاحتفاظ بالبنية الكاملة دون استبدالها بـ _truncated عند 8KB. */
  preserveFullStructure?: boolean;
};

export type AuditActorSource = "user" | "system" | "external" | "device" | "platform" | "legacy";

export type AuditActorDescriptor = {
  source: AuditActorSource;
  label?: string | null;
};

export type OperationAuditEnvelope = {
  version: "operation.v2";
  actor: AuditActorDescriptor;
  outcome: "SUCCESS" | "FAILURE";
  screenPath?: string;
  requestId?: string;
  sessionId?: string;
  userAgent?: string;
  error?: AuditErrorDescriptor;
};

type AuditContext = {
  user?: TrpcContext["user"];
  req?: TrpcContext["req"];
  sessionId?: TrpcContext["sessionId"] | string;
};

/**
 * بيانات تدقيق محايدة عن tRPC وExpress. الخدمات التشغيلية تستقبل هذه اللقطة فقط؛
 * الراوتر أو نطاق الطلب المحيط (AsyncLocalStorage) هو المسؤول عن استخراجها من سياق النقل.
 */
export type AuditMetadata = {
  userId?: number | null;
  branchId?: number | null;
  ipAddress?: string | null;
  screenPath?: string | null;
  requestId?: string | null;
  sessionId?: string | number | null;
  userAgent?: string | null;
  actor?: AuditActorDescriptor;
};

type AuditSource = AuditContext | AuditMetadata;

const ACTOR_ID_KEYS = new Set([
  "actorId",
  "approvedBy",
  "approverId",
  "assignedTo",
  "branchId",
  "clientRequestId",
  "correlationId",
  "createdBy",
  "cycleId",
  "deviceId",
  "externalPaymentAttemptId",
  "externalPaymentDeviceId",
  "idempotencyKey",
  "performedBy",
  "posDeviceId",
  "requestId",
  "requestedBy",
  "reviewerId",
  "sessionId",
  "updatedBy",
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function auditId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return null;
  const normalized = String(value).trim();
  return normalized && normalized.length <= 50 ? normalized : null;
}

function firstTargetId(value: unknown, entityType: string): string | null {
  const record = recordOf(value);
  if (!record) return null;
  const singular = entityType.endsWith("s") ? entityType.slice(0, -1) : entityType;
  const preferred = ["entityId", "id", `${singular}Id`, `${entityType}Id`];
  for (const key of preferred) {
    const found = auditId(record[key]);
    if (found) return found;
  }
  for (const [key, candidate] of Object.entries(record)) {
    if (!key.endsWith("Id") || ACTOR_ID_KEYS.has(key)) continue;
    const found = auditId(candidate);
    if (found) return found;
  }
  return null;
}

/**
 * يبني الحد الأدنى الآمن لسجل الحركة العام: لا ينسخ input/result إطلاقاً، بل اسم الإجراء
 * ومعرّف الهدف فقط. بهذا تغطي الطبقة كل mutation من دون تسريب كلمة مرور أو مرفق أو ملاحظة.
 */
export function buildAutomaticAuditData(
  path: string,
  input: unknown,
  result: unknown,
  options: {
    outcome?: "SUCCESS" | "FAILURE";
    actor?: AuditActorDescriptor;
    error?: AuditErrorDescriptor;
  } = {},
): AuditData {
  const normalizedPath = path.trim() || "unknown.mutation";
  const entityType = normalizedPath.split(".")[0]?.slice(0, 50) || "operation";
  const entityId = firstTargetId(result, entityType) ?? firstTargetId(input, entityType);
  const action = `rpc.${normalizedPath}`.slice(0, 100);
  const outcome = options.outcome ?? "SUCCESS";
  const errorCode = options.error?.code?.trim().slice(0, 64);
  const errorMessage = options.error?.messageAr?.replace(/\s+/g, " ").trim().slice(0, 300);
  const normalizedError =
    errorCode && errorMessage ? { code: errorCode, messageAr: errorMessage } : undefined;
  return {
    action,
    entityType,
    entityId,
    actor: options.actor,
    outcome,
    ...(normalizedError ? { error: normalizedError } : {}),
    newValue: {
      _auditContract: "operation.v1",
      procedure: normalizedPath,
      outcome,
      target: entityId ? { entityType, entityId } : { entityType },
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    },
  };
}

/**
 * الإسناد الآلي لا يستطيع إثبات هوية قناة عامة من namespace وحده. الهوية الدقيقة (جهاز/تكليف)
 * يمرّرها المعالج بعد نجاح مصادقته؛ وإلا نعرض بصدق أنها قناة عامة غير مؤكدة.
 */
export function automaticActorForProcedure(path: string, authenticated: boolean): AuditActorDescriptor {
  if (authenticated) return { source: "user" };
  return { source: "external", label: "قناة عامة غير مؤكدة" };
}

export function auditMetadataFromContext(ctx: AuditContext): AuditMetadata {
  const ambient = getAmbientAuditContext();
  const reqWithId = ctx.req as ({ id?: unknown } & NonNullable<AuditContext["req"]>) | undefined;
  return {
    userId: ctx.user?.id ?? null,
    branchId: positiveBranchId(ctx.user?.branchId),
    ipAddress: ctx.req?.ip ?? ambient?.ipAddress ?? null,
    screenPath: ctx.req ? (auditScreenPath(ctx.req) ?? ambient?.screenPath ?? null) : (ambient?.screenPath ?? null),
    requestId: sanitizeShortToken(reqWithId?.id) ?? sanitizeShortToken(ambient?.requestId) ?? null,
    sessionId:
      ctx.sessionId !== undefined
        ? (sanitizeShortToken(ctx.sessionId) ?? null)
        : (ctx.user == null ? null : (sanitizeShortToken(ambient?.sessionId) ?? null)),
    userAgent: sanitizeUserAgent(ctx.req?.headers?.["user-agent"]) ?? sanitizeUserAgent(ambient?.userAgent) ?? null,
  };
}

function normalizeAuditMetadata(source: AuditSource, actorHint?: AuditActorDescriptor): AuditMetadata {
  const ambient = getAmbientAuditContext();
  if ("user" in source || "req" in source) {
    const explicitSystemNoReq =
      actorHint?.source === "system" &&
      !("req" in source && source.req != null) &&
      ("user" in source && source.user == null);
    if (explicitSystemNoReq) {
      return {
        userId: null,
        branchId: null,
        ipAddress: null,
        screenPath: null,
        requestId: null,
        sessionId: null,
        userAgent: null,
      };
    }
    const explicitUserNull = "user" in source && source.user === null;
    const fromCtx = auditMetadataFromContext(source);
    return {
      userId: explicitUserNull ? null : (fromCtx.userId ?? ambient?.userId ?? null),
      branchId:
        positiveBranchId(fromCtx.branchId) ??
        (explicitUserNull ? null : positiveBranchId(ambient?.branchId)) ??
        null,
      ipAddress: fromCtx.ipAddress ?? ambient?.ipAddress ?? null,
      screenPath: fromCtx.screenPath ?? ambient?.screenPath ?? null,
      requestId: fromCtx.requestId ?? sanitizeShortToken(ambient?.requestId) ?? null,
      sessionId: explicitUserNull
        ? null
        : (fromCtx.sessionId ?? sanitizeShortToken(ambient?.sessionId) ?? null),
      userAgent: fromCtx.userAgent ?? sanitizeUserAgent(ambient?.userAgent) ?? null,
    };
  }
  const explicit = source as AuditMetadata;
  const explicitUserNull = "userId" in explicit && explicit.userId === null;
  const isSystemActor = (actorHint?.source ?? explicit.actor?.source) === "system" && explicitUserNull;
  if (isSystemActor) {
    return {
      userId: null,
      branchId: positiveBranchId(explicit.branchId),
      ipAddress: explicit.ipAddress ?? null,
      screenPath: explicit.screenPath ?? null,
      requestId: sanitizeShortToken(explicit.requestId) ?? null,
      sessionId: null,
      userAgent: sanitizeUserAgent(explicit.userAgent) ?? null,
    };
  }
  return {
    userId: explicit.userId !== undefined ? (explicit.userId ?? null) : (ambient?.userId ?? null),
    branchId:
      positiveBranchId(explicit.branchId) ??
      (explicitUserNull ? null : positiveBranchId(ambient?.branchId)) ??
      null,
    ipAddress: explicit.ipAddress ?? ambient?.ipAddress ?? null,
    screenPath:
      explicit.screenPath === undefined ? (ambient?.screenPath ?? null) : explicit.screenPath,
    requestId: sanitizeShortToken(explicit.requestId) ?? sanitizeShortToken(ambient?.requestId) ?? null,
    sessionId:
      explicit.sessionId !== undefined
        ? (sanitizeShortToken(explicit.sessionId) ?? null)
        : (explicitUserNull ? null : (sanitizeShortToken(ambient?.sessionId) ?? null)),
    userAgent: sanitizeUserAgent(explicit.userAgent) ?? sanitizeUserAgent(ambient?.userAgent) ?? null,
    actor: explicit.actor,
  };
}

function operationEnvelope(metadata: AuditMetadata, data: AuditData): OperationAuditEnvelope {
  const rawActor =
    data.actor ??
    metadata.actor ??
    (metadata.userId != null
      ? { source: "user" as const }
      : metadata.ipAddress != null || metadata.screenPath != null
        ? { source: "external" as const }
        : { source: "system" as const });
  const actor = {
    source: rawActor.source,
    ...(rawActor.label?.trim() ? { label: rawActor.label.trim().slice(0, 255) } : {}),
  };
  const screenPath = normalizedScreenPath(
    data.screenPath === undefined ? metadata.screenPath : data.screenPath,
  );
  const requestId = sanitizeShortToken(metadata.requestId);
  const sessionId = sanitizeShortToken(metadata.sessionId);
  const userAgent = sanitizeUserAgent(metadata.userAgent);
  const errorCode = data.error?.code?.trim().slice(0, 64);
  const errorMessageAr = data.error?.messageAr?.replace(/\s+/g, " ").trim().slice(0, 300);
  const error =
    errorCode && errorMessageAr
      ? { code: errorCode, messageAr: errorMessageAr }
      : errorCode
        ? { code: errorCode, messageAr: errorCode }
        : undefined;
  return {
    version: "operation.v2",
    actor,
    outcome: data.outcome ?? "SUCCESS",
    ...(screenPath ? { screenPath } : {}),
    ...(requestId ? { requestId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * ═══ تعقيم قيم التدقيق — حارسٌ مركزيّ، لا تجميل ═══
 *
 * **العطل الحقيقيّ الذي أوجده (١٤–١٦/٧، مُشخَّصٌ من سجلّ الإنتاج):** `store.banner.update` كان
 * يمرّر مدخله كاملاً (`newValue: rest`) وفيه `imageUrl` (سقف ٣ م.ب) و`mobileImageUrl` (٣ م.ب)
 * و`images` (٢٠ × ٢ م.ب) **data-URL بـbase64** ⇒ صفُّ تدقيقٍ واحدٍ بميغابايتات.
 *
 * ثم يقتل ذلك الصفُّ **الشاشة كلّها** لا نفسه: `ORDER BY id DESC` يُجبر MySQL على `filesort`،
 * وحقلُ الفرز يجب أن يتّسع لأعرض صفّ ⇒ `Out of sort memory` (بنرُ إنتاجٍ حقيقيّ = ١٫٣ م.ب =
 * **٥٫٣× `sort_buffer_size`** الافتراضي ٢٥٦ ك.ب). أُعيد إنتاجه محلّياً: صفٌّ واحد ⇒ الجدول كلّه يسقط.
 *
 * **لماذا مركزيّ في `logAudit` لا في الراوتر:** ٣٧ راوتراً تكتب هنا، وأيّ واحدٍ منها قد يمرّر
 * حقلاً يحمل data URL اليوم أو غداً (مرفقات السندات، صور المنتجات، صور الموظّفين…). إصلاح
 * النداء وحده يُصلح حالةً؛ الحارس المركزيّ يجعل تسميم الجدول **مستحيلاً بنيوياً**.
 *
 * القاعدتان: ① data URL ⇒ علامةٌ تصف الحجم (لا بايتاتها). ② سقفٌ نهائيّ للحمولة كلّها —
 * شبكة أمانٍ لأيّ حقلٍ ضخمٍ غير متوقَّع (نصّ طويل، مصفوفة كبيرة) لا نعرفه بعد.
 */
const MAX_AUDIT_VALUE_BYTES = 8 * 1024;
const MAX_AUDIT_STRING_CHARS = 1024;
/**
 * حاجزٌ أخير ضدّ تداخلٍ مَرَضيّ فقط — **ليس** أداة تحديد الحجم (ذاك عمل `MAX_AUDIT_VALUE_BYTES`).
 *
 * ⚠️ درسٌ من انحدارٍ أمسكه اختبار H6 القائم: كان الحدّ ٦ فبتر بياناتٍ **مشروعة**
 * (`product.update` يسجّل `variants→units→prices` فتتجاوز ٦ بسهولة) وحوّل `[{priceTier:"RETAIL"}]`
 * إلى `["<عميق>"]` ⇒ التعقيم يأكل التدقيق الذي جاء ليحميه. حمولات التدقيق الحقيقية أعمق ممّا يبدو.
 */
const MAX_AUDIT_DEPTH = 32;
const DATA_URL_RE = /^data:[a-z0-9.+/-]+;base64,/i;
const MANAGER_BADGE_VALUE_RE = /^MGR-\d+-[A-Z0-9]{6,}$/i;
const SENSITIVE_AUDIT_KEY_RE =
  /(?:password|passwd|^pwd$|secret|^(?:pin|pin_?hash|pin_?code)$|(?:^|_)pin(?:_hash|_code)?$|^(?:token|token_?hash)$|(?:^|_)token(?:_hash)?$|^(?:otp|totp)$|(?:^|_)(?:otp|totp)(?:_|$)|(?:recovery|backup)_?codes?$|(?:\b|_)(?:api|private|encryption|signing)[_-]?key$|^authorization$|^(?:set[-_]?)?cookie$|^badgeBarcode$|code_?hash$|^cf[-_]?turnstile[-_]?response$|^turnstileResponse$)/i;
const SENSITIVE_CAMEL_AUDIT_KEY_RE =
  /(?:[a-z0-9]Pin(?:Hash|Code)?$|[a-z0-9]Token(?:Hash)?$|(?:^|[a-z0-9])(?:Otp|Totp)(?:[A-Z0-9_]|$)|^(?:otp|totp)[A-Z0-9_]|(?:^|[a-z0-9])(?:Api|Private|Encryption|Signing)Key$|[a-z0-9]CodeHash$)/;

function isSensitiveAuditKey(key: string): boolean {
  return SENSITIVE_AUDIT_KEY_RE.test(key) || SENSITIVE_CAMEL_AUDIT_KEY_RE.test(key);
}

/**
 * `ancestors` = مسار الأجداد الحاليّ لا «كل ما زُرِف»: الدورة وحدها تُوقف الغوص. مجموعةُ
 * «كل ما زُرِف» كانت ستُعلِّم كائناً مشتركاً بين فرعين (DAG، لا دورة فيه) كأنّه دائريّ فتحذفه ظلماً.
 */
function redactDeep(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof value === "string") {
    if (DATA_URL_RE.test(value.trimStart())) {
      return `<صورة ${Math.round(value.length / 1024)} ك.ب — محجوبة عن سجلّ التدقيق>`;
    }
    if (MANAGER_BADGE_VALUE_RE.test(value.trim())) {
      return "[REDACTED]";
    }
    return value.length > MAX_AUDIT_STRING_CHARS
      ? `${value.slice(0, MAX_AUDIT_STRING_CHARS)}…<اقتُطع ${value.length - MAX_AUDIT_STRING_CHARS} حرفاً>`
      : value;
  }
  if (value === null || typeof value !== "object") return value;

  // مرجعٌ دائريّ ⇒ توقّف (وإلّا غاصت الدالّة بلا نهاية). JSON.stringify يرمي على الدورات،
  // لكنّه يأتي **بعد** هذا الغوص ⇒ لا يحمينا منه.
  if (ancestors.has(value)) return "<مرجعٌ دائريّ>";
  if (depth >= MAX_AUDIT_DEPTH) return "<تداخلٌ مفرط>";

  ancestors.add(value);
  try {
    /**
     * كائنٌ يعرف كيف يُسلسِل نفسه (`Date`, `Decimal`, …) ⇒ خُذ تمثيله ثم عقّمه.
     *
     * ⚠️ **انحدارٌ أمسكته مراجعة Codex:** المسار العامّ أدناه يبني الكائن من `Object.entries`،
     * و`Object.entries(new Date())` = **`[]`** ⇒ كلّ `Date` كانت ستُسجَّل `{}`. أصابَ ذلك
     * أحداثاً قائمة فعلاً: `user.revokeSessions` (`revokedAt`) و`stocktake.firstSign`
     * (`firstSignAt`) — يفقدان تاريخهما بصمت. وهذا `toJSON` هو ما كان drizzle سيستدعيه لولا
     * أنّنا سبقناه بالتفكيك.
     *
     * (لو أعاد `toJSON` الكائن نفسه — حالة مَرَضيّة — أمسكه فحصُ الأجداد أعلاه لأنّنا أضفناه قبله.)
     */
    const serializable = value as { toJSON?: () => unknown };
    if (typeof serializable.toJSON === "function") {
      return redactDeep(serializable.toJSON(), depth + 1, ancestors);
    }
    if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1, ancestors));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveAuditKey(k)
        ? "[REDACTED]"
        : redactDeep(v, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** يُعقّم قيمة تدقيق قبل تخزينها. مُصدَّرة للاختبار ولسكربت تطهير الصفوف القائمة. */
export function redactAuditValue(
  value: unknown,
  options?: { preserveFullStructure?: boolean },
): unknown {
  if (value == null) return null;
  const redacted = redactDeep(value, 0, new Set<object>());
  // السقف النهائيّ: لا نثق بأنّ القاعدتين أعلاه غطّتا كل شكلٍ ممكن.
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(redacted);
  } catch {
    return { _unserializable: true };
  }
  const bytes = serialized ? Buffer.byteLength(serialized, "utf8") : 0;
  if (bytes > MAX_AUDIT_VALUE_BYTES && !options?.preserveFullStructure) {
    return { _truncated: true, _originalBytes: bytes, _preview: serialized!.slice(0, 512) };
  }
  return redacted;
}

/** يكتب سطر تدقيق. لا يرمي أبداً — السجلّ لا يجب أن يُسقط عمليةً ناجحة. */
export async function logAudit(source: AuditSource, data: AuditData): Promise<boolean> {
  try {
    const db = getDb();
    if (!db) return false;
    const metadata = normalizeAuditMetadata(source, data.actor);
    const operation = operationEnvelope(metadata, data);
    // req.ip وحده يحترم إعداد Express trust proxy=1؛ قراءة أول XFF مباشرة تسمح بالتزوير.
    const ip = metadata.ipAddress ?? null;
    await db.insert(auditLogs).values({
      userId: metadata.userId ?? null,
      branchId: positiveBranchId(data.branchId) ?? positiveBranchId(metadata.branchId),
      action: data.action,
      entityType: data.entityType,
      entityId: data.entityId != null ? String(data.entityId) : null,
      oldValue: redactAuditValue(data.oldValue),
      newValue: redactAuditValue(data.newValue),
      operation,
      screenPath: operation.screenPath ?? null,
      ipAddress: ip ? String(ip).slice(0, 45) : null,
    });
    noteAuditWrite();
    return true;
  } catch (e) {
    logger.warn?.({ err: e, action: data.action }, "تعذّر كتابة سجلّ التدقيق");
    return false;
  }
}

/**
 * سجل تدقيق إلزامي داخل معاملة العمل نفسها.
 * يُستعمل للضوابط الحاكمة التي لا يجوز نجاحها بلا أثر؛ فشل INSERT يرمي ويُرجع المعاملة كاملة.
 */
export async function logAuditTx(
  tx: Tx,
  source: AuditSource,
  data: AuditData,
): Promise<void> {
  const metadata = normalizeAuditMetadata(source, data.actor);
  const operation = operationEnvelope(metadata, data);
  const ip = metadata.ipAddress ?? null;
  await tx.insert(auditLogs).values({
    userId: metadata.userId ?? null,
    branchId: positiveBranchId(data.branchId) ?? positiveBranchId(metadata.branchId),
    action: data.action,
    entityType: data.entityType,
    entityId: data.entityId != null ? String(data.entityId) : null,
    oldValue: redactAuditValue(data.oldValue, { preserveFullStructure: data.preserveFullStructure }),
    newValue: redactAuditValue(data.newValue, { preserveFullStructure: data.preserveFullStructure }),
    operation,
    screenPath: operation.screenPath ?? null,
    // داخل المعاملة لا نُخفي فشل قيمة غير صالحة: رفض السجل يجب أن يُرجع حركة العمل كلها.
    ipAddress: ip,
  });
  noteAuditWrite();
}
