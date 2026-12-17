import { hasStudioManagementOperationsTx, isStudioManager } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { categories, productImageObjectStaging, productImageJobs, productImages, productStudioCampaignCategories, productStudioCampaignProducts, productStudioCampaigns, productUnitBarcodes, productUnits, productVariants, products } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { ARABIC_FOLD_PAIRS, normalizeSearchText, tokenizeSearchQuery } from "@shared/searchNormalize";
import { normalizeBarcodeScannerInput, unwrapBarcodeScanEnvelope } from "@shared/barcodeScanner";
import { foldDigitsSql } from "../../lib/similarMatch";
import { escLike } from "../../lib/sqlLike";
import { normalizedMatchAny, resolveBarcodeOwnerResult } from "../catalog/barcodeAliases";
import { barcodesEquivalent, canonicalizeBarcodeInput } from "../../../shared/barcodeNormalize";
import { logAuditTx } from "../auditService";
import { requireDb, withTx } from "../tx";
import { assertValidImageDataUrl, canonicalImageMime, parseImageDimensions } from "../../lib/imageValidation";
import * as imageStoreModule from "../../lib/imageStore";
import { assertImageStoreOperationalConfiguration, contentHash, MAX_PUBLISHED_PRODUCT_IMAGE_BYTES, shortHash, studioObjectPrefix } from "../../lib/imageStore";
import { canCrossBranches } from "../../lib/branchAuthority";
import type { ProductStudioActor } from "./types";

export function isManager(actor: ProductStudioActor): boolean {
  return isStudioManager(actor);
}

export function isRawOriginalKey(key: string | null | undefined): boolean {
  if (typeof key !== "string" || key.length === 0) return false;
  if (
    "isLegacyRawStudioOriginalKey" in imageStoreModule &&
    typeof imageStoreModule.isLegacyRawStudioOriginalKey === "function"
  ) {
    return imageStoreModule.isLegacyRawStudioOriginalKey(key);
  }
  if (key.includes("..") || key.includes("\\")) return false;
  return (
    key.startsWith(`${studioObjectPrefix("original")}/`) ||
    /^company-[1-9][0-9]*\/studio\/original\//.test(key)
  );
}

export function productContentHash(value: { name: string; description: string | null }): string {
  return createHash("sha256")
    .update(JSON.stringify([value.name, value.description ?? null]))
    .digest("hex");
}

export async function publishedImageUrl(imageId: number, hash: string): Promise<string> {
  return `/api/img/product/${imageId}?v=${shortHash(hash)}`;
}

export function auditValues(actor: ProductStudioActor, action: string, taskId: number, value: unknown) {
  return {
    userId: actor.userId,
    branchId: actor.branchId,
    action,
    entityType: "productImageJob",
    entityId: String(taskId),
    newValue: value,
  } as const;
}

export type StudioTx = Parameters<Parameters<typeof withTx>[0]>[0];

/**
 * كل معاملات هذه الوحدة **غير ماليّة**: لا قيدَ دفترٍ ولا إيصالَ ولا فاتورة تُكتب هنا
 * (تحقّقٌ نصّيّ: صفر إشارة إلى postEntry/receipts/invoices في الملف كلّه).
 *
 * ومع ذلك كانت تأخذ البوّابة الافتراضية `FINANCIAL_WRITER` — قفلٌ مشارك على صفّ تسلسل
 * إقفال الشهر — فتزاحم الكتابات الماليّة الحقيقية بلا داعٍ، والأسوأ: عمليةٌ طويلة على
 * الصور (توليد طابور حملة، كنس المخزن) كانت تحجب **إقفال الشهر** طوال تنفيذها، لأنّ
 * الإقفال يطلب الصورة الحصرية من البوّابة نفسها.
 */
export function withStudioTx<T>(fn: (tx: StudioTx) => Promise<T>): Promise<T> {
  return withTx(fn, { gate: "NONE" });
}

export async function writeStudioAuditTx(
  tx: StudioTx,
  entry: {
    userId?: number | null;
    branchId?: number | null;
    action: string;
    entityType: string;
    entityId?: string | number | null;
    oldValue?: unknown;
    newValue?: unknown;
  },
): Promise<void> {
  await logAuditTx(
    tx,
    { userId: entry.userId ?? null, branchId: entry.branchId ?? null },
    {
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      oldValue: entry.oldValue,
      newValue: entry.newValue,
    },
  );
}

export function decodeStudioImage(dataUrl: string): {
  bytes: Buffer;
  mime: string;
  width: number | null;
  height: number | null;
  hash: string;
} {
  assertValidImageDataUrl(dataUrl, MAX_PUBLISHED_PRODUCT_IMAGE_BYTES, true);
  const comma = dataUrl.indexOf(",");
  // موحَّدٌ عند المدخل: image/jpg ⇐ image/jpeg، فلا يصل المخزنَ اسمٌ لا يعرفه.
  const mime = canonicalImageMime(dataUrl.slice(5, dataUrl.indexOf(";")));
  const bytes = Buffer.from(dataUrl.slice(comma + 1), "base64");
  const dims = parseImageDimensions(bytes, mime);
  const structurallyComplete = mime === "image/png" ? bytes.length >= 20 && bytes.readUInt32BE(bytes.length - 12) === 0 && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND" : mime === "image/jpeg" ? bytes.length >= 4 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9 : mime === "image/webp" ? bytes.length >= 12 && bytes.readUInt32LE(4) + 8 === bytes.length : false;
  if (!dims || dims.width < 1 || dims.height < 1 || !structurallyComplete) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر قبول الصورة",
        why: "الملفّ المرسَل مبتورٌ أو ليس صورةً سليمة — تعذّرت قراءة أبعاده من بايتاته (المقبول PNG أو JPEG أو WebP كاملاً)",
        doThis: "أعِد التقاط الصورة أو صدّرها من جديد بصيغة JPEG، ثمّ أعد الإرسال",
      }),
    });
  }
  return {
    bytes,
    mime,
    width: dims.width,
    height: dims.height,
    hash: contentHash(bytes),
  };
}

