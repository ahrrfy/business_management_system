// تقارير المخزون التشغيلية (للقراءة فقط) — تحويل المخزون من «عرض كميات» إلى «قرارات».
//  • getDeadStockValue: أصناف راكدة (لا بيع منذ N يوماً) بقيمة مخزونها ⇒ رأس مال مجمّد يجب تحريره.
//  • getReorderRisk: مبيعات عالية + مخزون عند/تحت حدّ الطلب ⇒ اطلب عاجلاً قبل النفاد.
//  • getStocktakeVariance: فروقات الجرد المعتمدة (stocktakeDecisions) حسب الفرع/الموظف/التاريخ.
//
// ⚠️ أسماء أعمدة DB الخام: invoices.invoiceStatus · stocktakeSessions.stocktakeStatus.
// مرساة «اليوم» UTC_DATE(). كل الأموال نصّاً decimal (§٥). تسمية المتغيّر: variantName → لون/قياس → sku.
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import Decimal from "decimal.js";
import { money, toDbMoney } from "./money";
import { VOIDED_INVOICE_STATUSES } from "@shared/invoiceStatus";

const VOIDED_STATUS_SQL = sql`(${sql.join(VOIDED_INVOICE_STATUSES.map((status) => sql`${status}`), sql`, `)})`;

function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

const VARIANT_LABEL = sql`COALESCE(v.variantName, NULLIF(TRIM(CONCAT_WS(' ', v.color, v.size)), ''), v.sku)`;

/* ============================ المخزون الراكد عالي القيمة ============================ */

export interface DeadStockRow {
  variantId: number;
  productName: string;
  variantLabel: string;
  categoryName: string | null;
  qtyInStock: string;
  costPrice: string;
  stockValue: string;
  lastSaleDate: string | null;
  daysSinceLastSale: number | null;
}

export interface DeadStockResult {
  rows: DeadStockRow[];
  summary: { count: number; totalValue: string };
}

/** أصناف لها رصيد موجب بلا بيع منذ `sinceDays` يوماً، مرتّبة بقيمة المخزون (الأعلى تجميداً أولاً). */
export async function getDeadStockValue(
  opts: { branchId?: number; sinceDays?: number; limit?: number } = {},
): Promise<DeadStockResult> {
  const empty: DeadStockResult = { rows: [], summary: { count: 0, totalValue: "0" } };
  const db = getDb();
  if (!db) return empty;
  const sinceDays = Math.max(1, Math.min(730, opts.sinceDays ?? 90));
  const limit = Math.max(1, Math.min(2000, opts.limit ?? 300));
  const branchStk = opts.branchId ? sql`AND bs.branchId = ${opts.branchId}` : sql``;
  const branchSale = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;

  const scope = sql`
      SELECT
        v.id AS variantId,
        p.name AS productName,
        ${VARIANT_LABEL} AS variantLabel,
        c.name AS categoryName,
        CAST(COALESCE(stk.qty, 0) AS CHAR) AS qtyInStock,
        CAST(v.costPrice AS CHAR) AS costPrice,
        CAST(COALESCE(stk.qty, 0) * v.costPrice AS CHAR) AS stockValue,
        DATE_FORMAT(sa.lastSale, '%Y-%m-%d') AS lastSaleDate,
        CASE WHEN sa.lastSale IS NULL THEN NULL ELSE DATEDIFF(UTC_DATE(), DATE(sa.lastSale)) END AS daysSinceLastSale
      FROM productVariants v
      JOIN products p ON p.id = v.productId
      LEFT JOIN categories c ON c.id = p.categoryId
      LEFT JOIN (
        SELECT bs.variantId, SUM(bs.quantity) AS qty
        FROM branchStock bs WHERE 1 = 1 ${branchStk} GROUP BY bs.variantId
      ) stk ON stk.variantId = v.id
      LEFT JOIN (
        SELECT ii.variantId, MAX(i.invoiceDate) AS lastSale
        FROM invoiceItems ii
        JOIN invoices i ON i.id = ii.invoiceId AND i.invoiceStatus NOT IN ${VOIDED_STATUS_SQL} ${branchSale}
        WHERE ii.baseQuantity > COALESCE(ii.returnedBaseQuantity, 0)
        GROUP BY ii.variantId
      ) sa ON sa.variantId = v.id
      WHERE v.isActive = TRUE AND COALESCE(p.isActive, TRUE) = TRUE
        AND COALESCE(p.isConsignment, FALSE) = FALSE
        AND COALESCE(p.isService, FALSE) = FALSE
        AND COALESCE(p.isBundle, FALSE) = FALSE
        AND COALESCE(stk.qty, 0) > 0
        AND (sa.lastSale IS NULL OR DATEDIFF(UTC_DATE(), DATE(sa.lastSale)) >= ${sinceDays})
  `;
  const raw = rowsOf(await db.execute(sql`${scope} ORDER BY (COALESCE(stk.qty, 0) * v.costPrice) DESC, v.id ASC LIMIT ${limit}`));
  const summary = rowsOf(await db.execute(sql`
    SELECT COUNT(*) AS count, CAST(COALESCE(SUM(CAST(scoped.stockValue AS DECIMAL(30,6))), 0) AS CHAR) AS totalValue
    FROM (${scope}) scoped
  `))[0] ?? {};

  const rows: DeadStockRow[] = raw.map((r) => {
    return {
      variantId: Number(r.variantId),
      productName: String(r.productName ?? ""),
      variantLabel: String(r.variantLabel ?? ""),
      categoryName: r.categoryName ?? null,
      qtyInStock: new Decimal(String(r.qtyInStock ?? "0")).toFixed(),
      costPrice: toDbMoney(money(r.costPrice ?? 0)),
      stockValue: toDbMoney(money(r.stockValue ?? 0)),
      lastSaleDate: r.lastSaleDate ?? null,
      daysSinceLastSale: r.daysSinceLastSale == null ? null : Number(r.daysSinceLastSale),
    };
  });

  return { rows, summary: { count: Number(summary.count ?? 0), totalValue: toDbMoney(money(summary.totalValue ?? 0)) } };
}

