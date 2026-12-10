import { assertStudioOperationBinding, assertStudioOperationTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, like, or, sql } from "drizzle-orm";
import { productImageObjectStaging, productImageJobs, productImages } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { requireDb } from "../tx";
import * as imageStoreModule from "../../lib/imageStore";
import { getImageStore, isImageStoreOperational, studioObjectPrefix } from "../../lib/imageStore";
import { evaluateStagingRetention, loadR2GcDeletionAuthorization, R2RetentionPolicyError, resolveR2GcMode } from "../../lib/imageStore/r2RetentionPolicy";
import { studioObjectRoot } from "../../lib/imageStore/tenantNamespace";
import { STAGING_AUDIT_INTERVAL_MS, type ProductStudioActor, type StudioStatus } from "./types";
import {
  isManager,
  isRawOriginalKey,
  stageStudioObject,
  type StudioTx,
  withStudioTx,
  writeStudioAuditTx,
} from "./shared";

async function deleteUnlockedRawOriginalObject(
  store: ReturnType<typeof getImageStore>,
  key: string,
): Promise<{ outcome: "DELETED" | "LOCKED_OR_DENIED" | "TRANSIENT_ERROR"; errorCode?: string }> {
  if (
    "tryDeleteUnlockedStudioObject" in imageStoreModule &&
    typeof imageStoreModule.tryDeleteUnlockedStudioObject === "function"
  ) {
    return imageStoreModule.tryDeleteUnlockedStudioObject(store, key);
  }
  try {
    if (typeof store.deleteIfUnlocked === "function") {
      const outcome = await store.deleteIfUnlocked(key);
      return { outcome };
    }
    await store.delete(key);
    return { outcome: "DELETED" };
  } catch (err) {
    const e = err as {
      name?: string;
      Code?: string;
      code?: string;
      message?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const status = e?.$metadata?.httpStatusCode;
    const code = String(e?.Code ?? e?.code ?? e?.name ?? "");
    const msg = String(e?.message ?? "");
    if (
      status === 403 ||
      ["AccessDenied", "ObjectLockConfigurationNotFoundError", "InvalidObjectState", "BypassGovernanceRetention"].includes(code) ||
      ((status === 400 || status === 403) && /object.?lock|retention|governance/i.test(msg))
    ) {
      return { outcome: "LOCKED_OR_DENIED", errorCode: code || "HTTP_403" };
    }
    return { outcome: "TRANSIENT_ERROR", errorCode: code || "DELETE_FAILED" };
  }
}

const TERMINAL_JOB_STATUSES: StudioStatus[] = ["APPROVED", "REJECTED", "CANCELLED", "REVERTED", "FAILED"];

async function isStagingObjectReferencedTx(tx: StudioTx, objectKey: string): Promise<boolean> {
  const rawOriginal = isRawOriginalKey(objectKey);
  const imageRef = await tx
    .select({ id: productImages.id })
    .from(productImages)
    .where(
      rawOriginal
        ? eq(productImages.objectKey, objectKey)
        : or(eq(productImages.objectKey, objectKey), eq(productImages.originalKey, objectKey)),
    )
    .limit(1);
  if (imageRef.length > 0) return true;

  // نفحص مهام الاستوديو الحاملة لهذا المفتاح:
  // 1) أي مهمة غير منتهية ما زالت بحاجة إلى أصولها.
  // 2) أي مهمة APPROVED ما زالت منشورة حالياً على صف في productImages (publishedStudioJobId = job.id)
  //    تُبقي لقطة أصلها ومخرجها محميّةً لمسار الاسترجاع revertStudioTask.
  // 3) لمفاتيح studio/original الخام القديمة نتجاهل originalKey/originalObjectKey لكن نحمي أي صورة منشورة حية (objectKey/processedObjectKey).
  const matchingJobs = await tx
    .select({ id: productImageJobs.id, status: productImageJobs.status })
    .from(productImageJobs)
    .where(
      rawOriginal
        ? eq(productImageJobs.processedObjectKey, objectKey)
        : or(eq(productImageJobs.originalObjectKey, objectKey), eq(productImageJobs.processedObjectKey, objectKey)),
    );
  if (matchingJobs.length === 0) return false;
  if (matchingJobs.some((job) => !TERMINAL_JOB_STATUSES.includes(job.status))) {
    return true;
  }
  const approvedIds = matchingJobs
    .filter((job) => job.status === "APPROVED")
    .map((job) => Number(job.id));
  if (approvedIds.length === 0) return false;
  const publishedRef = await tx
    .select({ id: productImages.id })
    .from(productImages)
    .where(inArray(productImages.publishedStudioJobId, approvedIds))
    .limit(1);
  return publishedRef.length > 0;
}

/**
 * مكنسة الرفع الفاشل: تقفل سجل المفتاح قبل الحذف. upsert لرفعٍ جديد على المفتاح نفسه ينتظر القفل،
 * ثم يعيد PUT بعد الحذف؛ فلا يقطع الكنس مرجعاً جديداً قيد الإنشاء عبر worker آخر.
 */
export async function cleanupStudioStaging(
  limit = 5,
  options: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
    loadDeletionAuthorization?: typeof loadR2GcDeletionAuthorization;
  } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - STAGING_AUDIT_INTERVAL_MS);
  const gcMode = resolveR2GcMode(env);
  const loadDeletionAuthorization = options.loadDeletionAuthorization ?? loadR2GcDeletionAuthorization;
  // تحميلٌ كسولٌ مرّةً واحدة لكل مسح، وخارج أيّ معاملة. كان يُحمَّل في رأس الدالّة دائماً
  // — حتى حين لا مرشّح مؤهّلاً للحذف أصلاً — وهو قراءةٌ وتجزئةٌ قد تبلغ غيغابايتات.
  let authorizationOnce: Promise<{ authorize(objectKey: string): void }> | null = null;
  const deletionAuthorization = () => (authorizationOnce ??= loadDeletionAuthorization(env, now, studioObjectRoot()));
  const candidates = await requireDb()
    .select({ objectKey: productImageObjectStaging.objectKey })
    .from(productImageObjectStaging)
    // REFERENCED ليست نهائية: إعادة الإرسال تستبدل processedObjectKey، وحذف المهمة/الصورة يزيل آخر مرجع.
    // نفحص الحالتين بعد TTL ونحذف فقط بعد إثبات غياب أي مرجع داخل معاملة مقفلة.
    .where(sql`${productImageObjectStaging.touchedAt} < ${cutoff}`)
    .orderBy(asc(productImageObjectStaging.touchedAt))
    .limit(Math.max(1, Math.min(limit, STAGING_SWEEP_MAX_BATCH)));
  let removed = 0;
  const keysToDelete: string[] = [];
  for (const candidate of candidates) {
    // المرحلة الأولى: تقييمٌ تحت القفل، وتطبيقُ كل قرارٍ غير الحذف. لا تحميلَ للإثبات هنا.
    const eligible = await withStudioTx(async (tx) => {
      const staging = (await tx.select().from(productImageObjectStaging).where(eq(productImageObjectStaging.objectKey, candidate.objectKey)).limit(1).for("update"))[0];
      if (!staging || staging.touchedAt >= cutoff) return false;
      const hasReference = await isStagingObjectReferencedTx(tx, candidate.objectKey);
      const decision = evaluateStagingRetention({
        state: staging.state,
        touchedAt: staging.touchedAt,
        referencedAt: staging.referencedAt,
        hasReference,
        now,
        // الوضع المُعلَن هو المعيار، لا كون الإثبات قد حُمِّل بعد — التحميل صار كسولاً.
        deleteRequested: gcMode === "delete",
      });
      if (decision.action === "MARK_REFERENCED") {
        await tx.update(productImageObjectStaging).set({ state: "REFERENCED", referencedAt: now, touchedAt: now }).where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
        return false;
      }
      if (decision.action === "MARK_UNREFERENCED") {
        await tx
          .update(productImageObjectStaging)
          .set({
            state: "PENDING",
            referencedAt: decision.retentionStartedAt,
            touchedAt: now,
          })
          .where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
        return false;
      }
      if (decision.action === "DEFER" || decision.action === "AUDIT_ELIGIBLE") {
        // referencedAt يحمل هنا بداية نافذة الاحتفاظ (أو وقت الرفع إن لم يوجد مرجع قط).
        // تحديث touchedAt يمنع صفاً مؤهلاً من احتكار كل دفعة audit صغيرة، من دون تصفير الـ90 يوماً.
        await tx
          .update(productImageObjectStaging)
          .set({
            state: "PENDING",
            referencedAt: decision.retentionStartedAt,
            touchedAt: now,
          })
          .where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
        return false;
      }
      // مؤهَّلٌ للحذف: لا نحذف هنا كي لا يُحمَّل الإثبات داخل معاملةٍ تمسك قفلاً.
      return true;
    });
    if (!eligible) continue;
    if (gcMode !== "delete") throw new Error("R2_GC_DELETE_AUTHORIZATION_REQUIRED");
    const authorization = await deletionAuthorization();
    const isRawOrig = isRawOriginalKey(candidate.objectKey);
    // المرحلة الثانية: إعادة القفل وإعادة إثبات غياب المرجع قبل إزالة الصف، ثم تنفيذ حذف الكائن خارج المعاملة.
    const authorizedForDelete = await withStudioTx(async (tx) => {
      const staging = (await tx.select().from(productImageObjectStaging).where(eq(productImageObjectStaging.objectKey, candidate.objectKey)).limit(1).for("update"))[0];
      if (!staging) return false;
      if (await isStagingObjectReferencedTx(tx, candidate.objectKey)) {
        await tx.update(productImageObjectStaging).set({ state: "REFERENCED", referencedAt: now, touchedAt: now }).where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
        return false;
      }
      if (isRawOrig && !candidate.objectKey.startsWith(studioObjectRoot())) {
        await tx
          .update(productImageObjectStaging)
          .set({ state: "PENDING", touchedAt: now })
          .where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
        return false;
      }
      try {
        authorization.authorize(candidate.objectKey);
      } catch (err) {
        if (
          isRawOrig &&
          err instanceof R2RetentionPolicyError &&
          (err.code === "R2_GC_OBJECT_TENANT_SCOPE_MISMATCH" ||
            err.code === "R2_GC_MIRROR_OBJECT_UNPROVEN")
        ) {
          await tx
            .update(productImageObjectStaging)
            .set({ state: "PENDING", touchedAt: now })
            .where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
          return false;
        }
        throw err;
      }
      if (isRawOrig) {
        await tx
          .update(productImages)
          .set({ originalKey: null })
          .where(eq(productImages.originalKey, candidate.objectKey));
        await tx
          .update(productImageJobs)
          .set({ originalObjectKey: null })
          .where(eq(productImageJobs.originalObjectKey, candidate.objectKey));
        await tx
          .update(productImageObjectStaging)
          .set({ state: "PENDING", touchedAt: now })
          .where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
      } else {
        await tx.delete(productImageObjectStaging).where(eq(productImageObjectStaging.objectKey, candidate.objectKey));
      }
      return true;
    });
    if (authorizedForDelete) keysToDelete.push(candidate.objectKey);
  }
  for (let i = 0; i < keysToDelete.length; i++) {
    const objectKey = keysToDelete[i]!;
    if (isRawOriginalKey(objectKey)) {
      const { outcome } = await deleteUnlockedRawOriginalObject(getImageStore(), objectKey);
      if (outcome === "DELETED") {
        await requireDb()
          .delete(productImageObjectStaging)
          .where(eq(productImageObjectStaging.objectKey, objectKey));
        removed++;
      }
      continue;
    }
    try {
      await getImageStore().delete(objectKey);
      removed++;
    } catch (err) {
      for (const remainingKey of keysToDelete.slice(i)) {
        await stageStudioObject(remainingKey).catch(() => undefined);
      }
      throw err;
    }
  }
  return removed;
}

