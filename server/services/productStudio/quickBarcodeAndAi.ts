import { assertStudioOperationBinding, assertStudioOperationTx, canAutoApproveStudioTx, hasStudioManagementOperationsTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { categories, productImageObjectStaging, productImageJobs, productImages, productPhotographyLocks, productUnitBarcodes, productUnits, productVariants, products, users } from "../../../drizzle/schema";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { appErrorMessage } from "@shared/errors";
import { barcodesEquivalent } from "../../../shared/barcodeNormalize";
import { requireDb, withTx } from "../tx";
import { assertValidImageDataUrl, canonicalImageMime } from "../../lib/imageValidation";
import * as imageStoreModule from "../../lib/imageStore";
import { contentHash, getImageStore, objectKeyFor, shortHash, studioObjectPrefix } from "../../lib/imageStore";
import { inventoryProductImageUrl } from "../../imageRoute";
import { invalidateProductStudioCaches } from "../productStudioCache";
import { logger } from "../../logger";
import { canCrossBranches } from "../../lib/branchAuthority";
import { buildAiStudioPrompt } from "@shared/imageStudio/aiPrompt";
import { getAiStudioRuntime, getDecryptedRemovebgKey } from "../imageStudioSettingsService";
import { AiImageError, aiImageErrorMessageAr, generateStudioImage } from "../aiImageStudioService";
import { ImageStudioGuardError, runGuardedImageStudioCall } from "../imageStudioUsageGuard";
import { callRemovebg, RemovebgError, removebgErrorMessageAr } from "../removebgService";
import { MAX_PREVIEW_BYTES, type ProductStudioActor } from "./types";
import { decodeStudioThumbnail } from "./webpCodec";
import {
  assertStoragePolicy,
  auditValues,
  decodeStudioImage,
  isManager,
  isRawOriginalKey,
  publishedImageUrl,
  queryStudioProductsInternal,
  resolveReplaceTargetTx,
  resolveStudioBarcodeInternal,
  stageStudioObject,
  type StudioTx,
  withStudioTx,
  writeStudioAuditTx,
} from "./shared";

async function matchVariantUnitByBarcode<
  T extends { id: number; barcode: string | null; isActive: boolean | null },
>(
  dbOrTx: Pick<StudioTx, "select">,
  unitRows: T[],
  rawBarcode: string | null | undefined,
): Promise<T | undefined> {
  const trimmed = (rawBarcode ?? "").trim();
  if (!trimmed || unitRows.length === 0) return undefined;
  const primaryMatch = unitRows.find(
    (u) => u.barcode != null && u.barcode.trim() !== "" && barcodesEquivalent(u.barcode, trimmed),
  );
  if (primaryMatch) return primaryMatch;
  const unitIds = unitRows.map((u) => Number(u.id));
  const aliasRows = await dbOrTx
    .select({
      productUnitId: productUnitBarcodes.productUnitId,
      barcode: productUnitBarcodes.barcode,
    })
    .from(productUnitBarcodes)
    .where(inArray(productUnitBarcodes.productUnitId, unitIds));
  const matchedAlias = aliasRows.find(
    (a) => a.barcode != null && a.barcode.trim() !== "" && barcodesEquivalent(a.barcode, trimmed),
  );
  if (!matchedAlias) return undefined;
  return unitRows.find((u) => Number(u.id) === Number(matchedAlias.productUnitId));
}

async function assertQuickStudioTargetEligibleTx(
  tx: StudioTx,
  actor: ProductStudioActor,
  input: {
    productId: number;
    variantId?: number | null;
    barcode?: string | null;
  },
  options?: { lockProduct?: boolean },
): Promise<void> {
  const productQuery = tx
    .select({
      id: products.id,
      name: products.name,
      isActive: products.isActive,
      isService: products.isService,
    })
    .from(products)
    .where(eq(products.id, input.productId))
    .limit(1);
  const product = (options?.lockProduct ? await productQuery.for("update") : await productQuery)[0];

  if (!product) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المنتج غير موجود",
        why: "لم نتمكن من العثور على المنتج المطلوب لتخزين صورته",
        doThis: "تأكد من صحة معرّف المنتج وأعد المحاولة",
      }),
    });
  }
  if (product.isService) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `«${product.name}» خدمةٌ لا منتجٌ سلعي`,
        why: "الخدمات غير المخزنية لا تُحفظ لها صور في استوديو المنتجات",
        doThis: "اختر منتجاً سلعياً من الكتالوج",
      }),
    });
  }

  let variantActive = true;
  let unitActive = true;
  if (input.variantId != null) {
    const variantQuery = tx
      .select({ id: productVariants.id, isActive: productVariants.isActive })
      .from(productVariants)
      .where(and(eq(productVariants.id, input.variantId), eq(productVariants.productId, input.productId)))
      .limit(1);
    const variantRow = (options?.lockProduct ? await variantQuery.for("share") : await variantQuery)[0];
    if (!variantRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المتغيّر غير موجود",
          why: "المتغيّر المحدد لا ينتمي لهذا المنتج أو تم حذفه",
          doThis: "حدّث قائمة المنتجات وأعد المحاولة",
        }),
      });
    }
    variantActive = Boolean(variantRow.isActive);
    const unitsQuery = tx
      .select({ id: productUnits.id, barcode: productUnits.barcode, isActive: productUnits.isActive })
      .from(productUnits)
      .where(eq(productUnits.variantId, input.variantId));
    const unitRows = options?.lockProduct ? await unitsQuery.for("share") : await unitsQuery;
    if (unitRows.length > 0) {
      const matchedUnit = await matchVariantUnitByBarcode(tx, unitRows, input.barcode);
      unitActive = matchedUnit ? Boolean(matchedUnit.isActive) : unitRows.some((u) => Boolean(u.isActive));
    }
  }
  const isTargetActive = Boolean(product.isActive) && variantActive && unitActive;
  if (!isTargetActive) {
    const canManage = isManager(actor) || (await hasStudioManagementOperationsTx(tx, actor));
    if (!canManage) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `«${product.name}» لا يُفتح له عمل تصوير`,
          why: "المنتج أو بديله أو وحدته معطّل في الكتالوج، والمعطّل لا تُنشأ له مهمّة تصوير",
          doThis: "اطلب من المدير تفعيل المنتج ووحدته من صفحة المنتجات، ثمّ أعد المحاولة",
        }),
      });
    }
  }
}

/**
 * استعلام سريع للمنتج وصوره عبر الباركود — متاح لكل من يملك حق قراءة الاستوديو.
 * لا يشترط وجود حملة تصوير أو مهمة مسبقة لتمكين الوصول المباشر والفوري.
 */
export async function quickBarcodeLookup(
  actor: ProductStudioActor,
  barcodeInput:
    | string
    | {
        barcode?: string | null;
        productId?: number | null;
        variantId?: number | null;
        search?: undefined | null;
      },
): Promise<Awaited<ReturnType<typeof quickBarcodeLookupDirect>>>;

export async function quickBarcodeLookup(
  actor: ProductStudioActor,
  barcodeInput:
    | string
    | {
        barcode?: string | null;
        productId?: number | null;
        variantId?: number | null;
        search?: string | null;
      },
): Promise<
  | Awaited<ReturnType<typeof quickBarcodeLookupDirect>>
  | {
      found: false;
      product: null;
      images: never[];
      activeJob: null;
      lock: { isLocked: false; activePhotographerName?: undefined; remainingSeconds?: undefined };
      canAutoApprove: false;
      userRole: string | undefined;
      userId: number;
      searchResults: Array<{
        productId: number;
        productName: string;
        variantId: number | null;
        variantName: string | null;
        sku: string | null;
        barcode: string | null;
      }>;
    }
>;

export async function quickBarcodeLookup(
  actor: ProductStudioActor,
  barcodeInput:
    | string
    | {
        barcode?: string | null;
        productId?: number | null;
        variantId?: number | null;
        search?: string | null;
      },
) {
  assertStudioOperationBinding(actor, "productStudio.quickBarcodeLookup");
  const rawBarcode = typeof barcodeInput === "string" ? barcodeInput : (barcodeInput.barcode ?? "");
  const inputProductId = typeof barcodeInput === "string" ? null : (barcodeInput.productId ?? null);
  const inputVariantId = typeof barcodeInput === "string" ? null : (barcodeInput.variantId ?? null);
  const rawSearch = typeof barcodeInput === "string" ? "" : (barcodeInput.search ?? "").trim();

  if (rawSearch && !rawBarcode.trim() && (inputProductId == null || Number(inputProductId) <= 0)) {
    const found = await queryStudioProductsInternal(actor, { search: rawSearch }, { expandVariants: true });
    return {
      found: false as const,
      product: null,
      images: [],
      activeJob: null,
      lock: { isLocked: false as const, activePhotographerName: undefined, remainingSeconds: undefined },
      canAutoApprove: false as const,
      userRole: actor.role,
      userId: actor.userId,
      searchResults: found.rows.map((r) => ({
        productId: Number(r.productId),
        productName: r.productName,
        variantId: r.variantId == null ? null : Number(r.variantId),
        variantName: r.variantName ?? null,
        sku: r.sku ?? r.unitName ?? null,
        barcode: r.matchedBarcode ?? r.primaryBarcode ?? null,
      })),
    };
  }
  return quickBarcodeLookupDirect(actor, { rawBarcode, inputProductId, inputVariantId });
}

