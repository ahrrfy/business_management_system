// قراءات شاشة الشراء.
import Decimal from "decimal.js";
import { and, desc, eq, gt, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import {
  branchStock,
  productUnits,
  productVariants,
  products,
  purchaseOrderItems,
  purchaseOrders,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, round2 } from "../money";
import { buildCatalogSearchOrder, buildCatalogSearchWhere } from "./search";

// Codex #163 P2 (Filter bundles out before stock movements): البكج بلا مخزون ذاتي ⇒ إضافته إلى
// أمر شراء تفشل عند الاستلام في `applyMovement` (يرفض تحريك مخزون البكج مباشرةً). نستبعده هنا
// كي لا يظهر في المنتقيات أصلاً بدل التعثّر متأخّراً بعد جهد إدخال. وكذلك بضاعة الأمانة تُودع عبر مسار الإيداع.
const purchasableActive = and(
  eq(products.isActive, true),
  eq(productVariants.isActive, true),
  eq(productUnits.isActive, true),
  eq(products.isService, false),
  eq(products.isBundle, false),
  eq(products.isConsignment, false),
  sql`(${products.productType} IS NULL OR ${products.productType} <> 'DIGITAL_CARD')`,
);

/** One purchasable line: a (variant × unit) with the variant's last cost (per base) and branch stock.
 *  Distinct from {@link PosRow}: it carries COST, never a sell price, so it must never feed the cashier UI. */
export interface PurchaseRow {
  productId: number;
  productName: string;
  variantId: number;
  variantName: string | null;
  color: string | null;
  size: string | null;
  colorHex?: string | null;
  variantKind?: string | null;
  sku: string;
  productUnitId: number;
  unitName: string;
  conversionFactor: string;
  isBaseUnit: boolean;
  costPriceBase: string; // variant cost per base unit
  stockBase: number;
}

export interface ListForPurchaseOptions {
  unitIds?: number[];
  materialOnly?: boolean;
  stockExpenseOnly?: boolean;
  excludeOperatingSupply?: boolean;
}

/** List purchasable (variant × unit) rows for the purchase-order screen, optionally filtered. */
export async function listForPurchase(
  branchId: number,
  query?: string,
  limit = 50,
  opts?: ListForPurchaseOptions,
): Promise<PurchaseRow[]> {
  const db = getDb();
  if (!db) return [];
  if (opts?.unitIds !== undefined && opts.unitIds.length === 0) return [];
  const conds: SQL[] = [purchasableActive!];
  if (opts?.unitIds && opts.unitIds.length > 0) {
    conds.push(inArray(productUnits.id, opts.unitIds));
  }
  if (opts?.materialOnly) {
    conds.push(sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('MATERIAL_ONLY', 'SALE_AND_MATERIAL'))`);
  }
  if (opts?.stockExpenseOnly) {
    conds.push(sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} = 'OPERATING_SUPPLY')`);
  }
  if (opts?.excludeOperatingSupply) {
    conds.push(sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} <> 'OPERATING_SUPPLY')`);
  }
  const search = buildCatalogSearchWhere(query);
  if (search) conds.push(search);
  const where = and(...conds);
  const effectiveLimit = opts?.unitIds?.length ? Math.max(limit, opts.unitIds.length) : limit;
  const order = search ? buildCatalogSearchOrder(query) : [desc(products.id)];
  const rows = await db
    .select({
      productId: products.id,
      productName: products.name,
      variantId: productVariants.id,
      variantName: productVariants.variantName,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      productUnitId: productUnits.id,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      isBaseUnit: productUnits.isBaseUnit,
      costPriceBase: productVariants.costPrice,
      stockBase: branchStock.quantity,
    })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(branchStock, and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)))
    .where(where)
    .orderBy(...order)
    .limit(effectiveLimit);
  return rows.map((r) => ({
    ...r,
    productId: Number(r.productId),
    variantId: Number(r.variantId),
    productUnitId: Number(r.productUnitId),
    isBaseUnit: !!r.isBaseUnit,
    stockBase: r.stockBase ?? 0,
  }));
}

export async function getCategoryCostStats(input: {
  categoryId: number | null;
  brand?: string | null;
  productType?: string | null;
  excludeProductId?: number;
}): Promise<{
  n: number;
  minCost: number | null;
  maxCost: number | null;
  medianCost: number | null;
}> {
  const db = getDb();
  if (!db) return { n: 0, minCost: null, maxCost: null, medianCost: null };

  const conds: SQL[] = [
    input.categoryId != null
      ? eq(products.categoryId, input.categoryId)
      : isNull(products.categoryId),
    sql`COALESCE(${products.isActive}, TRUE) = TRUE`,
    sql`COALESCE(${products.isConsignment}, FALSE) = FALSE`,
    sql`COALESCE(${products.isBundle}, FALSE) = FALSE`,
    sql`COALESCE(${products.isService}, FALSE) = FALSE`,
    sql`(${products.productType} IS NULL OR ${products.productType} NOT IN ('SERVICE', 'PRINT_SERVICE', 'DIGITAL_CARD'))`,
    sql`COALESCE(${productVariants.isActive}, TRUE) = TRUE`,
    sql`${productVariants.costPrice} > 0`,
  ];
  if (input.excludeProductId) {
    conds.push(ne(products.id, input.excludeProductId));
  }
  if (input.brand && input.brand.trim()) {
    conds.push(eq(products.brand, input.brand.trim()));
  }
  if (input.productType && input.productType.trim()) {
    conds.push(eq(products.productType, input.productType.trim()));
  }

  const rows = await db
    .select({ costPrice: productVariants.costPrice })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(...conds));

  const list = rows
    .map((r) => money(r.costPrice ?? "0"))
    .filter((d) => d.isFinite() && d.gt(0))
    .sort((a, b) => a.comparedTo(b));

  const n = list.length;
  if (n === 0) {
    return { n: 0, minCost: null, maxCost: null, medianCost: null };
  }
  const minCost = round2(list[0]!).toNumber();
  const maxCost = round2(list[n - 1]!).toNumber();
  const mid = Math.floor(n / 2);
  const medianD =
    n % 2 === 0
      ? round2(list[mid - 1]!.plus(list[mid]!).div(2))
      : round2(list[mid]!);
  return { n, minCost, maxCost, medianCost: medianD.toNumber() };
}

export async function getLastPurchaseCostForVariant(
  variantId: number,
  scopedBranchId: number | null,
): Promise<{
  unitCost: string;
  receivedAt: string;
  purchaseOrderId: number;
} | null> {
  const db = getDb();
  if (!db) return null;

  const conds: SQL[] = [
    eq(purchaseOrderItems.variantId, variantId),
    gt(purchaseOrderItems.baseQuantity, 0),
    inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
  ];
  if (scopedBranchId != null) {
    conds.push(eq(purchaseOrders.branchId, scopedBranchId));
  }

  const rows = await db
    .select({
      total: purchaseOrderItems.total,
      baseQty: purchaseOrderItems.baseQuantity,
      at: purchaseOrderItems.createdAt,
      poId: purchaseOrderItems.purchaseOrderId,
    })
    .from(purchaseOrderItems)
    .innerJoin(
      purchaseOrders,
      eq(purchaseOrderItems.purchaseOrderId, purchaseOrders.id),
    )
    .where(and(...conds))
    .orderBy(desc(purchaseOrderItems.createdAt), desc(purchaseOrderItems.id))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  const totalD = money(row.total);
  const baseQtyD = new Decimal(row.baseQty ?? 0);
  if (!totalD.isFinite() || !baseQtyD.isFinite() || baseQtyD.lte(0)) {
    return null;
  }
  const unitCost = round2(totalD.div(baseQtyD));
  return {
    unitCost: unitCost.toFixed(2),
    receivedAt: row.at instanceof Date ? row.at.toISOString() : String(row.at),
    purchaseOrderId: Number(row.poId),
  };
}
