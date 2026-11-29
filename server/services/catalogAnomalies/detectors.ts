/**
 * catalogAnomalies/detectors.ts — نواة الكشف الرجعي عن شذوذ تكلفة/سعر/معامل الكتالوج.
 */
import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { COST_ABOVE_RETAIL_HARD_RATIO, ABS_MAX_CONVERSION_FACTOR } from "../../../shared/priceSanity";
import { baghdadToday } from "../businessDay";

export type LensCode = "L1" | "L2" | "L3" | "L4" | "L5" | "L6";
export type LensSeverity = "blocker" | "warning" | "info";

export interface DetectOptions {
  includeOverridden?: boolean;
  todayYmd?: string;
}

export interface AnomalyFinding {
  variantId: number;
  productId: number;
  sku: string;
  productName: string;
  code: LensCode;
  severity: LensSeverity;
  metrics: Record<string, number | string | null>;
  note: string;
}

type Db = MySql2Database<Record<string, unknown>>;

function notOverriddenSql(code: LensCode, options?: DetectOptions) {
  if (options?.includeOverridden) return sql``;
  const todayYmd = options?.todayYmd ?? baghdadToday();
  return sql`AND NOT EXISTS (
    SELECT 1 FROM catalogAnomalyOverrides cao
    WHERE cao.variantId = v.id
      AND cao.code = ${code}
      AND (cao.excludeUntil IS NULL OR cao.excludeUntil >= ${todayYmd})
  )`;
}

/** L1 — التكلفة >= 5x سعر البيع الأساس (blocker: SINARLINE-class). */
export async function detectL1(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           v.costPrice AS cost,
           (SELECT MIN(pp.price) FROM productPrices pp
            JOIN productUnits pu ON pu.id = pp.productUnitId
            WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') AS baseRetail
    FROM productVariants v
    JOIN products p ON p.id = v.productId
    WHERE v.costPrice > 0
      AND COALESCE(p.isActive, 1) = 1
      AND COALESCE(p.isConsignment, 0) = 0
      AND COALESCE(p.isBundle, 0) = 0
      AND COALESCE(p.isService, 0) = 0
      AND COALESCE(v.isActive, 1) = 1
      AND (SELECT MIN(pp.price) FROM productPrices pp
           JOIN productUnits pu ON pu.id = pp.productUnitId
           WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') > 0
      AND v.costPrice >= ${COST_ABOVE_RETAIL_HARD_RATIO} * (
        SELECT MIN(pp.price) FROM productPrices pp
        JOIN productUnits pu ON pu.id = pp.productUnitId
        WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL'
      )
      ${notOverriddenSql("L1", options)}
    ORDER BY v.costPrice / NULLIF((
      SELECT MIN(pp.price) FROM productPrices pp
      JOIN productUnits pu ON pu.id = pp.productUnitId
      WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL'
    ), 0) DESC
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; cost: string; baseRetail: string | null }>, unknown])[0];
  return list.map((r) => {
    const cost = Number(r.cost);
    const retail = Number(r.baseRetail ?? 0);
    const ratio = retail > 0 ? cost / retail : 0;
    return {
      variantId: r.vid,
      productId: r.pid,
      sku: r.sku,
      productName: r.name,
      code: "L1" as const,
      severity: "blocker" as const,
      metrics: { cost, retail, ratio: Math.round(ratio * 100) / 100 },
      note: `التكلفة (${cost.toLocaleString("en-US")}) >= ${COST_ABOVE_RETAIL_HARD_RATIO}x سعر البيع (${retail.toLocaleString("en-US")}) بنسبة ${ratio.toFixed(2)}x - خطا ادخال محتمل.`,
    };
  });
}

