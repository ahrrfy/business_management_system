import { AsyncLocalStorage } from "node:async_hooks";
import { mysqlCodeFrom, toArabicMessage } from "@shared/errorMap.ar";
import { runtimeWorkDrain } from "./workDrain";
import { logAudit } from "../services/auditService";

const backgroundOperationScope = new AsyncLocalStorage<ReadonlySet<string>>();

/** يمنع الاستدعاء الذاتي عند إدخال الدالة المصدّرة نفسها إلى مشغّل الوظائف الخلفية. */
export function isBackgroundOperationActive(job: string): boolean {
  return backgroundOperationScope.getStore()?.has(job) === true;
}

function runInBackgroundOperationScope<T>(
  job: string,
  operation: () => Promise<T>,
): Promise<T> {
  const jobs = new Set(backgroundOperationScope.getStore() ?? []);
  jobs.add(job);
  return backgroundOperationScope.run(jobs, operation);
}

const EFFECT_KEYS = new Set([
  "affected",
  "cancelled",
  "claimed",
  "created",
  "createdCount",
  "dead",
  "deleted",
  "delivered",
  "dispatched",
  "escalated",
  "expired",
  "inserted",
  "notified",
  "processed",
  "removed",
  "retried",
  "revoked",
  "sent",
  "updated",
]);

/** يحوّل نتائج العمال المختلفة إلى رقم أثر واحد من دون حفظ تفاصيل قد تكون حساسة. */
export function backgroundOperationEffectCount(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  }
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + backgroundOperationEffectCount(item), 0);
  }
  if (value === null || typeof value !== "object") return 0;
  let count = 0;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (EFFECT_KEYS.has(key) && typeof item === "number" && Number.isFinite(item) && item > 0) {
      count = Math.max(count, Math.trunc(item));
    }
  }
  return count;
}

/**
 * الطوابير عالية التردّد التي تُجمَّع نبضاتها الناجحة في نافذة ساعية واحدة لمنع تضخّم auditLogs،
 * مع بقاء كل فشل فورياً (0ms) وتفريغ المجمّع عند الإغلاق الرشيق بلا فقدان أي أثر.
 */
export const COALESCED_OUTBOX_JOBS = new Set<string>([
  "web_push_outbox",
  "native_push_outbox",
  "app_notification_outbox",
  "delivery_outbox",
  "whatsapp_outbox",
]);

export const OUTBOX_ROLLUP_WINDOW_MS = 60 * 60 * 1000;

type CoalescedOutboxBucket = {
  effectCount: number;
  runsCount: number;
  windowStartedAtMs: number;
};

const coalescedOutboxBuckets = new Map<string, CoalescedOutboxBucket>();
let backgroundAuditClock: () => number = () => Date.now();

/** أداة اختبار حتمية لضبط ساعة التجميع أو تصفير الدلاء المعزولة بين الاختبارات. */
export function configureBackgroundAuditCoalescingForTests(options?: {
  clock?: () => number;
  reset?: boolean;
}): void {
  if (options?.reset) {
    coalescedOutboxBuckets.clear();
  }
  backgroundAuditClock = options?.clock ?? (() => Date.now());
}

function restoreUnsentBucket(job: string, unsent: CoalescedOutboxBucket): void {
  const current = coalescedOutboxBuckets.get(job);
  if (!current) {
    coalescedOutboxBuckets.set(job, unsent);
    return;
  }
  coalescedOutboxBuckets.set(job, {
    effectCount: current.effectCount + unsent.effectCount,
    runsCount: current.runsCount + unsent.runsCount,
    windowStartedAtMs: Math.min(current.windowStartedAtMs, unsent.windowStartedAtMs),
  });
}

async function writeCoalescedBucketAudit(
  job: string,
  bucket: CoalescedOutboxBucket,
  nowMs: number,
): Promise<boolean> {
  const windowMinutes = Math.max(1, Math.round((nowMs - bucket.windowStartedAtMs) / 60000));
  return logAudit(
    { user: null },
    {
      action: `system.job.${job}`.slice(0, 100),
      entityType: "systemJob",
      entityId: job.slice(0, 50),
      actor: { source: "system", label: "عامل النظام" },
      newValue: {
        effectCount: bucket.effectCount,
        runsCount: bucket.runsCount,
        windowMinutes,
      },
    },
  );
}

async function flushSingleCoalescedJob(job: string, nowMs = backgroundAuditClock()): Promise<void> {
  const bucket = coalescedOutboxBuckets.get(job);
  if (!bucket) return;
  coalescedOutboxBuckets.delete(job);
  const written = await writeCoalescedBucketAudit(job, bucket, nowMs);
  if (!written) {
    restoreUnsentBucket(job, bucket);
  }
}

export function pendingCoalescedBackgroundAuditCount(): number {
  return coalescedOutboxBuckets.size;
}