async function quickBarcodeLookupDirect(
  actor: ProductStudioActor,
  {
    rawBarcode,
    inputProductId,
    inputVariantId,
  }: {
    rawBarcode: string;
    inputProductId: number | null;
    inputVariantId: number | null;
  },
) {
  const db = requireDb();

  let productId: number;
  let variantId: number | null = null;
  let variantName: string | null = null;
  let unitId: number | null = null;
  let unitName: string | null = null;
  let variantActive = true;
  let unitActive = true;
  let barcode = rawBarcode.trim();

  if (inputProductId != null && Number.isFinite(Number(inputProductId)) && Number(inputProductId) > 0) {
    productId = Number(inputProductId);
    variantId = inputVariantId != null && Number(inputVariantId) > 0 ? Number(inputVariantId) : null;
    if (variantId != null) {
      const variantRow = (
        await db
          .select({
            id: productVariants.id,
            variantName: productVariants.variantName,
            color: productVariants.color,
            size: productVariants.size,
            sku: productVariants.sku,
            isActive: productVariants.isActive,
          })
          .from(productVariants)
          .where(and(eq(productVariants.id, variantId), eq(productVariants.productId, productId)))
          .limit(1)
      )[0];
      if (!variantRow) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "المتغيّر غير موجود",
            why: "المتغيّر المحدد غير موجود أو لا ينتمي لهذا المنتج",
            doThis: "حدّث قائمة المنتجات وأعد المحاولة",
          }),
        });
      }
      variantActive = Boolean(variantRow.isActive);
      variantName = variantRow.variantName || variantRow.color || variantRow.size || variantRow.sku || null;
      const unitRows = await db
        .select({
          id: productUnits.id,
          unitName: productUnits.unitName,
          barcode: productUnits.barcode,
          isBaseUnit: productUnits.isBaseUnit,
          isActive: productUnits.isActive,
        })
        .from(productUnits)
        .where(eq(productUnits.variantId, variantId))
        .orderBy(desc(productUnits.isBaseUnit), asc(productUnits.id));
      const matchedByBarcode = await matchVariantUnitByBarcode(db, unitRows, barcode);
      const matchedUnit =
        matchedByBarcode ??
        unitRows.find((u) => Boolean(u.isActive)) ??
        unitRows[0];
      if (matchedUnit) {
        unitId = Number(matchedUnit.id);
        unitName = matchedUnit.unitName ?? null;
        unitActive = Boolean(matchedUnit.isActive);
        if (matchedUnit.barcode && (!barcode || matchedByBarcode)) {
          barcode = matchedUnit.barcode.trim();
        }
      }
    }
  } else {
    if (!barcode) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الباركود أو المنتج مطلوب",
          why: "لم يتم تمرير باركود أو معرّف منتج صالح للاستعلام",
          doThis: "امسح الباركود أو اختر المنتج من القائمة",
        }),
      });
    }
    const resolved = await resolveStudioBarcodeInternal(actor, barcode, { checkDelegatedManager: true });
    productId = Number(resolved.productId);
    variantId = resolved.variantId == null ? null : Number(resolved.variantId);
    variantName = resolved.variantName ?? null;
    unitId = resolved.unitId || null;
    unitName = resolved.unitName || null;
    if (resolved.unitBarcode) {
      barcode = resolved.unitBarcode.trim();
    }
    variantActive = Boolean(resolved.isActive);
    unitActive = Boolean(resolved.isActive);
  }

  const productRows = await db
    .select({
      id: products.id,
      name: products.name,
      description: products.description,
      brand: products.brand,
      modelName: products.modelName,
      categoryName: categories.name,
      isActive: products.isActive,
      isService: products.isService,
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .where(eq(products.id, productId))
    .limit(1);

  const product = productRows[0];
  if (!product) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المنتج غير موجود",
        why: "لم نتمكن من العثور على سجل المنتج في قاعدة البيانات",
        doThis: "تأكد من صحة الباركود أو ابحث عن المنتج بالاسم في الاستوديو",
      }),
    });
  }
  if (product.isService) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `«${product.name}» خدمةٌ لا منتجٌ سلعي`,
        why: "الخدمات غير المخزنية لا تُفتح لها مهامّ تصوير في الاستوديو",
        doThis: "اختر منتجاً سلعياً من الكتالوج",
      }),
    });
  }
  const isTargetActive = Boolean(product.isActive) && variantActive && unitActive;
  if (!isTargetActive) {
    const canManage =
      isManager(actor) ||
      (await withTx((tx) => hasStudioManagementOperationsTx(tx, actor), { gate: "NONE" }));
    if (!canManage) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `«${product.name}» لا يُفتح له عمل تصوير`,
          why: "المنتج أو بديله أو وحدته معطّل في الكتالوج، والمعطّل لا تُنشأ له مهمّة تصوير",
          doThis: "اطلب من المدير تفعيل المنتج ووحدته من صفحة المنتجات، ثمّ أعد المحاولة",
        }),
      });
    }
  }

  // جلب الصور المعتمدة للمنتج (مع تقديم صور المتغيّر المستهدَف على الصور العامّة للأب)
  const imageRows = await db
    .select({
      id: productImages.id,
      productId: productImages.productId,
      variantId: productImages.variantId,
      url: productImages.url,
      objectKey: productImages.objectKey,
      contentHash: productImages.contentHash,
      thumbDataUrl: productImages.thumbDataUrl,
      isPrimary: productImages.isPrimary,
      sortOrder: productImages.sortOrder,
      reviewStatus: productImages.reviewStatus,
      origin: productImages.origin,
      createdAt: productImages.createdAt,
    })
    .from(productImages)
    .where(
      and(
        eq(productImages.productId, productId),
        variantId != null ? or(isNull(productImages.variantId), eq(productImages.variantId, variantId)) : sql`1=1`,
        eq(productImages.reviewStatus, "APPROVED"),
      ),
    )
    .orderBy(
      ...(variantId != null ? [sql`CASE WHEN ${productImages.variantId} = ${variantId} THEN 0 ELSE 1 END`] : []),
      desc(productImages.isPrimary),
      asc(productImages.sortOrder),
      desc(productImages.id),
    );

  // جلب أي مهمة نشطة لهذا المنتج/المتغيّر (بما فيها المهام المرفوضة لتمكين إعادة التصوير)
  const activeJob = (
    await db
      .select({
        id: productImageJobs.id,
        status: productImageJobs.status,
        assignedTo: productImageJobs.assignedTo,
        submittedAt: productImageJobs.submittedAt,
        processedUrl: productImageJobs.processedUrl,
        rejectionReason: productImageJobs.rejectionReason,
        activeSlot: productImageJobs.activeSlot,
      })
      .from(productImageJobs)
      .where(
        and(
          eq(productImageJobs.productId, productId),
          variantId != null
            ? or(isNull(productImageJobs.variantId), eq(productImageJobs.variantId, variantId))
            : sql`1=1`,
          inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]),
        ),
      )
      .orderBy(
        ...(variantId != null ? [sql`CASE WHEN ${productImageJobs.variantId} = ${variantId} THEN 0 ELSE 1 END`] : []),
        desc(productImageJobs.id),
      )
      .limit(1)
  )[0];

  const canAutoApprove = await withTx((tx) => canAutoApproveStudioTx(tx, actor), { gate: "NONE" });

  const now = new Date();
  const [rawLock] = await db
    .select()
    .from(productPhotographyLocks)
    .where(
      and(
        eq(productPhotographyLocks.productId, productId),
        gt(productPhotographyLocks.expiresAt, now),
      ),
    )
    .limit(1);
  let currentLock: typeof rawLock | undefined = rawLock;
  if (rawLock) {
    const [holder] = await db
      .select({ isActive: users.isActive, accessExpiresAt: users.accessExpiresAt })
      .from(users)
      .where(eq(users.id, rawLock.userId))
      .limit(1);
    if (
      holder &&
      typeof holder.isActive === "boolean" &&
      (!holder.isActive || (holder.accessExpiresAt != null && holder.accessExpiresAt <= now))
    ) {
      currentLock = undefined;
    }
  }

  const effectiveLock = resolveEffectivePhotographyLock(currentLock, productId, variantId, now);
  const lockStatus = effectiveLock
    ? {
        isLocked: effectiveLock.userId !== actor.userId,
        activePhotographerName: effectiveLock.userName,
        remainingSeconds: Math.max(
          1,
          Math.ceil((effectiveLock.expiresAt.getTime() - now.getTime()) / 1000),
        ),
      }
    : {
        isLocked: false,
      };

  return {
    found: true,
    product: {
      id: Number(product.id),
      name: product.name,
      description: product.description ?? null,
      brand: product.brand ?? null,
      modelName: product.modelName ?? null,
      categoryName: product.categoryName ?? null,
      variantId,
      variantName,
      unitId,
      unitName,
      barcode,
      isActive: isTargetActive,
    },
    images: imageRows.map((img) => {
      const id = Number(img.id);
      const displayUrl =
        inventoryProductImageUrl(id, {
          url: img.url,
          objectKey: img.objectKey,
          contentHash: img.contentHash,
        }) ??
        img.thumbDataUrl ??
        img.url;
      return {
        id,
        variantId: img.variantId == null ? null : Number(img.variantId),
        url: img.url,
        displayUrl,
        contentHash: img.contentHash,
        thumbDataUrl: img.thumbDataUrl,
        isPrimary: Boolean(img.isPrimary),
        sortOrder: Number(img.sortOrder),
        reviewStatus: img.reviewStatus,
        origin: img.origin,
        createdAt: img.createdAt ? img.createdAt.toISOString() : null,
      };
    }),
    activeJob: activeJob
      ? {
          id: Number(activeJob.id),
          status: activeJob.status,
          assignedTo: activeJob.assignedTo ? Number(activeJob.assignedTo) : null,
          isMine: activeJob.assignedTo ? Number(activeJob.assignedTo) === actor.userId : false,
          candidateThumb: activeJob.processedUrl ?? undefined,
          rejectionReason: activeJob.rejectionReason ?? undefined,
          activeSlot: activeJob.activeSlot == null ? undefined : Number(activeJob.activeSlot),
        }
      : null,
    lock: lockStatus,
    canAutoApprove,
    userRole: actor.role,
    userId: actor.userId,
  };
}