/** سقف مرشّحي الكنس في المسح الواحد. رُفع من ٢٥ بعد إخراج الكنس من مسار الطلب. */
const STAGING_SWEEP_MAX_BATCH = 500;

export interface StudioStorageHygieneStatus {
  editedOnlyPolicyActive: true;
  storageOperational: boolean;
  attachedProductImageOriginals: number;
  attachedJobOriginals: number;
  pendingStagingOriginals: number;
  totalRemainingOriginals: number;
  publishedEditedCount: number;
  publishedEditedBytes: number;
}

export interface StudioLegacyOriginalsPurgeResult {
  detachedImageRefs: number;
  detachedJobRefs: number;
  attemptedR2Deletes: number;
  deletedFromR2: number;
  deferredByBucketLock: number;
  transientErrors: number;
  remainingPendingOriginals: number;
  remainingAttachedRefs: number;
}

const DETACHED_ORIGINAL_QUEUE_HEAD_AT = new Date("2000-01-01T00:00:00.000Z");

const LEGACY_ORIGINALS_DETACH_MAX_BATCHES = 25;

const LEGACY_ORIGINALS_DETACH_BATCH_SIZE = 500;

const LEGACY_ORIGINALS_DELETE_CONCURRENCY = 4;

let legacyOriginalsSweepChain: Promise<unknown> = Promise.resolve();

