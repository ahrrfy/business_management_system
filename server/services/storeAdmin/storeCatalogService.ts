/**
 * storeCatalogService — «الكتالوج والعرض» في لوحة hPanel: عرض منتجات المتجر بحالة المخزون/الصورة/
 * التمييز/الإظهار، وضبطها من مكانٍ واحد. المخزون يُسوّى عبر setStock + قيد ADJUST (نمط inventory.adjust
 * الذرّي — لا كتابة branchStock عارية). الصورة على مستوى المنتج (primary). كلّه بوّابة store.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { MySqlColumn } from "drizzle-orm/mysql-core";
import {
  branchStock,
  bundleComponents,
  categories,
  onlineOrderItems,
  onlineOrders,
  productImages,
  productPrices,
  productUnitBarcodes,
  productUnits,
  productVariants,
  products,
  reservationStock,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { inventoryProductImageUrl } from "../../imageRoute";
import { escLike } from "../../lib/sqlLike";
import { ARABIC_FOLD_PAIRS, normalizeSearchText, tokenizeSearchQuery } from "../../../shared/searchNormalize";
import { withTx, type Actor } from "../tx";
import { requestStockAdjustment } from "../inventory/adjustmentApproval";
import { rejectLegacyCatalogMediaWrite } from "../catalog/mediaWriteGuard";
import { invalidateProductStudioCaches } from "../productStudioCache";
import { storefrontPublishableCondition, type StorefrontReadinessReason } from "../storefrontEligibilityService";
import {
  loadStorefrontReadiness,
  type StorefrontReadinessVariant,
} from "./storefrontReadinessService";

export interface StoreCatalogRow {
  productId: number;
  isService: boolean;
  name: string;
  categoryName: string | null;
  isActive: boolean;
  isFeatured: boolean;
  showInStore: boolean;
  /** توافق قديم: لا يُملأ إلا إذا كان للمنتج متغيّر واحد بالضبط. */
  variantId: number | null;
  retailPrice: string | null;
  saleUnitName: string | null;
  /** توافق قديم: رصيد المتغيّر الوحيد؛ null للمنتج متعدد المتغيّرات كي لا يوحي بمجموع كاذب. */
  stockBase: number | null;
  publishable: boolean;
  inStock: boolean;
  readinessReasons: StorefrontReadinessReason[];
  variants: StorefrontReadinessVariant[];
  hasImage: boolean;
  imageUrl: string | null;
  displayImageId: number | null;
  displayImageSource: "PRODUCT_PRIMARY" | "PRODUCT_FALLBACK" | "VARIANT" | null;
}

export interface StoreCatalogListInput {
  branchId: number;
  q?: string;
  categoryId?: number | null; // 0/null = «بلا فئة»
  featuredOnly?: boolean;
  hiddenOnly?: boolean;
  missingImageOnly?: boolean;
  limit?: number;
  offset?: number;
}

function foldedCol(col: MySqlColumn): SQL {
  let expr = sql`lower(coalesce(${col}, ''))`;
  for (const [from, to] of ARABIC_FOLD_PAIRS) {
    expr = sql`replace(${expr}, ${from}, ${to})`;
  }
  return expr;
}

/**
 * يبني شرط بحث موحّد لكتالوج المتجر يدعم:
 * - اسم المنتج والنص المطبَّع (`products.name`, `products.searchNorm`)
 * - المتغيّر (`sku`, `variantName`, `color`, `size`) مع التطبيع العربي
 * - باركود وحدة المنتج الأساسي (`productUnits.barcode`, `productUnits.barcodeNormalized`)
 * - الباركودات الإضافية للوحدة (`productUnitBarcodes.barcode`, `productUnitBarcodes.barcodeNormalized`)
 * - البحث متعدّد الكلمات المطبَّع (`tokenizeSearchQuery`)
 */