/**
 * حفظ مباشر لصورة المنتج الممسوح بالباركود ومعالجتها:
 * - إذا كان المستخدم مديراً (Admin / Manager): اعتماد فوري وتلقائي ونشر الصورة بالكتالوج مباشرة بلا روتين.
 * - إذا كان مصوراً أو موظفاً آخر: إرسال الصورة للاعتماد الإداري بحالة PENDING_REVIEW.
 */
export async function quickSaveBarcodeProductImage(
  actor: ProductStudioActor,
  input: {
    productId: number;
    variantId?: number | null;
    barcode?: string | null;
    originalDataUrl?: string | null;
    processedDataUrl: string;
    thumbnailDataUrl: string;
    mode: "FLATTEN" | "CUT" | "PRO" | "AI" | "ORIGINAL";
    setAsPrimary?: boolean;
    replaceImageId?: number | null;
    adminOverrideReason?: string | null;
    clientRequestId?: string | null;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.quickSaveBarcodeProductImage");
  assertStoragePolicy();
  await withTx((tx) => assertQuickStudioTargetEligibleTx(tx, actor, input, { lockProduct: false }), {
    gate: "NONE",
  });

  // فك ترميز وتخزين الصورة النهائية فقط (سياسة حفظ المعدلة واستوديو الذكاء فقط — لا رفع للصور الأصلية الخام)
  const processed = decodeStudioImage(input.processedDataUrl);
  const thumbnail = decodeStudioThumbnail(input.thumbnailDataUrl, processed);

  const clientRequestId = input.clientRequestId?.trim() || null;
  const payloadHash = clientRequestId
    ? idempotencyHash({
        productId: input.productId,
        variantId: input.variantId ?? null,
        replaceImageId: input.replaceImageId ?? null,
        mode: input.mode,
        hash: processed.hash,
      })
    : null;

  const managerActor = await withTx((tx) => canAutoApproveStudioTx(tx, actor), { gate: "NONE" });

  const store = getImageStore();
  const processedKey = objectKeyFor(processed.hash, processed.mime, studioObjectPrefix("candidate"));
  const stagedObjectKeys = [processedKey];

  await stageStudioObject(processedKey);
  await store.put(processedKey, processed.bytes, processed.mime);

  type PrefetchedReplaceOriginalSnapshot = {
    sourceObjectKey: string | null;
    sourceContentHash: string | null;
    sourceUrl: string | null;
    sourceMime: string | null;
    resolved: {
      objectKey: string | null;
      mime: string | null;
      contentHash: string;
      stagingKeyToReference: string | null;
    } | null;
  };

  async function prefetchReplaceOriginalSnapshot(
    replaceImageId: number,
  ): Promise<PrefetchedReplaceOriginalSnapshot | null> {
    const [replaceTarget] = await requireDb()
      .select({
        id: productImages.id,
        productId: productImages.productId,
        variantId: productImages.variantId,
        objectKey: productImages.objectKey,
        mime: productImages.mime,
        url: productImages.url,
        contentHash: productImages.contentHash,
      })
      .from(productImages)
      .where(eq(productImages.id, replaceImageId))
      .limit(1);
    if (!replaceTarget) return null;

    const base = {
      sourceObjectKey: replaceTarget.objectKey ?? null,
      sourceContentHash: replaceTarget.contentHash ?? null,
      sourceUrl: replaceTarget.url ?? null,
      sourceMime: replaceTarget.mime ?? null,
    };

    try {
      const inferredMime =
        replaceTarget.mime ??
        (replaceTarget.objectKey?.endsWith(".webp")
          ? "image/webp"
          : replaceTarget.objectKey?.endsWith(".jpg") || replaceTarget.objectKey?.endsWith(".jpeg")
            ? "image/jpeg"
            : replaceTarget.objectKey?.endsWith(".png")
              ? "image/png"
              : null);
      if (replaceTarget.objectKey && !isRawOriginalKey(replaceTarget.objectKey)) {
        const head = await store.head(replaceTarget.objectKey);
        if (head.exists) {
          if (replaceTarget.contentHash && inferredMime) {
            return {
              ...base,
              resolved: {
                objectKey: replaceTarget.objectKey,
                mime: inferredMime,
                contentHash: replaceTarget.contentHash,
                stagingKeyToReference: replaceTarget.objectKey,
              },
            };
          }
          const stream = await store.getStream(replaceTarget.objectKey);
          if (stream) {
            const chunks: Buffer[] = [];
            let total = 0;
            for await (const chunk of stream) {
              const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              total += part.length;
              if (total > MAX_PREVIEW_BYTES) {
                stream.destroy(new imageStoreModule.ImageStoreClientAbortError());
                throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: appErrorMessage({ what: "حجم الصورة كبير جداً", why: "تجاوز ملف الصورة المرفوع الحد الأقصى المسموح به", doThis: "اختر صورة أصغر حجماً أو خفّض دقة الكاميرا ثم أعد الرفع" }) });
              }
              chunks.push(part);
            }
            const bytes = Buffer.concat(chunks);
            const sniffedMime =
              bytes[0] === 0x89 && bytes[1] === 0x50
                ? "image/png"
                : bytes[0] === 0xff && bytes[1] === 0xd8
                  ? "image/jpeg"
                  : bytes[0] === 0x52 && bytes[1] === 0x49
                    ? "image/webp"
                    : null;
            const resolvedMime = inferredMime ?? sniffedMime ?? "image/webp";
            return {
              ...base,
              resolved: {
                objectKey: replaceTarget.objectKey,
                mime: resolvedMime,
                contentHash: replaceTarget.contentHash ?? contentHash(bytes),
                stagingKeyToReference: replaceTarget.objectKey,
              },
            };
          }
        }
      }
      if (replaceTarget.url?.startsWith("data:image/")) {
        const decoded = decodeStudioImage(replaceTarget.url);
        return {
          ...base,
          resolved: {
            objectKey: null,
            mime: decoded.mime,
            contentHash: decoded.hash,
            stagingKeyToReference: null,
          },
        };
      }
      if (replaceTarget.contentHash) {
        return {
          ...base,
          resolved: {
            objectKey: null,
            mime: inferredMime,
            contentHash: replaceTarget.contentHash,
            stagingKeyToReference: null,
          },
        };
      }
      return { ...base, resolved: null };
    } catch (err) {
      if (managerActor) throw err;
      return { ...base, resolved: null };
    }
  }

  async function applyPrefetchedReplaceOriginalSnapshotTx(
    tx: StudioTx,
    replaceTarget: Awaited<ReturnType<typeof resolveReplaceTargetTx>>,
    prefetched: PrefetchedReplaceOriginalSnapshot | null,
  ): Promise<{ objectKey: string | null; mime: string | null; contentHash: string } | null> {
    if (
      !prefetched ||
      prefetched.sourceObjectKey !== (replaceTarget.objectKey ?? null) ||
      prefetched.sourceContentHash !== (replaceTarget.contentHash ?? null) ||
      prefetched.sourceUrl !== (replaceTarget.url ?? null) ||
      prefetched.sourceMime !== (replaceTarget.mime ?? null)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر استبدال الصورة",
          why: "تغيرت بيانات الصورة المستهدفة اثناء الحفظ بالتزامن مع عملية اخرى",
          doThis: "حدث معرض صور المنتج واعد المحاولة على النسخة الحالية",
        }),
      });
    }
    if (!prefetched.resolved) return null;
    if (prefetched.resolved.stagingKeyToReference) {
      await tx
        .insert(productImageObjectStaging)
        .values({
          objectKey: prefetched.resolved.stagingKeyToReference,
          state: "REFERENCED",
          referencedAt: new Date(),
        })
        .onDuplicateKeyUpdate({
          set: { state: "REFERENCED", referencedAt: new Date(), touchedAt: new Date() },
        });
    }
    return {
      objectKey: prefetched.resolved.objectKey,
      mime: prefetched.resolved.mime,
      contentHash: prefetched.resolved.contentHash,
    };
  }

  const prefetchedReplaceSnap =
    input.replaceImageId != null
      ? await prefetchReplaceOriginalSnapshot(Number(input.replaceImageId))
      : null;

  if (managerActor) {
    // -------------------------------------------------------------
    // مسار المدير: اعتماد فوري ومباشر دون روتين (Direct Manager Approval)
    // -------------------------------------------------------------
    return await withStudioTx(async (tx) => {
      await assertStudioOperationTx(tx, actor, "productStudio.quickSaveBarcodeProductImage");
      if (managerActor && !(await canAutoApproveStudioTx(tx, actor))) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر الاعتماد المباشر للصورة", why: "حسابك غير مفوّض بالاعتماد الفوري لصور الاستوديو", doThis: "ارفع الصورة للمراجعة أو اطلب تفويض اعتماد الاستوديو من الإدارة" }) });

      if (clientRequestId) {
        const replayRefId = await checkIdempotency(
          tx,
          "productStudio.quickSave",
          clientRequestId,
          payloadHash,
        );
        if (replayRefId != null) {
          const [existingImg] = await tx
            .select({
              id: productImages.id,
              url: productImages.url,
              thumbDataUrl: productImages.thumbDataUrl,
              publishedStudioJobId: productImages.publishedStudioJobId,
            })
            .from(productImages)
            .where(eq(productImages.id, replayRefId))
            .limit(1);

          if (existingImg) {
            const replayedJobId = existingImg.publishedStudioJobId
              ? Number(existingImg.publishedStudioJobId)
              : Number(existingImg.id);
            return {
              success: true as const,
              autoApproved: true as const,
              imageId: Number(existingImg.id),
              jobId: replayedJobId,
              url: existingImg.url,
              thumbDataUrl: existingImg.thumbDataUrl ?? thumbnail.dataUrl,
              message: "تم حفظ واعتماد ونشر الصورة للمنتج في الكتالوج بنجاح دون الحاجة لاعتماد لاحق.",
            };
          }
        }
      }

      await assertQuickStudioTargetEligibleTx(tx, actor, input, { lockProduct: true });
      let resolvedBranchId = actor.branchId ?? null;
      if (resolvedBranchId == null) {
        const [actorRow] = await tx
          .select({ branchId: users.branchId })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1);
        resolvedBranchId = actorRow?.branchId != null ? Number(actorRow.branchId) : null;
      }
      const replaceTarget =
        input.replaceImageId != null
          ? await resolveReplaceTargetTx(tx, {
              replaceImageId: Number(input.replaceImageId),
              productId: input.productId,
              variantId: input.variantId ?? null,
            })
          : null;
      const replaceOriginalSnap = replaceTarget
        ? await applyPrefetchedReplaceOriginalSnapshotTx(tx, replaceTarget, prefetchedReplaceSnap)
        : null;
      const existingImages = await tx
        .select({
          id: productImages.id,
          isPrimary: productImages.isPrimary,
          sortOrder: productImages.sortOrder,
        })
        .from(productImages)
        .where(
          and(
            eq(productImages.productId, input.productId),
            input.variantId == null ? isNull(productImages.variantId) : eq(productImages.variantId, input.variantId),
            eq(productImages.reviewStatus, "APPROVED"),
          ),
        )
        .for("update");

      const remainingImages = replaceTarget
        ? existingImages.filter((img) => Number(img.id) !== Number(replaceTarget.id))
        : existingImages;
      const hasRemainingPrimary = remainingImages.some((img) => img.isPrimary);
      const isPrimary = input.setAsPrimary === true || Boolean(replaceTarget?.isPrimary) || !hasRemainingPrimary;

      if (replaceTarget) {
        await tx.delete(productImages).where(eq(productImages.id, replaceTarget.id));
      }

      if (isPrimary && hasRemainingPrimary) {
        const prevPrimaryIds = remainingImages.filter((img) => img.isPrimary).map((img) => Number(img.id));
        if (prevPrimaryIds.length > 0) {
          await tx
            .update(productImages)
            .set({ isPrimary: false })
            .where(inArray(productImages.id, prevPrimaryIds));
        }
      }

      const maxSortOrder = remainingImages.reduce((max, img) => Math.max(max, Number(img.sortOrder ?? 0)), 0);
      const nextSortOrder = replaceTarget ? Number(replaceTarget.sortOrder ?? 0) : maxSortOrder + 1;

      const origin =
        input.mode === "AI"
          ? "STUDIO_AI"
          : input.mode === "PRO" || input.mode === "CUT"
            ? "STUDIO_PRO"
            : input.mode === "ORIGINAL"
              ? "ORIGINAL"
              : "STUDIO_FREE";

      const jobMode: "FLATTEN" | "CUT" | "PRO" | "AI" =
        input.mode === "ORIGINAL"
          ? "FLATTEN"
          : input.mode === "CUT"
            ? "PRO"
            : input.mode;

      // إنشاء صف في productImageJobs لتسجيل الأثر المكتمل
      const [job] = await tx
        .insert(productImageJobs)
        .values({
          productId: input.productId,
          variantId: input.variantId ?? null,
          campaignId: null,
          branchId: resolvedBranchId,
          sourceContentHash: replaceOriginalSnap?.contentHash ?? processed.hash,
          originalObjectKey: replaceTarget ? (replaceOriginalSnap?.objectKey ?? null) : null,
          processedObjectKey: processedKey,
          originalMime: replaceTarget ? (replaceOriginalSnap?.mime ?? processed.mime) : processed.mime,
          processedMime: processed.mime,
          processedContentHash: processed.hash,
          processedBytes: processed.bytes.length,
          processedWidth: processed.width,
          processedHeight: processed.height,
          mode: jobMode,
          status: "APPROVED",
          assignedTo: actor.userId,
          assignedBy: actor.userId,
          assignedAt: new Date(),
          submittedBy: actor.userId,
          submittedAt: new Date(),
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
          barcodeVerifiedBy: actor.userId,
          barcodeVerifiedAt: new Date(),
          activeSlot: null,
        })
        .$returningId();

      const jobId = Number(job.id);

      const [inserted] = await tx
        .insert(productImages)
        .values({
          productId: input.productId,
          variantId: input.variantId ?? null,
          url: "stored-object",
          isPrimary,
          sortOrder: nextSortOrder,
          objectKey: processedKey,
          originalKey: null,
          contentHash: processed.hash,
          thumbDataUrl: thumbnail.dataUrl,
          mime: processed.mime,
          width: processed.width,
          height: processed.height,
          bytes: processed.bytes.length,
          reviewStatus: "APPROVED",
          origin,
          publishedStudioJobId: jobId,
          migratedAt: new Date(),
        })
        .$returningId();

      const imageId = Number(inserted.id);
      const publishedUrl = await publishedImageUrl(imageId, processed.hash);

      await tx
        .update(productImages)
        .set({ url: publishedUrl })
        .where(eq(productImages.id, imageId));

      await tx
        .update(productImageJobs)
        .set({ sourceImageId: imageId })
        .where(eq(productImageJobs.id, jobId));

      await tx
        .update(productImageObjectStaging)
        .set({ state: "REFERENCED", referencedAt: new Date() })
        .where(inArray(productImageObjectStaging.objectKey, stagedObjectKeys));

      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.quickCapture.managerApproved", imageId, {
          productId: input.productId,
          variantId: input.variantId ?? null,
          jobId,
          replacedImageId: replaceTarget ? Number(replaceTarget.id) : null,
          oldObjectKey: replaceTarget?.objectKey ?? null,
          mode: input.mode,
          isPrimary,
          barcode: input.barcode?.slice(0, 64) ?? null,
        }),
      );
      invalidateProductStudioCaches(Number((actor as { companyId?: number | null }).companyId ?? 1) || 1, [input.productId]);

      if (clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "productStudio.quickSave",
          clientRequestId,
          imageId,
          payloadHash,
        );
      }

      // تحرير القفل المؤقت تلقائيا عند نجاح الحفظ للمستخدم الحالي حصرا
      clearAuxiliaryVariantLock(input.productId, input.variantId ?? null, actor.userId);
      await tx
        .delete(productPhotographyLocks)
        .where(
          and(
            eq(productPhotographyLocks.productId, input.productId),
            eq(productPhotographyLocks.userId, actor.userId),
            ...(input.variantId != null
              ? [or(isNull(productPhotographyLocks.variantId), eq(productPhotographyLocks.variantId, input.variantId))]
              : []),
          ),
        );

      return {
        success: true as const,
        autoApproved: true as const,
        imageId: imageId as number,
        jobId: jobId as number,
        url: publishedUrl as string | null,
        thumbDataUrl: thumbnail.dataUrl,
        message: "تم حفظ واعتماد ونشر الصورة للمنتج في الكتالوج بنجاح دون الحاجة لاعتماد لاحق.",
      };
    });
  } else {
    // -------------------------------------------------------------
    // مسار المصور / الموظف: إرسال للمراجعة والاعتماد من قبل المدير
    // -------------------------------------------------------------
    return await withStudioTx(async (tx) => {
      await assertStudioOperationTx(tx, actor, "productStudio.quickSaveBarcodeProductImage");
      if (managerActor && !(await canAutoApproveStudioTx(tx, actor))) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر الاعتماد المباشر للصورة", why: "حسابك غير مفوّض بالاعتماد الفوري لصور الاستوديو", doThis: "ارفع الصورة للمراجعة أو اطلب تفويض اعتماد الاستوديو من الإدارة" }) });

      if (clientRequestId) {
        const replayRefId = await checkIdempotency(
          tx,
          "productStudio.quickSave",
          clientRequestId,
          payloadHash,
        );
        if (replayRefId != null) {
          const [existingJob] = await tx
            .select({
              id: productImageJobs.id,
              processedUrl: productImageJobs.processedUrl,
            })
            .from(productImageJobs)
            .where(eq(productImageJobs.id, replayRefId))
            .limit(1);

          if (existingJob) {
            return {
              success: true as const,
              autoApproved: false as const,
              imageId: null as number | null,
              jobId: Number(existingJob.id),
              url: null as string | null,
              thumbDataUrl: existingJob.processedUrl ?? thumbnail.dataUrl,
              message: "تم حفظ الصورة ومعالجتها بنجاح، وأُرسلت للمدير بانتظار الاعتماد.",
            };
          }
        }
      }
      const jobMode: "FLATTEN" | "CUT" | "PRO" | "AI" =
        input.mode === "ORIGINAL"
          ? "FLATTEN"
          : input.mode === "CUT"
            ? "PRO"
            : input.mode;

      // قفل صفّ المنتج الأب أولاً وإعادة التحقّق من الأهلية لتسلسل حجز الفتحات حتى حين لا توجد مهمّة نشطة بعد (slot 1).
      await assertQuickStudioTargetEligibleTx(tx, actor, input, { lockProduct: true });

      let resolvedBranchId = actor.branchId ?? null;
      if (resolvedBranchId == null) {
        const [actorRow] = await tx
          .select({ branchId: users.branchId })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1);
        resolvedBranchId = actorRow?.branchId != null ? Number(actorRow.branchId) : null;
      }
      if (resolvedBranchId == null && !canCrossBranches(actor)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إرسال الصورة للمراجعة",
            why: "حسابك بلا فرعٍ مُسنَد، ومهمّة المراجعة يجب أن تتبع فرعاً محدداً حتى لا تصبح يتيمة",
            doThis: "اطلب من مدير النظام ربط حسابك بفرع من صفحة المستخدمين ثم أعد المحاولة",
          }),
        });
      }

      let replaceSourceImageId: number | null = null;
      let replaceOriginalSnap: { objectKey: string | null; mime: string | null; contentHash: string } | null = null;
      if (input.replaceImageId != null) {
        const replaceTarget = await resolveReplaceTargetTx(tx, {
          replaceImageId: Number(input.replaceImageId),
          productId: input.productId,
          variantId: input.variantId ?? null,
        });
        if (replaceTarget.reviewStatus !== "APPROVED") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر ربط الاستبدال",
              why: "لا يمكن استبدال صورةٍ غير معتمدة",
              doThis: "اختر صورةً معتمدةً للاستبدال أو أرسل الصورة الجديدة كصورةٍ إضافيّة",
            }),
          });
        }
        replaceOriginalSnap = await applyPrefetchedReplaceOriginalSnapshotTx(
          tx,
          replaceTarget,
          prefetchedReplaceSnap,
        );
        if (!replaceOriginalSnap?.contentHash) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر ربط الاستبدال للاعتماد",
              why: "صورة المصدر القديمة لا تحمل بصمةً معتمدة للمطابقة عند مراجعة المدير",
              doThis: "أرسل الصورة الجديدة ثم اطلب من المدير حذف القديمة أو استبدالها مباشرةً",
            }),
          });
        }
        replaceSourceImageId = Number(replaceTarget.id);
      }

      // فحص الفتحات النشطة الحالية لنفس (المنتج، المتغيّر) لتفادي تصادم المفتاح الفريد uq_pijob_product_variant_active
      const existingActiveJobs = await tx
        .select({
          id: productImageJobs.id,
          activeSlot: productImageJobs.activeSlot,
          campaignId: productImageJobs.campaignId,
          templateVersion: productImageJobs.templateVersion,
        })
        .from(productImageJobs)
        .where(
          and(
            eq(productImageJobs.productId, input.productId),
            input.variantId == null ? isNull(productImageJobs.variantId) : eq(productImageJobs.variantId, input.variantId),
            isNotNull(productImageJobs.activeSlot),
          ),
        )
        .orderBy(asc(productImageJobs.id))
        .for("update");

      const maxActiveSlot = existingActiveJobs.reduce(
        (max, j) => Math.max(max, Number(j.activeSlot ?? 0)),
        0,
      );
      const existingQuickCohortJobs = existingActiveJobs.filter(
        (j) => j.campaignId == null && j.templateVersion != null && Number(j.templateVersion) < 0,
      );
      const existingCohortId =
        existingQuickCohortJobs.length > 0 ? Number(existingQuickCohortJobs[0].templateVersion) : null;
      let maxCohortSlot = 0;
      if (existingCohortId != null) {
        const cohortJobs = await tx
          .select({
            id: productImageJobs.id,
            activeSlot: productImageJobs.activeSlot,
          })
          .from(productImageJobs)
          .where(
            and(
              eq(productImageJobs.productId, input.productId),
              input.variantId == null ? isNull(productImageJobs.variantId) : eq(productImageJobs.variantId, input.variantId),
              isNull(productImageJobs.campaignId),
              eq(productImageJobs.templateVersion, existingCohortId),
            ),
          )
          .orderBy(asc(productImageJobs.id));
        for (const j of cohortJobs) {
          maxCohortSlot = Math.max(maxCohortSlot + 1, Number(j.activeSlot ?? 0));
        }
      }
      const nextActiveSlot = Math.max(maxActiveSlot, maxCohortSlot) + 1;

      const [job] = await tx
        .insert(productImageJobs)
        .values({
          productId: input.productId,
          variantId: input.variantId ?? null,
          campaignId: null,
          branchId: resolvedBranchId,
          sourceImageId: replaceSourceImageId,
          sourceContentHash: replaceOriginalSnap?.contentHash ?? processed.hash,
          originalObjectKey: replaceSourceImageId != null ? (replaceOriginalSnap?.objectKey ?? null) : null,
          processedObjectKey: processedKey,
          originalMime: replaceSourceImageId != null ? (replaceOriginalSnap?.mime ?? processed.mime) : processed.mime,
          processedMime: processed.mime,
          processedContentHash: processed.hash,
          processedBytes: processed.bytes.length,
          processedWidth: processed.width,
          processedHeight: processed.height,
          processedUrl: thumbnail.dataUrl,
          mode: jobMode,
          status: "PENDING_REVIEW",
          assignedTo: actor.userId,
          assignedBy: actor.userId,
          assignedAt: new Date(),
          submittedBy: actor.userId,
          submittedAt: new Date(),
          barcodeVerifiedBy: actor.userId,
          barcodeVerifiedAt: new Date(),
          activeSlot: nextActiveSlot,
          templateVersion: existingCohortId,
        })
        .$returningId();

      const jobId = Number(job.id);
      if (existingCohortId == null) {
        await tx
          .update(productImageJobs)
          .set({ templateVersion: -jobId })
          .where(eq(productImageJobs.id, jobId));
      }

      await tx
        .update(productImageObjectStaging)
        .set({ state: "REFERENCED", referencedAt: new Date() })
        .where(inArray(productImageObjectStaging.objectKey, stagedObjectKeys));

      await writeStudioAuditTx(tx, 
        auditValues(actor, "productStudio.quickCapture.submittedForReview", jobId, {
          productId: input.productId,
          variantId: input.variantId ?? null,
          mode: input.mode,
          setAsPrimary: Boolean(input.setAsPrimary),
          replaceImageId: replaceSourceImageId,
          barcode: input.barcode?.slice(0, 64) ?? null,
        }),
      );

      if (clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "productStudio.quickSave",
          clientRequestId,
          jobId,
          payloadHash,
        );
      }

      // تحرير القفل المؤقت تلقائيا عند نجاح الحفظ للمستخدم الحالي حصرا
      clearAuxiliaryVariantLock(input.productId, input.variantId ?? null, actor.userId);
      await tx
        .delete(productPhotographyLocks)
        .where(
          and(
            eq(productPhotographyLocks.productId, input.productId),
            eq(productPhotographyLocks.userId, actor.userId),
            ...(input.variantId != null
              ? [or(isNull(productPhotographyLocks.variantId), eq(productPhotographyLocks.variantId, input.variantId))]
              : []),
          ),
        );

      return {
        success: true as const,
        autoApproved: false as const,
        imageId: null as number | null,
        jobId,
        url: null as string | null,
        thumbDataUrl: thumbnail.dataUrl,
        message: "تم حفظ الصورة ومعالجتها بنجاح، وأُرسلت للمدير بانتظار الاعتماد.",
      };
    });
  }
}

