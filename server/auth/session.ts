import { COOKIE_NAME, SESSION_DEFAULT_MS } from "@shared/const";
import { parse as parseCookie } from "cookie";
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import type { Request } from "express";
import { SignJWT, jwtVerify } from "jose";
import { createHash } from "node:crypto";
import {
  idempotencyKeys,
  userSessions,
  users,
  type User,
  type UserSession,
} from "../../drizzle/schema";
import {
  NATIVE_CLIENT_ID,
  isCurrentNativeClient,
  isNativeClientId,
  isNativeClientRequest,
  nativeClientIdFromRequest,
  type NativeClientId,
  verifyNativeRequestProof,
} from "./deviceProof";
import { getDb } from "../db";
import { extractAffectedRows } from "../lib/insertId";
import { logger } from "../logger";
import { onBridgeEvent } from "../realtime/bridge";
import { SSE_USER_EVICT_EVENT } from "../realtime/sseManager";

/** لا كتابة على كل طلب — نحدّث `lastSeenAt` فقط إن كانت أقدم من هذه المهلة. */
const LAST_SEEN_TOUCH_MS = 5 * 60 * 1000;
const AUTH_SESSION_CACHE_TTL_MS = 20_000;
const AUTH_SESSION_CACHE_MAX_ENTRIES = 512;

type CachedAuthSessionRow = {
  at: number;
  userId: number;
  user: User;
  sessionRow: UserSession | null;
};

const authSessionCache = new Map<string, CachedAuthSessionRow>();
const inFlightAuthSessionLoads = new Map<
  string,
  Promise<{ rows: User[]; srows: UserSession[] }>
>();
const authSessionInvalidationListeners = new Set<(userId?: number) => void>();
let authSessionCacheEpoch = 0;
let authSessionCacheTestOverride: boolean | null = null;

export function isAuthSessionCacheEnabled(): boolean {
  if (authSessionCacheTestOverride !== null) return authSessionCacheTestOverride;
  return process.env.NODE_ENV !== "test" && !process.env.VITEST;
}

export function setAuthSessionCacheTestOverride(enabled: boolean | null): void {
  authSessionCacheTestOverride = enabled;
  invalidateAuthSessionCache();
}

export function onAuthSessionCacheInvalidate(
  listener: (userId?: number) => void,
): () => void {
  authSessionInvalidationListeners.add(listener);
  return () => {
    authSessionInvalidationListeners.delete(listener);
  };
}

export function invalidateAuthSessionCache(userId?: number): void {
  authSessionCacheEpoch += 1;
  if (userId == null) {
    authSessionCache.clear();
    inFlightAuthSessionLoads.clear();
  } else {
    for (const [key, entry] of Array.from(authSessionCache.entries())) {
      if (entry.userId === userId) authSessionCache.delete(key);
    }
    for (const key of Array.from(inFlightAuthSessionLoads.keys())) {
      if (key.startsWith(`${userId}:`)) inFlightAuthSessionLoads.delete(key);
    }
  }
  for (const listener of Array.from(authSessionInvalidationListeners)) {
    listener(userId);
  }
}

onBridgeEvent((event) => {
  if (
    event.type === SSE_USER_EVICT_EVENT &&
    typeof event.scope?.userId === "number"
  ) {
    invalidateAuthSessionCache(event.scope.userId);
  }
});
const NATIVE_PROOF_REPLAY_TTL_MS = 2 * 60 * 1000;
const NATIVE_PROOF_DB_PRUNE_INTERVAL_MS = 30 * 1000;
const consumedNativeProofNonces = new Map<string, number>();
const lastNativeProofCounterByToken = new Map<string, number>();
const lastNativeProofDbPruneByDb = new WeakMap<object, number>();