function buildStoreCatalogSearchCondition(q: string | undefined): SQL | undefined {
  const raw = q?.trim();
  if (!raw) return undefined;
  const qNorm = normalizeSearchText(raw);
  // تدقيق ٣/٨: تهريب `%`/`_` (escLike + ESCAPE '!') — اتساقٌ مع مسارات البحث (القيمة مربوطة، لا حقن).
  const qPat = `%${escLike(raw)}%`;
  const qNormPat = qNorm ? `%${escLike(qNorm)}%` : qPat;

  const directMatch = sql`(
    ${products.name} LIKE ${qPat} ESCAPE '!'
    OR ${products.searchNorm} LIKE ${qNormPat} ESCAPE '!'
    OR ${foldedCol(products.name)} LIKE ${qNormPat} ESCAPE '!'
    OR EXISTS (
      SELECT 1 FROM ${productVariants}
      WHERE ${productVariants.productId} = ${products.id}
        AND (
          ${foldedCol(productVariants.sku)} LIKE ${qNormPat} ESCAPE '!'
          OR ${foldedCol(productVariants.variantName)} LIKE ${qNormPat} ESCAPE '!'
          OR ${foldedCol(productVariants.color)} LIKE ${qNormPat} ESCAPE '!'
          OR ${foldedCol(productVariants.size)} LIKE ${qNormPat} ESCAPE '!'
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${productVariants}
      INNER JOIN ${productUnits} ON ${productUnits.variantId} = ${productVariants.id}
      WHERE ${productVariants.productId} = ${products.id}
        AND (
          ${productUnits.barcode} = ${raw}
          OR ${productUnits.barcodeNormalized} = ${qNorm || raw}
          OR ${productUnits.barcode} LIKE ${qPat} ESCAPE '!'
          OR ${productUnits.barcodeNormalized} LIKE ${qNormPat} ESCAPE '!'
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${productVariants}
      INNER JOIN ${productUnits} ON ${productUnits.variantId} = ${productVariants.id}
      INNER JOIN ${productUnitBarcodes} ON ${productUnitBarcodes.productUnitId} = ${productUnits.id}
      WHERE ${productVariants.productId} = ${products.id}
        AND (
          ${productUnitBarcodes.barcode} = ${raw}
          OR ${productUnitBarcodes.barcodeNormalized} = ${qNorm || raw}
          OR ${productUnitBarcodes.barcode} LIKE ${qPat} ESCAPE '!'
          OR ${productUnitBarcodes.barcodeNormalized} LIKE ${qNormPat} ESCAPE '!'
        )
    )
  )`;

  const tokens = tokenizeSearchQuery(raw);
  if (tokens.length <= 1) {
    return directMatch;
  }

  const tokenClauses = tokens.map((token) => {
    const tPat = `%${escLike(token)}%`;
    return sql`(
      ${products.searchNorm} LIKE ${tPat} ESCAPE '!'
      OR ${foldedCol(products.name)} LIKE ${tPat} ESCAPE '!'
      OR EXISTS (
        SELECT 1 FROM ${productVariants}
        WHERE ${productVariants.productId} = ${products.id}
          AND (
            ${foldedCol(productVariants.sku)} LIKE ${tPat} ESCAPE '!'
            OR ${foldedCol(productVariants.variantName)} LIKE ${tPat} ESCAPE '!'
            OR ${foldedCol(productVariants.color)} LIKE ${tPat} ESCAPE '!'
            OR ${foldedCol(productVariants.size)} LIKE ${tPat} ESCAPE '!'
          )
      )
      OR EXISTS (
        SELECT 1 FROM ${productVariants}
        INNER JOIN ${productUnits} ON ${productUnits.variantId} = ${productVariants.id}
        WHERE ${productVariants.productId} = ${products.id}
          AND (
            ${foldedCol(productUnits.barcode)} LIKE ${tPat} ESCAPE '!'
            OR ${productUnits.barcodeNormalized} LIKE ${tPat} ESCAPE '!'
          )
      )
      OR EXISTS (
        SELECT 1 FROM ${productVariants}
        INNER JOIN ${productUnits} ON ${productUnits.variantId} = ${productVariants.id}
        INNER JOIN ${productUnitBarcodes} ON ${productUnitBarcodes.productUnitId} = ${productUnits.id}
        WHERE ${productVariants.productId} = ${products.id}
          AND (
            ${foldedCol(productUnitBarcodes.barcode)} LIKE ${tPat} ESCAPE '!'
            OR ${productUnitBarcodes.barcodeNormalized} LIKE ${tPat} ESCAPE '!'
          )
      )
    )`;
  });

  return sql`(${directMatch} OR (${sql.join(tokenClauses, sql` AND `)}))`;
}

