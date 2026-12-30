// بحث البيانات الرئيسية العابرة للفروع: المنتجات (+الباركود) والعملاء والموردون.
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { branchStock, customers, productPrices, productUnits, productVariants, products, suppliers } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { escLike } from "../../lib/sqlLike";
import { normalizeSearchText } from "../../../shared/searchNormalize";
import { phoneSuffix10 } from "../../lib/phone";
import type { SearchKind, SearchResult } from "./types";

// ────────────────────────────── المنتجات + الوحدات + الباركود ──────────────────────────────

async function searchProducts(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null = null,
): Promise<SearchResult[]> {
  // نحاول حلّ هوية المنتج قبل تصنيف الاستعلام. باركودات الموردين ليست محصورة في EAN:
  // قد تكون قصيرة مثل 10095، أو Code39/128 حروفية، أو تبدأ بـ+؛ وتصنيفها كوثيقة/نص/هاتف
  // لا يجوز أن يحجب المنتج. الوثائق والعملاء يبقون يعملون بالتوازي في المُنسّق.
  const { resolveBarcodeOwnerResult } = await import("../catalog/barcodeAliases");
  // حتى الرمز الحرفي الخالص قد يكون باركوداً؛ المفتاح المولد يجعل فحص الإرث مفهرساً.
  const resolution = await resolveBarcodeOwnerResult(db, query);
  const owner = resolution.status === "FOUND" ? resolution.owner : null;
  if (resolution.status === "AMBIGUOUS") return [];
  if (owner) {
    const rows = await db
      .select({
        unitId: productUnits.id,
        variantId: productVariants.id,
        productId: products.id,
        productName: products.name,
        variantName: productVariants.variantName,
        sku: productVariants.sku,
        unitName: productUnits.unitName,
        barcode: productUnits.barcode,
        variantActive: productVariants.isActive,
        unitActive: productUnits.isActive,
        productType: products.productType,
        isService: products.isService,
        stockUsage: products.stockUsage,
      })
      .from(productUnits)
      .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(productUnits.id, owner.productUnitId), eq(products.isActive, true)))
      .limit(limit);

    if (rows.length > 0) {
      // إثراء تشغيلي: جلب سعر المفرد ورصيد الفرع الحالي
      const [priceRow] = await db
        .select({ price: productPrices.price })
        .from(productPrices)
        .where(and(eq(productPrices.productUnitId, owner.productUnitId), eq(productPrices.priceTier, "RETAIL")))
        .limit(1);

      let stockQuantity: number | null = null;
      if (scopedBranchId !== null) {
        const [stockRow] = await db
          .select({ quantity: branchStock.quantity })
          .from(branchStock)
          .where(and(eq(branchStock.variantId, owner.variantId), eq(branchStock.branchId, scopedBranchId)))
          .limit(1);
        if (stockRow?.quantity != null) stockQuantity = stockRow.quantity;
      }

      return rows.map((r) => {
        const metaParts: string[] = [];
        if (priceRow?.price != null) {
          const p = Math.round(Number(priceRow.price));
          metaParts.push(`${p.toLocaleString("en-US")} د.ع`);
        }
        if (stockQuantity !== null) {
          metaParts.push(`الرصيد: ${stockQuantity}`);
        }
        if (r.barcode) {
          metaParts.push(r.barcode);
        }

        const isPosSellableUnit =
          Boolean(r.variantActive) &&
          Boolean(r.unitActive) &&
          (r.productType == null || (r.productType !== "PRINT_SERVICE" && r.productType !== "DIGITAL_CARD")) &&
          (Boolean(r.isService) ||
            r.stockUsage == null ||
            r.stockUsage === "SALE_ONLY" ||
            r.stockUsage === "SALE_AND_MATERIAL");
        const resolvedPosBarcode = isPosSellableUnit ? (r.barcode?.trim() || query.trim() || null) : null;

        return {
          type: "PRODUCT" as const,
          id: r.productId,
          title: r.variantName ? `${r.productName} — ${r.variantName}` : r.productName,
          subtitle: `${r.sku} · ${r.unitName}`,
          meta: metaParts.length > 0 ? metaParts.join(" · ") : r.barcode,
          barcode: resolvedPosBarcode,
          // وجهة الـhub مع q (يُحمِّل الصفّ في القائمة الخادمية) + focus (يُبرزه ويمرّر إليه).
          route: `/inventory?tab=products&q=${encodeURIComponent(query)}&focus=${r.productId}`,
          rank: 0,
        };
      });
    }
  }

  if (kind === "BARCODE") {
    // محاولة أخيرة عند مسح باركود: هل يطابق SKU لمنتج؟
    const skuRows = await db
      .select({
        variantId: productVariants.id,
        productId: products.id,
        productName: products.name,
        variantName: productVariants.variantName,
        sku: productVariants.sku,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(products.isActive, true), eq(productVariants.sku, query)))
      .limit(limit);

    if (skuRows.length > 0) {
      const r = skuRows[0];
      let stockPart = "";
      if (scopedBranchId !== null) {
        const [stockRow] = await db
          .select({ quantity: branchStock.quantity })
          .from(branchStock)
          .where(and(eq(branchStock.variantId, r.variantId), eq(branchStock.branchId, scopedBranchId)))
          .limit(1);
        if (stockRow?.quantity != null) stockPart = `الرصيد: ${stockRow.quantity} · `;
      }
      return [{
        type: "PRODUCT" as const,
        id: r.productId,
        title: r.variantName ? `${r.productName} — ${r.variantName}` : r.productName,
        subtitle: `${r.sku} (مطابقة رمز SKU)`,
        meta: `${stockPart}${r.sku}`,
        barcode: null,
        route: `/inventory?tab=products&q=${encodeURIComponent(query)}&focus=${r.productId}`,
        rank: 0,
      }];
    }
    return [];
  }
  if (kind === "PHONE" || kind === "DOC_NUMBER") return []; // المنتجات لا تُطابِق هاتفاً ولا رقم وثيقة

  const like_ = `%${escLike(query)}%`;
  const normQuery = normalizeSearchText(query);
  const normLike = normQuery ? `%${escLike(normQuery)}%` : like_;
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      sku: productVariants.sku,
    })
    .from(products)
    .leftJoin(productVariants, eq(productVariants.productId, products.id))
    .where(and(
      eq(products.isActive, true),
      or(
        sql`${products.searchNorm} LIKE ${normLike} ESCAPE '!'`,
        sql`${products.name} LIKE ${like_} ESCAPE '!'`,
        sql`${productVariants.sku} LIKE ${like_} ESCAPE '!'`,
        sql`${productVariants.variantName} LIKE ${like_} ESCAPE '!'`,
      ),
    ))
    .orderBy(asc(products.name), desc(products.id))
    .limit(Math.min(limit * 5, 100));

  // dedupe بـid (المنتج له عدة متغيّرات).
  const seen = new Set<number>();
  const out: SearchResult[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push({
      type: "PRODUCT",
      id: r.id,
      title: r.name,
      subtitle: r.sku ?? null,
      meta: null,
      barcode: null,
      route: `/inventory?tab=products&q=${encodeURIComponent(query)}&focus=${r.id}`,
      rank: r.name.toLowerCase().startsWith(query.toLowerCase()) ? 1 : 2,
    });
    if (out.length >= limit) break;
  }
  return out;
}