async function consumeNativeProofReplayToken(
  db: ReturnType<typeof getDb>,
  sessionId: number,
  sessionToken: string,
  req: { method?: string; headers?: Record<string, unknown> },
  counter: number,
): Promise<boolean> {
  const nowMs = Date.now();
  consumedNativeProofNonces.forEach((expiresAtMs, key) => {
    if (expiresAtMs <= nowMs) consumedNativeProofNonces.delete(key);
  });
  const tokenHash = createHash("sha256").update(sessionToken).digest("hex");
  const tokenKey = `${sessionId}:${tokenHash}`;
  const method = (req.method || "GET").toUpperCase();
  const isMutation = method !== "GET" && method !== "HEAD";
  if (isMutation) {
    const prevCounter = lastNativeProofCounterByToken.get(tokenKey);
    if (prevCounter != null && counter <= prevCounter) {
      return false;
    }
  }
  const counterKey = `${tokenKey}:c:${counter}`;
  if (consumedNativeProofNonces.has(counterKey)) {
    return false;
  }
  const rawNonce = req.headers?.["x-alrueya-device-nonce"];
  const nonce =
    typeof rawNonce === "string"
      ? rawNonce
      : Array.isArray(rawNonce)
        ? String(rawNonce[0] ?? "")
        : "";
  const nonceKey = nonce ? `${tokenKey}:n:${nonce}` : null;
  if (nonceKey && consumedNativeProofNonces.has(nonceKey)) {
    return false;
  }
  if (db && typeof (db as { insert?: unknown }).insert === "function") {
    try {
      const dbKey = db as object;
      const lastPruneMs = lastNativeProofDbPruneByDb.get(dbKey) ?? 0;
      if (
        typeof (db as { delete?: unknown }).delete === "function" &&
        nowMs - lastPruneMs >= NATIVE_PROOF_DB_PRUNE_INTERVAL_MS
      ) {
        lastNativeProofDbPruneByDb.set(dbKey, nowMs);
        const cutoff = new Date(nowMs - NATIVE_PROOF_REPLAY_TTL_MS);
        await db
          .delete(idempotencyKeys)
          .where(
            and(
              inArray(idempotencyKeys.operation, [
                "native.proof.counter",
                "native.proof.nonce",
              ]),
              lt(idempotencyKeys.createdAt, cutoff),
            ),
          )
          .catch(() => undefined);
      }
      const tokenPrefix = tokenHash.slice(0, 24);
      const rowsToInsert: Array<{
        operation: string;
        clientRequestId: string;
        refId: number;
        payloadHash: string | null;
      }> = [
        {
          operation: "native.proof.counter",
          clientRequestId: `${sessionId}:${tokenPrefix}:c:${counter}`,
          refId: sessionId,
          payloadHash: nonce
            ? createHash("sha256").update(nonce).digest("hex")
            : null,
        },
      ];
      if (nonce) {
        rowsToInsert.push({
          operation: "native.proof.nonce",
          clientRequestId: `${sessionId}:${tokenPrefix}:n:${nonce}`,
          refId: sessionId,
          payloadHash: String(counter),
        });
      }
      await db.insert(idempotencyKeys).values(rowsToInsert);
    } catch {
      return false;
    }
  }
  consumedNativeProofNonces.set(counterKey, nowMs + NATIVE_PROOF_REPLAY_TTL_MS);
  if (nonceKey) {
    consumedNativeProofNonces.set(nonceKey, nowMs + NATIVE_PROOF_REPLAY_TTL_MS);
  }
  if (isMutation) {
    const prevCounter = lastNativeProofCounterByToken.get(tokenKey) ?? 0;
    if (counter > prevCounter) {
      lastNativeProofCounterByToken.set(tokenKey, counter);
    }
  }
  return true;
}

function getSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is required for sessions");
  }
  return new TextEncoder().encode(secret);
}

/**
 * بصمة الجلسة (session fingerprint) — تربط التوكن بجهازٍ معيّن لإفشال
 * إعادة استعماله من جهازٍ آخر إذا سُرق. نُولّد هاش `sha256(userAgent)`
 * ونضمّه في حمولة الـJWT (claim باسم `fp`). عند كل تحقّق نُعيد حسابه من الطلب
 * الحالي ونقارن: عدم التطابق ⇒ نُبطل الجلسة (re-login إجباري).
 *
 * **لماذا User-Agent فقط بلا أي مكوّن IP (٦/٧/٢٦):** كانت البصمة تضمّ بادئة IP
 * (أوّل أوكتيتين IPv4 / ‏٣ مقاطع IPv6)، وشبكات الجوال العراقية خلف CGNAT تُبدّل
 * العنوان العام باستمرار متجاوزةً حدود ‎/16 (وdual-stack يتناوب IPv4/IPv6، والانتقال
 * WiFi↔بيانات يغيّر البادئة حتماً) ⇒ كل مستخدم هاتف/لوحي كان «يدخل ثم يُطرد فوراً»
 * بصمت. UA وحده ثابت لكل جهاز ويبقى يمنع نقل التوكن لجهاز/متصفح مختلف، والتعويض عن
 * فقد مكوّن IP هو **إلزام المقارنة لكل طلب HTTP حقيقي** في verifySession أدناه
 * (لا يستطيع مهاجم «تجريد» UA للإفلات من المقارنة — غيابه يعطي بصمة مختلفة فيُرفض).
 */