/** يفرّغ كافة دلاء الطوابير الخلفية المجمّعة قبل إغلاق مجمع اتصالات القاعدة مع استعادة أي دلو متعثر وإعادة المحاولة (صفر فقدان). */
export async function flushCoalescedBackgroundAudits(
  nowMs = backgroundAuditClock(),
  opts?: { maxAttempts?: number; retryDelayMs?: number },
): Promise<number> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 2);
  const retryDelayMs = Math.max(0, opts?.retryDelayMs ?? 120);
  let flushed = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (coalescedOutboxBuckets.size === 0) break;
    const pendingEntries = Array.from(coalescedOutboxBuckets.entries());
    coalescedOutboxBuckets.clear();
    for (const [job, bucket] of pendingEntries) {
      try {
        const ok = await writeCoalescedBucketAudit(job, bucket, nowMs);
        if (ok) {
          flushed += 1;
        } else {
          restoreUnsentBucket(job, bucket);
        }
      } catch {
        restoreUnsentBucket(job, bucket);
      }
    }
    if (coalescedOutboxBuckets.size > 0 && attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return flushed;
}

export function backgroundOperationFailureCount(result: unknown): number {
  if (!result || typeof result !== "object") return 0;
  let count = 0;
  for (const key of ["failedCount", "failed", "errors", "errorCount"]) {
    const item = (result as Record<string, unknown>)[key];
    if (typeof item === "number" && Number.isFinite(item) && item > 0) {
      count = Math.max(count, Math.trunc(item));
    }
  }
  return count;
}

async function auditBackgroundResult(job: string, result: unknown): Promise<void> {
  const failedCount = backgroundOperationFailureCount(result);
  if (failedCount > 0) {
    await auditBackgroundFailure(
      job,
      new Error(`background job reported ${failedCount} item failure(s)`),
    );
  }
  const effectCount = backgroundOperationEffectCount(result);
  const now = backgroundAuditClock();
  if (effectCount <= 0) {
    const pending = coalescedOutboxBuckets.get(job);
    if (pending && now - pending.windowStartedAtMs >= OUTBOX_ROLLUP_WINDOW_MS) {
      await flushSingleCoalescedJob(job, now);
    }
    return;
  }
  if (COALESCED_OUTBOX_JOBS.has(job)) {
    const existing = coalescedOutboxBuckets.get(job);
    const bucket: CoalescedOutboxBucket = existing
      ? {
          effectCount: existing.effectCount + effectCount,
          runsCount: existing.runsCount + 1,
          windowStartedAtMs: existing.windowStartedAtMs,
        }
      : {
          effectCount,
          runsCount: 1,
          windowStartedAtMs: now,
        };
    coalescedOutboxBuckets.set(job, bucket);
    if (now - bucket.windowStartedAtMs >= OUTBOX_ROLLUP_WINDOW_MS) {
      await flushSingleCoalescedJob(job, now);
    }
    return;
  }
  await logAudit(
    { user: null },
    {
      action: `system.job.${job}`.slice(0, 100),
      entityType: "systemJob",
      entityId: job.slice(0, 50),
      actor: { source: "system", label: "عامل النظام" },
      newValue: { effectCount },
    },
  );
}

async function auditBackgroundFailure(job: string, error?: unknown): Promise<void> {
  if (coalescedOutboxBuckets.has(job)) {
    try {
      await flushSingleCoalescedJob(job, backgroundAuditClock());
    } catch {
      // لا نحجب تسجيل الفشل الفوري مهما حدث أثناء تفريغ النجاحات السابقة.
    }
  }
  const errObj = error instanceof Error ? error : undefined;
  const dbCode = mysqlCodeFrom(errObj?.cause ?? error);
  const rawCode =
    dbCode ??
    (typeof (error as { code?: unknown } | null)?.code === "string"
      ? String((error as { code: string }).code)
      : errObj?.name || "JOB_FAILURE");
  const errorCode = rawCode.trim().slice(0, 64) || "JOB_FAILURE";
  const messageAr = toArabicMessage({
    trpcCode: "INTERNAL_SERVER_ERROR",
    originalMessage: errObj?.message,
    cause: errObj?.cause ?? error,
  })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  await logAudit(
    { user: null },
    {
      action: `system.job.${job}`.slice(0, 100),
      entityType: "systemJob",
      entityId: job.slice(0, 50),
      actor: { source: "system", label: "عامل النظام" },
      outcome: "FAILURE",
      error: { code: errorCode, messageAr },
      newValue: { errorCode, errorMessage: messageAr },
    },
  );
}

/**
 * يشغّل دورة عامل خلفي داخل بوابة التفريغ الرشيق (`runtimeWorkDrain`) مع تسجيل أثر التدقيق
 * المركزي `system.job.<job>`. يُعيد `[result]` عند التنفيذ و`[]` عند رفض بدء دورة جديدة أثناء الإغلاق.
 */
export async function runBackgroundJob<T>(
  job: string,
  operation: () => Promise<T>,
): Promise<T[]> {
  if (!runtimeWorkDrain.isAccepting && !runtimeWorkDrain.hasActiveParent) return [];
  return runtimeWorkDrain.run(async () => {
    try {
      const result = await runInBackgroundOperationScope(job, operation);
      await auditBackgroundResult(job, result);
      return [result];
    } catch (error) {
      await auditBackgroundFailure(job, error);
      throw error;
    }
  });
}
