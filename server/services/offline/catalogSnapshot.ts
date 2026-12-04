// لقطات الكتالوج/المخزون/العملاء للعمل دون اتصال — الشريحة ٢ من خطة الأوفلاين.
//
// قرار التصميم (بدل دلتا معقدة): «نسخة كتالوج» رخيصة الحساب تُقارَن عند كل مزامنة، وعند
// تغيّرها يجلب العميل اللقطة الكاملة (مضغوطة gzip — compression() مفعَّلة في server/index.ts).
// السبب: `productUnits`/`productUnitBarcodes` بلا updatedAt أصلاً، والحذف الفعلي (أسعار/بدائل)
// غير مرئي لدلتا updatedAt — بينما تغييرات الكتالوج نادرة يومياً فالجلب الكامل عند التغيّر
// أبسط وأصحّ حتماً. المخزون يتغيّر مع كل بيع ⇒ لقطة مخزون منفصلة صغيرة تُجلب في كل مزامنة
// بلا بوّابة نسخة.
//
// النسخة = بصمة محتوى: count + SUM(CRC32) على الحقول المُصدَّرة بالضبط لكل جدول — تتغيّر
// إذا-وفقط-إذا تغيّر ما يصل العميل (تفصيل المبدأ فوق catalogVersionParts أدناه).

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  branchStock,
  customerContractPrices,
  customers,
  productPrices,
  products,
  productUnitBarcodes,
  productUnits,
  productVariants,
  promotions,
  promotionTargets,
  promotionTiers,
} from "../../../drizzle/schema";
import { loadVariantAvailability } from "../catalog/variantAvailability";
import type {
  OfflineCatalogRow,
  OfflineCatalogSnapshot,
  OfflineContractPriceRow,
  OfflineCustomersSnapshot,
  OfflinePriceTier,
  OfflineStockRow,
  OfflineVersions,
} from "@shared/offlineCatalog";
import type { PromotionRule } from "@shared/promotionEngine";
import { normalizeSearchText } from "@shared/searchNormalize";
import { canonicalizeBarcodeInput } from "@shared/barcodeNormalize";
import { titleForChannel } from "@shared/productChannelTitles";
import { TRPCError } from "@trpc/server";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { getDb } from "../../db";
import { createTtlCache } from "../../lib/ttlCache";
import { onBridgeEvent } from "../../realtime/bridge";

const offlineVersionsCache = createTtlCache<string, OfflineVersions>({
  ttlMs: 15_000,
  maxEntries: 64,
});

export function invalidateOfflineVersionsCache(): void {
  offlineVersionsCache.clear();
}

onBridgeEvent((event) => {
  if (
    event.type !== REALTIME_EVENT_TYPES.CONNECTED &&
    event.type !== REALTIME_EVENT_TYPES.PING
  ) {
    offlineVersionsCache.clear();
  }
});

function requireDbOrThrow() {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  return db;
}

function toYmdStr(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  return typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
}

// مبدأ النسخة: بصمة محتوى (count + SUM(CRC32) على **الحقول المُصدَّرة بالضبط** في اللقطة) —
// لا اعتماد على updatedAt إطلاقاً (دقّته ثانية واحدة، وتعديلٌ في نفس ثانية الإدراج يفلت منه؛
// وproductUnits/البدائل بلا updatedAt أصلاً). النتيجة: النسخة تتغيّر إذا-وفقط-إذا تغيّر ما
// يصل العميل فعلاً.
function posAutoPromoPredicate(branchId?: number | null) {
  return and(
    eq(promotions.isActive, true),
    eq(promotions.applicationMode, "AUTO"),
    eq(promotions.isStoreManaged, false),
    inArray(promotions.channel, ["ALL", "POS_ONLY"]),
    ...(branchId != null ? [or(isNull(promotions.branchId), eq(promotions.branchId, branchId))!] : []),
  );
}

function customerBranchPredicate(branchId?: number | null) {
  if (branchId == null) return undefined;
  return sql`(
    EXISTS (SELECT 1 FROM invoices iv WHERE iv.customerId = ${customers.id} AND iv.branchId = ${branchId})
    OR EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.customerId = ${customers.id} AND ae.branchId = ${branchId})
    OR EXISTS (SELECT 1 FROM workOrders wo WHERE wo.customerId = ${customers.id} AND wo.branchId = ${branchId})
  )`;
}