/**
 * قفل تسلسلي غير متزامن في الذاكرة لمنع تسابق العمليات المتزامنة على نفس المنتج
 * ضمن نفس معالج Node.js أو جلسات الاختبار المتوازية (Promise.all).
 */
const productLockMutexes = new Map<number, Promise<void>>();

const auxiliaryVariantLocks = new Map<
  string,
  { userId: number; userName: string; expiresAt: Date }
>();

function auxVariantKey(productId: number, variantId: number): string {
  return `${productId}:${variantId}`;
}

function pruneExpiredAuxVariantLocks(now: Date): void {
  auxiliaryVariantLocks.forEach((v, k) => {
    if (v.expiresAt <= now) auxiliaryVariantLocks.delete(k);
  });
}

function clearAuxiliaryVariantLock(productId: number, variantId: number | null | undefined, userId?: number): void {
  if (variantId != null) {
    const key = auxVariantKey(productId, Number(variantId));
    const cur = auxiliaryVariantLocks.get(key);
    if (cur && (userId == null || cur.userId === userId)) auxiliaryVariantLocks.delete(key);
    return;
  }
  const prefix = `${productId}:`;
  auxiliaryVariantLocks.forEach((v, k) => {
    if (k.startsWith(prefix) && (userId == null || v.userId === userId)) {
      auxiliaryVariantLocks.delete(k);
    }
  });
}