/**
 * عنوان العميل الحقيقي بصيغة مجرّدة (بلا بادئة IPv4 المُغلَّفة ولا نطاق الواجهة). يعتمد
 * `req.ip` فيحترم `trust proxy` المشروط في server/index.ts ⇒ عنوان الزبون خلف nginx/Cloudflare
 * لا عنوان الوسيط. مُطابقٌ لدلالة `getClientIp` في authRouter كي لا تختلف صيغة العمود بين
 * الإنشاء والتحديث (اختلافها يكسر مطابقة قرينة الثقة في جسر أجهزة الحضور).
 */
function currentRequestIp(
  req:
    | Request
    | { ip?: string; socket?: { remoteAddress?: string } }
    | null
    | undefined,
): string | null {
  const raw = req as
    | { ip?: string; socket?: { remoteAddress?: string } }
    | null
    | undefined;
  const value = raw?.ip ?? raw?.socket?.remoteAddress ?? "";
  const withoutZone = value.split("%")[0];
  const clean = withoutZone.startsWith("::ffff:")
    ? withoutZone.slice(7)
    : withoutZone;
  return clean ? clean.slice(0, 45) : null;
}

function getRequestUserAgent(
  req: Request | { headers?: Record<string, unknown> } | null | undefined,
): string {
  if (!req) return "";
  const anyReq = req as { headers?: Record<string, unknown> };
  const ua = anyReq.headers?.["user-agent"];
  return typeof ua === "string" ? ua : "";
}

/** يحسب بصمة الجلسة من الطلب الحالي (sha256 مقطوع ٣٢ خانة hex — كافٍ لتمييز جهاز). */
export function computeSessionFingerprint(
  req:
    | Request
    | {
        ip?: string;
        headers?: Record<string, unknown>;
        socket?: { remoteAddress?: string };
      }
    | null
    | undefined,
): string {
  const ua = getRequestUserAgent(req);
  return createHash("sha256").update(ua).digest("hex").slice(0, 32);
}

/**
 * حمولة الجلسة = المعرّف + بصمة الجهاز. **الدور لا يُحفظ في الـJWT** ويُقرأ دائماً من
 * قاعدة البيانات (المصدر الموثوق) — فلا يستطيع توكنٌ مسروق/قديم تثبيت دور مرتفع.
 * `iat` (وقت الإصدار، بالثواني) يُستعمل لإبطال الجلسات عبر `users.sessionsValidFrom`.
 * `fp` (بصمة الجهاز) يُقارَن بالطلب الحالي عبر `getUserFromRequest` ⇒ توكن مسروق
 * من جهاز آخر يَفشل verifyToken (fp لا يتطابق) ⇒ re-login إجباري.
 *
 * `companyId` (اختياري): هوية الشركة في وضع تعدّد الشركات — يُستخرَج من التوكن مبكراً
 * (server/index.ts، قبل إنشاء سياق tRPC) لتحديد قاعدة الاتصال قبل أي استعلام. تبقى
 * اختيارية عمداً كي لا ينكسر أي نشر أحادي الشركة (لا CONTROL_DATABASE_URL مضبوطاً)
 * — تلك التوكنات تُصدَر وتُتحقَّق بلا هذا الحقل تماماً كسلوك المشروع الحالي.
 */