export function assertStoragePolicy(): void {
  try {
    assertImageStoreOperationalConfiguration();
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تنفيذ عملية الاستوديو",
        why: "مخزن الصور الخاص غير مُهيَّأ على الخادم، ولا تُحفَظ صورةٌ بلا مخزنٍ يستقبلها",
        doThis: "أبلغ الإدارة بأنّ إعدادات مخزن صور الاستوديو ناقصة على الخادم؛ التصوير متوقّف حتى تُضبط",
      }),
    });
  }
}

export type StudioProductSearchInput = {
  search?: string;
  cursor?: string | null;
  includeInactive?: boolean;
};

type StudioProductCursor = {
  q: string;
  rank: number;
  name: string;
  id: number;
  includeInactive: boolean;
};

const STUDIO_PRODUCT_PAGE_SIZE = 20;

function encodeStudioProductCursor(cursor: StudioProductCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeStudioProductCursor(value: string, query: string, includeInactive: boolean): StudioProductCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<StudioProductCursor>;
    const { q, rank, name, id, includeInactive: cursorIncludeInactive } = parsed;
    if (typeof q !== "string" || q !== query || typeof rank !== "number" || !Number.isInteger(rank) || typeof name !== "string" || typeof id !== "number" || !Number.isSafeInteger(id) || typeof cursorIncludeInactive !== "boolean" || cursorIncludeInactive !== includeInactive) throw new Error("invalid cursor");
    if (id < 1) throw new Error("invalid cursor");
    return { q, rank, name, id, includeInactive: cursorIncludeInactive };
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر عرض الصفحة التالية من نتائج المنتجات",
        why: "مؤشّر الصفحة لم يعد مطابقاً لبحثك الحالي — تغيّر نصّ البحث أو مرشّح «إظهار المعطَّل» بعد إنشائه",
        doThis: "أعد البحث من أوّله ثمّ تنقّل بين الصفحات من جديد",
      }),
    });
  }
}

type StudioProductMatchKind = "BARCODE_PRIMARY" | "BARCODE_ALIAS" | "SKU" | "PRODUCT_ID" | "NAME_PREFIX" | "NAME_CONTAINS";

const STUDIO_COLOR_GROUPS: readonly (readonly string[])[] = [
  ["blue", "blu", "ازرق"],
  ["red", "احمر"],
  ["black", "blk", "اسود"],
  ["white", "wht", "ابيض"],
  ["green", "grn", "اخضر"],
  ["yellow", "yel", "اصفر"],
  ["pink", "pnk", "وردي", "زهري"],
  ["purple", "pur", "بنفسجي"],
  ["orange", "org", "برتقالي"],
  ["brown", "بني"],
  ["gray", "grey", "رمادي", "رصاصي"],
];

const STUDIO_COLOR_SYNONYM_MAP = new Map<string, string[]>(
  STUDIO_COLOR_GROUPS.flatMap((group) =>
    group.map((term) => [term, Array.from(group)] as [string, string[]]),
  ),
);

function expandStudioSearchTokens(token: string): string[] {
  const norm = normalizeSearchText(token);
  if (!norm) return [];
  return STUDIO_COLOR_SYNONYM_MAP.get(norm) ?? [norm];
}

function variantDisplayLabel(row: {
  variantName?: string | null;
  color?: string | null;
  size?: string | null;
}): string | null {
  const explicit = row.variantName?.trim();
  if (explicit) return explicit;
  const attrs = [row.color?.trim(), row.size?.trim()].filter(Boolean);
  return attrs.length > 0 ? attrs.join(" / ") : null;
}

function normalizedStudioTextSql(expr: ReturnType<typeof sql>) {
  let normalized = sql`lower(coalesce(${expr}, ''))`;
  normalized = sql`regexp_replace(${normalized}, '[ً-ٰٟ]', '')`;
  for (const [from, to] of ARABIC_FOLD_PAIRS) normalized = sql`replace(${normalized}, ${from}, ${to})`;
  return foldDigitsSql(normalized);
}

function normalizedStudioVariantNameSql() {
  return normalizedStudioTextSql(sql`${productVariants.variantName}`);
}