function resolveEffectivePhotographyLock(
  dbLock: { variantId: number | null; userId: number; userName: string; expiresAt: Date } | undefined,
  productId: number,
  variantId: number | null,
  now: Date,
): { userId: number; userName: string; expiresAt: Date } | null {
  pruneExpiredAuxVariantLocks(now);
  if (dbLock && dbLock.expiresAt > now) {
    if (
      variantId == null ||
      dbLock.variantId == null ||
      Number(dbLock.variantId) === Number(variantId)
    ) {
      return dbLock;
    }
  }
  if (variantId != null) {
    const aux = auxiliaryVariantLocks.get(auxVariantKey(productId, Number(variantId)));
    if (aux && aux.expiresAt > now) return aux;
  }
  return null;
}

async function withProductLockMutex<T>(productId: number, fn: () => Promise<T>): Promise<T> {
  while (productLockMutexes.has(productId)) {
    await productLockMutexes.get(productId);
  }
  let resolveMutex!: () => void;
  const mutexPromise = new Promise<void>((resolve) => {
    resolveMutex = resolve;
  });
  productLockMutexes.set(productId, mutexPromise);
  try {
    return await fn();
  } finally {
    productLockMutexes.delete(productId);
    resolveMutex();
  }
}

/**
 * حجز أو فحص القفل المؤقت لتصوير المنتج (TTL = 90 ثانية).
 * - ينظف الأقفال المنتهية.
 * - إذا كان المنتج محجوزاً لمستخدم آخر: يعيد acquired=false مع اسم المصور والوقت المتبقي.
 * - إذا كان غير محجوز أو محجوزاً لنفس المستخدم: يجدد القفل لـ 90 ثانية ويعيد acquired=true.
 * - محمي بمعاملة ذرية مع قفل الصف للقراءة الحصرية (FOR UPDATE) وقفل تسلسلي لمنع سباق التزامن.
 */