/* ============================ خطر النفاد (مبيعات عالية + مخزون منخفض) ============================ */

export interface ReorderRiskRow {
  variantId: number;
  productName: string;
  variantLabel: string;
  categoryName: string | null;
  qtyInStock: string;
  threshold: number;
  qtySoldRecent: string;
  /** أيام التغطية المتوقّعة بالرصيد الحالي (الرصيد ÷ معدّل البيع اليومي)؛ 0 إن نفد. */
  coverDays: number | null;
}

export interface ReorderRiskResult {
  rows: ReorderRiskRow[];
  summary: { count: number };
}

/** أصناف بِيعت بكثرة خلال `sinceDays` ورصيدها عند/تحت حدّ الطلب ⇒ مرشّحة لإعادة طلب عاجل. */
export async function getReorderRisk(
  opts: { branchId?: number; sinceDays?: number; limit?: number } = {},
): Promise<ReorderRiskResult> {
  const db = getDb();
  if (!db) return { rows: [], summary: { count: 0 } };
  const sinceDays = Math.max(1, Math.min(365, opts.sinceDays ?? 30));
  const limit = Math.max(1, Math.min(2000, opts.limit ?? 300));
  const branchStk = opts.branchId ? sql`AND bs.branchId = ${opts.branchId}` : sql``;
  const branchSale = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;
  const vbtJoin = opts.branchId
    ? sql`LEFT JOIN variantBranchThresholds vbt ON vbt.variantId = v.id AND vbt.branchId = ${opts.branchId}`
    : sql`LEFT JOIN variantBranchThresholds vbt ON 1 = 0`;
  const effThreshold = sql`GREATEST(COALESCE(vbt.minStock, v.minStock, 0), COALESCE(vbt.reorderPoint, v.reorderPoint, 0))`;

  const scope = sql`
      SELECT
        v.id AS variantId,
        p.name AS productName,
        ${VARIANT_LABEL} AS variantLabel,
        c.name AS categoryName,
        CAST(COALESCE(stk.qty, 0) AS CHAR) AS qtyInStock,
        ${effThreshold} AS threshold,
        CAST(COALESCE(sold.qty, 0) AS CHAR) AS qtySoldRecent
      FROM productVariants v
      JOIN products p ON p.id = v.productId
      LEFT JOIN categories c ON c.id = p.categoryId
      ${vbtJoin}
      LEFT JOIN (
        SELECT bs.variantId, SUM(bs.quantity) AS qty
        FROM branchStock bs WHERE 1 = 1 ${branchStk} GROUP BY bs.variantId
      ) stk ON stk.variantId = v.id
      JOIN (
        SELECT ii.variantId, SUM(ii.baseQuantity - ii.returnedBaseQuantity) AS qty
        FROM invoiceItems ii
        JOIN invoices i ON i.id = ii.invoiceId
          AND i.invoiceStatus NOT IN ${VOIDED_STATUS_SQL}
          AND i.invoiceDate >= DATE_SUB(UTC_DATE(), INTERVAL ${sinceDays} DAY) ${branchSale}
        GROUP BY ii.variantId
        HAVING qty > 0
      ) sold ON sold.variantId = v.id
      WHERE v.isActive = TRUE AND COALESCE(p.isActive, TRUE) = TRUE
        AND COALESCE(p.isConsignment, FALSE) = FALSE
        AND COALESCE(p.isService, FALSE) = FALSE
        AND COALESCE(p.isBundle, FALSE) = FALSE
        AND COALESCE(stk.qty, 0) <= ${effThreshold}
  `;
  const raw = rowsOf(await db.execute(sql`${scope} ORDER BY sold.qty DESC, v.id ASC LIMIT ${limit}`));
  const summary = rowsOf(await db.execute(sql`SELECT COUNT(*) AS count FROM (${scope}) scoped`))[0] ?? {};

  const rows: ReorderRiskRow[] = raw.map((r) => {
    const stock = Number(r.qtyInStock ?? 0);
    const sold = Number(r.qtySoldRecent ?? 0);
    const dailyRate = sold > 0 ? sold / sinceDays : 0;
    const coverDays = dailyRate > 0 ? Math.round(stock / dailyRate) : null;
    return {
      variantId: Number(r.variantId),
      productName: String(r.productName ?? ""),
      variantLabel: String(r.variantLabel ?? ""),
      categoryName: r.categoryName ?? null,
      qtyInStock: new Decimal(String(r.qtyInStock ?? "0")).toFixed(),
      threshold: Number(r.threshold ?? 0),
      qtySoldRecent: String(r.qtySoldRecent ?? "0"),
      coverDays,
    };
  });

  return { rows, summary: { count: Number(summary.count ?? 0) } };
}