export async function queryStudioProductsInternal(
  actor: ProductStudioActor,
  input: StudioProductSearchInput = {},
  options: { expandVariants?: boolean } = {},
) {
  const db = requireDb();
  const q = normalizeSearchText(input.search ?? "").slice(0, 80);
  const tokens = tokenizeSearchQuery(input.search ?? "");
  const barcodeQuery = canonicalizeBarcodeInput(normalizeBarcodeScannerInput(unwrapBarcodeScanEnvelope(input.search ?? "")) || (input.search ?? ""));
  const showInactive = input.includeInactive === true && isManager(actor);
  const cursor = input.cursor ? decodeStudioProductCursor(input.cursor, q, showInactive) : null;
  const numericId = /^\d+$/.test(q) ? Number(q) : 0;
  const prefix = `${escLike(q)}%`;
  const productName = foldDigitsSql(sql`coalesce(${products.searchNorm}, lower(${products.name}))`);
  const variantName = normalizedStudioVariantNameSql();
  const brandNorm = normalizedStudioTextSql(sql`${products.brand}`);
  const modelNorm = normalizedStudioTextSql(sql`${products.modelName}`);
  const skuNorm = normalizedStudioTextSql(sql`${productVariants.sku}`);
  const colorSizeNorm = normalizedStudioTextSql(sql`concat_ws(' ', ${productVariants.color}, ${productVariants.size})`);
  // (٤/٩) المقارنة على العمود **المُطبَّع** (تقليم + حالة موحّدة + طيّ الأرقام) لا الخامّ: `q` مرّ بـ
  // `normalizeSearchText` (يقلّم ويصغّر ويطوي الأرقام)، فمساواةٌ خامّة تُخطئ أيّ صفٍّ حُفظ قبل تطبيع
  // الحفظ بمسافةٍ طرفية أو رقمٍ عربيّ-هنديّ ⇒ لا يدخل الصفحةَ أصلاً ولا يصل إلى `contextFor`
  // (المُطبَّع منذ #912)، فيصل الماسحَ «الرمز لا يطابق» على منتجٍ موجود. هذا الاستعلام مسحٌ متعدّد
  // الشروط أصلاً (LIKE على الأسماء المُطبَّعة) لا مسارَ نقطيّ على فهرس الباركود، فالتغليف لا يغيّر كلفته.
  // وهو مرآةُ `contextFor` أدناه بالضبط: ما يُطابقه SQL يُصنّفه JS باركوداً، لا أقلّ.
  const exactBarcode = barcodeQuery
    ? or(normalizedMatchAny(productUnits.barcode, [barcodeQuery]), normalizedMatchAny(productUnitBarcodes.barcode, [barcodeQuery]))
    : undefined;
  const exactSku = q ? sql`lower(${productVariants.sku}) = ${q}` : undefined;
  const exactProductId = numericId > 0 ? eq(products.id, numericId) : undefined;
  const namePrefix = q ? or(like(productName, prefix), like(variantName, prefix), like(brandNorm, prefix), like(modelNorm, prefix)) : undefined;
  const searchableTokenCols = [
    productName,
    variantName,
    brandNorm,
    modelNorm,
    skuNorm,
    colorSizeNorm,
    sql`lower(coalesce(${productUnits.barcode}, ''))`,
    sql`lower(coalesce(${productUnitBarcodes.barcode}, ''))`,
  ];
  const tokenizedContains = tokens.length > 0
    ? and(...tokens.map((tok) => {
        const expanded = expandStudioSearchTokens(tok);
        return or(
          ...expanded.flatMap((term) => {
            const tokPattern = `%${escLike(term)}%`;
            return searchableTokenCols.map((col) => like(col, tokPattern));
          }),
        );
      }))
    : undefined;
  const matches = q ? or(exactBarcode, exactSku, exactProductId, tokenizedContains) : undefined;
  const rank = sql<number>`min(case
    when ${exactBarcode ?? sql`false`} then 1
    when ${exactSku ?? sql`false`} or ${exactProductId ?? sql`false`} then 2
    when ${namePrefix ?? sql`false`} then 3
    else 4
  end)`;
  // المنتجات الخدميّة تُستبعَد من الاستوديو كلّياً — لا صور مادّية لها.
  const baseWhere = and(showInactive ? undefined : eq(products.isActive, true), eq(products.isService, false), matches);
  const afterCursor = cursor ? sql`(${rank} > ${cursor.rank} or (${rank} = ${cursor.rank} and (${products.name} > ${cursor.name} or (${products.name} = ${cursor.name} and ${products.id} > ${cursor.id}))))` : undefined;
  const productsPage = await db
    .select({
      id: products.id,
      name: products.name,
      isActive: products.isActive,
      // البكج يعبر مسار الاستوديو كمنتج عاديّ، فكانت الشاشة تعرضه بلا تمييز — لا شارةٌ ولا فلتر.
      // تمريرُ `isBundle` هنا يفتح شارةً في المنتقي وحماية «قد لا تُطابق مكوّناته» في المراجعة.
      isBundle: products.isBundle,
      rank,
    })
    .from(products)
    .leftJoin(productVariants, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(productUnits.variantId, productVariants.id))
    .leftJoin(productUnitBarcodes, eq(productUnitBarcodes.productUnitId, productUnits.id))
    .where(baseWhere)
    .groupBy(products.id, products.name, products.isActive, products.isBundle)
    .having(afterCursor)
    .orderBy(asc(rank), asc(products.name), asc(products.id))
    .limit(STUDIO_PRODUCT_PAGE_SIZE + 1);
  const hasMore = productsPage.length > STUDIO_PRODUCT_PAGE_SIZE;
  const page = hasMore ? productsPage.slice(0, STUDIO_PRODUCT_PAGE_SIZE) : productsPage;
  if (!page.length) return { rows: [], nextCursor: null };

  const pageIds = page.map((row) => Number(row.id));
  const contexts = await db
    .select({
      productId: products.id,
      productName: products.name,
      brand: products.brand,
      modelName: products.modelName,
      isActive: products.isActive,
      variantId: productVariants.id,
      variantName: productVariants.variantName,
      variantActive: productVariants.isActive,
      color: productVariants.color,
      size: productVariants.size,
      sku: productVariants.sku,
      unitId: productUnits.id,
      unitName: productUnits.unitName,
      unitActive: productUnits.isActive,
      isBaseUnit: productUnits.isBaseUnit,
      primaryBarcode: productUnits.barcode,
      aliasBarcode: productUnitBarcodes.barcode,
    })
    .from(products)
    .leftJoin(productVariants, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(productUnits.variantId, productVariants.id))
    .leftJoin(productUnitBarcodes, eq(productUnitBarcodes.productUnitId, productUnits.id))
    .where(inArray(products.id, pageIds));

  const contextFor = (row: (typeof contexts)[number]) => {
    const productNorm = normalizeSearchText(row.productName);
    const variantNorm = normalizeSearchText(row.variantName ?? "");
    const brandTextNorm = normalizeSearchText(row.brand ?? "");
    const modelTextNorm = normalizeSearchText(row.modelName ?? "");
    const skuTextNorm = normalizeSearchText(row.sku ?? "");
    const colorSizeTextNorm = normalizeSearchText(`${row.color ?? ""} ${row.size ?? ""}`);
    const primaryLower = (row.primaryBarcode ?? "").toLowerCase();
    const aliasLower = (row.aliasBarcode ?? "").toLowerCase();
    const matchesAllTokens =
      tokens.length === 0 ||
      tokens.every((tok) =>
        expandStudioSearchTokens(tok).some(
          (term) =>
            productNorm.includes(term) ||
            variantNorm.includes(term) ||
            brandTextNorm.includes(term) ||
            modelTextNorm.includes(term) ||
            skuTextNorm.includes(term) ||
            colorSizeTextNorm.includes(term) ||
            primaryLower.includes(term) ||
            aliasLower.includes(term),
        ),
      );
    // الباركود يُطبَّع على طرفَي المقارنة معاً (كالـSKU في السطر التالي): `q` مرّ أصلاً
    // بـ`normalizeSearchText` (الذي **يُصغّر الأحرف**)، بينما القيمة المخزّنة تصل بحالتها
    // الأصليّة. المقارنة الحرفيّة `row.primaryBarcode === q` كانت تُسقط أيّ باركود أبجديّ-رقميّ
    // بأحرفٍ كبيرة (Code39 والداخليّ `ALR…`) لأنّ «ABC» ≠ «abc» في JS — بينما ترتيبُ حروف
    // MySQL (`utf8mb4_0900_ai_ci`) لا يُميّز الحالة فيجد صفّه في SQL. النتيجة: صفٌّ يُطابقه
    // الاستعلامُ لكنّ التصنيف يسقط إلى NAME_CONTAINS، فيعيد `resolveStudioBarcode` (بلا
    // BARCODE_PRIMARY/ALIAS) خطأ «الباركود غير معروف» على منتجٍ موجود فعلاً.
    if (barcodeQuery && row.primaryBarcode != null && barcodesEquivalent(row.primaryBarcode, barcodeQuery))
      return { rank: 1, kind: "BARCODE_PRIMARY" as const, barcode: row.primaryBarcode };
    if (barcodeQuery && row.aliasBarcode != null && barcodesEquivalent(row.aliasBarcode, barcodeQuery))
      return { rank: 1, kind: "BARCODE_ALIAS" as const, barcode: row.aliasBarcode };
    if (q && skuTextNorm === q) return { rank: 2, kind: "SKU" as const, barcode: null };
    if (q && numericId > 0 && Number(row.productId) === numericId) return { rank: 2, kind: "PRODUCT_ID" as const, barcode: null };
    if (
      q &&
      matchesAllTokens &&
      (productNorm.startsWith(q) || variantNorm.startsWith(q) || brandTextNorm.startsWith(q) || modelTextNorm.startsWith(q))
    ) {
      return { rank: 3, kind: "NAME_PREFIX" as const, barcode: null };
    }
    if (matchesAllTokens) return { rank: 4, kind: "NAME_CONTAINS" as const, barcode: null };
    return { rank: 5, kind: "NAME_CONTAINS" as const, barcode: null };
  };
  const rows = page.flatMap((product) => {
    const candidates = contexts
      .filter((context) => Number(context.productId) === Number(product.id))
      .map((context) => ({ context, match: contextFor(context) }))
      .sort(
        (a, b) =>
          a.match.rank - b.match.rank ||
          Number(Boolean(b.context.variantActive)) - Number(Boolean(a.context.variantActive)) ||
          Number(Boolean(b.context.unitActive)) - Number(Boolean(a.context.unitActive)) ||
          Number(Boolean(b.context.isBaseUnit)) - Number(Boolean(a.context.isBaseUnit)) ||
          Number(a.context.variantId ?? 0) - Number(b.context.variantId ?? 0) ||
          Number(a.context.unitId ?? 0) - Number(b.context.unitId ?? 0),
      );

    const formatRow = (selected: (typeof candidates)[number] | undefined) => {
      const eligiblePrimaryBarcode =
        selected?.context.variantActive && selected?.context.unitActive
          ? (selected.context.primaryBarcode ?? null)
          : null;
      return {
        productId: Number(product.id),
        productName: product.name,
        isActive: Boolean(product.isActive),
        isBundle: Boolean(product.isBundle),
        variantId: selected?.context.variantId == null ? null : Number(selected.context.variantId),
        variantName: selected ? variantDisplayLabel(selected.context) : null,
        sku: selected?.context.sku ?? null,
        unitId: selected?.context.unitId == null ? null : Number(selected.context.unitId),
        unitName: selected?.context.unitName ?? null,
        primaryBarcode: eligiblePrimaryBarcode,
        matchKind: selected?.match.kind ?? ("NAME_CONTAINS" as StudioProductMatchKind),
        matchedBarcode: selected?.match.barcode ?? null,
      };
    };

    if (!options.expandVariants) {
      return [formatRow(candidates[0])];
    }

    const byVariant = new Map<number, (typeof candidates)[number]>();
    for (const candidate of candidates) {
      if (!showInactive && candidate.context.variantId != null && !candidate.context.variantActive) {
        continue;
      }
      const key = candidate.context.variantId == null ? 0 : Number(candidate.context.variantId);
      if (!byVariant.has(key)) {
        byVariant.set(key, candidate);
      }
    }
    const perVariant = Array.from(byVariant.values());
    if (perVariant.length === 0) {
      const hasAnyVariant = candidates.some((c) => c.context.variantId != null);
      return !showInactive && hasAnyVariant ? [] : [formatRow(candidates[0])];
    }
    return perVariant.filter((c) => c.match.rank <= 4).map(formatRow);
  });
  const last = page[page.length - 1];
  return {
    rows,
    nextCursor:
      hasMore && last
        ? encodeStudioProductCursor({
            q,
            rank: Number(last.rank),
            name: last.name,
            id: Number(last.id),
            includeInactive: showInactive,
          })
        : null,
  };
}