function rawStudioOriginalPrefixCondition(
  col:
    | typeof productImages.originalKey
    | typeof productImageJobs.originalObjectKey
    | typeof productImageObjectStaging.objectKey,
) {
  return or(
    like(col, `${studioObjectPrefix("original")}/%`),
    like(col, "company-%/studio/original/%"),
  );
}

async function loadProtectedLiveRawOriginalKeys(
  dbOrTx: { select: StudioTx["select"] },
  candidateKeys: readonly string[],
): Promise<Set<string>> {
  const protectedKeys = new Set<string>();
  if (candidateKeys.length === 0) return protectedKeys;
  const uniqueKeys = Array.from(new Set(candidateKeys));
  for (let i = 0; i < uniqueKeys.length; i += LEGACY_ORIGINALS_DETACH_BATCH_SIZE) {
    const chunk = uniqueKeys.slice(i, i + LEGACY_ORIGINALS_DETACH_BATCH_SIZE);
    const [livePublishedImages, liveProcessedJobs] = await Promise.all([
      dbOrTx
        .select({ objectKey: productImages.objectKey })
        .from(productImages)
        .where(inArray(productImages.objectKey, chunk)),
      dbOrTx
        .select({ processedObjectKey: productImageJobs.processedObjectKey })
        .from(productImageJobs)
        .where(inArray(productImageJobs.processedObjectKey, chunk)),
    ]);
    for (const row of livePublishedImages) {
      if (row.objectKey) protectedKeys.add(row.objectKey);
    }
    for (const row of liveProcessedJobs) {
      if (row.processedObjectKey) protectedKeys.add(row.processedObjectKey);
    }
  }
  return protectedKeys;
}