// `sid` (اختياري): معرّف سطر userSessions — يتيح إبطال جهاز واحد بعينه (راجع تعليق
// userSessions في drizzle/schema.ts). توكنات ما قبل هذه الميزة لا تحمله ⇒ تستمرّ
// بالعمل عبر sessionsValidFrom الجماعي فقط (بلا تحقّق فردي، بلا انحدار).
export type SessionPayload = {
  uid: number;
  iat: number;
  fp?: string;
  sid?: number;
  /** Explicit reissue watermark matching users.sessionsValidFrom (seconds) on self password change. */
  rvw?: number;
  /** SHA-256 thumbprint of the native app's non-exportable EC public key. */
  dpk?: string;
  /** Versioned allow-listed native client bound to a newly issued device session. */
  dpc?: NativeClientId;
};

/**
 * Sign a session JWT for a local user.
 */
export async function signSession(
  uid: number,
  expiresInMs: number = SESSION_DEFAULT_MS,
  req?:
    | Request
    | {
        ip?: string;
        headers?: Record<string, unknown>;
        socket?: { remoteAddress?: string };
      }
    | null,
  iatSec?: number,
  _unusedLegacyCompanyId?: number,
  sid?: number,
  deviceKeyThumbprint?: string,
  nativeClientId?: NativeClientId,
): Promise<string> {
  const hasExplicitIat =
    typeof iatSec === "number" && Number.isInteger(iatSec) && iatSec > 0;
  const issuedAtSeconds = hasExplicitIat
    ? iatSec
    : Math.floor(Date.now() / 1000);
  const expirationSeconds =
    Math.floor(Date.now() / 1000) + Math.floor(expiresInMs / 1000);
  const claims: Record<string, unknown> = { uid };
  // البصمة تُحسب فقط عند توفّر الطلب. الاستدعاءات بلا req (اختبارات وحدة) تُصدر
  // توكناً بلا fp — ويعامله verifySession كـlegacy (لا مقارنة) لكي لا تنكسر.
  if (req && !deviceKeyThumbprint) {
    claims.fp = computeSessionFingerprint(req);
  }
  if (deviceKeyThumbprint) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(deviceKeyThumbprint)) {
      throw new Error("Invalid native device key thumbprint");
    }
    claims.dpk = deviceKeyThumbprint;
    if (nativeClientId != null) {
      if (!isNativeClientId(nativeClientId))
        throw new Error("Invalid native client identity");
      claims.dpc = nativeClientId;
    }
  } else if (nativeClientId != null) {
    throw new Error("Native client identity requires a device-bound session");
  }
  // اختياري — معرّف سطر userSessions (راجع تعليق SessionPayload). الاستدعاءات بلا sid
  // (اختبارات وحدة/مسارات لا تُنشئ سطر جلسة) تُصدر توكناً بلا تتبّع فردي، سلوك legacy.
  if (typeof sid === "number" && Number.isInteger(sid) && sid > 0) {
    claims.sid = sid;
    if (hasExplicitIat) {
      claims.rvw = issuedAtSeconds;
    }
  }
  return (
    new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(issuedAtSeconds)
      // nbf = iat: التوكن لا يُقبَل قبل لحظة إصداره (يقطع replay من مزامنة ساعة عكسية).
      .setNotBefore(issuedAtSeconds)
      .setExpirationTime(expirationSeconds)
      .sign(getSecret())
  );
}

/**
 * Verify a session JWT. Returns null on any failure (missing/invalid/expired).
 *
 * إن مُرّر `req`: نقارن `fp` المخزّن في التوكن مع بصمة الطلب الحالي. عدم التطابق ⇒ null.
 * إن لم يُمرَّر `req` (استعمال داخلي أو اختبارات): نتجاهل المقارنة ونرجع الحمولة فقط.
 *
 * **سياسة الـlegacy**: التوكنات القديمة (قبل إضافة البصمة) لا تحمل `fp`. عند تمرير `req`
 * نُلزم وجود `fp` ⇒ تلك التوكنات تُرفض ويُعاد المستخدم لتسجيل الدخول (ترقية أمنية لمرّة واحدة).
 */