export async function resolveStudioBarcodeInternal(
  actor: ProductStudioActor,
  barcode: string,
  options?: { checkDelegatedManager?: boolean },
) {
  const db = requireDb();
  const cleanedBarcode = normalizeBarcodeScannerInput(unwrapBarcodeScanEnvelope(barcode)) || barcode;
  // مسح الباركود له محلّل واحد في النظام كلّه. استعمال بحث الاستوديو النصي هنا كان يضغط
  // المسافات الداخلية، يفسّر الرقم القصير كمعرّف منتج، ولا يعرف تكافؤ UPC-A/EAN-13.
  const resolution = await resolveBarcodeOwnerResult(db, cleanedBarcode);
  if (resolution.status === "AMBIGUOUS") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "الرمز الممسوح يخصّ أكثر من منتج",
        why: "باركوداتٌ مخزّنةٌ قديمةٌ لعدّة منتجاتٍ تتطابق بعد التطبيع مع هذا الرمز، فلا يُحسَم لأيّها آلياً",
        doThis: "ابحث عن المنتج بالاسم، واطلب من المدير تصحيح باركودات المنتجات المتضاربة",
      }),
    });
  }
  const resolveCanManage = async () =>
    options?.checkDelegatedManager
      ? isManager(actor) || (await withTx((tx) => hasStudioManagementOperationsTx(tx, actor), { gate: "NONE" }))
      : isManager(actor);

  const owner = resolution.status === "FOUND" ? resolution.owner : null;
  if (owner) {
    if (owner.isService) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `«${owner.productName}» خدمةٌ لا منتجٌ سلعي`,
          why: "الخدمات غير المخزنية لا تُفتح لها مهامّ تصوير في الاستوديو",
          doThis: "اختر منتجاً سلعياً من الكتالوج",
        }),
      });
    }
    const isActive = owner.productActive && owner.variantActive && owner.unitActive;
    const canManage = await resolveCanManage();
    if (!isActive && !canManage) {
      throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${owner.productName}» لا يُفتح له عمل تصوير`, why: "المنتج أو بديله أو وحدته معطّل في الكتالوج، والمعطّل لا تُنشأ له مهمّة تصوير", doThis: "اطلب من المدير تفعيل المنتج ووحدته من صفحة المنتجات، ثمّ أعد مسح الباركود" }) });
    }
    return {
      productId: owner.productId,
      productName: owner.productName,
      variantId: owner.variantId,
      variantName: owner.variantName,
      unitId: owner.productUnitId,
      unitName: owner.unitName,
      unitBarcode: owner.primaryBarcode ?? cleanedBarcode,
      isActive,
      isBundle: owner.isBundle,
      matchKind: owner.matchKind === "PRIMARY" ? "BARCODE_PRIMARY" as const : "BARCODE_ALIAS" as const,
    };
  }

  // مسار احتياطي محكوم بالتفرّد: أصناف أُدخل رمز باركودها المصنعي في حقل SKU للمتغيّر بينما تُرك الباركود فارغاً
  const skuCandidate = canonicalizeBarcodeInput(cleanedBarcode);
  const skuCondition = skuCandidate.length >= 3 ? normalizedMatchAny(productVariants.sku, [skuCandidate]) : undefined;
  if (skuCondition) {
    const skuVariants = await db
      .select({ variantId: productVariants.id })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(products.isService, false), skuCondition))
      .groupBy(productVariants.id)
      .limit(2);
    if (skuVariants.length > 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الرمز الممسوح يخصّ أكثر من متغيّر (SKU)",
          why: "أكثر من متغيّر في الكتالوج يحمل نفس رمز SKU المطابق لهذا المسح، فلا يُحسَم آلياً",
          doThis: "ابحث عن المنتج بالاسم واختر المتغيّر الصحيح، واطلب من المدير توحيد الباركودات",
        }),
      });
    }
    if (skuVariants.length === 1) {
      const targetVarId = Number(skuVariants[0].variantId);
      const [varRow] = await db
        .select({
          productId: products.id,
          productName: products.name,
          productActive: products.isActive,
          isBundle: products.isBundle,
          variantId: productVariants.id,
          variantName: productVariants.variantName,
          variantActive: productVariants.isActive,
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(eq(productVariants.id, targetVarId))
        .limit(1);
      if (varRow) {
        const [unitRow] = await db
          .select({
            id: productUnits.id,
            unitName: productUnits.unitName,
            barcode: productUnits.barcode,
            isActive: productUnits.isActive,
          })
          .from(productUnits)
          .where(eq(productUnits.variantId, targetVarId))
          .orderBy(desc(productUnits.isActive), desc(productUnits.isBaseUnit), asc(productUnits.id))
          .limit(1);
        const unitActive = unitRow ? Boolean(unitRow.isActive) : true;
        const isActive = Boolean(varRow.productActive) && Boolean(varRow.variantActive) && unitActive;
        const canManage = await resolveCanManage();
        if (!isActive && !canManage) {
          throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${varRow.productName}» لا يُفتح له عمل تصوير`, why: "المنتج أو بديله أو وحدته معطّل في الكتالوج، والمعطّل لا تُنشأ له مهمّة تصوير", doThis: "اطلب من المدير تفعيل المنتج ووحدته من صفحة المنتجات، ثمّ أعد مسح الباركود" }) });
        }
        return {
          productId: Number(varRow.productId),
          productName: varRow.productName,
          variantId: Number(varRow.variantId),
          variantName: varRow.variantName ?? null,
          unitId: unitRow ? Number(unitRow.id) : 0,
          unitName: unitRow?.unitName ?? "",
          unitBarcode: unitRow?.barcode ?? null,
          isActive,
          isBundle: Boolean(varRow.isBundle),
          matchKind: "SKU" as const,
        };
      }
    } else {
      const modelCond = normalizedMatchAny(products.modelName, [skuCandidate]);
      if (modelCond) {
        const modelVariants = await db
          .select({ variantId: productVariants.id })
          .from(productVariants)
          .innerJoin(products, eq(products.id, productVariants.productId))
          .where(and(eq(products.isService, false), modelCond))
          .groupBy(productVariants.id)
          .limit(2);
        if (modelVariants.length > 1) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "رمز الموديل يخصّ أكثر من متغيّر",
              why: "هذا الموديل يضمّ عدّة ألوان أو مقاسات، فلا يُحسَم آلياً لمتغيّر واحد",
              doThis: "ابحث عن المنتج بالاسم أو الموديل واختر اللون/المتغيّر الصحيح",
            }),
          });
        }
        if (modelVariants.length === 1) {
          const targetVarId = Number(modelVariants[0].variantId);
          const [varRow] = await db
            .select({
              productId: products.id,
              productName: products.name,
              productActive: products.isActive,
              isBundle: products.isBundle,
              variantId: productVariants.id,
              variantName: productVariants.variantName,
              color: productVariants.color,
              size: productVariants.size,
              variantActive: productVariants.isActive,
            })
            .from(productVariants)
            .innerJoin(products, eq(products.id, productVariants.productId))
            .where(eq(productVariants.id, targetVarId))
            .limit(1);
          if (varRow) {
            const [unitRow] = await db
              .select({
                id: productUnits.id,
                unitName: productUnits.unitName,
                barcode: productUnits.barcode,
                isActive: productUnits.isActive,
              })
              .from(productUnits)
              .where(eq(productUnits.variantId, targetVarId))
              .orderBy(desc(productUnits.isActive), desc(productUnits.isBaseUnit), asc(productUnits.id))
              .limit(1);
            const unitActive = unitRow ? Boolean(unitRow.isActive) : true;
            const isActive = Boolean(varRow.productActive) && Boolean(varRow.variantActive) && unitActive;
            const canManage = await resolveCanManage();
            if (!isActive && !canManage) {
              throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: `«${varRow.productName}» لا يُفتح له عمل تصوير`, why: "المنتج أو بديله أو وحدته معطّل في الكتالوج، والمعطّل لا تُنشأ له مهمّة تصوير", doThis: "اطلب من المدير تفعيل المنتج ووحدته من صفحة المنتجات، ثمّ أعد مسح الباركود" }) });
            }
            return {
              productId: Number(varRow.productId),
              productName: varRow.productName,
              variantId: Number(varRow.variantId),
              variantName: variantDisplayLabel(varRow),
              unitId: unitRow ? Number(unitRow.id) : 0,
              unitName: unitRow?.unitName ?? "",
              unitBarcode: unitRow?.barcode ?? null,
              isActive,
              isBundle: Boolean(varRow.isBundle),
              matchKind: "SKU" as const,
            };
          }
        }
      }
    }
  }

  throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر فتح عملٍ بهذا الباركود", why: "الرمز الممسوح لا يطابق باركود أيّ منتجٍ أو بديلٍ في الكتالوج", doThis: "ابحث عن المنتج بالاسم من حقل البحث في الاستوديو، أو اطلب من المدير إضافة هذا الباركود إلى المنتج" }) });
}