/** L2 — التكلفة > سعر البيع الأساس بأقل من 5x (warning). */
export async function detectL2(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           v.costPrice AS cost,
           (SELECT MIN(pp.price) FROM productPrices pp
            JOIN productUnits pu ON pu.id = pp.productUnitId
            WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') AS baseRetail
    FROM productVariants v
    JOIN products p ON p.id = v.productId
    WHERE v.costPrice > 0
      AND COALESCE(p.isActive, 1) = 1
      AND COALESCE(p.isConsignment, 0) = 0
      AND COALESCE(p.isBundle, 0) = 0
      AND COALESCE(p.isService, 0) = 0
      AND COALESCE(v.isActive, 1) = 1
      AND (SELECT MIN(pp.price) FROM productPrices pp
           JOIN productUnits pu ON pu.id = pp.productUnitId
           WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') > 0
      AND v.costPrice > (
        SELECT MIN(pp.price) FROM productPrices pp
        JOIN productUnits pu ON pu.id = pp.productUnitId
        WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL'
      )
      AND v.costPrice < ${COST_ABOVE_RETAIL_HARD_RATIO} * (
        SELECT MIN(pp.price) FROM productPrices pp
        JOIN productUnits pu ON pu.id = pp.productUnitId
        WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL'
      )
      ${notOverriddenSql("L2", options)}
    ORDER BY v.costPrice / (
      SELECT MIN(pp.price) FROM productPrices pp
      JOIN productUnits pu ON pu.id = pp.productUnitId
      WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL'
    ) DESC
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; cost: string; baseRetail: string | null }>, unknown])[0];
  return list.map((r) => {
    const cost = Number(r.cost);
    const retail = Number(r.baseRetail ?? 0);
    const ratio = retail > 0 ? cost / retail : 0;
    return {
      variantId: r.vid,
      productId: r.pid,
      sku: r.sku,
      productName: r.name,
      code: "L2" as const,
      severity: "warning" as const,
      metrics: { cost, retail, ratio: Math.round(ratio * 100) / 100 },
      note: `بيع بخسارة - التكلفة (${cost.toLocaleString("en-US")}) > سعر البيع (${retail.toLocaleString("en-US")}) بنسبة ${ratio.toFixed(2)}x.`,
    };
  });
}

/** L3 — التكلفة تساوي سعر البيع الأساس (info: هامش صفر). */
export async function detectL3(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           v.costPrice AS cost,
           (SELECT MIN(pp.price) FROM productPrices pp
            JOIN productUnits pu ON pu.id = pp.productUnitId
            WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') AS baseRetail
    FROM productVariants v
    JOIN products p ON p.id = v.productId
    WHERE v.costPrice > 0
      AND COALESCE(p.isActive, 1) = 1
      AND COALESCE(p.isConsignment, 0) = 0
      AND COALESCE(p.isBundle, 0) = 0
      AND COALESCE(p.isService, 0) = 0
      AND COALESCE(v.isActive, 1) = 1
      AND (SELECT MIN(pp.price) FROM productPrices pp
           JOIN productUnits pu ON pu.id = pp.productUnitId
           WHERE pu.variantId = v.id AND pu.isBaseUnit = 1 AND COALESCE(pu.isActive, 1) = 1 AND pp.priceTier = 'RETAIL') = v.costPrice
      ${notOverriddenSql("L3", options)}
    ORDER BY p.id
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; cost: string; baseRetail: string | null }>, unknown])[0];
  return list.map((r) => ({
    variantId: r.vid,
    productId: r.pid,
    sku: r.sku,
    productName: r.name,
    code: "L3" as const,
    severity: "info" as const,
    metrics: { cost: Number(r.cost), retail: Number(r.baseRetail ?? 0), ratio: 1 },
    note: `التكلفة = سعر البيع (${r.cost}). قد تكون تصفية مقصودة او نسخا خاطئا وقت الادخال.`,
  }));
}