export async function verifySession(
  token: string | undefined | null,
  req?:
    | Request
    | {
        ip?: string;
        headers?: Record<string, unknown>;
        socket?: { remoteAddress?: string };
      }
    | null,
): Promise<SessionPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSecret(), {
      algorithms: ["HS256"],
      // هامش ٦٠ث لـnbf/exp: نمط إعادة الإصدار عند تغيير كلمة المرور يضع nbf=iat=validFromSec+1
      clockTolerance: 60,
    });
    // تذكرة التحدّي 2FA (twoFactorTicket) تُوقَّع بنفس السرّ/الخوارزمية وتحمل uid/iat/fp — لكنها
    // تحمل `purpose` صريحاً. جلسة signSession لا تحمل purpose إطلاقاً ⇒ رفض أي توكن يحمله يمنع
    // استعمال تذكرة 2FA كوكيَ جلسة (تجاوز التحقّق الثاني عند تسريب كلمة المرور — P1، مراجعة Codex).
    if (payload.purpose != null) return null;
    // Reject legacy multi-tenant tokens minted for an isolated company DB so their
    // local `uid`/`sid` values can never authenticate against `DATABASE_URL`.
    if (payload.companyId != null) return null;
    if (
      typeof payload.companyCode === "string" &&
      payload.companyCode.trim() !== ""
    ) {
      return null;
    }
    const uid = Number(payload.uid);
    const iat = Number(payload.iat);
    if (!Number.isInteger(uid) || uid <= 0) return null;
    if (!Number.isInteger(iat) || iat <= 0) return null;
    // منع تَلاعب clock skew: توكن iat في المستقبل (بهامش +٦٠ث) ⇒ غير صالح.
    const nowSec = Math.floor(Date.now() / 1000);
    if (iat > nowSec + 60) return null;

    const fp = typeof payload.fp === "string" ? payload.fp : undefined;
    // اختياري — راجع تعليق SessionPayload.sid. توكنات قبل هذه الميزة تعود بلا sid.
    const sid =
      typeof payload.sid === "number" &&
      Number.isInteger(payload.sid) &&
      payload.sid > 0
        ? payload.sid
        : undefined;
    const rvw =
      typeof payload.rvw === "number" &&
      Number.isInteger(payload.rvw) &&
      payload.rvw > 0
        ? payload.rvw
        : undefined;
    const dpk =
      typeof payload.dpk === "string" && /^[A-Za-z0-9_-]{43}$/.test(payload.dpk)
        ? payload.dpk
        : undefined;
    const dpc = isNativeClientId(payload.dpc) ? payload.dpc : undefined;

    // إن مُرّر طلب: ألزم تطابق fp دائماً ⇒ يحبط إعادة استعمال التوكن من جهاز آخر.
    // المقارنة إلزامية حتى بلا ترويسة UA (بصمة الفراغ لن تطابق بصمة جهاز حقيقي) —
    // كانت تُتخطّى عند غياب UA وIP معاً، وبعد إسقاط مكوّن IP من البصمة (٦/٧) صار
    // التخطّي ثغرةً (تجريد UA = تجاوز الربط بالجهاز). الاستدعاء بلا req (اختبارات/
    // استعمال داخلي) يبقى بلا مقارنة كما كان.
    if (req) {
      if (dpk) {
        // Proof-bound cookies stay protected even if an attacker strips or spoofs headers.
        const requestClientId = nativeClientIdFromRequest(req);
        if (!sid || !requestClientId || !isCurrentNativeClient(req))
          return null;
        // Device-bound sessions created after the Expo client was introduced
        // are tied to one explicit app identity. Older Android sessions have
        // no claim and remain protected by their existing P-256 proof.
        if (dpc && dpc !== requestClientId) return null;
      } else {
        // A declared native client must upgrade through authenticated key registration.
        // Browser sessions retain their existing fingerprint behavior unchanged.
        if (isNativeClientRequest(req)) return null;
        const current = computeSessionFingerprint(req);
        if (!fp || current !== fp) return null;
      }
    }

    return { uid, iat, fp, sid, rvw, dpk, dpc };
  } catch {
    return null;
  }
}

/** ناتج تحليل جلسة الطلب: المستخدم (أو null) + معرّف سطر الجلسة الفردية (أو null إن كان
 *  التوكن legacy بلا sid، أو لا مستخدم). راجع تعليق userSessions في drizzle/schema.ts. */
export type SessionContext = {
  user: User | null;
  sessionId: number | null;
  /**
   * Set only after the request has passed the device-bound session proof.
   * Routers can use this to make a native-only surface fail closed instead of
   * trusting a spoofable client header.
   */
  nativeClientId: NativeClientId | null;
};