type StudioCampaignRow = typeof productStudioCampaigns.$inferSelect;

export function assertCampaignAccess(actor: ProductStudioActor, campaign: Pick<StudioCampaignRow, "branchId">): void {
  if (canCrossBranches(actor)) return;
  if (actor.branchId == null || Number(campaign.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر فتح الحملة",
        why: "الحملة تتبع فرعاً غير فرعك، وحملات الاستوديو لا تُقرأ عبر الفروع",
        doThis: "افتح حملات فرعك من لوحة الحملات، أو اطلب من مدير النظام العمل على حملة الفرع الآخر",
      }),
    });
  }
}

export async function loadCampaign(actor: ProductStudioActor, campaignId: number): Promise<StudioCampaignRow> {
  if (!isManager(actor) && actor.role !== "auditor") throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر عرض حملة التصوير", why: "استعراض تفاصيل حملات الاستوديو متاح للمدير أو المدقق فقط", doThis: "افتح مهامك المسندة من تبويب «مهامي» أو راجع مدير الفرع" }) });
  const campaign = (await requireDb().select().from(productStudioCampaigns).where(eq(productStudioCampaigns.id, campaignId)).limit(1))[0];
  if (!campaign)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر فتح الحملة",
        why: "لا حملة بهذا الرقم — حُذفت أو تغيّر رقمها بعد فتحك الشاشة",
        doThis: "حدّث لوحة الحملات واختر الحملة من القائمة",
      }),
    });
  assertCampaignAccess(actor, campaign);
  return campaign;
}