/**
 * قائمة منتجات المتجر بحبيبة المنتج (تجميع على products.id) + حالة المخزون/الصورة/الأعلام.
 *
 * `total` = عدد المنتجات المطابقة للبحث/الفئة بلا أي شرط ظهور (تشمل المعطّل/المخفيّ — تصفّحها
 * المدير هنا لضبطها)؛ `sellableTotal` = العدد الحقيقي الظاهر فعلاً لزبون المتجر العلني الآن، بنفس
 * معايير `storefrontService.sellable` (نشط + ليس خدمة + غير مخفيّ + متغيّر/وحدة نشطان + سعر مفرد
 * موجود). الفرق بين الاثنين هو ما يوضّح لماذا «منتج بالكتالوج» ≠ «ظاهر في المتجر فعلياً».
 */
export async function listStoreCatalog(
  input: StoreCatalogListInput,
): Promise<{ rows: StoreCatalogRow[]; total: number; publishableTotal: number; sellableTotal: number }> {
  const db = getDb();
  if (!db) return { rows: [], total: 0, publishableTotal: 0, sellableTotal: 0 };
  const limit = Math.min(input.limit ?? 50, 200);
  const offset = Math.max(input.offset ?? 0, 0);

  const conds: SQL[] = [];
  if (input.categoryId === 0 || input.categoryId === null) conds.push(isNull(products.categoryId));
  else if (input.categoryId != null) conds.push(eq(products.categoryId, input.categoryId));
  const searchCond = buildStoreCatalogSearchCondition(input.q);
  if (searchCond) conds.push(searchCond);
  if (input.featuredOnly) conds.push(eq(products.isFeatured, true));
  if (input.hiddenOnly) conds.push(eq(products.showInStore, false));
  if (input.missingImageOnly) {
    conds.push(
      sql`NOT EXISTS (
        SELECT 1 FROM ${productImages}
        WHERE ${productImages.productId} = ${products.id}
          AND ${productImages.reviewStatus} = 'APPROVED'
      )`,
    );
  }
  const whereClause = conds.length ? and(...conds) : undefined;

  const base = db
    .select({
      productId: products.id,
      name: products.name,
      categoryName: categories.name,
      isActive: products.isActive,
      isFeatured: products.isFeatured,
      showInStore: products.showInStore,
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .where(whereClause)
    .orderBy(desc(products.isFeatured), asc(products.name))
    .limit(limit)
    .offset(offset);

  const raw = await base;
  const productIds = raw.map((r) => Number(r.productId));
  const [readiness, approvedImgRows] = await Promise.all([
    loadStorefrontReadiness({ branchId: input.branchId, productIds }),
    productIds.length > 0
      ? db
          .select({
            id: productImages.id,
            productId: productImages.productId,
            variantId: productImages.variantId,
            url: productImages.url,
            objectKey: productImages.objectKey,
            contentHash: productImages.contentHash,
            thumbDataUrl: productImages.thumbDataUrl,
            origin: productImages.origin,
            isPrimary: productImages.isPrimary,
            sortOrder: productImages.sortOrder,
          })
          .from(productImages)
          .where(and(inArray(productImages.productId, productIds), eq(productImages.reviewStatus, "APPROVED")))
          .orderBy(
            desc(productImages.isPrimary),
            sql`CASE WHEN ${productImages.variantId} IS NULL THEN 0 ELSE 1 END`,
            asc(productImages.sortOrder),
            asc(productImages.id),
          )
      : Promise.resolve([]),
  ]);
  const primaryImageByProduct = new Map<number, (typeof approvedImgRows)[number]>();
  for (const img of approvedImgRows) {
    const pid = Number(img.productId);
    if (!primaryImageByProduct.has(pid)) {
      primaryImageByProduct.set(pid, img);
    }
  }
  const rows: StoreCatalogRow[] = raw.map((r) => {
    const productId = Number(r.productId);
    const state = readiness.get(productId);
    const onlyVariant = state?.variants.length === 1 ? state.variants[0] : null;
    const showInStore = r.showInStore == null ? true : !!r.showInStore;
    const img = primaryImageByProduct.get(productId) ?? null;
    const invUrl = img
      ? inventoryProductImageUrl(Number(img.id), {
          url: img.url,
          objectKey: img.objectKey,
          contentHash: img.contentHash,
        })
      : null;
    const usableThumb =
      img && !(img.origin === "ORIGINAL" && img.objectKey != null) ? img.thumbDataUrl : null;
    const imageUrl = img
      ? showInStore
        ? (invUrl ?? usableThumb ?? img.thumbDataUrl ?? img.url)
        : (invUrl ?? usableThumb ?? img.thumbDataUrl ?? (!/^data:/i.test(img.url) && !/^\/api\/img\/product\//i.test(img.url) ? img.url : null))
      : null;
    return {
      productId,
      isService: state?.isService ?? false,
      name: r.name,
      categoryName: r.categoryName ?? null,
      isActive: r.isActive === true,
      isFeatured: !!r.isFeatured,
      showInStore,
      variantId: onlyVariant?.variantId ?? null,
      retailPrice: state?.preferredUnit?.retailPrice ?? null,
      saleUnitName: state?.preferredUnit?.unitName ?? null,
      stockBase: onlyVariant?.stockBase ?? null,
      publishable: state?.publishable ?? false,
      inStock: state?.inStock ?? false,
      readinessReasons: state?.readinessReasons ?? ["NO_ACTIVE_VARIANT"],
      variants: state?.variants ?? [],
      hasImage: img != null,
      imageUrl,
      displayImageId: img ? Number(img.id) : null,
      displayImageSource: img
        ? img.variantId != null
          ? "VARIANT"
          : img.isPrimary
            ? "PRODUCT_PRIMARY"
            : "PRODUCT_FALLBACK"
        : null,
    };
  });

  // مسار سريع: الصفحة الأولى ببيانات أقل من الحد الأقصى = العدد محدد سلفاً ولا حاجة لمسح الجدول ثانيةً
  let total = 0;
  if (offset === 0 && raw.length < limit) {
    total = raw.length;
  } else {
    const [cnt] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(products)
      .where(whereClause);
    total = Number(cnt?.n ?? 0);
  }

  // العدد الحقيقي «الظاهر فعلياً» — نفس شرط sellable في storefrontService، بنفس فلترة الفئة/البحث
  // (لا فلاتر العرض featuredOnly/hiddenOnly/missingImageOnly — تلك أدوات تصفّح للمدير لا معيار بيع).
  const eligibilityConds: SQL[] = [storefrontPublishableCondition()];
  if (input.categoryId === 0 || input.categoryId === null) eligibilityConds.push(isNull(products.categoryId));
  else if (input.categoryId != null) eligibilityConds.push(eq(products.categoryId, input.categoryId));
  if (searchCond) eligibilityConds.push(searchCond);

  const activeOnlineOrderCond = sql`
    ${onlineOrders.branchId} = ${input.branchId}
    AND ${onlineOrders.invoiceId} IS NULL
    AND (
      ${onlineOrders.status} IN ('CONFIRMED', 'PROCESSING')
      OR (
        ${onlineOrders.status} = 'PENDING'
        AND COALESCE(${onlineOrders.reservationExpiresAt}, DATE_ADD(${onlineOrders.orderDate}, INTERVAL 24 HOUR)) > CURRENT_TIMESTAMP(3)
      )
    )
  `;
  const availableBaseExpr = sql`GREATEST(
    0,
    COALESCE(${branchStock.quantity}, 0)
    - GREATEST(0, COALESCE(${reservationStock.reservedBase}, 0))
    - COALESCE((
        SELECT SUM(GREATEST(0, ${onlineOrderItems.baseQuantity}))
        FROM ${onlineOrderItems}
        INNER JOIN ${onlineOrders} ON ${onlineOrderItems.onlineOrderId} = ${onlineOrders.id}
        WHERE ${activeOnlineOrderCond}
          AND ${onlineOrderItems.variantId} = ${productVariants.id}
      ), 0)
    - COALESCE((
        SELECT SUM(GREATEST(0, ${onlineOrderItems.baseQuantity}) * GREATEST(0, ${bundleComponents.componentBaseQuantity}))
        FROM ${onlineOrderItems}
        INNER JOIN ${onlineOrders} ON ${onlineOrderItems.onlineOrderId} = ${onlineOrders.id}
        INNER JOIN ${productVariants} bpv ON bpv.id = ${onlineOrderItems.variantId}
        INNER JOIN ${products} bp ON bp.id = bpv.productId AND bp.isBundle = TRUE
        INNER JOIN ${bundleComponents} ON ${bundleComponents.bundleVariantId} = ${onlineOrderItems.variantId}
        WHERE ${activeOnlineOrderCond}
          AND ${bundleComponents.componentVariantId} = ${productVariants.id}
      ), 0)
  )`;

  const [nonBundleSummaryRows, publishableBundles] = await Promise.all([
    db
      .select({
        publishableTotal: sql<number>`COUNT(DISTINCT ${products.id})`,
        sellableTotal: sql<number>`COUNT(DISTINCT CASE WHEN ${products.isService} = TRUE OR (${branchStock.quantity} IS NOT NULL AND ${branchStock.quantity} >= 0 AND ${availableBaseExpr} >= ${productUnits.conversionFactor}) THEN ${products.id} ELSE NULL END)`,
      })
      .from(products)
      .leftJoin(categories, eq(categories.id, products.categoryId))
      .innerJoin(productVariants, eq(productVariants.productId, products.id))
      .innerJoin(productUnits, eq(productUnits.variantId, productVariants.id))
      .innerJoin(
        productPrices,
        and(eq(productPrices.productUnitId, productUnits.id), eq(productPrices.priceTier, "RETAIL")),
      )
      .leftJoin(
        branchStock,
        and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, input.branchId)),
      )
      .leftJoin(
        reservationStock,
        and(eq(reservationStock.variantId, productVariants.id), eq(reservationStock.branchId, input.branchId)),
      )
      .where(and(eq(products.isBundle, false), ...eligibilityConds)),
    db
      .selectDistinct({ productId: products.id })
      .from(products)
      .leftJoin(categories, eq(categories.id, products.categoryId))
      .innerJoin(productVariants, eq(productVariants.productId, products.id))
      .innerJoin(productUnits, eq(productUnits.variantId, productVariants.id))
      .innerJoin(
        productPrices,
        and(eq(productPrices.productUnitId, productUnits.id), eq(productPrices.priceTier, "RETAIL")),
      )
      .where(and(eq(products.isBundle, true), ...eligibilityConds)),
  ]);

  let bundlePublishable = 0;
  let bundleSellable = 0;
  if (publishableBundles.length > 0) {
    const bundleReadiness = await loadStorefrontReadiness({
      branchId: input.branchId,
      productIds: publishableBundles.map((row) => Number(row.productId)),
    });
    for (const state of Array.from(bundleReadiness.values())) {
      if (state.publishable) bundlePublishable += 1;
      if (state.inStock) bundleSellable += 1;
    }
  }

  const summary = nonBundleSummaryRows[0];
  return {
    rows,
    total,
    publishableTotal: Number(summary?.publishableTotal ?? 0) + bundlePublishable,
    sellableTotal: Number(summary?.sellableTotal ?? 0) + bundleSellable,
  };
}

/** تمييز منتج (يتصدّر العرض في المتجر). */
export async function setProductFeatured(input: { productId: number; isFeatured: boolean }) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const cur = (await db.select({ id: products.id }).from(products).where(eq(products.id, input.productId)).limit(1))[0];
  if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "المنتج غير موجود" });
  await db.update(products).set({ isFeatured: input.isFeatured }).where(eq(products.id, input.productId));
  return { productId: input.productId, isFeatured: input.isFeatured };
}

