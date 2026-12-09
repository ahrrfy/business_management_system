import {
  classifyR2Failure,
  isImageStoreClientAbortError,
  isImageStoreUnavailableError,
} from "./resilience";
import type {
  DeleteIfUnlockedOutcome,
  ImageStore,
  TryDeleteUnlockedStudioObjectResult,
} from "./types";

const LOCKED_OR_DENIED_CODES = new Set([
  "AccessDenied",
  "ObjectLockConfigurationNotFoundError",
  "InvalidObjectState",
  "BypassGovernanceRetention",
]);

const OBJECT_LOCK_MESSAGE_PATTERN =
  /object[\s_-]*lock|bucket[\s_-]*lock|retention|worm|governance|compliance/i;

/**
 * يصنّف رفض الحذف الناتج عن قفل احتفاظ R2 Bucket Lock / Object Lock أو HTTP 403 AccessDenied
 * بحيث يؤجَّل الكائن بأمان دون إثارة إنذارات أعطال دائمة أو فتح قاطع الدائرة.
 */
export function isR2LockedOrDeniedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isImageStoreUnavailableError(error) || isImageStoreClientAbortError(error)) {
    return false;
  }
  const e = error as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    Message?: string;
    statusCode?: number;
    $metadata?: { httpStatusCode?: number };
  };
  const status = e.$metadata?.httpStatusCode ?? e.statusCode;
  if (status === 403) return true;
  const codes = [e.name, e.Code, e.code].filter((v): v is string => typeof v === "string");
  for (const c of codes) {
    if (LOCKED_OR_DENIED_CODES.has(c) || c.startsWith("ObjectLock")) {
      return true;
    }
  }
  const msg = `${typeof e.message === "string" ? e.message : ""} ${typeof e.Message === "string" ? e.Message : ""}`;
  if (
    (status === 400 || codes.includes("InvalidRequest") || codes.includes("InvalidArgument")) &&
    OBJECT_LOCK_MESSAGE_PATTERN.test(msg)
  ) {
    return true;
  }
  return false;
}

export function extractUnlockedDeleteErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "UNKNOWN_ERROR";
  if (isImageStoreUnavailableError(error)) {
    if (error.reason === "upstream" && error.cause && typeof error.cause === "object") {
      return extractUnlockedDeleteErrorCode(error.cause);
    }
    return `R2_${error.reason.toUpperCase()}`;
  }
  const e = error as {
    code?: string;
    Code?: string;
    name?: string;
    statusCode?: number;
    $metadata?: { httpStatusCode?: number };
  };
  if (typeof e.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(e.code)) return e.code;
  if (typeof e.Code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(e.Code)) return e.Code;
  const status = e.$metadata?.httpStatusCode ?? e.statusCode;
  if (typeof status === "number") return `HTTP_${status}`;
  if (typeof e.name === "string" && e.name !== "Error" && /^[A-Za-z0-9_.-]{1,64}$/.test(e.name)) {
    return e.name;
  }
  return "IMAGE_STORE_DELETE_FAILED";
}

/**
 * يحاول حذف كائن استوديو غير مقفل بأمان عبر أي سائق ImageStore مع تحويل رفض قفل الاحتفاظ (403)
 * والأعطال الشبكية العابرة إلى نتيجة مهيكلة بلا رمي استثناءات غير معالَجة.
 */
export async function tryDeleteUnlockedStudioObject(
  store: ImageStore,
  key: string,
): Promise<TryDeleteUnlockedStudioObjectResult> {
  try {
    const outcome: DeleteIfUnlockedOutcome = store.deleteIfUnlocked
      ? await store.deleteIfUnlocked(key)
      : (await store.delete(key), "DELETED" as const);
    return outcome === "LOCKED_OR_DENIED"
      ? { outcome: "LOCKED_OR_DENIED" }
      : { outcome: "DELETED" };
  } catch (error) {
    if (isR2LockedOrDeniedError(error)) {
      return { outcome: "LOCKED_OR_DENIED" };
    }
    if (classifyR2Failure(error) === "not_found") {
      return { outcome: "DELETED" };
    }
    return {
      outcome: "TRANSIENT_ERROR",
      errorCode: extractUnlockedDeleteErrorCode(error),
    };
  }
}