/* ============================ فروقات الجرد المعتمدة ============================ */

const REASON_AR: Record<string, string> = {
  UNSPECIFIED: "غير محدّد",
  DAMAGE: "تلف",
  LOSS_THEFT: "فقد/سرقة",
  ENTRY_ERROR: "خطأ إدخال",
  PRINT_WASTE: "هدر طباعة",
};

export interface StocktakeVarianceRow {
  sessionId: number;
  sessionCode: string;
  branchName: string | null;
  approvedDate: string | null;
  approvedByName: string | null;
  productName: string;
  variantLabel: string;
  diffQty: number;
  value: string;
  reason: string;
}

export interface StocktakeVarianceResult {
  rows: StocktakeVarianceRow[];
  summary: { count: number; netValue: string; absValue: string };
}

/** فروقات الجرد المُسوّاة (ADJUST) لجلسات معتمدة — حسب الفرع/التاريخ. value = الفرق × تكلفة اللقطة. */
export async function getStocktakeVariance(
  opts: { branchId?: number; from?: string; to?: string; limit?: number } = {},
): Promise<StocktakeVarianceResult> {
  const db = getDb();
  if (!db) return { rows: [], summary: { count: 0, netValue: "0", absValue: "0" } };
  const limit = Math.max(1, Math.min(2000, opts.limit ?? 500));
  const branchCond = opts.branchId ? sql`AND s.branchId = ${opts.branchId}` : sql``;
  const fromCond = opts.from ? sql`AND s.approvedAt >= ${opts.from + " 00:00:00"}` : sql``;
  const toCond = opts.to ? sql`AND s.approvedAt <= ${opts.to + " 23:59:59"}` : sql``;

  const scope = sql`
      SELECT
        s.id AS sessionId,
        s.code AS sessionCode,
        b.name AS branchName,
        DATE_FORMAT(s.approvedAt, '%Y-%m-%d') AS approvedDate,
        u.name AS approvedByName,
        p.name AS productName,
        ${VARIANT_LABEL} AS variantLabel,
        d.diffQty AS diffQty,
        CAST(COALESCE(d.value, 0) AS CHAR) AS value,
        d.reason AS reason
      FROM stocktakeDecisions d
      JOIN stocktakeSessions s ON s.id = d.sessionId AND s.stocktakeStatus = 'APPROVED'
      JOIN productVariants v ON v.id = d.variantId
      JOIN products p ON p.id = v.productId
      LEFT JOIN branches b ON b.id = s.branchId
      LEFT JOIN users u ON u.id = s.approvedBy
      WHERE d.action = 'ADJUST' AND d.diffQty IS NOT NULL AND d.diffQty <> 0
        ${branchCond} ${fromCond} ${toCond}
  `;
  const raw = rowsOf(await db.execute(sql`${scope} ORDER BY s.approvedAt DESC, ABS(COALESCE(d.value, 0)) DESC, d.id DESC LIMIT ${limit}`));
  const summary = rowsOf(await db.execute(sql`
    SELECT COUNT(*) AS count,
      CAST(COALESCE(SUM(CAST(scoped.value AS DECIMAL(15,2))), 0) AS CHAR) AS netValue,
      CAST(COALESCE(SUM(ABS(CAST(scoped.value AS DECIMAL(15,2)))), 0) AS CHAR) AS absValue
    FROM (${scope}) scoped
  `))[0] ?? {};

  const rows: StocktakeVarianceRow[] = raw.map((r) => {
    const v = money(r.value ?? 0);
    return {
      sessionId: Number(r.sessionId),
      sessionCode: String(r.sessionCode ?? ""),
      branchName: r.branchName ?? null,
      approvedDate: r.approvedDate ?? null,
      approvedByName: r.approvedByName ?? null,
      productName: String(r.productName ?? ""),
      variantLabel: String(r.variantLabel ?? ""),
      diffQty: Number(r.diffQty ?? 0),
      value: toDbMoney(v),
      reason: REASON_AR[String(r.reason ?? "UNSPECIFIED")] ?? String(r.reason ?? ""),
    };
  });

  return { rows, summary: { count: Number(summary.count ?? 0), netValue: toDbMoney(money(summary.netValue ?? 0)), absValue: toDbMoney(money(summary.absValue ?? 0)) } };
}