export async function getStudioStorageHygieneStatus(
  actor: ProductStudioActor,
): Promise<StudioStorageHygieneStatus> {
  assertStudioOperationBinding(actor, "productStudio.storageHygieneStatus");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر قراءة حالة تخزين الاستوديو",
        why: "صلاحية عرض مؤشرات تخزين الاستوديو مخصصة للمدير أو الإدارة فقط",
        doThis: "اطلب من مدير النظام تفويض العملية المطلوبة لحسابك",
      }),
    });
  }

  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.storageHygieneStatus");

    const [imageOrigRows, jobOrigRows, stagingOrigRows, publishedRows] = await Promise.all([
      tx
        .select({ originalKey: productImages.originalKey })
        .from(productImages)
        .where(rawStudioOriginalPrefixCondition(productImages.originalKey)),
      tx
        .select({ originalObjectKey: productImageJobs.originalObjectKey })
        .from(productImageJobs)
        .where(rawStudioOriginalPrefixCondition(productImageJobs.originalObjectKey)),
      tx
        .select({ objectKey: productImageObjectStaging.objectKey })
        .from(productImageObjectStaging)
        .where(rawStudioOriginalPrefixCondition(productImageObjectStaging.objectKey)),
      tx
        .select({
          count: sql<number>`count(*)`,
          totalBytes: sql<number>`coalesce(sum(${productImages.bytes}), 0)`,
        })
        .from(productImages)
        .where(
          and(
            eq(productImages.reviewStatus, "APPROVED"),
            or(
              like(productImages.objectKey, `${studioObjectPrefix("candidate")}/%`),
              like(productImages.objectKey, "company-%/studio/candidate/%"),
            ),
          ),
        ),
    ]);

    const rawImageKeys = imageOrigRows
      .map((r) => r.originalKey)
      .filter((k): k is string => isRawOriginalKey(k));
    const rawJobKeys = jobOrigRows
      .map((r) => r.originalObjectKey)
      .filter((k): k is string => isRawOriginalKey(k));
    const allRawStagingKeys = stagingOrigRows
      .map((r) => r.objectKey)
      .filter((k): k is string => isRawOriginalKey(k));
    const protectedStagingKeys = await loadProtectedLiveRawOriginalKeys(tx, allRawStagingKeys);
    const rawStagingKeys = allRawStagingKeys.filter((k) => !protectedStagingKeys.has(k));
    const distinctRemaining = new Set<string>([
      ...rawImageKeys,
      ...rawJobKeys,
      ...rawStagingKeys,
    ]);
    const publishedRow = publishedRows[0];

    return {
      editedOnlyPolicyActive: true,
      storageOperational: isImageStoreOperational(),
      attachedProductImageOriginals: rawImageKeys.length,
      attachedJobOriginals: rawJobKeys.length,
      pendingStagingOriginals: rawStagingKeys.length,
      totalRemainingOriginals: distinctRemaining.size,
      publishedEditedCount: Number(publishedRow?.count ?? 0),
      publishedEditedBytes: Number(publishedRow?.totalBytes ?? 0),
    };
  });
}

export interface SweepLegacyStudioOriginalsOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  loadDeletionAuthorization?: typeof loadR2GcDeletionAuthorization;
}

async function countRemainingLegacyOriginals(
  db: ReturnType<typeof requireDb>,
): Promise<{ remainingPendingOriginals: number; remainingAttachedRefs: number }> {
  const [remainingImages, remainingJobs, remainingStaging] = await Promise.all([
    db
      .select({ originalKey: productImages.originalKey })
      .from(productImages)
      .where(rawStudioOriginalPrefixCondition(productImages.originalKey)),
    db
      .select({ originalObjectKey: productImageJobs.originalObjectKey })
      .from(productImageJobs)
      .where(rawStudioOriginalPrefixCondition(productImageJobs.originalObjectKey)),
    db
      .select({ objectKey: productImageObjectStaging.objectKey })
      .from(productImageObjectStaging)
      .where(rawStudioOriginalPrefixCondition(productImageObjectStaging.objectKey)),
  ]);

  const allRemainingStagingKeys = remainingStaging
    .map((r) => r.objectKey)
    .filter((k): k is string => isRawOriginalKey(k));
  const protectedRemainingStaging = await loadProtectedLiveRawOriginalKeys(
    db,
    allRemainingStagingKeys,
  );
  const remainingPendingOriginals = allRemainingStagingKeys.filter(
    (k) => !protectedRemainingStaging.has(k),
  ).length;
  const remainingAttachedRefs =
    remainingImages.filter((r) => isRawOriginalKey(r.originalKey)).length +
    remainingJobs.filter((r) => isRawOriginalKey(r.originalObjectKey)).length;

  return { remainingPendingOriginals, remainingAttachedRefs };
}