/**
 * يفحص هل يُسمح بالجلسات القديمة (التي لا تحوي sid في الـJWT) وفق متغيّرات البيئة.
 * VULN-RBAC-04: يمكن حظر الجلسات القديمة بضبط ALLOW_LEGACY_SESSIONS=false أو DISABLE_LEGACY_SESSIONS=true.
 */
export function isLegacySessionAllowed(
  hasSid: boolean,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  if (!hasSid && (env.ALLOW_LEGACY_SESSIONS === "false" || env.DISABLE_LEGACY_SESSIONS === "true")) {
    return false;
  }
  return true;
}

/**
 * يتحقق من أهلية وصلاحية المستخدم للجلسة (الحالة، الفعالية، انتهاء الصلاحية وتطابق إصدار التوكن).
 */
export function validateUserForSession(
  user: {
    isActive?: boolean | null;
    status?: string | null;
    accessExpiresAt?: Date | null;
    tokenVersion?: number | null;
    mustChangePassword?: boolean | null;
    tempPasswordExpiresAt?: Date | string | null;
  } | null | undefined,
  tokenVersion?: number | null,
  nowMs: number = Date.now(),
): boolean {
  if (!user || !user.isActive) return false;
  if (user.status != null && user.status !== "ACTIVE") return false;
  if (user.accessExpiresAt && user.accessExpiresAt.getTime() <= nowMs) return false;
  if (user.mustChangePassword && user.tempPasswordExpiresAt) {
    const expMs =
      user.tempPasswordExpiresAt instanceof Date
        ? user.tempPasswordExpiresAt.getTime()
        : new Date(user.tempPasswordExpiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
  }
  if (
    user.tokenVersion != null &&
    tokenVersion != null &&
    user.tokenVersion !== tokenVersion
  ) {
    return false;
  }
  return true;
}

export const isSessionUserValid = validateUserForSession;

/**
 * يتحقق مما إذا كان وقت إصدار التوكن يسبق أو يطابق وقت إبطال الجلسات.
 * AUTH-02: أي توكن iat <= validFromSec (بالثواني) يعتبر مبطلاً.
 */
export function isSessionRevokedByTimestamp(
  iat: number,
  validFromSecOrDate?: number | Date | string | null,
): boolean {
  const validFromSec =
    typeof validFromSecOrDate === "number"
      ? validFromSecOrDate
      : validFromSecOrDate
        ? Math.floor(new Date(validFromSecOrDate).getTime() / 1000)
        : 0;
  return iat <= validFromSec;
}

/** يحلّل جلسة الطلب كاملةً: المستخدم + معرّف الجلسة الفردية (إن وُجد). المصدر الموحّد
 *  الذي يبنى عليه getUserFromRequest (للمسارات التي لا تحتاج sessionId). */
export async function getSessionContext(req: Request): Promise<SessionContext> {
  const cookies = parseCookie(req.headers.cookie ?? "");
  // نمرّر req ⇒ verifySession يُلزم تطابق بصمة الجهاز مع التوكن.
  const session = await verifySession(cookies[COOKIE_NAME], req);
  if (!session) return { user: null, sessionId: null, nativeClientId: null };

  const db = getDb();
  if (!db) return { user: null, sessionId: null, nativeClientId: null };

  // uid وsid (إن وُجد) كلاهما معروفان فور فكّ الـJWT أعلاه — لا تبعية بيانات فعلية بين
  // استعلامَي users وuserSessions ⇒ نُطلقهما معاً (مراجعة أداء ٣/٧: كانا متسلسلين فيضاعفان
  // جولة DB على كل طلبٍ مُصادَق، وهو المسار الأسخن في كامل النظام). توكن legacy بلا sid
  // لا يُطلق الاستعلام الثاني إطلاقاً (لا صفّ يخصّه أساساً).
  const hasSid = typeof session.sid === "number";
  if (!isLegacySessionAllowed(hasSid)) {
    return { user: null, sessionId: null, nativeClientId: null };
  }

  const canCacheSession = isAuthSessionCacheEnabled() && !session.dpk;
  const cacheKey = `${session.uid}:${hasSid ? session.sid : "legacy"}`;
  let rows: User[] | undefined;
  let srows: UserSession[] | undefined;
  let servedFromCache = false;

  if (canCacheSession) {
    const cached = authSessionCache.get(cacheKey);
    if (cached && Date.now() - cached.at <= AUTH_SESSION_CACHE_TTL_MS) {
      authSessionCache.delete(cacheKey);
      authSessionCache.set(cacheKey, cached);
      rows = [{ ...cached.user }];
      srows = cached.sessionRow ? [{ ...cached.sessionRow }] : [];
      servedFromCache = true;
    }
  }

  if (!rows || !srows) {
    const startEpoch = authSessionCacheEpoch;
    const loadFromDb = async (): Promise<{ rows: User[]; srows: UserSession[] }> => {
      const queries = [
        Promise.resolve(
          db.select().from(users).where(eq(users.id, session.uid)).limit(1),
        ),
        Promise.resolve(
          hasSid
            ? db
                .select()
                .from(userSessions)
                .where(eq(userSessions.id, session.sid as number))
                .limit(1)
            : Promise.resolve([] as UserSession[]),
        ),
      ] as const;
      try {
        const [uRows, sessRows] = await Promise.all(queries);
        return { rows: uRows, srows: sessRows };
      } catch (error) {
        // Context may catch authentication failures. Keep its promise pending until
        // every launched SQL sibling settles, preserving the original first error.
        await Promise.allSettled(queries);
        throw error;
      }
    };

    if (canCacheSession) {
      let pending = inFlightAuthSessionLoads.get(cacheKey);
      if (!pending) {
        pending = loadFromDb().finally(() => {
          if (inFlightAuthSessionLoads.get(cacheKey) === pending) {
            inFlightAuthSessionLoads.delete(cacheKey);
          }
        });
        inFlightAuthSessionLoads.set(cacheKey, pending);
      }
      const loaded = await pending;
      rows = loaded.rows.map((u) => ({ ...u }));
      srows = loaded.srows.map((s) => ({ ...s }));
      if (
        authSessionCacheEpoch === startEpoch &&
        rows[0] &&
        (!hasSid || srows[0])
      ) {
        authSessionCache.delete(cacheKey);
        authSessionCache.set(cacheKey, {
          at: Date.now(),
          userId: rows[0].id,
          user: { ...rows[0] },
          sessionRow: hasSid && srows[0] ? { ...srows[0] } : null,
        });
        if (authSessionCache.size > AUTH_SESSION_CACHE_MAX_ENTRIES) {
          const oldest = authSessionCache.keys().next().value;
          if (oldest !== undefined) authSessionCache.delete(oldest);
        }
      }
    } else {
      const loaded = await loadFromDb();
      rows = loaded.rows;
      srows = loaded.srows;
    }
  }

  const user = rows[0];
  if (!validateUserForSession(user, (session as any).tokenVersion))
    return { user: null, sessionId: null, nativeClientId: null };

  // إبطال فردي (AUTH-03): توكن يحمل sid ⇒ يجب أن يقابل سطراً حيّاً (غير مُبطَل/منتهٍ)
  // في userSessions. مكمِّل لا بديل لفحص sessionsValidFrom أدناه — يتيح طرد جهازٍ واحدٍ
  // بعينه (revokeSession) بلا مسّ بقية جلسات المستخدم.
  let sessionId: number | null = null;
  const srow = hasSid ? srows[0] : undefined;
  if (hasSid) {
    const expired =
      !srow || srow.revokedAt != null || srow.expiresAt.getTime() < Date.now();
    if (!srow || srow.userId !== user.id || expired) {
      return { user: null, sessionId: null, nativeClientId: null };
    }
    sessionId = srow.id;
  }

  // إبطال الجلسات (AUTH-02 / CF-09): أيّ توكن iat <= sessionsValidFrom (بالثواني) يُرفض —
  // بما فيه ما صُكّ في **نفس ثانية** الإبطال (يسدّ النافذة العمياء دون الثانية للتوكنات القديمة بلا sid).
  // الاستثناء الوحيد هو كوكي إعادة الإصدار الذاتي في auth.changePassword الذي يحمل sid حيّاً غير مُبطَل
  // وعلامة rvw === validFromSec في نفس الثانية (بلا تقديم iat في المستقبل).
  const validFromSec = user.sessionsValidFrom
    ? Math.floor(new Date(user.sessionsValidFrom).getTime() / 1000)
    : 0;
  const isCurrentPasswordReissue =
    hasSid &&
    srow != null &&
    srow.revokedAt == null &&
    session.rvw != null &&
    session.rvw === validFromSec &&
    session.iat === validFromSec;
  if (
    !isCurrentPasswordReissue &&
    isSessionRevokedByTimestamp(session.iat, validFromSec)
  ) {
    return { user: null, sessionId: null, nativeClientId: null };
  }

  if (hasSid && srow) {
    if (session.dpk) {
      const currentMarker = srow.userAgent;
      if (!currentMarker)
        return { user: null, sessionId: null, nativeClientId: null };
      const rawSessionToken = cookies[COOKIE_NAME]!;
      let proof: { counter: number; nextMarker: string };
      try {
        proof = verifyNativeRequestProof({
          req,
          sessionToken: rawSessionToken,
          expectedKeyThumbprint: session.dpk,
          currentMarker,
        });
      } catch {
        return { user: null, sessionId: null, nativeClientId: null };
      }
      if (
        !(await consumeNativeProofReplayToken(
          db,
          srow.id,
          rawSessionToken,
          req,
          proof.counter,
        ))
      ) {
        return { user: null, sessionId: null, nativeClientId: null };
      }
      const method = (req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        const updateResult = await db
          .update(userSessions)
          .set({ userAgent: proof.nextMarker })
          .where(
            and(
              eq(userSessions.id, srow.id),
              eq(userSessions.userId, user.id),
              eq(userSessions.userAgent, currentMarker),
              isNull(userSessions.revokedAt),
            ),
          );
        if (extractAffectedRows(updateResult) !== 1) {
          return { user: null, sessionId: null, nativeClientId: null };
        }
      }
    }
    // لمسة last-seen مُلطَّفة (best-effort، لا تُعطِّل الطلب إن فشلت) — لا كتابة على كل طلب.
    //
    // نُحدِّث معها `ipAddress` إن تغيّر: (١) شاشة «الجلسات النشطة» كانت تعرض عنوان لحظة الدخول
    // فتُضلّل بعد أسابيع من بقاء الجلسة مفتوحة؛ (٢) والأهمّ — جسر أجهزة الحضور يستنتج «عنوان
    // المتجر الحاليّ» من هذه الأعمدة ليعتمد تلقائياً عنوان الجهاز بعد أن يغيّره المزوّد
    // (server/services/hrDevices/originTrust.ts). عنوانٌ متجمّد هنا = تعافٍ لا يعمل هناك.
    if (Date.now() - srow.lastSeenAt.getTime() > LAST_SEEN_TOUCH_MS) {
      const now = new Date();
      const observedIp = currentRequestIp(req);
      if (servedFromCache) {
        const cached = authSessionCache.get(cacheKey);
        if (cached?.sessionRow) {
          cached.sessionRow = {
            ...cached.sessionRow,
            lastSeenAt: now,
            ...(observedIp && observedIp !== srow.ipAddress
              ? { ipAddress: observedIp }
              : {}),
          };
        }
      }
      db.update(userSessions)
        .set({
          lastSeenAt: now,
          ...(observedIp && observedIp !== srow.ipAddress
            ? { ipAddress: observedIp }
            : {}),
        })
        .where(eq(userSessions.id, srow.id))
        .catch((e: unknown) =>
          logger.warn(
            { err: e, sessionId: srow.id },
            "session.touch_last_seen_failed",
          ),
        );
    }
  } else {
    // VULN-RBAC-04: جلسات legacy (بلا sid) تخضع للتحقق الإضافي من عدم تطابق إصدار التوكن
    if (
      (user as any).tokenVersion != null &&
      (session as any).tokenVersion != null &&
      (session as any).tokenVersion !== (user as any).tokenVersion
    ) {
      return { user: null, sessionId: null, nativeClientId: null };
    }
  }

  return {
    user,
    sessionId,
    nativeClientId: session.dpk ? (session.dpc ?? NATIVE_CLIENT_ID) : null,
  };
}

/** Resolve the authenticated user from the request session cookie, or null. */
export async function getUserFromRequest(req: Request): Promise<User | null> {
  return (await getSessionContext(req)).user;
}