/* ============================ السوالب — أرصدة تحت الصفر (وضع الافتتاح) ============================ */

export interface NegativeStockRow {
  variantId: number;
  branchId: number;
  branchName: string;
  productName: string;
  variantLabel: string;
  categoryName: string | null;
  /** الرصيد السالب نصّ عشري دقيق بلا أصفار حشو. */
  quantity: string;
  costPrice: string;
  /** قيمة الانكشاف بالتكلفة = |الرصيد| × التكلفة. */
  negValue: string;
  /** تكلفة الصنف غير مُدخلة (صفر) — القيمة أدناه غير دالّة، أدخِل التكلفة. */
  costMissing: boolean;
  /** الصنف مُفتتَح (openedAt ≠ NULL): سالبه عجزٌ بعد الافتتاح لا انتظارَ جردٍ افتتاحي. */
  opened: boolean;
  lastSaleDate: string | null;
  lastPurchaseDate: string | null;
}

export interface NegativeStockResult {
  rows: NegativeStockRow[];
  summary: { count: number; totalNegValue: string; missingCostCount: number; unopenedCount: number };
}

/**
 * تقرير السوالب («الافتتاح التدريجي» ١٨/٧): كل (صنف×فرع) برصيد تحت الصفر — بوصلة أولوية الجرد
 * الافتتاحي اليومية. الحبيبة (صنف×فرع) عمداً: سالبُ فرعٍ يقابله موجبُ آخر تعاوضٌ وهمي لا يجوز إخفاؤه.
 * يخدمه الفهرس المركّب القائم idx_stock_branch_qty (لا فهرس جديد)، وآخر بيع/شراء بنداءين مرتبطين
 * على idx_move_branch_variant_type — يُنفَّذان لصفوف السوالب القليلة فقط.
 * ⚠️ يعرض قيمة بالتكلفة ⇒ خلف بوّابة التقارير الحمراء حصراً (reportsBranchScoped — خط §٦).
 */
