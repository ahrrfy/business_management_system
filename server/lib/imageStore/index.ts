/**
 * برميل + مصنع ImageStore. fs للتطوير/الجلسة فقط؛ R2 خاصّ وإلزامي في الإنتاج.
 * راجع docs/product-image-studio-design-2026-07-21.md §١.
 */
import path from "node:path";
import { FsImageStore } from "./fsStore";
import { R2ImageStore, readR2ImageStoreConfig } from "./r2Store";
import {
  COLD_MIRROR_CADENCE_SECONDS,
  HybridLocalR2ImageStore,
  type DbMediaReconciliationReport,
  type HybridMediaLagSnapshot,
  type HybridMediaOutboxEntry,
} from "./hybridLocalR2Store";
import { readR2ResilienceConfig, type R2ResilienceSnapshot } from "./resilience";
import { logger } from "../../logger";
import type { ImageStore } from "./types";

export {
  MAX_PUBLISHED_PRODUCT_IMAGE_BYTES,
  MAX_PUBLIC_PRODUCT_THUMBNAIL_BYTES,
  PUBLIC_PRODUCT_IMAGE_WIDTHS,
} from "./types";
export type {
  DeleteIfUnlockedOutcome,
  ImageStore,
  ImageStoreReadOptions,
  ObjectHead,
  PublicProductImageWidth,
  PutResult,
  TryDeleteUnlockedStudioObjectResult,
} from "./types";
export { contentHash, extForMime, objectKeyFor, shortHash } from "./contentAddress";
export { FsImageStore } from "./fsStore";
export { R2ImageStore, readR2ImageStoreConfig } from "./r2Store";
export {
  COLD_MIRROR_CADENCE_SECONDS,
  HybridLocalR2ImageStore,
  type DbMediaReconciliationReport,
  type HybridMediaLagSnapshot,
  type HybridMediaOutboxEntry,
};
export {
  ImageStoreUnavailableError,
  ImageStoreClientAbortError,
  R2ResilienceController,
  classifyR2Failure,
  isImageStoreUnavailableError,
  isImageStoreClientAbortError,
  readR2ResilienceConfig,
} from "./resilience";
export type { R2ResilienceConfig, R2ResilienceSnapshot } from "./resilience";
export {
  customizerObjectPrefix,
  customizerObjectRoot,
  imageStoreTenantPrefix,
  isCurrentTenantCandidateKey,
  isCurrentTenantCustomizerKey,
  isLegacyRawStudioOriginalKey,
  studioObjectPrefix,
  studioObjectRoot,
} from "./tenantNamespace";
export {
  isR2LockedOrDeniedError,
  tryDeleteUnlockedStudioObject,
} from "./unlockedDelete";

let cached: ImageStore | null = null;
let cachedDriver: "fs" | "r2" | "hybrid_local_r2" | null = null;

function normalizedImageStoreDriver(env: NodeJS.ProcessEnv): string | undefined {
  return env.IMAGE_STORE_DRIVER?.trim().toLowerCase() || undefined;
}

/**
 * يفحص تفعيل السائق عند الإقلاع بلا اتصال شبكي. غياب المتغيّر يعني أن مرحلة الصور
 * القديمة في MySQL ما زالت فعّالة؛ أمّا ضبطه صراحةً فيحوّل أي اعتماد ناقص إلى فشل مبكر.
 */
export function assertImageStoreStartupConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const configuredDriver = normalizedImageStoreDriver(env);
  if (!configuredDriver) return;
  if (configuredDriver === "r2") {
    readR2ImageStoreConfig(env);
    readR2ResilienceConfig(env);
    return;
  }
  if (configuredDriver === "hybrid_local_r2") {
    readR2ImageStoreConfig(env);
    readR2ResilienceConfig(env);
    if (!env.HYBRID_MEDIA_LOCAL_ROOT?.trim()) {
      throw new Error("ImageStore: HYBRID_MEDIA_LOCAL_ROOT مطلوب مع سائق hybrid_local_r2.");
    }
    return;
  }
  if (configuredDriver !== "fs") {
    throw new Error("ImageStore: IMAGE_STORE_DRIVER يجب أن يكون fs أو r2 أو hybrid_local_r2.");
  }
  if (env.NODE_ENV === "production") {
    throw new Error("ImageStore: سائق fs محظور في الإنتاج؛ اضبط IMAGE_STORE_DRIVER=r2 واعتماد R2 الخاص.");
  }
}

/**
 * بوابة كل عملية على مخزن الكائنات. غياب السائق في الإنتاج يعني مرحلة legacy read-only، لا إذناً
 * ضمنياً بالقرص المحلي. تبقى بوابة الإقلاع أعلاه متسامحة كي يعمل المتجر بالصور القديمة من MySQL.
 */
export function assertImageStoreOperationalConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  assertImageStoreStartupConfiguration(env);
  if (env.NODE_ENV === "production" && !normalizedImageStoreDriver(env)) {
    throw new Error("ImageStore: عمليات الصور متوقفة حتى تهيئة IMAGE_STORE_DRIVER=r2 واعتماد R2 الخاص.");
  }
}

export function isImageStoreOperational(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    assertImageStoreOperationalConfiguration(env);
    return true;
  } catch {
    return false;
  }
}

/**
 * يعيد ImageStore المُهيّأ (مفرد). `IMAGE_STORE_DRIVER`: `fs` (تطوير فقط) أو `r2`.
 * لا يوجد سقوط تلقائي من R2 إلى القرص: الإنتاج بلا R2 يبقى online للصور القديمة، لكن كل عملية
 * object-store تفشل مغلقة بدلاً من تخزين صور كاملة الدقة على الـVPS أو فقد خصوصية الـbucket.
 */
