/**
 * تصدير صور الاستوديو **المنشورة** حزمةً واحدة أو على أجزاء مرقّمة — نطاقٌ صريح (كل الكتالوج / فئة / منتجات).
 *
 * المصدر: `productImages` بـ`reviewStatus='APPROVED'` ومفتاح R2 صالح (`objectKey`) ومنشأ استوديو معدل
 * (`STUDIO_FREE` | `STUDIO_PRO` | `STUDIO_AI`) حصراً — لا الأصل غير المعدَّل (`ORIGINAL`).
 *
 * المرونة ضد انقطاع التحميل والقص الصامت:
 *   1. استرداد بايتات R2 يعيد المحاولة تلقائياً مع انتظار تراجعيّ وانتظار إغلاق القاطع (`circuit_open` / `queue_full` / `queue_timeout` / أخطاء الشبكة العابرة) بدل تخطي بقية الصور فوراً.
 *   2. توازي مضبوط (`EXPORT_FETCH_CONCURRENCY = 2`) يضاعف سرعة البث مع ترك نصف سعة العامل للمتجر ونقاط البيع.
 *   3. ترويسة `X-Accel-Buffering: no` تمنع تجميع ملفات مؤقتة بسقف 1GB في Nginx.
 *   4. دعم التقسيم الحتمي (`part=1..N`) وخيار الصورة الرئيسية فقط لكل منتج (`onlyPrimary=true`) وملخص العدد المسبق (`getStudioImageExportSummary`).
 */