/**
 * «ناقص» = منتج نشط بلا صورةٍ معتمدة وبلا مهمة استوديو نشطة.
 * الاستبعاد يجري داخل SQL لا في ذاكرة Node: النسخة السابقة كانت تسحب كل المنتجات النشطة
 * وكل صفوف الصور والمهام المطابقة ثم تطرح بينها بـSet — تكلفةٌ تنمو مع الكتالوج كلّه في كل معاينة.
 */
/**
 * شرط النطاق: الكتالوج كلّه · فئةٌ **بكامل شجرتها الفرعية** (عمقٌ غير محدود) · مجموعةٌ مختارة.
 *
 * قبل هذا: `parentId = X` وحدها ⇒ العمق **مستويان فقط** بلا إعلان. شجرةٌ ثلاثيّةٌ
 * «قرطاسية → أوراق → دفاتر» تُسقط أحفاد `دفاتر` صامتاً، ولوحةُ المدير تعلن «الحملة
 * مكتملة» بينما شجرةٌ كاملةٌ لم تُولَّد لها مهمّةٌ قط. الجذر: تدقيق ٢٤/٨ (بنك الوكلاء الخامس).
 *
 * الحلّ: **CTE عودي** (MySQL 8 يدعمه بلا امتداد) يبدأ من الفئة المطلوبة ويتوسّع نزولاً
 * إلى كل الأحفاد. كلفة الحساب على شجرةٍ عمقها N هي N جولات صغيرة بحجم عرضِ الشجرة —
 * أسرع من N استعلاماً منفصلاً في Node، وأدقّ من التقطيع بالعمق.
 */