export async function acquireOrCheckLock(
  actor: ProductStudioActor,
  input: { productId: number; variantId?: number | null },
): Promise<{
  acquired: boolean;
  activePhotographerName?: string;
  remainingSeconds?: number;
}> {
  assertStudioOperationBinding(actor, "productStudio.acquireOrCheckLock");

  return await withProductLockMutex(input.productId, async () => {
    return await withStudioTx(async (tx) => {
      const now = new Date();
      const expiresAt = new Date(Date.now() + 90_000);

      // 1. تنظيف أي أقفال منتهية الصلاحية
      await tx
        .delete(productPhotographyLocks)
        .where(lte(productPhotographyLocks.expiresAt, now));

      // 2. فحص القفل الساري مع قفل الصف للقراءة الحصرية (FOR UPDATE) وتجاهل الحسابات المعطلة/المنتهية
      const [rawExistingLock] = await tx
        .select()
        .from(productPhotographyLocks)
        .where(eq(productPhotographyLocks.productId, input.productId))
        .limit(1)
        .for("update");

      let holderValid = Boolean(rawExistingLock);
      if (rawExistingLock) {
        const [holder] = await tx
          .select({ isActive: users.isActive, accessExpiresAt: users.accessExpiresAt })
          .from(users)
          .where(eq(users.id, rawExistingLock.userId))
          .limit(1);
        if (
          holder &&
          typeof holder.isActive === "boolean" &&
          (!holder.isActive || (holder.accessExpiresAt != null && holder.accessExpiresAt <= now))
        ) {
          holderValid = false;
        }
      }
      if (rawExistingLock && !holderValid) {
        await tx
          .delete(productPhotographyLocks)
          .where(eq(productPhotographyLocks.productId, input.productId));
      }
      const existingLock = holderValid ? rawExistingLock : undefined;

      pruneExpiredAuxVariantLocks(now);
      if (existingLock && existingLock.expiresAt > now) {
        const differentVariant =
          input.variantId != null &&
          existingLock.variantId != null &&
          Number(existingLock.variantId) !== Number(input.variantId);
        if (differentVariant) {
          const key = auxVariantKey(input.productId, Number(input.variantId));
          const existingAux = auxiliaryVariantLocks.get(key);
          if (existingAux && existingAux.expiresAt > now && existingAux.userId !== actor.userId) {
            return {
              acquired: false,
              activePhotographerName: existingAux.userName,
              remainingSeconds: Math.max(1, Math.ceil((existingAux.expiresAt.getTime() - Date.now()) / 1000)),
            };
          }
          let auxUserName = actor.name || actor.email;
          if (!auxUserName) {
            const [uRow] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, actor.userId)).limit(1);
            auxUserName = uRow?.name || uRow?.email || "Photographer";
          }
          auxiliaryVariantLocks.set(key, { userId: actor.userId, userName: auxUserName, expiresAt });
          return { acquired: true, remainingSeconds: 90 };
        }
        if (existingLock.userId === actor.userId) {
          await tx
            .update(productPhotographyLocks)
            .set({
              variantId: input.variantId ?? existingLock.variantId ?? null,
              heartbeatAt: now,
              expiresAt,
            })
            .where(eq(productPhotographyLocks.productId, input.productId));

          return {
            acquired: true,
            remainingSeconds: 90,
          };
        } else {
          const remainingSeconds = Math.max(
            1,
            Math.ceil((existingLock.expiresAt.getTime() - Date.now()) / 1000),
          );
          return {
            acquired: false,
            activePhotographerName: existingLock.userName,
            remainingSeconds,
          };
        }
      }
      if (existingLock && existingLock.expiresAt <= now) {
        await tx.delete(productPhotographyLocks).where(eq(productPhotographyLocks.productId, input.productId));
      }

      // 3. استخراج اسم المصور
      let userName = actor.name || actor.email;
      if (!userName) {
        const [userRow] = await tx
          .select({ name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1);
        userName = userRow?.name || userRow?.email || "Photographer";
      }

      // 4. إدراج القفل الجديد بشكل ذري، مع منع التخطي والتعدي عند التنافس المتزامن
      try {
        await tx
          .insert(productPhotographyLocks)
          .values({
            productId: input.productId,
            variantId: input.variantId ?? null,
            userId: actor.userId,
            userName,
            lockedAt: now,
            heartbeatAt: now,
            expiresAt,
          });

        return {
          acquired: true,
          remainingSeconds: 90,
        };
      } catch (insertError: any) {
        const isDuplicateKey =
          insertError?.code === "ER_DUP_ENTRY" ||
          insertError?.errno === 1062 ||
          insertError?.sqlState === "23000" ||
          String(insertError?.message || "").includes("Duplicate entry");

        if (isDuplicateKey) {
          const [competingLock] = await tx
            .select()
            .from(productPhotographyLocks)
            .where(eq(productPhotographyLocks.productId, input.productId))
            .limit(1)
            .for("update");

          if (
            competingLock &&
            competingLock.userId !== actor.userId &&
            competingLock.expiresAt > now
          ) {
            const remainingSeconds = Math.max(
              1,
              Math.ceil((competingLock.expiresAt.getTime() - Date.now()) / 1000),
            );
            return {
              acquired: false,
              activePhotographerName: competingLock.userName,
              remainingSeconds,
            };
          }
        }
        throw insertError;
      }
    });
  });
}