// ────────────────────────────── العملاء ──────────────────────────────

async function searchCustomers(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
): Promise<SearchResult[]> {
  if (kind === "BARCODE" && !/^\d{7,14}$/.test(query)) return []; // الباركود غير العددي ليس عميلاً
  if (kind === "DOC_NUMBER" && !/^\d+$/.test(query)) return []; // مُعرّف وثيقة كامل ⇒ ليس عميلاً

  const prefixLike = `${escLike(query)}%`;
  // D2 (١/٧): الاسم يُطابَق عبر searchNorm المُطبَّع عربياً (نفس نمط شاشة العملاء).
  const likeFolded = `%${escLike(normalizeSearchText(query))}%`;
  const sfx = phoneSuffix10(query);

  const orConds =
    kind === "PHONE"
      ? []
      : [
          sql`coalesce(${customers.searchNorm}, '') LIKE ${likeFolded} ESCAPE '!'`,
          sql`${customers.legacyCode} LIKE ${prefixLike} ESCAPE '!'`,
        ];

  if (sfx) {
    const phoneExactVariants = Array.from(
      new Set([query, sfx, `0${sfx}`, `+964${sfx}`, `964${sfx}`, `00964${sfx}`]),
    );
    const sfxTail = `%${escLike(sfx)}`;
    orConds.push(
      inArray(customers.phone, phoneExactVariants),
      inArray(customers.whatsapp, phoneExactVariants),
      sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
    );
  } else if (/\d{3,}/.test(query)) {
    orConds.push(
      sql`${customers.phone} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${prefixLike} ESCAPE '!'`,
    );
  }

  const conds = [
    eq(customers.isActive, true),
    or(...orConds),
  ];
  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      whatsapp: customers.whatsapp,
      address: customers.address,
      city: customers.city,
      legacyCode: customers.legacyCode,
      balance: customers.currentBalance,
    })
    .from(customers)
    .where(and(...conds))
    .orderBy(asc(customers.name), desc(customers.id))
    .limit(limit);

  return rows.map((r) => {
    const contactPhone = r.phone || r.whatsapp;
    const location = r.address || r.city;
    const isPhoneMatch = kind === "PHONE" || (sfx && (r.phone?.includes(sfx) || r.whatsapp?.includes(sfx)));
    return {
      type: "CUSTOMER" as const,
      id: r.id,
      title: r.name,
      subtitle: [contactPhone, location].filter(Boolean).join(" · ") || null,
      meta: r.legacyCode ? `قديم: ${r.legacyCode}` : null,
      route: `/customers?tab=list&q=${encodeURIComponent(query)}&focus=${r.id}`,
      rank: isPhoneMatch ? 0 : r.name.toLowerCase().startsWith(query.toLowerCase()) ? 1 : 2,
    };
  });
}