export interface OfflineSnapshotScopeOptions {
  branchId?: number | null;
  includePhones?: boolean;
  skipCache?: boolean;
}

async function catalogVersionParts(
  db: NonNullable<ReturnType<typeof getDb>>,
  branchId?: number | null,
): Promise<string> {
  const posAutoPromoWhere = posAutoPromoPredicate(branchId);
  const [
    [prod],
    [vars],
    [prices],
    [units],
    [aliases],
    [promo],
    [promoTargets],
    [promoTiers],
    [contractCrc],
  ] = await Promise.all([
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${products.id}, coalesce(${products.categoryId}, ''), ${products.name}, coalesce(${products.posLabel}, ''), coalesce(${products.shortTitle}, ''), ${products.isActive}, ${products.isService}, ${products.isCustomizable}, ${products.isBundle}, coalesce(${products.productType}, ''), coalesce(${products.stockUsage}, ''), ${products.showInPrintPos}, ${products.showInQuotations}, ${products.showInAdvancedSales}, ${products.allowBackorder}))), 0)`,
      })
      .from(products),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${productVariants.id}, ${productVariants.productId}, coalesce(${productVariants.variantName}, ''), coalesce(${productVariants.color}, ''), coalesce(${productVariants.colorHex}, ''), coalesce(${productVariants.size}, ''), ${productVariants.sku}, ${productVariants.isActive}))), 0)`,
      })
      .from(productVariants),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${productPrices.productUnitId}, ${productPrices.priceTier}, ${productPrices.price}))), 0)`,
      })
      .from(productPrices),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${productUnits.id}, ${productUnits.unitName}, ${productUnits.conversionFactor}, coalesce(${productUnits.barcode}, ''), ${productUnits.isBaseUnit}, ${productUnits.isActive}))), 0)`,
      })
      .from(productUnits),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${productUnitBarcodes.productUnitId}, ${productUnitBarcodes.barcode}))), 0)`,
      })
      .from(productUnitBarcodes),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${promotions.id}, ${promotions.name}, ${promotions.type}, ${promotions.scope}, ${promotions.freeShipping}, coalesce(${promotions.discountPercent}, ''), coalesce(${promotions.discountAmount}, ''), coalesce(${promotions.fixedPrice}, ''), coalesce(${promotions.bundlePrice}, ''), coalesce(${promotions.bundleMode}, ''), coalesce(${promotions.bundleQuantity}, ''), coalesce(${promotions.bogoBuyQuantity}, ''), coalesce(${promotions.bogoGetQuantity}, ''), coalesce(${promotions.bogoGetDiscountPercent}, ''), coalesce(${promotions.tieredMode}, ''), coalesce(${promotions.minLineAmount}, ''), coalesce(${promotions.minOrderSpend}, ''), coalesce(${promotions.maxDiscountAmount}, ''), coalesce(${promotions.branchId}, ''), coalesce(${promotions.customerTier}, ''), ${promotions.channel}, ${promotions.priority}, ${promotions.allowBelowCost}, ${promotions.applyToBaseUnitOnly}, coalesce(cast(${promotions.activeDays} as char), ''), coalesce(${promotions.effectiveFrom}, ''), coalesce(${promotions.effectiveTo}, '')))), 0)`,
      })
      .from(promotions)
      .where(posAutoPromoWhere),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${promotionTargets.id}, ${promotionTargets.promotionId}, coalesce(${promotionTargets.categoryId}, ''), coalesce(${promotionTargets.productId}, ''), coalesce(${promotionTargets.variantId}, ''), coalesce(${promotionTargets.productUnitId}, '')))), 0)`,
      })
      .from(promotionTargets)
      .innerJoin(promotions, eq(promotionTargets.promotionId, promotions.id))
      .where(posAutoPromoWhere),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${promotionTiers.id}, ${promotionTiers.promotionId}, ${promotionTiers.minQuantity}, ${promotionTiers.tierType}, coalesce(${promotionTiers.discountPercent}, ''), coalesce(${promotionTiers.discountAmount}, ''), coalesce(${promotionTiers.fixedPrice}, '')))), 0)`,
      })
      .from(promotionTiers)
      .innerJoin(promotions, eq(promotionTiers.promotionId, promotions.id))
      .where(posAutoPromoWhere),
    db
      .select({
        cnt: sql<number>`count(*)`,
        crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${customerContractPrices.id}, ${customerContractPrices.customerId}, ${customerContractPrices.productUnitId}, ${customerContractPrices.price}, ${customerContractPrices.isActive}))), 0)`,
      })
      .from(customerContractPrices)
      .innerJoin(customers, eq(customerContractPrices.customerId, customers.id))
      .where(and(eq(customerContractPrices.isActive, true), eq(customers.isActive, true))),
  ]);
  return [
    // بادئة نسخة الاشتقاق: تُرفَع يدوياً عند أي تغيير في **صيغة** اللقطة (حقول/searchText…)
    // — بصمة الـCRC تلتقط تغيّر البيانات فقط، لا تغيّر الكود المُشتِق.
    // v2: الباركودات في searchText.
    // v3 (٢٤/٨، Codex P2 على PR #755): إضافة `showInPrintPos` إلى CRC — تحوّطاً لأيّ تغييرٍ يدويٍّ
    // لاحق لهذا الحقل (لا واجهة تحرير له اليوم — قد تُضاف لاحقاً). يضمن أن أجهزة الأوفلاين تُحدّث
    // لقطتها فوراً بدل الاعتماد على تغيّر productType الملازم في المهاجرة القائمة.
    // v4 (٣١/٨، هجرة 0318): حقلٌ جديد في صيغة اللقطة (`allowBackorder`) + إدخالُه في الـCRC أعلاه.
    // الاثنان لازمان معاً: البادئة تُجبر كل جهازٍ على سحب الصيغة الجديدة (لقطةٌ قديمة تُرجع
    // `undefined` ⇒ تُقرأ «ليس بالطلب» فيعود «نافذ» بلا اتصال)، والـCRC يجعل **قلبَ الوسم**
    // على منتجٍ قائمٍ يُحدّث الأجهزة فوراً — وبدونه يبقى الجهاز على الحقيقة القديمة بلا نهاية،
    // لأنّ لا عموداً آخر في البصمة يتغيّر مع هذا التبديل وحده.
    // v5 (٤/٩، مراجعة Codex P2): اللقطة صارت تُصدّر الباركود **مُطبَّعاً** (`canonicalizeBarcodeInput`)
    // كي يطابقه مُدخلُ المسح المُطبَّع أوفلاين كما أونلاين. البادئة لازمةٌ لأنّ الـCRC محسوبٌ على العمود
    // الخامّ فلا يتغيّر بتطبيع القيمة المُصدَّرة وحده — بلا رفعها يبقى الجهاز على باركوداتٍ خام لا تُطابَق.
    // v6: اعتماد عنوان القناة (titleForChannel مع قناة "pos" / posLabel / shortTitle) في productName
    // وsearchText للقطة، لتتطابق تسمية الكاشير أوفلاين مع الكاشير أونلاين تماماً + تضمين الحقلين في الـCRC.
    // v7: فلترة لقطة الأوفلاين ومخزونها وفق stockUsage القابل للبيع فقط + إدخال stockUsage في CRC.
    // v8 (M4 / F24): تضمين العروض الترويجية النشطة (ALL, POS_ONLY) وأهدافها وشرائحها في بصمة الـCRC.
    "v10",
    branchId == null ? "all" : `b${branchId}`,
    prod.cnt, prod.crc,
    vars.cnt, vars.crc,
    prices.cnt, prices.crc,
    units.cnt, units.crc,
    aliases.cnt, aliases.crc,
    promo.cnt, promo.crc,
    promoTargets.cnt, promoTargets.crc,
    promoTiers.cnt, promoTiers.crc,
    contractCrc.cnt, contractCrc.crc,
  ].join("|");
}

async function customersVersionPart(
  db: NonNullable<ReturnType<typeof getDb>>,
  opts: OfflineSnapshotScopeOptions = {},
): Promise<string> {
  const includePhones = opts.includePhones !== false;
  const branchPred = customerBranchPredicate(opts.branchId);
  const phoneExpr = includePhones ? sql`coalesce(${customers.phone}, '')` : sql`''`;
  const [c] = await db
    .select({
      cnt: sql<number>`count(*)`,
      crc: sql<string>`coalesce(sum(crc32(concat_ws('|', ${customers.id}, ${customers.name}, ${phoneExpr}, coalesce(${customers.defaultPriceTier}, ''), ${customers.isActive}))), 0)`,
    })
    .from(customers)
    .where(branchPred);
  return [
    "v2",
    opts.branchId == null ? "all" : `b${opts.branchId}`,
    includePhones ? "ph1" : "ph0",
    c.cnt,
    c.crc,
  ].join("|");
}

async function computeOfflineVersionsUncached(
  opts: OfflineSnapshotScopeOptions = {},
): Promise<OfflineVersions> {
  const db = requireDbOrThrow();
  const [catalogVersion, customersVersion] = await Promise.all([
    catalogVersionParts(db, opts.branchId),
    customersVersionPart(db, opts),
  ]);
  return { catalogVersion, customersVersion };
}

export async function buildOfflineVersions(
  opts: OfflineSnapshotScopeOptions = {},
): Promise<OfflineVersions> {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const shouldSkipCache = opts.skipCache ?? isTest;
  if (shouldSkipCache) {
    return computeOfflineVersionsUncached(opts);
  }
  const key = `${opts.branchId == null ? "all" : `b${opts.branchId}`}:${opts.includePhones !== false ? "ph1" : "ph0"}`;
  return offlineVersionsCache.get(key, () =>
    computeOfflineVersionsUncached(opts),
  );
}

/** ظهور الكاشير: منتج/لون/وحدة نشطة كلها. خدمات الطباعة والاستنساخ تُضمَّن بوسمها
 *  (`isPrintService`) والعميل يعرضها حسب وضع الشاشة — نفس فلسفة `posVisibility`.
 *  الكتالوج والأسعار مشتركة على مستوى الشركة (مثل posList) — المحجوب فرعياً هو المخزون
 *  فقط وله لقطته المنفصلة `buildStockSnapshot`. */
export async function buildCatalogSnapshot(
  opts: { branchId?: number | null } = {},
): Promise<OfflineCatalogSnapshot> {
  const db = requireDbOrThrow();

  const [version, base, priceRows, aliasRows, promoRows, activeContractRows] = await Promise.all([
    catalogVersionParts(db, opts.branchId),
    db
      .select({
        productUnitId: productUnits.id,
        productId: products.id,
        categoryId: products.categoryId,
        productName: products.name,
        posLabel: products.posLabel,
        shortTitle: products.shortTitle,
        variantId: productVariants.id,
        variantName: productVariants.variantName,
        color: productVariants.color,
        colorHex: productVariants.colorHex,
        size: productVariants.size,
        sku: productVariants.sku,
        unitName: productUnits.unitName,
        conversionFactor: productUnits.conversionFactor,
        barcode: productUnits.barcode,
        isBaseUnit: productUnits.isBaseUnit,
        isService: products.isService,
        allowBackorder: products.allowBackorder,
        isCustomizable: products.isCustomizable,
        isBundle: products.isBundle,
        productType: products.productType,
      })
      .from(productUnits)
      .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          eq(products.isActive, true),
          eq(productVariants.isActive, true),
          eq(productUnits.isActive, true),
          sql`(${products.productType} IS NULL OR ${products.productType} <> 'DIGITAL_CARD')`,
          sql`(${products.isService} = TRUE OR ${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('SALE_ONLY', 'SALE_AND_MATERIAL'))`,
        ),
      ),
    db
      .select({
        productUnitId: productPrices.productUnitId,
        priceTier: productPrices.priceTier,
        price: productPrices.price,
      })
      .from(productPrices),
    db
      .select({
        productUnitId: productUnitBarcodes.productUnitId,
        barcode: productUnitBarcodes.barcode,
      })
      .from(productUnitBarcodes),
    db
      .select()
      .from(promotions)
      .where(posAutoPromoPredicate(opts.branchId)),
    db
      .select({
        customerId: customerContractPrices.customerId,
        productUnitId: customerContractPrices.productUnitId,
        price: customerContractPrices.price,
      })
      .from(customerContractPrices)
      .innerJoin(customers, eq(customerContractPrices.customerId, customers.id))
      .innerJoin(productUnits, eq(customerContractPrices.productUnitId, productUnits.id))
      .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          eq(customerContractPrices.isActive, true),
          eq(customers.isActive, true),
          eq(productUnits.isActive, true),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
        ),
      ),
  ]);

  const promoIds = promoRows.map((p) => Number(p.id));
  const [promoTargetRows, promoTierRows] = promoIds.length > 0
    ? await Promise.all([
        db
          .select()
          .from(promotionTargets)
          .where(inArray(promotionTargets.promotionId, promoIds)),
        promoRows.some((p) => p.type === "TIERED_QTY")
          ? db
              .select()
              .from(promotionTiers)
              .where(inArray(promotionTiers.promotionId, promoIds))
          : Promise.resolve([]),
      ])
    : [[], []];

  const targetsByPromo = new Map<number, typeof promoTargetRows>();
  for (const t of promoTargetRows) {
    const pid = Number(t.promotionId);
    const arr = targetsByPromo.get(pid) ?? [];
    arr.push(t);
    targetsByPromo.set(pid, arr);
  }
  const tiersByPromo = new Map<number, typeof promoTierRows>();
  for (const tr of promoTierRows) {
    const pid = Number(tr.promotionId);
    const arr = tiersByPromo.get(pid) ?? [];
    arr.push(tr);
    tiersByPromo.set(pid, arr);
  }

  const exportedPromotions: PromotionRule[] = promoRows.map((p) => {
    const pid = Number(p.id);
    const pts = targetsByPromo.get(pid) ?? [];
    const ptrs = tiersByPromo.get(pid) ?? [];
    return {
      id: pid,
      name: p.name,
      type: p.type,
      scope: p.scope,
      discountPercent: p.discountPercent ?? "0",
      discountAmount: p.discountAmount ?? "0",
      fixedPrice: p.fixedPrice ?? null,
      bundlePrice: p.bundlePrice ?? null,
      bundleMode: p.bundleMode ?? null,
      bundleQuantity: p.bundleQuantity ?? null,
      bogoBuyQuantity: p.bogoBuyQuantity ?? null,
      bogoGetQuantity: p.bogoGetQuantity ?? null,
      bogoGetDiscountPercent: p.bogoGetDiscountPercent ?? null,
      tieredMode: p.tieredMode ?? null,
      tiers: ptrs
        .slice()
        .sort((a, b) => Number(a.minQuantity) - Number(b.minQuantity))
        .map((tr) => ({
          minQuantity: Number(tr.minQuantity),
          tierType: tr.tierType,
          discountPercent: tr.discountPercent ?? null,
          discountAmount: tr.discountAmount ?? null,
          fixedPrice: tr.fixedPrice ?? null,
        })),
      minLineAmount: p.minLineAmount ?? "0",
      minOrderSpend: p.minOrderSpend ?? "0",
      maxDiscountAmount: p.maxDiscountAmount ?? null,
      priority: Number(p.priority ?? 0),
      branchId: p.branchId == null ? null : Number(p.branchId),
      customerTier: p.customerTier ?? null,
      channel: p.channel ?? "ALL",
      applicationMode: "AUTO",
      allowBelowCost: Boolean(p.allowBelowCost),
      applyToBaseUnitOnly: p.applyToBaseUnitOnly !== false,
      freeShipping: Boolean(p.freeShipping) || p.type === "FREE_SHIPPING",
      activeDays: Array.isArray(p.activeDays) ? p.activeDays : null,
      effectiveFrom: toYmdStr(p.effectiveFrom),
      effectiveTo: toYmdStr(p.effectiveTo),
      isActive: Boolean(p.isActive),
      targetCategoryIds: pts.filter((t) => t.categoryId != null).map((t) => Number(t.categoryId)),
      targetProductIds: pts.filter((t) => t.productId != null).map((t) => Number(t.productId)),
      targetVariantIds: pts.filter((t) => t.variantId != null).map((t) => Number(t.variantId)),
      targetUnitIds: pts.filter((t) => t.productUnitId != null).map((t) => Number(t.productUnitId)),
    };
  });

  const pricesByUnit = new Map<number, Partial<Record<OfflinePriceTier, string>>>();
  for (const p of priceRows) {
    const unitId = Number(p.productUnitId);
    const entry = pricesByUnit.get(unitId) ?? {};
    entry[p.priceTier as OfflinePriceTier] = String(p.price);
    pricesByUnit.set(unitId, entry);
  }

  const aliasesByUnit = new Map<number, string[]>();
  for (const a of aliasRows) {
    const unitId = Number(a.productUnitId);
    const list = aliasesByUnit.get(unitId) ?? [];
    list.push(a.barcode);
    aliasesByUnit.set(unitId, list);
  }

  const rows: OfflineCatalogRow[] = base.map((r) => {
    const unitId = Number(r.productUnitId);
    const prices = pricesByUnit.get(unitId) ?? {};
    const aliases = aliasesByUnit.get(unitId) ?? [];
    // (٤/٩، مراجعة Codex P2) نُصدّر الباركودات **مُطبَّعةً** (تقليم + طيّ الأرقام) ونُزيل التكرار: مطابقةُ
    // المسح أوفلاين تُطبّع مُدخلها (`offlineFindByBarcode`)، فلو بقيت اللقطة خاماً لتعذّر إيجادُ صفٍّ
    // إرثيّ مخزَّنٍ بأرقامٍ عربية-هندية أو فراغٍ طرفيّ — نظيرُ ما تشفيه القراءةُ أونلاين.
    const allBarcodes = Array.from(
      new Set([r.barcode, ...aliases].map((b) => canonicalizeBarcodeInput(b ?? "")).filter(Boolean)),
    );
    const posTitle = titleForChannel(
      {
        name: r.productName,
        posLabel: r.posLabel,
        shortTitle: r.shortTitle,
      },
      "pos",
    );
    return {
      productUnitId: unitId,
      productId: Number(r.productId),
      categoryId: r.categoryId == null ? null : Number(r.categoryId),
      productName: posTitle,
      variantId: Number(r.variantId),
      variantName: r.variantName,
      color: r.color,
      colorHex: r.colorHex,
      size: r.size,
      sku: r.sku,
      unitName: r.unitName,
      conversionFactor: String(r.conversionFactor),
      barcode: canonicalizeBarcodeInput(r.barcode ?? "") || null,
      allBarcodes,
      isBaseUnit: !!r.isBaseUnit,
      isService: !!r.isService,
      allowBackorder: !!r.allowBackorder,
      isBundle: !!r.isBundle,
      isCustomizable: !!r.isCustomizable,
      // Codex P2 (٢٤/٨ على PR #755): هذا الحقل هويّةٌ تشغيليّة لا مؤشّرَ رؤية —
      // `offlineSearchCatalog` يُقصي به الخدماتِ الطبيعيّة من نتائج كاشير التجزئة العامّ
      // ([`catalogSync.ts:241`](client/src/lib/offline/catalogSync.ts#L241)). لو أخفى المديرُ خدمةً
      // من شبكة الطباعة بجعل `showInPrintPos=FALSE`، فهي لا تزال خدمةَ طباعة تشغيلياً — لا يجب
      // أن تظهر في مسار كاشير التجزئة العامّ. الرؤيةُ (شبكة الطباعة) قرارٌ منفصل يديره
      // `printPos.services` الخادميّ مع كاشير الطباعة الخاصّ به (النسخة المحلّية في
      // `printServicesCache` تُحدَّث من نتيجته مباشرةً — لا اعتماد على لقطة الكتالوج العامّة).
      isPrintService: r.productType === "PRINT_SERVICE",
      priceRetail: prices.RETAIL ?? null,
      priceWholesale: prices.WHOLESALE ?? null,
      priceGovernment: prices.GOVERNMENT ?? null,
      // الباركودات ضمن نص البحث — تكافؤ مع بحث الخادم الذي يطابق productUnits.barcode
      // (كتابة الباركود يدوياً في حقل البحث تجده حتى بلا توقيت ماسح HID).
      searchText: normalizeSearchText(
        [
          posTitle,
          r.productName !== posTitle ? r.productName : null,
          r.variantName,
          r.color,
          r.size,
          r.sku,
          r.unitName,
          ...allBarcodes,
        ]
          .filter(Boolean)
          .join(" "),
      ),
    };
  });

  const exportedContractPrices: OfflineContractPriceRow[] = activeContractRows.map((c) => ({
    customerId: Number(c.customerId),
    productUnitId: Number(c.productUnitId),
    price: String(c.price),
  }));

  return {
    version,
    generatedAt: new Date().toISOString(),
    rows,
    promotions: exportedPromotions,
    contractPrices: exportedContractPrices,
  };
}

export async function buildStockSnapshot(branchId: number): Promise<OfflineStockRow[]> {
  const db = requireDbOrThrow();
  // ٢٤/٨ (Codex P1×٤ على PR #737): الحلّ الساذج (branchStock + reservationStock) فقط كان يفوت:
  //   ⑴ تخصيصاتُ الطلبات الإلكترونيّة النشطة — تُطبَّق عبر `loadOnlineAllocatedBase` لا صفوف
  //      `reservationStock`، فتظهر وحداتٌ محجوزةٌ لطلبٍ Confirmed كأنّها متاحة للبيع في الأوفلاين.
  //   ⑵ طاقةُ البكج — بلا `branchStock` لأنّها مشتقّةٌ من أضعف مكوّن؛ الحلّ الساذج يعطيها ٠ فيبدو
  //      البكجُ نافداً بينما مكوّناتُه ممتلئة.
  //   ⑶/⑷ لقطاتٌ قديمة/فرعٌ مختلف — يعالجهما العميل بحرّاسٍ (نسخة عقد + META_STOCK_BRANCH).
  // الحلّ الجذريّ: نستعمل `loadVariantAvailability` — نفسُ المُحمِّل الحاكم الذي يستعمله
  // `posList` أونلاين — فيعطينا `availableBase` نهائياً بكلّ مصادر الحجز (رسميّ + إلكترونيّ +
  // بكج). نلتقط جميعَ variants الكتالوج الفعّالة كي تظهر البكجاتُ أيضاً.
  const allVariantRows = await db
    .select({ variantId: productVariants.id })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(products.isActive, true),
        eq(productVariants.isActive, true),
        sql`(${products.isService} = TRUE OR ${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('SALE_ONLY', 'SALE_AND_MATERIAL'))`,
      ),
    );
  const variantIds = allVariantRows.map((r) => Number(r.variantId));
  if (variantIds.length === 0) return [];

  const availability = await loadVariantAvailability(db, branchId, variantIds);
  const rows: OfflineStockRow[] = [];
  for (const variantId of variantIds) {
    const a = availability.get(variantId);
    if (!a) continue;
    // الخدمة: لا رصيدَ لها ولا معنى للحجز — نتخطّاها (POS يعاملها لا-محدودة).
    if (a.isService) continue;
    rows.push({
      variantId,
      qty: a.onHandBase,
      reservedBase: a.reservedBase,
      availableBase: a.availableBase,
      isBundle: a.isBundle,
    });
  }
  return rows;
}

export async function buildCustomersSnapshot(
  opts: OfflineSnapshotScopeOptions = {},
): Promise<OfflineCustomersSnapshot> {
  const db = requireDbOrThrow();
  const includePhones = opts.includePhones !== false;
  const branchPred = customerBranchPredicate(opts.branchId);
  const [version, rows] = await Promise.all([
    customersVersionPart(db, opts),
    db
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        defaultPriceTier: customers.defaultPriceTier,
      })
      .from(customers)
      .where(branchPred ? and(eq(customers.isActive, true), branchPred) : eq(customers.isActive, true)),
  ]);
  return {
    version,
    rows: rows.map((r) => {
      const phone = includePhones ? r.phone : null;
      return {
        id: Number(r.id),
        name: r.name,
        phone,
        defaultPriceTier: (r.defaultPriceTier as OfflinePriceTier | null) ?? null,
        searchText: normalizeSearchText([r.name, phone].filter(Boolean).join(" ")),
      };
    }),
  };
}
