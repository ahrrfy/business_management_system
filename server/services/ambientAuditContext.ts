import { AsyncLocalStorage } from "node:async_hooks";
import type { TrpcContext } from "../context";

export type AmbientAuditContext = {
  userId?: number | null;
  branchId?: number | null;
  ipAddress?: string | null;
  screenPath?: string | null;
  requestId?: string | null;
  sessionId?: string | number | null;
  userAgent?: string | null;
};

type AmbientRequestLike = TrpcContext["req"] | null | undefined;

const ambientAuditStorage = new AsyncLocalStorage<AmbientAuditContext>();

export function positiveBranchId(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

export function sanitizeShortToken(value: unknown, maxLen = 64): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const normalized = String(value).replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
  return normalized || undefined;
}

export function sanitizeUserAgent(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\r\n\t]+/g, " ").trim().slice(0, 240);
  return normalized || undefined;
}

export function normalizedScreenPath(value: string | null | undefined): string | null {
  const path = value?.trim();
  if (!path?.startsWith("/")) return null;
  return path.split(/[?#]/, 1)[0]!.slice(0, 255);
}

/**
 * يلتقط pathname فقط؛ query قد يحمل بحثاً أو معرّفات لا حاجة لها في أثر الشاشة.
 * Referer إفادةٌ من العميل لا حقيقةٌ سلطوية، لذلك لا نقبله إلا إذا طابق مضيف الطلب الذي
 * مرّره الوكيل العكسي. اسم إجراء tRPC يبقى المصدر الحاكم لما نُفّذ فعلاً.
 */
export function auditScreenPath(req: AmbientRequestLike): string | null {
  const reported = req?.headers?.["x-erp-screen-path"];
  if (typeof reported === "string") {
    const path = normalizedScreenPath(reported);
    if (path) return path;
  }
  const raw = req?.headers?.referer;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw);
    const forwardedHost = req?.headers?.["x-forwarded-host"];
    const expectedHost = (
      (typeof forwardedHost === "string" ? forwardedHost.split(",", 1)[0] : undefined) ??
      req?.headers?.host
    )?.trim().toLowerCase();
    if (!expectedHost || url.host.toLowerCase() !== expectedHost) return null;
    return normalizedScreenPath(url.pathname);
  } catch {
    return null;
  }
}

export function getAmbientAuditContext(): AmbientAuditContext | undefined {
  return ambientAuditStorage.getStore();
}

export function ambientAuditContextFromRequest(
  req: AmbientRequestLike,
  extra?: { user?: TrpcContext["user"]; sessionId?: number | string | null },
): AmbientAuditContext {
  const current = ambientAuditStorage.getStore();
  const reqWithId = req as ({ id?: unknown } & NonNullable<TrpcContext["req"]>) | undefined;
  return {
    userId: extra?.user !== undefined ? (extra.user?.id ?? null) : (current?.userId ?? null),
    branchId:
      extra?.user !== undefined
        ? positiveBranchId(extra.user?.branchId)
        : (positiveBranchId(current?.branchId) ?? null),
    ipAddress: req?.ip ?? current?.ipAddress ?? null,
    screenPath: (req ? auditScreenPath(req) : null) ?? current?.screenPath ?? null,
    requestId: sanitizeShortToken(reqWithId?.id) ?? sanitizeShortToken(current?.requestId) ?? null,
    sessionId:
      extra?.sessionId !== undefined
        ? (sanitizeShortToken(extra.sessionId) ?? null)
        : (sanitizeShortToken(current?.sessionId) ?? null),
    userAgent:
      sanitizeUserAgent(req?.headers?.["user-agent"]) ?? sanitizeUserAgent(current?.userAgent) ?? null,
  };
}

export function runWithAmbientAuditContext<T>(
  context: AmbientAuditContext,
  work: () => T,
): T {
  const current = ambientAuditStorage.getStore();
  const merged: AmbientAuditContext = {
    userId: context.userId !== undefined ? context.userId : (current?.userId ?? null),
    branchId:
      context.branchId !== undefined
        ? positiveBranchId(context.branchId)
        : (positiveBranchId(current?.branchId) ?? null),
    ipAddress: context.ipAddress ?? current?.ipAddress ?? null,
    screenPath: context.screenPath !== undefined ? context.screenPath : (current?.screenPath ?? null),
    requestId: sanitizeShortToken(context.requestId) ?? sanitizeShortToken(current?.requestId) ?? null,
    sessionId:
      context.sessionId !== undefined
        ? (sanitizeShortToken(context.sessionId) ?? null)
        : (sanitizeShortToken(current?.sessionId) ?? null),
    userAgent: sanitizeUserAgent(context.userAgent) ?? sanitizeUserAgent(current?.userAgent) ?? null,
  };
  return ambientAuditStorage.run(merged, work);
}

type MutationAuditScope = { writes: number };

/**
 * نطاقٌ معزول لكل استدعاء tRPC. يسمح للطبقة العامة أن تعرف هل كتبت الحركة سجلاً متخصصاً
 * بالفعل، كي لا تضيف سطراً عاماً مكرراً. AsyncLocalStorage مهم هنا لأن طلبات batch قد تعمل
 * بالتوازي على كائن req واحد؛ علامة على req كانت ستخلط حركتين مستقلتين.
 */
const mutationAuditScope = new AsyncLocalStorage<MutationAuditScope>();

export function noteAuditWrite(): void {
  const scope = mutationAuditScope.getStore();
  if (scope) scope.writes += 1;
}

/** يُعلِم النطاق أنّ الحركة سُجِّلت ذرّياً في الطلب الأصلي (إعادة idempotent) فلا يُنشأ سطرٌ عامٌّ ثانٍ. */
export function noteIdempotentAuditReplay(): void {
  noteAuditWrite();
}

export async function withMutationAuditScope<T>(work: () => Promise<T>): Promise<{
  value: T;
  specializedAuditWritten: boolean;
}> {
  return mutationAuditScope.run({ writes: 0 }, async () => {
    const value = await work();
    return { value, specializedAuditWritten: (mutationAuditScope.getStore()?.writes ?? 0) > 0 };
  });
}