// ────────────────────────────── الموردين ──────────────────────────────

async function searchSuppliers(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
): Promise<SearchResult[]> {
  if (kind === "BARCODE") return [];
  if (kind === "DOC_NUMBER" && !/^\d+$/.test(query)) return [];

  const prefixLike = `${escLike(query)}%`;
  // D2 (١/٧): الاسم يُطابَق عبر searchNorm المُطبَّع عربياً (نفس نمط شاشة الموردين).
  const likeFolded = `%${escLike(normalizeSearchText(query))}%`;
  const sfx = phoneSuffix10(query);
  const orConds =
    kind === "PHONE"
      ? []
      : [
          sql`coalesce(${suppliers.searchNorm}, '') LIKE ${likeFolded} ESCAPE '!'`,
          sql`${suppliers.legacyCode} LIKE ${prefixLike} ESCAPE '!'`,
        ];
  if (sfx) {
    const phoneExactVariants = Array.from(
      new Set([query, sfx, `0${sfx}`, `+964${sfx}`, `964${sfx}`, `00964${sfx}`]),
    );
    const sfxTail = `%${escLike(sfx)}`;
    orConds.push(
      inArray(suppliers.phone, phoneExactVariants),
      inArray(suppliers.whatsapp, phoneExactVariants),
      sql`${suppliers.phone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${suppliers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${suppliers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${suppliers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
    );
  } else if (/\d{3,}/.test(query)) {
    orConds.push(
      sql`${suppliers.phone} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${suppliers.phone2} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${suppliers.phone3} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${suppliers.whatsapp} LIKE ${prefixLike} ESCAPE '!'`,
    );
  }

  const rows = await db
    .select({
      id: suppliers.id,
      name: suppliers.name,
      phone: suppliers.phone,
      whatsapp: suppliers.whatsapp,
      city: suppliers.city,
      legacyCode: suppliers.legacyCode,
    })
    .from(suppliers)
    .where(and(eq(suppliers.isActive, true), or(...orConds)))
    .orderBy(asc(suppliers.name), desc(suppliers.id))
    .limit(limit);

  return rows.map((r) => ({
    type: "SUPPLIER" as const,
    id: r.id,
    title: r.name,
    subtitle: [r.phone || r.whatsapp, r.city].filter(Boolean).join(" · ") || null,
    meta: r.legacyCode ? `قديم: ${r.legacyCode}` : null,
    route: `/suppliers/${r.id}/edit`,
    rank:
      kind === "PHONE"
        ? 0
        : r.name.toLowerCase().startsWith(query.toLowerCase())
          ? 1
          : 2,
  }));
}


export { searchProducts, searchCustomers, searchSuppliers };