export async function getNegativeStock(
  opts: { branchId?: number; limit?: number } = {},
): Promise<NegativeStockResult> {
  const empty: NegativeStockResult = {
    rows: [],
    summary: { count: 0, totalNegValue: "0", missingCostCount: 0, unopenedCount: 0 },
  };
  const db = getDb();
  if (!db) return empty;
  const limit = Math.max(1, Math.min(2000, opts.limit ?? 500));
  const branchCond = opts.branchId ? sql`AND bs.branchId = ${opts.branchId}` : sql``;

  const raw = rowsOf(
    await db.execute(sql`
      SELECT
        v.id AS variantId,
        bs.branchId AS branchId,
        b.name AS branchName,
        p.name AS productName,
        ${VARIANT_LABEL} AS variantLabel,
        c.name AS categoryName,
        CAST(bs.quantity AS CHAR) AS quantity,
        CAST(v.costPrice AS CHAR) AS costPrice,
        CAST(ABS(bs.quantity) * v.costPrice AS CHAR) AS negValue,
        (bs.openedAt IS NOT NULL) AS opened,
        DATE_FORMAT(
          (SELECT MAX(m.createdAt) FROM inventoryMovements m
            WHERE m.branchId = bs.branchId AND m.variantId = bs.variantId
              AND m.movementType = 'OUT' AND m.referenceType IN ('INVOICE', 'PRINT_SALE')),
          '%Y-%m-%d') AS lastSaleDate,
        DATE_FORMAT(
          (SELECT MAX(m2.createdAt) FROM inventoryMovements m2
            WHERE m2.branchId = bs.branchId AND m2.variantId = bs.variantId
              AND m2.movementType = 'IN' AND m2.referenceType = 'PURCHASE_ORDER'),
          '%Y-%m-%d') AS lastPurchaseDate
      FROM branchStock bs
      JOIN branches b ON b.id = bs.branchId
      JOIN productVariants v ON v.id = bs.variantId
      JOIN products p ON p.id = v.productId
      LEFT JOIN categories c ON c.id = p.categoryId
      WHERE bs.quantity < 0 ${branchCond}
      ORDER BY (ABS(bs.quantity) * v.costPrice) DESC, bs.quantity ASC
      LIMIT ${limit}
    `),
  );

  const summary = rowsOf(await db.execute(sql`
    SELECT COUNT(*) AS count,
      CAST(COALESCE(SUM(ABS(bs.quantity) * v.costPrice), 0) AS CHAR) AS totalNegValue,
      COALESCE(SUM(CASE WHEN v.costPrice <= 0 THEN 1 ELSE 0 END), 0) AS missingCostCount,
      COALESCE(SUM(CASE WHEN bs.openedAt IS NULL THEN 1 ELSE 0 END), 0) AS unopenedCount
    FROM branchStock bs
    JOIN branches b ON b.id = bs.branchId
    JOIN productVariants v ON v.id = bs.variantId
    JOIN products p ON p.id = v.productId
    WHERE bs.quantity < 0 ${branchCond}
  `))[0] ?? {};
  const rows: NegativeStockRow[] = raw.map((r) => {
    const costMissing = money(r.costPrice ?? 0).lte(0);
    const opened = Number(r.opened ?? 0) === 1;
    return {
      variantId: Number(r.variantId),
      branchId: Number(r.branchId),
      branchName: String(r.branchName ?? "—"),
      productName: String(r.productName ?? ""),
      variantLabel: String(r.variantLabel ?? ""),
      categoryName: r.categoryName ?? null,
      quantity: new Decimal(String(r.quantity ?? "0")).toFixed(),
      costPrice: toDbMoney(money(r.costPrice ?? 0)),
      negValue: toDbMoney(money(r.negValue ?? 0)),
      costMissing,
      opened,
      lastSaleDate: r.lastSaleDate ?? null,
      lastPurchaseDate: r.lastPurchaseDate ?? null,
    };
  });

  return {
    rows,
    summary: {
      count: Number(summary.count ?? 0),
      totalNegValue: toDbMoney(money(summary.totalNegValue ?? 0)),
      missingCostCount: Number(summary.missingCostCount ?? 0),
      unopenedCount: Number(summary.unopenedCount ?? 0),
    },
  };
}