export function campaignScopeCondition(campaign: { id: number | string; scopeKind: "ALL" | "CATEGORY" | "CATEGORIES" | "PRODUCTS"; scopeCategoryId: number | null }) {
  if (campaign.scopeKind === "CATEGORY") {
    const categoryId = Number(campaign.scopeCategoryId);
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
  if (campaign.scopeKind === "CATEGORIES") {
    // فئاتٌ متعدّدة، كلٌّ بشجرتها الفرعيّة. CTE عوديّ يبدأ من كل الفئات المختارة معاً
    // ويتوسّع نزولاً. هجرة 0269.
    return sql`${products.categoryId} in (
      with recursive category_tree (id) as (
        select ${productStudioCampaignCategories.categoryId} from ${productStudioCampaignCategories}
        where ${productStudioCampaignCategories.campaignId} = ${Number(campaign.id)}
        union all
        select ${categories.id} from ${categories}
        inner join category_tree on ${categories.parentId} = category_tree.id
      )
      select id from category_tree
    )`;
  }
  if (campaign.scopeKind === "PRODUCTS") {
    return sql`exists (select 1 from ${productStudioCampaignProducts} where ${productStudioCampaignProducts.campaignId} = ${Number(campaign.id)} and ${productStudioCampaignProducts.productId} = ${products.id})`;
  }
  return undefined;
}

/**
 * «ناقص» بحسب سياسة الحملة:
 *   • ONLY_MISSING — منتج نشط لم يبلغ `requiredImages` صور معتمَدة، ولا مهمّة نشطة له.
 *   • ANY_REGARDLESS — كل منتج نشط ضمن النطاق، بلا فحص الاكتمال (السياسة الجديدة — هجرة
 *     0269). المالك يريد إضافة صور جديدة لمنتجاتٍ مكتملة بلا إعادة إنشاء الحملة.
 *
 * كان التعريف السابق «< requiredImages صور» ⇒ منتجٌ مكتملٌ يختفي أبداً. الآن السياسة تختار.
 * فحصُ «مهمّة نشطة» يبقى دائماً — منعُ ازدواج المهام بغضّ النظر عن السياسة.
 */
export function missingStudioProductConditions(requiredImages = 1, imagesPolicy: "ONLY_MISSING" | "ANY_REGARDLESS" = "ONLY_MISSING", campaignId?: number | string | null) {
  const required = Math.max(1, Math.trunc(requiredImages));
  const missingCountCondition = imagesPolicy === "ANY_REGARDLESS"
    ? undefined
    : sql`(select count(*) from ${productImages} where ${productImages.productId} = ${products.id} and ${productImages.variantId} is null and ${productImages.reviewStatus} = 'APPROVED') < ${required}`;
  // في ONLY_MISSING الفحصُ activeSlot=1 يكفي — بمجرد اعتماد الصورة يخرج المنتج بشرط
  // العدّ. في ANY_REGARDLESS المنتج المكتمل مسموحٌ ⇒ إن اقتصر الفحص على activeSlot=1
  // فإنّ approve يفرّغه فيصير المنتج «ناقصاً» فوراً ⇒ باكلوغ لا نهائيّ (الجذر:
  // مراجعة Codex P1 على PR #825). الحلّ: في ANY_REGARDLESS نستبعد أيضاً كل منتجٍ
  // له مهمّةٌ **في هذه الحملة تحديداً** بأيّ حالة — فتظلّ المهمّة الواحدة كافيةً حتى
  // يتّخذ المدير قرار «زيادة» صريحاً (بحذف قديمةٍ أو تجديد الحملة).
  const anyJobInThisCampaign = imagesPolicy === "ANY_REGARDLESS" && campaignId != null
    ? sql`not exists (select 1 from ${productImageJobs} where ${productImageJobs.productId} = ${products.id} and ${productImageJobs.campaignId} = ${Number(campaignId)})`
    : undefined;
  return and(
    eq(products.isActive, true),
    // المنتج الخدميّ (طباعة/تصميم/رسوم) لا مخزونَ ماديّاً له يُصوَّر — يُستبعَد من
    // كل حملات التصوير تلقائياً. كان يظهر في الطابور ويُتوقَّع تصويره بلا معنى.
    eq(products.isService, false),
    missingCountCondition,
    anyJobInThisCampaign,
    sql`not exists (select 1 from ${productImageJobs} where ${productImageJobs.productId} = ${products.id} and ${productImageJobs.activeSlot} is not null)`,
  );
}

export type CampaignScope = { id: number | string; scopeKind: "ALL" | "CATEGORY" | "CATEGORIES" | "PRODUCTS"; scopeCategoryId: number | null; requiredImages?: number | null; imagesPolicy?: "ONLY_MISSING" | "ANY_REGARDLESS" | null };

export async function countMissingStudioProducts(db: ReturnType<typeof requireDb> | StudioTx, campaign?: CampaignScope) {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(products)
    .where(and(missingStudioProductConditions(campaign?.requiredImages ?? 1, campaign?.imagesPolicy ?? "ONLY_MISSING", campaign?.id), campaign ? campaignScopeCondition(campaign) : undefined));
  return Number(row?.count ?? 0);
}

export async function stageStudioObject(objectKey: string): Promise<void> {
  await requireDb()
    .insert(productImageObjectStaging)
    .values({ objectKey, state: "PENDING" })
    .onDuplicateKeyUpdate({
      set: { touchedAt: new Date() },
    });
}

export function isRoutineStudioRecipient(role: string | null | undefined): boolean {
  return role !== "admin" && role !== "manager";
}

/**
 * المفتاح يحمل `revision` لأنّ الإسناد يتكرّر على المهمة نفسها: تُسحَب من موظف ثمّ
 * تُعاد إليه لاحقاً. بمفتاحٍ بلا مراجعة كان الإشعار الثاني يُبتلَع بوصفه مكرَّراً
 * فلا يعلم الموظف أنّ المهمة عادت إليه — بخلاف مفتاح الرفض الذي يحملها أصلاً.
 */
/**
 * مفاتيح أحداث إشعارات الاستوديو — **مصدرُ اشتقاقٍ واحد** يستعمله المُرسِل والمُصالِح معاً.
 *
 * كانت السلاسل مكتوبةً في موضع الإرسال وحده. ولمّا صار للمصالحة (أدناه) أن تُعيد بناء
 * المفتاح نفسه، فأيّ اختلاف حرفٍ بينهما يجعلها تُعيد إنشاء إشعارٍ موجودٍ أبداً — أو تظنّ
 * المفقودَ موجوداً فلا تُصلحه. الاشتقاق من دالّةٍ واحدة يجعل الانحراف مستحيلاً لا مستبعَداً.
 * و`appNotifications.eventKey` **فريدٌ**، فإعادة الإدراج تُرجع `created:false` بلا ضرر.
 */
export function studioAssignedEventKey(taskId: number, assigneeId: number, revision: number): string {
  return `product-studio:${taskId}:assigned:${assigneeId}:r${revision}`;
}

export function studioRejectedEventKey(taskId: number, revision: number): string {
  return `product-studio:${taskId}:rejected:r${revision}`;
}

export async function resolveReplaceTargetTx(
  tx: StudioTx,
  input: { replaceImageId: number; productId: number; variantId: number | null },
) {
  const [target] = await tx
    .select({
      id: productImages.id,
      productId: productImages.productId,
      variantId: productImages.variantId,
      isPrimary: productImages.isPrimary,
      sortOrder: productImages.sortOrder,
      objectKey: productImages.objectKey,
      originalKey: productImages.originalKey,
      mime: productImages.mime,
      url: productImages.url,
      contentHash: productImages.contentHash,
      reviewStatus: productImages.reviewStatus,
    })
    .from(productImages)
    .where(eq(productImages.id, input.replaceImageId))
    .limit(1)
    .for("update");
  if (!target || Number(target.productId) !== Number(input.productId)) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر استبدال الصورة",
        why: "الصورة المستهدفة غير موجودة أو لا تخصّ هذا المنتج",
        doThis: "حدّث معرض الصور واختر صورةً قائمة للاستبدال",
      }),
    });
  }
  const targetVariantId = target.variantId == null ? null : Number(target.variantId);
  if (targetVariantId !== input.variantId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر استبدال الصورة",
        why: "الصورة المستهدفة تتبع نطاقاً مختلفاً (متغيّر آخر أو مستوى المنتج الأب)",
        doThis: "اختر الاستبدال من نفس المتغيّر أو أضف صورةً جديدةً بدلاً عن الاستبدال",
      }),
    });
  }
  return target;
}