/** إظهار/إخفاء منتج من واجهة المتجر (لا يمسّ تفعيله في الـERP/الكاشير). النشر الصريح يتحقّق من الصلاحية والجاهزية تحت القفل. */
export async function setProductStoreVisible(
  input: { productId: number; showInStore: boolean },
  actor?: { role?: string; isOwner?: boolean | null; permissionsOverride?: unknown },
) {
  const { assertStorefrontPublishReadyTx } = await import("../catalog/productUpdateGuards");
  return withTx(async (tx) => {
    const [cur] = await tx
      .select({
        id: products.id,
        isActive: products.isActive,
        isService: products.isService,
        stockUsage: products.stockUsage,
        categoryId: products.categoryId,
      })
      .from(products)
      .where(eq(products.id, input.productId))
      .for("update")
      .limit(1);
    if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "المنتج غير موجود" });
    if (input.showInStore) {
      const vars = await tx
        .select({ id: productVariants.id, isActive: productVariants.isActive })
        .from(productVariants)
        .where(eq(productVariants.productId, input.productId));
      const varIds = vars.map((v) => Number(v.id));
      const unitRows = varIds.length
        ? await tx
            .select({
              id: productUnits.id,
              variantId: productUnits.variantId,
              isActive: productUnits.isActive,
              isStoreSaleUnit: productUnits.isStoreSaleUnit,
              conversionFactor: productUnits.conversionFactor,
              retailPrice: productPrices.price,
            })
            .from(productUnits)
            .leftJoin(
              productPrices,
              and(eq(productPrices.productUnitId, productUnits.id), eq(productPrices.priceTier, "RETAIL")),
            )
            .where(inArray(productUnits.variantId, varIds))
        : [];
      const unitsByVar = new Map<number, typeof unitRows>();
      for (const u of unitRows) {
        const vid = Number(u.variantId);
        const list = unitsByVar.get(vid) ?? [];
        list.push(u);
        unitsByVar.set(vid, list);
      }
      await assertStorefrontPublishReadyTx(tx, {
        actor: actor as any,
        requirePermission: actor != null,
        isActive: cur.isActive === true,
        isService: !!cur.isService,
        stockUsage: cur.stockUsage ?? null,
        categoryId: cur.categoryId ?? null,
        variants: vars.map((v) => ({
          isActive: v.isActive === true,
          units: (unitsByVar.get(Number(v.id)) ?? []).map((u) => ({
            isActive: u.isActive === true,
            isStoreSaleUnit: !!u.isStoreSaleUnit,
            conversionFactor: u.conversionFactor,
            retailPrice: u.retailPrice ?? null,
          })),
        })),
      });
    }
    await tx.update(products).set({ showInStore: input.showInStore }).where(eq(products.id, input.productId));
    return { productId: input.productId, showInStore: input.showInStore };
  });
}