async function runSweepLegacyStudioOriginalsPass(
  batchLimit: number,
  mode: "AUTOMATIC_GC" | "EXPLICIT_PURGE",
  options: SweepLegacyStudioOriginalsOptions = {},
): Promise<StudioLegacyOriginalsPurgeResult> {
  const env = options.env ?? process.env;
  const sweepNow = options.now ?? new Date();
  const db = requireDb();

  // في وضع الكنس الخلفي التلقائي (بدء التشغيل أو كل ساعة)، نلتزم ببوابة R2_GC_MODE=delete
  // ونافذة الاحتفاظ (90 يوماً) وإثبات النسخة الاحتياطية وتمرين الاستعادة (loadR2GcDeletionAuthorization)
  // كي تبقى البيئات الافتراضية (R2_GC_MODE=audit) غير تدميرية تماماً ما لم يطلب المدير التطهير صراحة.
  const automaticGc = mode === "AUTOMATIC_GC";
  if (automaticGc) {
    const gcMode = resolveR2GcMode(env);
    if (gcMode !== "delete") {
      const { remainingPendingOriginals, remainingAttachedRefs } =
        await countRemainingLegacyOriginals(db);
      return {
        detachedImageRefs: 0,
        detachedJobRefs: 0,
        attemptedR2Deletes: 0,
        deletedFromR2: 0,
        deferredByBucketLock: 0,
        transientErrors: 0,
        remainingPendingOriginals,
        remainingAttachedRefs,
      };
    }
  }

  const tenantRoot = studioObjectRoot();
  const automaticTenantOriginalCondition = (
    col:
      | typeof productImages.originalKey
      | typeof productImageJobs.originalObjectKey
      | typeof productImageObjectStaging.objectKey,
  ) =>
    automaticGc
      ? like(col, `${studioObjectPrefix("original")}/%`)
      : rawStudioOriginalPrefixCondition(col);

  const loadDeletionAuthorization =
    options.loadDeletionAuthorization ?? loadR2GcDeletionAuthorization;
  let authorizationOnce: Promise<{ authorize(objectKey: string): void }> | null = null;
  const deletionAuthorization = () =>
    (authorizationOnce ??= loadDeletionAuthorization(env, sweepNow, tenantRoot));

  const effectiveBatchLimit = Math.max(1, Math.min(1000, Math.trunc(batchLimit) || 200));
  let detachedImageRefs = 0;
  let detachedJobRefs = 0;

  // المرحلة 1: فصل المراجع من productImages و productImageJobs على دفعات قصيرة مقفلة (FOR UPDATE)
  // مع إدراجها في productImageObjectStaging(PENDING) حفاظاً على التطابق الكامل مع مدقّق المصالحة الدوري.
  for (let batchIdx = 0; batchIdx < LEGACY_ORIGINALS_DETACH_MAX_BATCHES; batchIdx++) {
    const batchOutcome = await withStudioTx(async (tx) => {
      const detachNow = options.now ?? new Date();
      const [imgRows, jobRows] = await Promise.all([
        tx
          .select({
            id: productImages.id,
            originalKey: productImages.originalKey,
          })
          .from(productImages)
          .where(automaticTenantOriginalCondition(productImages.originalKey))
          .orderBy(asc(productImages.id))
          .limit(LEGACY_ORIGINALS_DETACH_BATCH_SIZE)
          .for("update"),
        tx
          .select({
            id: productImageJobs.id,
            originalObjectKey: productImageJobs.originalObjectKey,
          })
          .from(productImageJobs)
          .where(automaticTenantOriginalCondition(productImageJobs.originalObjectKey))
          .orderBy(asc(productImageJobs.id))
          .limit(LEGACY_ORIGINALS_DETACH_BATCH_SIZE)
          .for("update"),
      ]);

      const validImages = imgRows.filter((r) => isRawOriginalKey(r.originalKey));
      const validJobs = jobRows.filter((r) => isRawOriginalKey(r.originalObjectKey));
      if (validImages.length === 0 && validJobs.length === 0) {
        return { detachedImgs: 0, detachedJobs: 0, hasMore: false };
      }

      const keysToStage = Array.from(
        new Set<string>([
          ...validImages.map((r) => r.originalKey!),
          ...validJobs.map((r) => r.originalObjectKey!),
        ]),
      );

      if (keysToStage.length > 0) {
        const existingStagingRows = await tx
          .select({
            objectKey: productImageObjectStaging.objectKey,
            state: productImageObjectStaging.state,
            referencedAt: productImageObjectStaging.referencedAt,
          })
          .from(productImageObjectStaging)
          .where(inArray(productImageObjectStaging.objectKey, keysToStage))
          .for("update");
        const existingByKey = new Map(
          existingStagingRows.map((row) => [row.objectKey, row]),
        );

        const newKeysToInsert: string[] = [];
        const keysResettingRetention: string[] = [];
        const keysPreservingPendingRetention: string[] = [];
        for (const objectKey of keysToStage) {
          const existing = existingByKey.get(objectKey);
          if (!existing) {
            newKeysToInsert.push(objectKey);
          } else if (existing.state === "PENDING" && existing.referencedAt != null) {
            keysPreservingPendingRetention.push(objectKey);
          } else {
            keysResettingRetention.push(objectKey);
          }
        }

        if (newKeysToInsert.length > 0) {
          await tx
            .insert(productImageObjectStaging)
            .values(
              newKeysToInsert.map((objectKey) => ({
                objectKey,
                state: "PENDING" as const,
                referencedAt: detachNow,
                touchedAt: DETACHED_ORIGINAL_QUEUE_HEAD_AT,
              })),
            )
            .onDuplicateKeyUpdate({
              set: {
                state: "PENDING",
                referencedAt: detachNow,
                touchedAt: DETACHED_ORIGINAL_QUEUE_HEAD_AT,
              },
            });
        }
        if (keysResettingRetention.length > 0) {
          await tx
            .update(productImageObjectStaging)
            .set({
              state: "PENDING",
              referencedAt: detachNow,
              touchedAt: DETACHED_ORIGINAL_QUEUE_HEAD_AT,
            })
            .where(inArray(productImageObjectStaging.objectKey, keysResettingRetention));
        }
        if (keysPreservingPendingRetention.length > 0) {
          await tx
            .update(productImageObjectStaging)
            .set({
              state: "PENDING",
              touchedAt: DETACHED_ORIGINAL_QUEUE_HEAD_AT,
            })
            .where(
              inArray(
                productImageObjectStaging.objectKey,
                keysPreservingPendingRetention,
              ),
            );
        }
      }

      if (validImages.length > 0) {
        await tx
          .update(productImages)
          .set({ originalKey: null })
          .where(
            inArray(
              productImages.id,
              validImages.map((r) => Number(r.id)),
            ),
          );
      }

      if (validJobs.length > 0) {
        await tx
          .update(productImageJobs)
          .set({ originalObjectKey: null })
          .where(
            inArray(
              productImageJobs.id,
              validJobs.map((r) => Number(r.id)),
            ),
          );
      }

      const hasMore =
        imgRows.length >= LEGACY_ORIGINALS_DETACH_BATCH_SIZE ||
        jobRows.length >= LEGACY_ORIGINALS_DETACH_BATCH_SIZE;
      return {
        detachedImgs: validImages.length,
        detachedJobs: validJobs.length,
        hasMore,
      };
    });

    detachedImageRefs += batchOutcome.detachedImgs;
    detachedJobRefs += batchOutcome.detachedJobs;
    if (!batchOutcome.hasMore) break;
  }

  // تحويل أي صفوف REFERENCED قديمة لمفاتيح studio/original إلى PENDING في مقدمة طابور التطهير
  const transitionNow = options.now ?? new Date();
  const referencedOriginalStaging = await db
    .select({
      objectKey: productImageObjectStaging.objectKey,
      referencedAt: productImageObjectStaging.referencedAt,
    })
    .from(productImageObjectStaging)
    .where(
      and(
        automaticTenantOriginalCondition(productImageObjectStaging.objectKey),
        eq(productImageObjectStaging.state, "REFERENCED"),
      ),
    )
    .limit(5000);
  const rawReferencedKeys = referencedOriginalStaging
    .filter((r) => isRawOriginalKey(r.objectKey))
    .map((r) => r.objectKey);

  // بدء نافذة الاحتفاظ (90 يوماً) يبدأ من لحظة فقد المرجع والانتقال من REFERENCED إلى PENDING،
  // لا من تاريخ الإشارة الأصلي عندما كان الكائن مرتبطاً، بينما تحتفظ الصفوف التي هي PENDING أصلاً بتاريخها.
  for (let i = 0; i < rawReferencedKeys.length; i += LEGACY_ORIGINALS_DETACH_BATCH_SIZE) {
    const chunk = rawReferencedKeys.slice(i, i + LEGACY_ORIGINALS_DETACH_BATCH_SIZE);
    await db
      .update(productImageObjectStaging)
      .set({
        state: "PENDING",
        referencedAt: transitionNow,
        touchedAt: DETACHED_ORIGINAL_QUEUE_HEAD_AT,
      })
      .where(inArray(productImageObjectStaging.objectKey, chunk));
  }

  // المرحلة 2: حذف الكائنات غير المقفلة من R2 بتوازي محدود (4) خارج أي معاملة قاعدة بيانات
  let attemptedR2Deletes = 0;
  let deletedFromR2 = 0;
  let deferredByBucketLock = 0;
  let transientErrors = 0;

  if (isImageStoreOperational()) {
    const stagingCandidates = await db
      .select({
        objectKey: productImageObjectStaging.objectKey,
        state: productImageObjectStaging.state,
        touchedAt: productImageObjectStaging.touchedAt,
        referencedAt: productImageObjectStaging.referencedAt,
      })
      .from(productImageObjectStaging)
      .where(rawStudioOriginalPrefixCondition(productImageObjectStaging.objectKey))
      .orderBy(asc(productImageObjectStaging.touchedAt))
      .limit(effectiveBatchLimit);

    const candidateRows = stagingCandidates.filter((r) => isRawOriginalKey(r.objectKey));
    const candidateKeys = candidateRows.map((r) => r.objectKey);

    if (candidateKeys.length > 0) {
      const now = options.now ?? new Date();
      const protectedLiveKeys = await loadProtectedLiveRawOriginalKeys(db, candidateKeys);
      const skippedProtectedKeys = candidateKeys.filter((k) => protectedLiveKeys.has(k));
      if (skippedProtectedKeys.length > 0) {
        await db
          .update(productImageObjectStaging)
          .set({ state: "PENDING", touchedAt: now })
          .where(inArray(productImageObjectStaging.objectKey, skippedProtectedKeys));
      }

      const nonProtectedRows = candidateRows.filter(
        (r) => !protectedLiveKeys.has(r.objectKey),
      );
      let eligibleKeys: string[] = [];

      if (automaticGc) {
        const outOfScopeRows = nonProtectedRows.filter(
          (r) => !r.objectKey.startsWith(tenantRoot),
        );
        if (outOfScopeRows.length > 0) {
          await db
            .update(productImageObjectStaging)
            .set({ state: "PENDING", touchedAt: now })
            .where(
              inArray(
                productImageObjectStaging.objectKey,
                outOfScopeRows.map((r) => r.objectKey),
              ),
            );
        }

        const tenantScopedRows = nonProtectedRows.filter((r) =>
          r.objectKey.startsWith(tenantRoot),
        );
        const retentionEligible: string[] = [];
        for (const row of tenantScopedRows) {
          const decision = evaluateStagingRetention({
            state: row.state,
            touchedAt: row.touchedAt,
            referencedAt: row.referencedAt,
            hasReference: false,
            now,
            deleteRequested: true,
          });
          if (decision.action !== "DELETE_ELIGIBLE") {
            const nextReferencedAt =
              decision.action === "MARK_REFERENCED" ? now : decision.retentionStartedAt;
            await db
              .update(productImageObjectStaging)
              .set({
                state: "PENDING",
                referencedAt: nextReferencedAt,
                touchedAt: now,
              })
              .where(eq(productImageObjectStaging.objectKey, row.objectKey));
            continue;
          }
          retentionEligible.push(row.objectKey);
        }
        if (retentionEligible.length > 0) {
          const authorization = await deletionAuthorization();
          for (const key of retentionEligible) {
            try {
              authorization.authorize(key);
              eligibleKeys.push(key);
            } catch {
              await db
                .update(productImageObjectStaging)
                .set({ state: "PENDING", touchedAt: now })
                .where(eq(productImageObjectStaging.objectKey, key));
            }
          }
        }
      } else {
        eligibleKeys = nonProtectedRows.map((r) => r.objectKey);
      }

      if (eligibleKeys.length > 0) {
        const store = getImageStore();
        let cursor = 0;
        const workerCount = Math.min(LEGACY_ORIGINALS_DELETE_CONCURRENCY, eligibleKeys.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (true) {
              const idx = cursor++;
              if (idx >= eligibleKeys.length) break;
              const key = eligibleKeys[idx]!;
              attemptedR2Deletes++;
              const { outcome } = await deleteUnlockedRawOriginalObject(store, key);
              if (outcome === "DELETED") {
                await db
                  .delete(productImageObjectStaging)
                  .where(eq(productImageObjectStaging.objectKey, key));
                deletedFromR2++;
              } else if (outcome === "LOCKED_OR_DENIED") {
                await db
                  .update(productImageObjectStaging)
                  .set({ state: "PENDING", touchedAt: now })
                  .where(eq(productImageObjectStaging.objectKey, key));
                deferredByBucketLock++;
              } else {
                await db
                  .update(productImageObjectStaging)
                  .set({ state: "PENDING", touchedAt: now })
                  .where(eq(productImageObjectStaging.objectKey, key));
                transientErrors++;
              }
            }
          }),
        );
      }
    }
  }

  const { remainingPendingOriginals, remainingAttachedRefs } =
    await countRemainingLegacyOriginals(db);

  return {
    detachedImageRefs,
    detachedJobRefs,
    attemptedR2Deletes,
    deletedFromR2,
    deferredByBucketLock,
    transientErrors,
    remainingPendingOriginals,
    remainingAttachedRefs,
  };
}