/**
 * الحقول التي يُفرغها الإلغاء: الحجوزات والإثباتات والمرشّح المعروض — **ومفاتيح المخزن**.
 *
 * قبل هذا: `processedObjectKey/Hash/Mime/Bytes/Width/Height` تُصان «أثراً» — لكن مسّاح
 * `productImageObjectStaging` يعتبرها **مرجعاً نشطاً** (line ~2242) فلا يستردّ الكائن
 * أبداً حتى وضع GC = `delete`. النتيجة: مرشّحات المرفوضين والملغاة تتكدّس في R2 بلا نهاية.
 *
 * الأثر الجنائيّ يبقى في `auditLogs` (كل تحوّلٍ ماريّ به دخل بالإجراء والمُنفّذ والوقت
 * ومفاتيح الكائنات مطبوعةٌ في مدخلات submit/approve) — لا نحتاج مؤشّراً على الصفّ نفسه.
 * وتفريغُ المفاتيح يُدرج الكائنَ في مسار المسح البنيويّ (REFERENCED → PENDING → حذف بعد
 * نافذة الاحتفاظ) بلا مساسٍ بأيّ عارضٍ للصورة (المرشّح المرفوض لا يُخدَم أصلاً).
 */
export function cancelledTaskFields(actor: ProductStudioActor, reason: string, now: Date) {
  return {
    status: "CANCELLED" as const,
    // تفريغ activeSlot هو جوهر الإصلاح: القيد الفريد (productId, activeSlot) كان يحتجز
    // المنتج إلى الأبد خلف مهمةٍ خاطئة فلا يقبل مهمةً صحيحة بديلة.
    activeSlot: null,
    processedUrl: null,
    processedObjectKey: null,
    processedContentHash: null,
    processedMime: null,
    processedBytes: null,
    processedWidth: null,
    processedHeight: null,
    cancellationReason: reason,
    cancelledBy: actor.userId,
    cancelledAt: now,
    uploadLeaseToken: null,
    uploadLeaseExpiresAt: null,
    processingLeaseTokenHash: null,
    processingLeaseExpiresAt: null,
    processingProofTokenHash: null,
    processingProofExpiresAt: null,
    processingProofCandidateHash: null,
    processingProofMode: null,
    revision: sql`${productImageJobs.revision} + 1`,
  };
}

/** سقف الإلغاء الجماعيّ في المعاملة الواحدة — نفس منطق سقف التوليد. */
const CANCEL_BATCH_LIMIT = 500;

/**
 * إلغاء طابور حملةٍ وُلِّد خطأً.
 *
 * النطاق مُضيَّق عمداً: **المهام غير المسنَدة في حالة ASSIGNED فقط**. عملٌ بدأه موظف
 * (IN_PROGRESS أو أُرسل للمراجعة) لا يُمحى بضغطةٍ جماعية — يُلغى فرداً فرداً بقرارٍ مرئيّ.
 */
/**
 * نواة إلغاء طابور حملة، مشتركةٌ بين الإلغاء الصريح وإلغاء الحملة نفسها.
 * تفترض أنّ صلاحية الفاعل على الحملة قد فُحصت، وتعمل داخل معاملة القادم.
 */
export async function cancelCampaignQueuedTasksInTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  actor: ProductStudioActor,
  campaign: { id: number | string; branchId: number | string | null },
  reason: string,
  action: string,
  options: {
    /**
     * `false` (افتراضيّ) — يُلغي غير المُسنَد فقط (السلوك التاريخيّ: عملُ الموظفين يُصان).
     * `true` (٢٩/٨، بلاغ مالك) — يُلغي كلّ المهام الحيّة (ASSIGNED/IN_PROGRESS/PENDING_REVIEW/
     * REJECTED)، سواء مُسنَدةً لموظفٍ أم لا. المستَعمَل عندما يريد المدير محوَ الحملة كلّياً.
     * قرارُ المالك يعلو على السلوك الافتراضيّ — الشاشة تسأل صراحةً قبل تفعيله.
     */
    cascadeAssigned?: boolean;
  } = {},
) {
  const campaignId = Number(campaign.id);
  const cascadeAssigned = options.cascadeAssigned === true;
  const scope = cascadeAssigned
    // كل مهمّةٍ حيّةٍ على الحملة — بمُنفّذٍ أو بلا — تُلغى. PENDING_REVIEW تُلغى أيضاً لأنّها
    // ما زالت مفتوحةً على منتجٍ ينتظر قراراً؛ عدم إلغائها يترك تناقضاً مع «الحملة ملغاة».
    ? and(eq(productImageJobs.campaignId, campaignId), inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]), isNotNull(productImageJobs.activeSlot))
    : and(eq(productImageJobs.campaignId, campaignId), eq(productImageJobs.status, "ASSIGNED"), isNull(productImageJobs.assignedTo), isNotNull(productImageJobs.activeSlot));
  const rows = await tx.select({ id: productImageJobs.id }).from(productImageJobs).where(scope).orderBy(asc(productImageJobs.id)).limit(CANCEL_BATCH_LIMIT).for("update");
  if (rows.length === 0) return { cancelledCount: 0, remaining: 0 };
  const ids = rows.map((row) => Number(row.id));
  await tx
    .update(productImageJobs)
    .set(cancelledTaskFields(actor, reason, new Date()))
    .where(inArray(productImageJobs.id, ids));
  const [remainingRow] = await tx.select({ count: sql<number>`count(*)` }).from(productImageJobs).where(scope);
  const remaining = Number(remainingRow?.count ?? 0);
  await writeStudioAuditTx(tx, {
    userId: actor.userId,
    branchId: campaign.branchId == null ? null : Number(campaign.branchId),
    action,
    entityType: "productStudioCampaign",
    entityId: String(campaignId),
    newValue: { cancelledCount: ids.length, remaining, reason },
  });
  return { cancelledCount: ids.length, remaining };
}