/** L4 — تكلفة صفر مع نشاط (مخزون أو بيع مسجل غير ملغى/مستبدل). */
export async function detectL4(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           v.costPrice AS cost,
           (SELECT COUNT(*) FROM invoiceItems ii
            JOIN invoices inv ON inv.id = ii.invoiceId
            WHERE ii.variantId = v.id AND inv.invoiceStatus NOT IN ('CANCELLED', 'SUPERSEDED')) AS salesCount,
           (SELECT COALESCE(SUM(bs.quantity), 0) FROM branchStock bs WHERE bs.variantId = v.id) AS totalStock
    FROM productVariants v
    JOIN products p ON p.id = v.productId
    WHERE (v.costPrice IS NULL OR v.costPrice = 0)
      AND COALESCE(p.isActive, 1) = 1
      AND COALESCE(p.isConsignment, 0) = 0
      AND COALESCE(p.isBundle, 0) = 0
      AND COALESCE(p.isService, 0) = 0
      AND COALESCE(v.isActive, 1) = 1
      AND (
        (SELECT COUNT(*) FROM invoiceItems ii
         JOIN invoices inv ON inv.id = ii.invoiceId
         WHERE ii.variantId = v.id AND inv.invoiceStatus NOT IN ('CANCELLED', 'SUPERSEDED')) > 0
        OR (SELECT COALESCE(SUM(bs.quantity), 0) FROM branchStock bs WHERE bs.variantId = v.id) > 0
      )
      ${notOverriddenSql("L4", options)}
    ORDER BY (SELECT COUNT(*) FROM invoiceItems ii
              JOIN invoices inv ON inv.id = ii.invoiceId
              WHERE ii.variantId = v.id AND inv.invoiceStatus NOT IN ('CANCELLED', 'SUPERSEDED')) DESC
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; cost: string | null; salesCount: number; totalStock: number }>, unknown])[0];
  return list.map((r) => ({
    variantId: r.vid,
    productId: r.pid,
    sku: r.sku,
    productName: r.name,
    code: "L4" as const,
    severity: "warning" as const,
    metrics: { cost: 0, salesCount: Number(r.salesCount), totalStock: Number(r.totalStock) },
    note: `تكلفة صفر مع نشاط: ${r.salesCount} بيعة، ${r.totalStock} مخزون. COGS مضخم - كل بيعة ربح وهمي 100%.`,
  }));
}

/** L5 — معامل تحويل شاذ (<= 1 لغير الأساس، > 10000). */
export async function detectL5(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           u.id AS uid, u.unitName, u.conversionFactor AS factor
    FROM productUnits u
    JOIN productVariants v ON v.id = u.variantId
    JOIN products p ON p.id = v.productId
    WHERE COALESCE(u.isBaseUnit, 0) = 0
      AND COALESCE(u.isActive, 1) = 1
      AND COALESCE(v.isActive, 1) = 1
      AND COALESCE(p.isActive, 1) = 1
      AND (u.conversionFactor <= 1 OR u.conversionFactor > ${ABS_MAX_CONVERSION_FACTOR})
      ${notOverriddenSql("L5", options)}
    ORDER BY u.conversionFactor DESC
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; uid: number; unitName: string; factor: string }>, unknown])[0];
  return list.map((r) => {
    const factor = Number(r.factor);
    const isBroken = factor <= 1;
    return {
      variantId: r.vid,
      productId: r.pid,
      sku: r.sku,
      productName: r.name,
      code: "L5" as const,
      severity: (isBroken ? "blocker" : "warning") as LensSeverity,
      metrics: { factor, unitId: r.uid, unitName: r.unitName },
      note: isBroken
        ? `الوحدة «${r.unitName}» غير اساس بمعامل ${factor} - تكرار للاساس يخدع حسابات المخزون.`
        : `الوحدة «${r.unitName}» بمعامل ${factor.toLocaleString("en-US")} - قيمة غير معتادة، راجعها.`,
    };
  });
}