/**
 * تمديد صلاحية القفل المؤقت لـ 90 ثانية إضافية عبر نبضات دورية (Heartbeat).
 */
export async function heartbeatLock(
  actor: ProductStudioActor,
  input: { productId: number; variantId?: number | null },
): Promise<{ renewed: boolean }> {
  assertStudioOperationBinding(actor, "productStudio.heartbeatLock");

  return await withStudioTx(async (tx) => {
    const now = new Date();
    const newExpiresAt = new Date(Date.now() + 90_000);

    const [existingLock] = await tx
      .select()
      .from(productPhotographyLocks)
      .where(
        and(
          eq(productPhotographyLocks.productId, input.productId),
          eq(productPhotographyLocks.userId, actor.userId),
          gt(productPhotographyLocks.expiresAt, now),
        ),
      )
      .limit(1)
      .for("update");

    if (!existingLock) {
      if (input.variantId != null) {
        pruneExpiredAuxVariantLocks(now);
        const key = auxVariantKey(input.productId, Number(input.variantId));
        const aux = auxiliaryVariantLocks.get(key);
        if (aux && aux.userId === actor.userId && aux.expiresAt > now) {
          aux.expiresAt = newExpiresAt;
          return { renewed: true };
        }
      }
      return { renewed: false };
    }
    if (
      input.variantId != null &&
      existingLock.variantId != null &&
      Number(existingLock.variantId) !== Number(input.variantId)
    ) {
      pruneExpiredAuxVariantLocks(now);
      const key = auxVariantKey(input.productId, Number(input.variantId));
      const aux = auxiliaryVariantLocks.get(key);
      if (aux && aux.userId === actor.userId && aux.expiresAt > now) {
        aux.expiresAt = newExpiresAt;
        return { renewed: true };
      }
      return { renewed: false };
    }

    await tx
      .update(productPhotographyLocks)
      .set({
        heartbeatAt: now,
        expiresAt: newExpiresAt,
      })
      .where(
        and(
          eq(productPhotographyLocks.productId, input.productId),
          eq(productPhotographyLocks.userId, actor.userId),
        ),
      );

    return { renewed: true };
  });
}

/**
 * تحرير القفل المؤقت فور إغلاق الكاميرا أو إتمام الرفع.
 * يعيد released: false إذا كان القفل محجوزاً لمستخدم آخر ولم ينتهِ بعد.
 */
export async function releaseLock(
  actor: ProductStudioActor,
  input: { productId: number; variantId?: number | null },
): Promise<{ released: boolean }> {
  assertStudioOperationBinding(actor, "productStudio.releaseLock");

  return await withProductLockMutex(input.productId, async () => {
    return await withStudioTx(async (tx) => {
      const now = new Date();

      const [existingLock] = await tx
        .select()
        .from(productPhotographyLocks)
        .where(eq(productPhotographyLocks.productId, input.productId))
        .limit(1)
        .for("update");

      pruneExpiredAuxVariantLocks(now);
      if (input.variantId != null) {
        const key = auxVariantKey(input.productId, Number(input.variantId));
        const aux = auxiliaryVariantLocks.get(key);
        if (aux && aux.expiresAt > now) {
          if (aux.userId !== actor.userId) return { released: false };
          auxiliaryVariantLocks.delete(key);
          return { released: true };
        }
      }

      if (!existingLock) {
        return { released: true };
      }

      if (
        input.variantId != null &&
        existingLock.variantId != null &&
        Number(existingLock.variantId) !== Number(input.variantId)
      ) {
        return { released: true };
      }

      if (existingLock.userId !== actor.userId && existingLock.expiresAt > now) {
        return { released: false };
      }

      clearAuxiliaryVariantLock(input.productId, input.variantId ?? null, actor.userId);
      await tx
        .delete(productPhotographyLocks)
        .where(eq(productPhotographyLocks.productId, input.productId));

      return { released: true };
    });
  });
}

/**
 * معالجة مباشرة بالذكاء الاصطناعي لصور الباركود السريعة:
 * - وضع "AI" (الافتراضي): يعالج الصورة عبر مزوّد الذكاء الاصطناعي (مثل Gemini) لإعادة تصميمها كاستوديو أبيض ناصع.
 * - وضع "REMOVEBG": يقص خلفية الصورة بدقة عبر خدمة remove.bg عبر API.
 */