import { once } from "node:events";
import type { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import type { Response } from "express";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { requireDb, withTx } from "./tx";
import { categories, productImages, productImageJobs, productVariants, products } from "../../drizzle/schema";
import { assertStudioOperationTx } from "./authorization/studioOperationAuthority";
import { canCrossBranches } from "../lib/branchAuthority";
import { getImageStore, isImageStoreOperational, type ImageStore } from "../lib/imageStore";
import {
  classifyR2Failure,
  isImageStoreClientAbortError,
  isImageStoreUnavailableError,
} from "../lib/imageStore/resilience";
import { logger } from "../logger";
import type { ProductStudioActor } from "./productStudioService";

/** سقف أمان تشغيلي مرتفع جدا لحماية الخادم من استعلام منفلت فقط — يغطي كامل الكتالوج في ملف ZIP واحد دون قص عند 2000 صورة. */
export const MAX_EXPORT_IMAGES = 100_000;
export const EXPORT_FETCH_CONCURRENCY = 2;
export const EXPORT_MAX_FETCH_ATTEMPTS = 4;

export interface StudioExportOptions {
  /** عند تفعيله تُصدَّر صورة معتمدة واحدة فقط (الرئيسية/الأولى) لكل منتج. */
  onlyPrimary?: boolean;
}

export type StudioExportScope = (
  | { kind: "ALL" }
  | { kind: "CATEGORY"; categoryId: number }
  | { kind: "PRODUCTS"; productIds: number[] }
) &
  StudioExportOptions;

export interface StudioExportSummary {
  totalImages: number;
  distinctProducts: number;
  effectiveRecordScope: "BRANCH" | "OWN";
}

export interface StudioExportRetryPolicy {
  maxAttempts?: number;
  maxAdmissionWaits?: number;
  baseBackoffMs?: number;
  circuitOpenWaitMs?: number;
  concurrency?: number;
  store?: ImageStore;
}

interface ExportImageRow {
  imageId: number;
  productId: number;
  productName: string;
  variantName: string | null;
  objectKey: string;
  mime: string | null;
  nameRank: number;
}

interface ExportImagesResult {
  rows: ExportImageRow[];
  totalImages: number;
  distinctProducts: number;
  truncated: boolean;
}

function buildExportWhereCondition(actor: ProductStudioActor, scope: StudioExportScope) {
  const scopeCondition = (() => {
    if (scope.kind === "ALL") return undefined;
    if (scope.kind === "CATEGORY") {
      const categoryId = Number(scope.categoryId);
      return sql`${products.categoryId} in (
        with recursive category_tree (id) as (
          select ${categoryId}
          union all
          select ${categories.id} from ${categories}
          inner join category_tree on ${categories.parentId} = category_tree.id
        )
        select id from category_tree
      )`;
    }
    if (scope.kind === "PRODUCTS") {
      if (scope.productIds.length === 0) return sql`1 = 0`;
      return inArray(products.id, scope.productIds);
    }
    return undefined;
  })();

  const isOwnScoped = Boolean(actor.operationAuthority && actor.scopedOwnerId != null);
  const ownerSubqueryCond = isOwnScoped
    ? sql`and exists (
        select 1 from ${productImageJobs} pij2
        where pij2.id = pi2.publishedStudioJobId
          and pij2.assignedTo = ${actor.scopedOwnerId}
      )`
    : sql``;

  const primaryOnlyCondition = scope.onlyPrimary
    ? sql`${productImages.id} = (
        select pi2.id
        from ${productImages} pi2
        where pi2.productId = ${products.id}
          and pi2.reviewStatus = 'APPROVED'
          and pi2.objectKey is not null
          and pi2.objectKey <> ''
          and pi2.origin in ('STUDIO_FREE', 'STUDIO_PRO', 'STUDIO_AI')
          ${ownerSubqueryCond}
        order by pi2.isPrimary desc, pi2.sortOrder asc, pi2.id asc
        limit 1
      )`
    : undefined;

  return and(
    eq(productImages.reviewStatus, "APPROVED"),
    sql`${productImages.objectKey} is not null and ${productImages.objectKey} <> ''`,
    inArray(productImages.origin, ["STUDIO_FREE", "STUDIO_PRO", "STUDIO_AI"]),
    eq(products.isActive, true),
    eq(products.isService, false),
    scopeCondition,
    primaryOnlyCondition,
    actor.operationAuthority && !canCrossBranches(actor) && actor.branchId == null
      ? sql`1 = 0`
      : undefined,
    isOwnScoped ? eq(productImageJobs.assignedTo, actor.scopedOwnerId!) : undefined,
  );
}

/**
 * يعيد ملخص العدد الفعلي للصور المؤهلة والمنتجات وعدد أجزاء ZIP ونطاق السجل الفعال قبل بدء التنزيل.
 */
export async function getStudioImageExportSummary(
  actor: ProductStudioActor,
  scope: StudioExportScope,
): Promise<StudioExportSummary> {
  const db = requireDb();
  if (actor.operationAuthority) {
    await withTx((tx) => assertStudioOperationTx(tx, actor, "productStudio.authorizeExport"), { gate: "NONE" });
  }
  const whereCondition = buildExportWhereCondition(actor, scope);
  const [agg] = await db
    .select({
      totalImages: sql<number>`count(*)`,
      distinctProducts: sql<number>`count(distinct ${productImages.productId})`,
    })
    .from(productImages)
    .innerJoin(products, eq(products.id, productImages.productId))
    .leftJoin(productImageJobs, eq(productImageJobs.id, productImages.publishedStudioJobId))
    .where(whereCondition);

  const totalImages = Number(agg?.totalImages ?? 0);
  const distinctProducts = Number(agg?.distinctProducts ?? 0);
  return {
    totalImages,
    distinctProducts,
    effectiveRecordScope: actor.operationAuthority && actor.scopedOwnerId != null ? "OWN" : "BRANCH",
  };
}

async function queryExportImages(
  actor: ProductStudioActor,
  scope: StudioExportScope,
): Promise<ExportImagesResult> {
  const db = requireDb();
  if (actor.operationAuthority) {
    await withTx((tx) => assertStudioOperationTx(tx, actor, "productStudio.authorizeExport"), { gate: "NONE" });
  }
  const whereCondition = buildExportWhereCondition(actor, scope);

  const [aggRows, rows] = await Promise.all([
    db
      .select({
        totalImages: sql<number>`count(*)`,
        distinctProducts: sql<number>`count(distinct ${productImages.productId})`,
      })
      .from(productImages)
      .innerJoin(products, eq(products.id, productImages.productId))
      .leftJoin(productImageJobs, eq(productImageJobs.id, productImages.publishedStudioJobId))
      .where(whereCondition),
    db
      .select({
        imageId: productImages.id,
        productId: productImages.productId,
        productName: products.name,
        variantName: productVariants.variantName,
        objectKey: productImages.objectKey,
        mime: productImages.mime,
        nameRank: sql<number>`row_number() over (
          partition by ${products.name}, coalesce(${productVariants.variantName}, '')
          order by ${products.id} asc, ${productImages.isPrimary} desc, ${productImages.sortOrder} asc, ${productImages.id} asc
        )`,
      })
      .from(productImages)
      .innerJoin(products, eq(products.id, productImages.productId))
      .leftJoin(productVariants, eq(productVariants.id, productImages.variantId))
      .leftJoin(productImageJobs, eq(productImageJobs.id, productImages.publishedStudioJobId))
      .where(whereCondition)
      .orderBy(
        asc(products.name),
        asc(products.id),
        desc(productImages.isPrimary),
        asc(productImages.sortOrder),
        asc(productImages.id),
      )
      .limit(MAX_EXPORT_IMAGES),
  ]);

  const totalImages = Number(aggRows[0]?.totalImages ?? 0);
  const distinctProducts = Number(aggRows[0]?.distinctProducts ?? 0);

  return {
    rows: rows.map((row): ExportImageRow => ({
      imageId: Number(row.imageId),
      productId: Number(row.productId),
      productName: row.productName,
      variantName: row.variantName,
      objectKey: String(row.objectKey),
      mime: row.mime,
      nameRank: Math.max(1, Number(row.nameRank ?? 1)),
    })),
    totalImages,
    distinctProducts,
    truncated: totalImages > MAX_EXPORT_IMAGES,
  };
}

const FORBIDDEN_FILENAME_CHARS = /[\\/:*?"<>|\x00-\x1f]/g;

/** يستبدل الحروف الممنوعة في أسماء الملفات ويقصّ الطول لحدٍّ آمن على Windows/macOS. */
function sanitizeFilenamePart(input: string): string {
  const cleaned = input.replace(FORBIDDEN_FILENAME_CHARS, "-").trim();
  return cleaned.slice(0, 120) || "منتج";
}

function extensionForMime(mime: string | null): string {
  if (!mime) return "bin";
  const lower = mime.toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return "jpg";
  if (lower === "image/png") return "png";
  if (lower === "image/webp") return "webp";
  if (lower === "image/gif") return "gif";
  if (lower === "image/avif") return "avif";
  if (lower === "image/svg+xml") return "svg";
  return "bin";
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readStreamToBuffer(stream: Readable, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const onAbort = () => {
    stream.destroy();
  };
  if (signal.aborted) {
    stream.destroy();
    return Buffer.alloc(0);
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      if (signal.aborted) {
        stream.destroy();
        break;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  return Buffer.concat(chunks);
}

type FetchObjectResult =
  | { kind: "ok"; buffer: Buffer }
  | { kind: "not_found" }
  | { kind: "failed" }
  | { kind: "aborted" };

/**
 * يسترد كائن الصورة من المخزن مع إعادة محاولة منضبطة ضد ضغط طابور R2 أو فتح القاطع المؤقت (30s)
 * كي لا تتخطى الحلقة بقية صور الأرشيف دفعةً واحدة عند أي ذروة عابرة.
 */
export async function fetchExportImageWithRetry(
  store: ImageStore,
  objectKey: string,
  signal: AbortSignal,
  policy: StudioExportRetryPolicy = {},
): Promise<FetchObjectResult> {
  const maxAttempts = Math.max(1, policy.maxAttempts ?? EXPORT_MAX_FETCH_ATTEMPTS);
  const maxAdmissionWaits = Math.max(1, policy.maxAdmissionWaits ?? 10);
  const baseBackoffMs = Math.max(0, policy.baseBackoffMs ?? 500);
  const circuitOpenWaitMs = Math.max(0, policy.circuitOpenWaitMs ?? 5_000);

  let upstreamAttempts = 0;
  let admissionWaits = 0;

  while (upstreamAttempts < maxAttempts) {
    if (signal.aborted) return { kind: "aborted" };
    try {
      const stream = await store.getStream(objectKey, { signal });
      if (!stream) return { kind: "not_found" };
      const buffer = await readStreamToBuffer(stream, signal);
      if (signal.aborted) return { kind: "aborted" };
      return { kind: "ok", buffer };
    } catch (err) {
      if (signal.aborted || isImageStoreClientAbortError(err)) {
        return { kind: "aborted" };
      }
      const isAdmissionRejection =
        isImageStoreUnavailableError(err) &&
        (err.reason === "circuit_open" ||
          err.reason === "queue_full" ||
          err.reason === "queue_timeout");

      if (isAdmissionRejection) {
        admissionWaits++;
        if (admissionWaits > maxAdmissionWaits) {
          logger.warn(
            { err, objectKey, admissionWaits, upstreamAttempts },
            "studio-image-export: admission wait budget exhausted",
          );
          return { kind: "failed" };
        }
        const delayMs =
          err.reason === "circuit_open"
            ? circuitOpenWaitMs
            : Math.min(circuitOpenWaitMs || baseBackoffMs, baseBackoffMs * Math.min(4, admissionWaits));
        await sleepAbortable(delayMs, signal);
        continue;
      }

      upstreamAttempts++;
      const underlyingCause =
        err && typeof err === "object" && "cause" in err
          ? (err as { cause?: unknown }).cause
          : undefined;
      const isTransient =
        isImageStoreUnavailableError(err) ||
        classifyR2Failure(err) === "transient" ||
        (underlyingCause !== undefined && classifyR2Failure(underlyingCause) === "transient");

      if (!isTransient || upstreamAttempts >= maxAttempts) {
        logger.warn({ err, objectKey, attempt: upstreamAttempts }, "studio-image-export: image fetch failed");
        return { kind: "failed" };
      }

      const delayMs = baseBackoffMs * Math.pow(2, upstreamAttempts - 1);
      await sleepAbortable(delayMs, signal);
    }
  }
  return { kind: "failed" };
}

/**
 * بثُّ الأرشيف مباشرةً إلى استجابة HTTP مع توازي مضبوط وإعادة محاولة وترويسات منع التجميع الوسيط.
 */
export async function streamStudioImageExport(
  actor: ProductStudioActor,
  scope: StudioExportScope,
  res: Response,
  retryPolicy: StudioExportRetryPolicy = {},
): Promise<void> {
  if (!retryPolicy.store && !isImageStoreOperational()) {
    res.status(503).json({ error: "مخزن R2 غير مُهيَّأ — التصدير متوقّف حتى تفعيله" });
    return;
  }
  const result = await queryExportImages(actor, scope);
  if (result.totalImages === 0 || result.rows.length === 0) {
    res.status(404).json({ error: "لا صور معتمدة في هذا النطاق" });
    return;
  }

  const items = result.rows;

  // تسميةٌ مستقرّة مع فكّ التكرار عبر رتبة الاسم العالمية `nameRank` وحارس عدم تكرار داخل الأرشيف.
  const nameCounts = new Map<string, number>();
  const usedNames = new Set<string>();
  function uniqueFilename(base: string, ext: string, preferredRank = 1): string {
    let candidate = preferredRank > 1 ? `${base}-${preferredRank}.${ext}` : `${base}.${ext}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      nameCounts.set(base, Math.max(nameCounts.get(base) ?? 0, preferredRank));
      return candidate;
    }
    let next = Math.max((nameCounts.get(base) ?? 1) + 1, preferredRank + 1);
    candidate = `${base}-${next}.${ext}`;
    while (usedNames.has(candidate)) {
      next++;
      candidate = `${base}-${next}.${ext}`;
    }
    nameCounts.set(base, next);
    usedNames.add(candidate);
    return candidate;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const archiveName = `studio-images-${timestamp}.zip`;

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${archiveName}"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Studio-Export-Total", String(result.totalImages));
  if (result.truncated) {
    res.setHeader("X-Studio-Export-Truncated", String(result.totalImages));
  }
  res.flushHeaders?.();

  const archive = new ZipArchive({ store: true });
  archive.on("warning", (err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    logger.warn({ err }, "studio-image-export: archiver warning");
  });
  archive.on("error", (err: unknown) => {
    logger.error({ err }, "studio-image-export: archiver error");
    if (!res.headersSent) res.status(500);
    res.destroy(err as Error);
  });

  let aborted = false;
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      aborted = true;
      abortController.abort();
      archive.abort();
    }
  };
  res.on("close", onClose);

  archive.pipe(res);
  const store = retryPolicy.store ?? getImageStore();
  const concurrency = Math.max(1, Math.min(4, retryPolicy.concurrency ?? EXPORT_FETCH_CONCURRENCY));

  let added = 0;
  let skipped = 0;
  try {
    for (let i = 0; i < items.length; i += concurrency) {
      if (aborted || abortController.signal.aborted) break;
      const batch = items.slice(i, i + concurrency);
      const fetched = await Promise.all(
        batch.map((item) =>
          fetchExportImageWithRetry(store, item.objectKey, abortController.signal, retryPolicy),
        ),
      );
      for (let j = 0; j < batch.length; j++) {
        if (aborted || abortController.signal.aborted) break;
        const item = batch[j]!;
        const outcome = fetched[j]!;
        if (outcome.kind === "aborted") {
          aborted = true;
          break;
        }
        if (outcome.kind !== "ok") {
          skipped++;
          continue;
        }
        const baseName = item.variantName
          ? `${sanitizeFilenamePart(item.productName)}--${sanitizeFilenamePart(item.variantName)}`
          : sanitizeFilenamePart(item.productName);
        const filename = uniqueFilename(baseName, extensionForMime(item.mime), item.nameRank);
        archive.append(outcome.buffer, { name: filename });
        added++;
        if (res.writableNeedDrain && !aborted && !res.writableEnded) {
          await Promise.race([once(res, "drain"), once(res, "close")]);
        }
      }
    }
  } finally {
    res.off("close", onClose);
  }
  if (aborted) return;

  const scopeLabel =
    scope.kind === "ALL"
      ? "كل الكتالوج"
      : scope.kind === "CATEGORY"
        ? `فئة ${scope.categoryId}`
        : `منتجات ${scope.productIds.length}`;
  const modeLabel = scope.onlyPrimary
    ? "الصورة الرئيسية فقط لكل منتج"
    : "جميع الصور المعتمدة للمنتجات";

  archive.append(
    Buffer.from(
      [
        `تصدير صور استوديو المنتجات — ${new Date().toLocaleString("ar-IQ-u-nu-latn")}`,
        `النطاق: ${scopeLabel}`,
        `وضع الصور: ${modeLabel}`,
        `إجمالي المؤهلات في النطاق: ${result.totalImages} صورة (${result.distinctProducts} منتج)${result.truncated ? ` (مقصوصة إلى ${MAX_EXPORT_IMAGES})` : ""}`,
        `أضيفت للأرشيف: ${added}`,
        `تعذر جلبها من المخزن بعد إعادة المحاولة: ${skipped}`,
      ].join("\n"),
      "utf8",
    ),
    { name: "_index.txt" },
  );
  await archive.finalize();
}