function enqueueLegacyOriginalsSweep(
  run: () => Promise<StudioLegacyOriginalsPurgeResult>,
): Promise<StudioLegacyOriginalsPurgeResult> {
  const next = legacyOriginalsSweepChain.then(run, run);
  legacyOriginalsSweepChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function sweepLegacyStudioOriginalsSystem(
  batchLimit = 200,
  options: SweepLegacyStudioOriginalsOptions = {},
): Promise<StudioLegacyOriginalsPurgeResult> {
  return enqueueLegacyOriginalsSweep(() =>
    runSweepLegacyStudioOriginalsPass(batchLimit, "AUTOMATIC_GC", options),
  );
}

export async function purgeLegacyStudioOriginals(
  actor: ProductStudioActor,
  input?: { batchLimit?: number },
): Promise<StudioLegacyOriginalsPurgeResult> {
  assertStudioOperationBinding(actor, "productStudio.purgeLegacyOriginals");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تطهير الصور الأصلية السابقة",
        why: "صلاحية تطهير تخزين الاستوديو مخصصة للمدير أو الإدارة فقط",
        doThis: "اطلب من مدير النظام تفويض العملية المطلوبة لحسابك",
      }),
    });
  }

  await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.purgeLegacyOriginals");
  });

  const summary = await enqueueLegacyOriginalsSweep(() =>
    runSweepLegacyStudioOriginalsPass(input?.batchLimit ?? 250, "EXPLICIT_PURGE"),
  );

  await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.purgeLegacyOriginals");
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: actor.branchId ?? null,
      action: "productStudio.purgeLegacyOriginals",
      entityType: "productStudioStorage",
      entityId: "legacy-originals",
      newValue: summary,
    });
  });

  return summary;
}