/** L6 — تكلفة الوحدة (baseCost * factor) > سعر الوحدة. */
export async function detectL6(db: Db, limit = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const rows = await db.execute(sql`
    SELECT p.id AS pid, v.id AS vid, v.sku, p.name,
           u.id AS uid, u.unitName, u.conversionFactor AS factor,
           v.costPrice AS baseCost, pp.price AS unitRetail
    FROM productUnits u
    JOIN productVariants v ON v.id = u.variantId
    JOIN products p ON p.id = v.productId
    JOIN productPrices pp ON pp.productUnitId = u.id AND pp.priceTier = 'RETAIL'
    WHERE COALESCE(u.isBaseUnit, 0) = 0
      AND COALESCE(u.isActive, 1) = 1
      AND COALESCE(v.isActive, 1) = 1
      AND COALESCE(p.isActive, 1) = 1
      AND COALESCE(p.isConsignment, 0) = 0
      AND COALESCE(p.isBundle, 0) = 0
      AND COALESCE(p.isService, 0) = 0
      AND v.costPrice > 0
      AND pp.price > 0
      AND v.costPrice * u.conversionFactor > pp.price
      ${notOverriddenSql("L6", options)}
    ORDER BY (v.costPrice * u.conversionFactor) / pp.price DESC
    LIMIT ${limit}
  `);
  const list = (rows as unknown as [Array<{ pid: number; vid: number; sku: string; name: string; uid: number; unitName: string; factor: string; baseCost: string; unitRetail: string }>, unknown])[0];
  return list.map((r) => {
    const factor = Number(r.factor);
    const baseCost = Number(r.baseCost);
    const unitRetail = Number(r.unitRetail);
    const unitCost = baseCost * factor;
    const ratio = unitRetail > 0 ? unitCost / unitRetail : 0;
    const severity: LensSeverity = ratio >= 2 ? "blocker" : "warning";
    return {
      variantId: r.vid,
      productId: r.pid,
      sku: r.sku,
      productName: r.name,
      code: "L6" as const,
      severity,
      metrics: { baseCost, factor, unitCost, unitRetail, ratio: Math.round(ratio * 100) / 100, unitId: r.uid, unitName: r.unitName },
      note: `تكلفة «${r.unitName}» = ${baseCost}x${factor.toLocaleString("en-US")} = ${unitCost.toLocaleString("en-US")} > سعرها ${unitRetail.toLocaleString("en-US")} بنسبة ${ratio.toFixed(2)}x.`,
    };
  });
}

export async function detectAll(db: Db, limitPerLens = 200, options?: DetectOptions): Promise<AnomalyFinding[]> {
  const results = await Promise.all([
    detectL1(db, limitPerLens, options),
    detectL2(db, limitPerLens, options),
    detectL3(db, limitPerLens, options),
    detectL4(db, limitPerLens, options),
    detectL5(db, limitPerLens, options),
    detectL6(db, limitPerLens, options),
  ]);
  return results.flat();
}

export async function loadActiveAnomalyOverrides(
  db: Db,
  variantIds: number[],
  todayYmd = baghdadToday(),
): Promise<Map<string, { kind: string; excludeUntil: Date | string | null }>> {
  const map = new Map<string, { kind: string; excludeUntil: Date | string | null }>();
  if (variantIds.length === 0) return map;
  const uniqueIds = Array.from(new Set(variantIds));
  const rows = await db.execute(sql`
    SELECT variantId, code, kind, excludeUntil
    FROM catalogAnomalyOverrides
    WHERE variantId IN (${sql.join(uniqueIds.map((id) => sql`${id}`), sql`, `)})
      AND (excludeUntil IS NULL OR excludeUntil >= ${todayYmd})
  `);
  const overrides = (rows as unknown as [Array<{ variantId: number; code: string; kind: string; excludeUntil: Date | string | null }>, unknown])[0];
  for (const o of overrides) {
    map.set(`${o.variantId}:${o.code}`, { kind: o.kind, excludeUntil: o.excludeUntil });
  }
  return map;
}

export async function countActiveAnomalyOverrides(
  db: Db,
  opts: { codes?: LensCode[]; canViewCost: boolean; todayYmd?: string },
): Promise<number> {
  const todayYmd = opts.todayYmd ?? baghdadToday();
  const allowedCodes = (opts.codes && opts.codes.length > 0
    ? opts.codes
    : (["L1", "L2", "L3", "L4", "L5", "L6"] as LensCode[])
  ).filter((c) => opts.canViewCost || c === "L5");
  if (allowedCodes.length === 0) return 0;
  const rows = await db.execute(sql`
    SELECT COUNT(*) AS cnt
    FROM catalogAnomalyOverrides cao
    JOIN productVariants v ON v.id = cao.variantId
    JOIN products p ON p.id = v.productId
    WHERE COALESCE(v.isActive, 1) = 1
      AND COALESCE(p.isActive, 1) = 1
      AND cao.code IN (${sql.join(allowedCodes.map((c) => sql`${c}`), sql`, `)})
      AND (cao.excludeUntil IS NULL OR cao.excludeUntil >= ${todayYmd})
  `);
  const list = (rows as unknown as [Array<{ cnt: number | string }>, unknown])[0];
  return Number(list[0]?.cnt ?? 0);
}