export function getImageStore(): ImageStore {
  assertImageStoreOperationalConfiguration();
  const driver = normalizedImageStoreDriver(process.env) ?? "fs";
  if (cached && cachedDriver === driver) return cached;
  if (driver === "hybrid_local_r2") {
    const remote = new R2ImageStore(readR2ImageStoreConfig(), {
      onResilienceEvent: (event) => {
        const fields = { component: "hybrid_r2_image_store", ...event };
        logger.debug(fields, "hybrid image-store R2 resilience event");
      },
    });
    cached = new HybridLocalR2ImageStore({
      localRoot: process.env.HYBRID_MEDIA_LOCAL_ROOT!.trim(),
      remoteStore: remote,
      coldMirrorRoot: process.env.HYBRID_R2_COLD_MIRROR_ROOT?.trim() || null,
      coldMirrorStatusFile: process.env.HYBRID_R2_COLD_STATUS_FILE?.trim() || null,
    });
    cachedDriver = "hybrid_local_r2";
    return cached;
  }
  if (driver === "r2") {
    cached = new R2ImageStore(readR2ImageStoreConfig(), {
      onResilienceEvent: (event) => {
        const fields = { component: "r2_image_store", ...event };
        if (event.type === "state" || (event.type === "reject" && event.reason !== "circuit_open")) {
          logger.warn(fields, "image-store R2 resilience event");
        } else {
          logger.debug(fields, "image-store R2 resilience event");
        }
      },
    });
    cachedDriver = "r2";
    return cached;
  }
  const root = process.env.IMAGE_STORE_DIR ?? path.join(process.cwd(), ".image-store");
  cached = new FsImageStore(root);
  cachedDriver = "fs";
  return cached;
}

/** metrics محلية للـworker؛ null إذا لم يكن R2 قد أُنشئ بعد. */
export function getImageStoreResilienceSnapshot(): R2ResilienceSnapshot | null {
  if (cached instanceof R2ImageStore) return cached.resilienceSnapshot();
  if (cached instanceof HybridLocalR2ImageStore) {
    return (cached.resilienceSnapshot() as R2ResilienceSnapshot | null) ?? null;
  }
  return null;
}

/** يعدّ سقوط العرض العام فقط، ولا ينشئ السائق أو يكشف شيئاً إن لم يكن R2 مُهيأً. */
export function recordImageStorePublicFallback(): void {
  if (cached instanceof R2ImageStore || cached instanceof HybridLocalR2ImageStore) {
    cached.recordPublicFallback();
  }
}

/** يبدأ عامل تصريف طابور الوسائط الهجين دورياً عند تفعيل hybrid_local_r2. */
export function startHybridImageOutboxWorker(): () => Promise<void> {
  if (process.env.NODE_ENV === "test") return async () => {};
  if (normalizedImageStoreDriver(process.env) !== "hybrid_local_r2") return async () => {};

  const store = getImageStore();
  if (!(store instanceof HybridLocalR2ImageStore)) return async () => {};

  let stopped = false;
  let activePass: Promise<void> | null = null;
  let lastLagCheckAt = 0;
  let lastMaintenanceAt = 0;
  const runPass = async () => {
    if (stopped || activePass) return;
    const task = (async () => {
    try {
      const res = await store.drainPendingOutbox();
      if (res.synced > 0 || res.failedPermanent > 0) {
        logger.info({ component: "hybrid_r2_image_store", ...res }, "hybrid media outbox drain pass");
      }
      const nowMs = Date.now();
      if (nowMs - lastLagCheckAt >= 5 * 60_000) {
        lastLagCheckAt = nowMs;
        const lag = await store.computeLagSnapshot();
        if (lag.alertLevel !== "HEALTHY") {
          logger.warn({ component: "hybrid_r2_image_store", lag }, "hybrid media outbox lag alert");
        }
      }
      if (nowMs - lastMaintenanceAt >= 60 * 60_000) {
        lastMaintenanceAt = nowMs;
        const { getDb } = await import("../../db");
        const db = getDb();
        if (db) {
          const report = await store.reconcileWithDatabase(db);
          if (report.verdict === "CRITICAL_MEDIA_GAP") {
            logger.error({ component: "hybrid_r2_image_store", verdict: report.verdict, missingCount: report.missingEverywhereKeys.length, mismatchCount: report.integrityMismatchKeys.length }, "hybrid media DB reconciliation detected gap");
          }
          const protectedDbKeys = new Set<string>([
            ...report.syncedLocalAndR2Keys,
            ...report.localPresentPendingR2UploadKeys,
            ...report.localMirrorPresentUnverifiedR2Keys,
            ...report.missingEverywhereKeys,
            ...report.integrityMismatchKeys,
          ]);
          await store.pruneStaleTempAndUnreferencedSyncedCache({
            maxAgeMs: 24 * 3_600_000,
            protectedDbKeys,
          });
        }
      }
    } catch (err) {
      logger.warn({ component: "hybrid_r2_image_store", err }, "hybrid media outbox drain pass failed");
    } finally {
      activePass = null;
    }
    })();
    activePass = task;
    await task;
  };

  void runPass();
  const timer = setInterval(() => void runPass(), 15_000);
  timer.unref();

  return async () => {
    stopped = true;
    clearInterval(timer);
    if (activePass) {
      await activePass.catch(() => {});
    }
  };
}

/** لإعادة التهيئة في الاختبارات (يُبطل المفرد المُخبَّأ). */
export function __resetImageStoreForTest(): void {
  cached = null;
  cachedDriver = null;
}