export async function quickAiTransform(
  actor: ProductStudioActor,
  input: {
    imageDataUrl: string;
    mode?: "AI" | "REMOVEBG";
    isPreview?: boolean;
    productId?: number;
    barcode?: string | null;
    adminOverrideReason?: string | null;
  },
): Promise<{
  imageDataUrl: string;
  provider: string;
  model?: string;
  isPreview?: boolean;
  fallbackApplied?: boolean;
  fallbackReason?: string;
}> {
  assertStudioOperationBinding(actor, "productStudio.quickAiTransform");
  if (!canCrossBranches(actor) && (!actor.branchId || actor.branchId < 1)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تشغيل معالجة الذكاء الاصطناعي للاستوديو",
        why: "حسابك غير مسند إلى فرع نشط",
        doThis: "اطلب من المدير إسناد فرع لحسابك ثم أعد المحاولة",
      }),
    });
  }
  const cleanBarcode = input.barcode?.trim() || "";
  await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.quickAiTransform");
    const [u] = await tx
      .select({ openId: users.openId, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, actor.userId))
      .limit(1);
    if (!u || !u.isActive || (u.openId ?? "").startsWith("studio-temp:")) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "حسابات التصوير المؤقتة غير مخولة باستهلاك مزودي الذكاء الاصطناعي المدفوعين",
          why: "المعالجة المدفوعة محصورة بموظفي الاستوديو الدائمين لمنع استنزاف الرصيد",
          doThis: "احفظ الصورة الملتقطة بوضع الخلفية البيضاء المحلية أو اطلب من المدير معالجتها",
        }),
      });
    }
    if (input.productId != null) {
      const [prod] = await tx
        .select({ id: products.id, isActive: products.isActive })
        .from(products)
        .where(eq(products.id, input.productId))
        .limit(1);
      if (!prod || (!prod.isActive && !isManager(actor))) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "المنتج المطلوب معالجته غير موجود أو معطل",
            why: "لا يمكن استدعاء مزود الذكاء الاصطناعي لمنتج غير صالح",
            doThis: "تحقق من اختيار منتج نشط في الكتالوج ثم أعد المحاولة",
          }),
        });
      }
    }
  });
  if (input.productId == null && cleanBarcode) {
    await resolveStudioBarcodeInternal(actor, cleanBarcode, { checkDelegatedManager: true });
  }
  assertValidImageDataUrl(input.imageDataUrl, 2_000_000, true);
  const match = /^data:([^;]+);base64,(.+)$/.exec(input.imageDataUrl);
  if (!match) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "صيغة الصورة غير مدعومة",
        why: "بيانات الصورة المرسلة لا تطابق صيغة data-URL الصحيحة",
        doThis: "أعد التقاط الصورة أو اختيارها من الجهاز بصيغة صالحة",
      }),
    });
  }

  const mimeType = canonicalImageMime(match[1]);
  const imageBase64 = match[2];
  const mode = input.mode ?? "AI";

  if (mode === "REMOVEBG") {
    const removebgKey = await getDecryptedRemovebgKey();
    if (!removebgKey) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "خدمة remove.bg غير جاهزة",
          why: "مفتاح API لخدمة remove.bg غير مفعّل أو غير مضبوط في إعدادات الاستوديو",
          doThis: "تأكد من ضبط وتفعيل مفتاح remove.bg في إعدادات استوديو الصور",
        }),
      });
    }

    try {
      const result = await runGuardedImageStudioCall({
        service: "REMOVEBG",
        userId: actor.userId,
        branchId: actor.branchId,
        run: () => callRemovebg(removebgKey, imageBase64, input.isPreview ? { size: "preview" } : {}),
      });

      return {
        imageDataUrl: `data:image/png;base64,${result.cutout.toString("base64")}`,
        provider: "REMOVEBG",
        isPreview: Boolean(result.isPreview || input.isPreview),
      };
    } catch (e) {
      if (e instanceof ImageStudioGuardError) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: appErrorMessage({
            what: "الاستوديو مشغول حالياً",
            why: "هناك طلبات معالجة أخرى قيد التنفيذ تتجاوز سعة التزامن",
            doThis: "انتظر لحظة ثم أعد المحاولة",
          }),
        });
      }
      if (e instanceof RemovebgError) {
        const code =
          e.kind === "AUTH" || e.kind === "OUT_OF_CREDITS"
            ? "PRECONDITION_FAILED"
            : e.kind === "RATE_LIMITED"
              ? "TOO_MANY_REQUESTS"
              : e.kind === "BAD_INPUT"
                ? "BAD_REQUEST"
                : "INTERNAL_SERVER_ERROR";
        throw new TRPCError({
          code,
          message: appErrorMessage({
            what: "تعذّر قص خلفية الصورة عبر remove.bg",
            why: removebgErrorMessageAr(e.kind),
            doThis: "تحقق من رصيد المفتاح أو استخدم خيار الخلفية البيضاء السريعة",
          }),
        });
      }
      throw e;
    }
  }

  // وضع "AI" التوليدي (Gemini أو أي مزود معتمد)
  const runtime = await getAiStudioRuntime();
  if (!runtime || !runtime.apiKey) {
    logger.info("AI studio runtime not configured, falling back gracefully to LOCAL_FLATTEN mode");
    return {
      imageDataUrl: input.imageDataUrl,
      provider: "LOCAL_FLATTEN",
      fallbackApplied: true,
      fallbackReason: "مسار الذكاء الاصطناعي غير مضبوط، تم التحويل تلقائياً للمعالجة المحلية",
    };
  }

  try {
    const result = await generateStudioImage(
      {
        apiKey: runtime.apiKey,
        model: runtime.model,
        prompt: buildAiStudioPrompt(runtime.basePrompt),
        imageBase64,
        mimeType,
      },
      {
        runAttempt: (run) =>
          runGuardedImageStudioCall({
            service: "AI",
            userId: actor.userId,
            branchId: actor.branchId,
            run,
          }),
      },
    );

    return {
      imageDataUrl: `data:${result.mimeType};base64,${result.imageBase64}`,
      provider: runtime.provider,
      model: runtime.model,
      fallbackApplied: false,
    };
  } catch (e) {
    if (e instanceof ImageStudioGuardError) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "الاستوديو مشغول حالياً",
          why: "هناك طلبات معالجة صور أخرى قيد التنفيذ تتجاوز سعة التزامن",
          doThis: "انتظر لحظة ثم أعد المحاولة",
        }),
      });
    }
    logger.warn({ err: e }, "AI studio processing encountered an issue, applying graceful fallback to LOCAL_FLATTEN");
    const reason =
      e instanceof AiImageError
        ? aiImageErrorMessageAr(e.kind)
        : e instanceof Error
          ? e.message
          : "تعذّر تحويل الصورة بالذكاء الاصطناعي، تم التحويل للمعالجة المحلية";
    return {
      imageDataUrl: input.imageDataUrl,
      provider: "LOCAL_FLATTEN",
      fallbackApplied: true,
      fallbackReason: reason,
    };
  }
}

/**
 * توليد رابط الصورة المكسور كاشياً (Cache-Busted URL) لضمان ظهور أحدث نسخة فوراً عبر كافة الأنظمة.
 */
export function generateCacheBustedImageUrl(
  imageUrl: string,
  hashOrVersion?: string | number | null,
): string {
  if (!imageUrl || typeof imageUrl !== "string") return "";
  if (imageUrl.startsWith("data:")) return imageUrl;

  const version =
    hashOrVersion != null
      ? String(hashOrVersion)
      : shortHash(createHash("sha256").update(imageUrl + Date.now()).digest("hex"));
  const [base, query] = imageUrl.split("?");
  if (!query) {
    return `${base}?v=${encodeURIComponent(version)}`;
  }
  const searchParams = new URLSearchParams(query);
  searchParams.set("v", version);
  return `${base}?${searchParams.toString()}`;
}

/**
 * تعيين الصورة الرئيسية للمنتج وضمان وجود صورة رئيسية واحدة حتماً لكل (productId, variantId).
 */
export async function setProductImagePrimaryStatus(
  actor: ProductStudioActor,
  input: {
    productId: number;
    imageId: number;
    isPrimary: boolean;
    variantId?: number | null;
  },
): Promise<{ success: boolean; imageId: number; isPrimary: boolean }> {
  assertStudioOperationBinding(actor, "productStudio.setProductImagePrimary");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تعيين الصورة الرئيسية",
        why: "تغيير الصورة الرئيسية مخصّصٌ لمدير استوديو المنتجات فقط",
        doThis: "اطلب من مدير الاستوديو تنفيذ هذا التعديل",
      }),
    });
  }
  if (!input.isPrimary) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إلغاء الصورة الرئيسية مباشرةً",
        why: "يجب أن يملك كلّ نطاق صورةً رئيسيّةً واحدةً؛ إلغاء الرئيسية يترك النطاق بلا غلاف",
        doThis: "عيّن صورةً أخرى معتمدةً كرئيسية لتُنقل الشارة إليها تلقائياً",
      }),
    });
  }
  const companyId = 1;

  return await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.setProductImagePrimary");
    const [targetImage] = await tx
      .select({
        id: productImages.id,
        productId: productImages.productId,
        variantId: productImages.variantId,
        isPrimary: productImages.isPrimary,
        reviewStatus: productImages.reviewStatus,
      })
      .from(productImages)
      .where(
        and(
          eq(productImages.id, input.imageId),
          eq(productImages.productId, input.productId),
        ),
      )
      .limit(1)
      .for("update");

    if (!targetImage) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "صورة المنتج غير موجودة",
          why: "لم نتمكن من العثور على سجل الصورة المحدد لهذا المنتج",
          doThis: "حدّث قائمة الصور وتحقق من صحة المعرّف",
        }),
      });
    }
    if (targetImage.reviewStatus !== "APPROVED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تعيين الصورة رئيسيةً",
          why: "الصورة المحدّدة غير معتمدة بعد (قيد المراجعة أو مرفوضة)",
          doThis: "اعتمد الصورة أوّلاً قبل تعيينها رئيسيّةً",
        }),
      });
    }

    const storedVariantId = targetImage.variantId == null ? null : Number(targetImage.variantId);
    if (input.variantId !== undefined) {
      const requestedVariantId = input.variantId == null ? null : Number(input.variantId);
      if (requestedVariantId !== storedVariantId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تضارب في نطاق الصورة",
            why: "الصورة لا تتبع المتغيّر المحدّد",
            doThis: "حدّث قائمة الصور واختر صورةً ضمن النطاق الصحيح",
          }),
        });
      }
    }

    const targetVariantId = storedVariantId;

    // صورة رئيسية واحدة بالضبط لكل (منتج، متغيّر)
    await tx
      .update(productImages)
      .set({ isPrimary: false })
      .where(
        and(
          eq(productImages.productId, input.productId),
          targetVariantId == null
            ? isNull(productImages.variantId)
            : eq(productImages.variantId, targetVariantId),
        ),
      );

    await tx
      .update(productImages)
      .set({ isPrimary: true })
      .where(eq(productImages.id, input.imageId));

    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: actor.branchId,
      action: "productStudio.setPrimary",
      entityType: "productImage",
      entityId: String(input.imageId),
      newValue: {
        productId: input.productId,
        imageId: input.imageId,
        variantId: targetVariantId,
        isPrimary: true,
      },
    });

    invalidateProductStudioCaches(Number((actor as { companyId?: number | null }).companyId ?? companyId) || 1, [input.productId]);

    return {
      success: true,
      imageId: input.imageId,
      isPrimary: true,
    };
  });
}