/** إزالة الصورة الرئيسية القديمة فقط؛ نشر/استبدال الصور الجديدة حصراً عبر Product Studio/R2. */
export async function setProductPrimaryImage(input: { productId: number; url: string | null; imageId?: number | null }) {
  if (input.url) rejectLegacyCatalogMediaWrite();
  return withTx(async (tx) => {
    const [cur] = await tx
      .select({ id: products.id })
      .from(products)
      .where(eq(products.id, input.productId))
      .limit(1)
      .for("update");
    if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "المنتج غير موجود" });

    const [displayedTarget] = input.imageId != null
      ? await tx
          .select({ id: productImages.id, variantId: productImages.variantId, isPrimary: productImages.isPrimary })
          .from(productImages)
          .where(and(eq(productImages.productId, input.productId), eq(productImages.id, input.imageId)))
          .limit(1)
          .for("update")
      : await tx
          .select({ id: productImages.id, variantId: productImages.variantId, isPrimary: productImages.isPrimary })
          .from(productImages)
          .where(and(eq(productImages.productId, input.productId), eq(productImages.reviewStatus, "APPROVED")))
          .orderBy(
            desc(productImages.isPrimary),
            sql`CASE WHEN ${productImages.variantId} IS NULL THEN 0 ELSE 1 END`,
            asc(productImages.sortOrder),
            asc(productImages.id),
          )
          .limit(1)
          .for("update");

    if (displayedTarget) {
      await tx.delete(productImages).where(eq(productImages.id, displayedTarget.id));
      if (displayedTarget.isPrimary) {
        const [nextSameScope] = await tx
          .select({ id: productImages.id })
          .from(productImages)
          .where(
            and(
              eq(productImages.productId, input.productId),
              displayedTarget.variantId == null
                ? isNull(productImages.variantId)
                : eq(productImages.variantId, displayedTarget.variantId),
              eq(productImages.reviewStatus, "APPROVED"),
            ),
          )
          .orderBy(asc(productImages.sortOrder), asc(productImages.id))
          .limit(1);
        if (nextSameScope) {
          await tx.update(productImages).set({ isPrimary: true }).where(eq(productImages.id, nextSameScope.id));
        }
      }
    } else {
      await tx
        .delete(productImages)
        .where(and(eq(productImages.productId, input.productId), isNull(productImages.variantId), eq(productImages.isPrimary, true)));
    }

    invalidateProductStudioCaches(1, [input.productId]);

    const [remainingAny] = await tx
      .select({ id: productImages.id })
      .from(productImages)
      .where(and(eq(productImages.productId, input.productId), eq(productImages.reviewStatus, "APPROVED")))
      .limit(1);
    return {
      productId: input.productId,
      removedImageId: displayedTarget ? Number(displayedTarget.id) : null,
      hasImage: remainingAny != null,
    };
  });
}

/** لوحة المتجر: **طلب** ضبط مخزون — يمرّ بالاعتماد الثنائيّ نفسه (فصل مهام #٦): يُنشئ طلباً معلَّقاً
 *  (بلا تغيير مخزون) يعتمده مديرٌ آخر عبر approveStockAdjustment. كان يطبّق setStock فوراً بفاعلٍ واحد
 *  (بابُ تجاوزٍ للضبط — مراجعة عدائية). */
export async function setStoreProductStock(
  input: { variantId: number; branchId: number; targetQuantity: number; notes?: string },
  actor: Actor,
) {
  return requestStockAdjustment(
    {
      variantId: input.variantId,
      branchId: input.branchId,
      targetQuantity: input.targetQuantity,
      notes: input.notes ? `لوحة المتجر — ${input.notes}` : "لوحة المتجر",
      rejectDuplicatePending: true,
    },
    actor,
  );
}
