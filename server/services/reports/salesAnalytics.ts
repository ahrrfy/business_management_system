// تقارير المبيعات التحليلية: أكثر مبيعاً، بطيئات الحركة، الربح حسب الفئة.
//
// النمط: SQL خام بأسماء أعمدة DB الفعلية (راجع [[raw-sql-column-names]]):
//   - invoices.invoiceStatus (لا status)؛ استبعد CANCELLED/SUPERSEDED فقط. RETURNED بيعٌ وقع
//     ثم عُكس، لذلك يجب أن يدخل صافي الأسطر حتى تبقى تكلفة التالف خسارةً ظاهرة.
//   - invoiceItems.baseQuantity جاهز بالوحدة الأساس ⇒ لا حاجة لحساب quantity×conversionFactor.
//   - الكمية: تخصم returnedBaseQuantity للحصول على صافي البيع (ما بقي مع العميل).
//   - التكلفة (COGS): تخصم returnedRestockedBaseQuantity فقط (المُعاد للرفّ) ⇒ التالف يبقى خسارةً مطابِقةً للدفتر.
//   - الأموال تُعاد كنصوص (CAST AS CHAR) لتمرّ عبر decimal.js على الواجهة بلا فقد دقّة.
import Decimal from "decimal.js";
import { sql } from "drizzle-orm";
import { getDb } from "../../db";
import { utcDayStart, utcNextDayStart } from "../businessDay";
import { money, toDbMoney } from "../money";
import {
  componentRightsRawCostSql,
  invoiceLineReportProjectionSql,
} from "../fulfillment/componentRightsReportSql";
import { VOIDED_INVOICE_STATUSES } from "@shared/invoiceStatus";

const VOIDED_STATUS_SQL = sql`(${sql.join(VOIDED_INVOICE_STATUSES.map((status) => sql`${status}`), sql`, `)})`;

// مصدر واحد لصيغ Top Products وProfit by Category كي لا تنجرف التقارير عن بعضها:
// - الإيراد يتبع ما بقي مع العميل، سواء كانت الفاتورة جزئية المرتجع أم RETURNED بالكامل.
// - COGS يُعكس فقط للوحدات التي عادت فعلاً للمخزون؛ المرتجع التالف لا يعكس تكلفته.
// GREATEST يحمي التقرير من عدّاد تاريخي منجرف من إنتاج قيمة سالبة، ولا يغيّر أي قيد دفتر.
const netBaseQuantitySql = sql`GREATEST(ii.baseQuantity - COALESCE(ii.returnedBaseQuantity, 0), 0)`;
const netLineRevenueSql = sql`rp.revenue`;

// صمام أمان ذاتي (Self-Healing Line Cost):
// إن كان lineCost مشوهاً أو متضخماً بأكثر من 1.5 ضعف حاصل ضرب (unitCost * baseQuantity)
// بينما unitCost معرف وbaseQuantity > 0، أو كان lineCost صفراً بينما unitCost موجب،
// يعتمد الاستعلام تلقائياً على التكلفة الرياضية الصريحة ROUND(unitCost * baseQuantity, 2).
const effectiveLineCostSql = sql`CASE
  WHEN ii.unitCost > 0 AND ii.baseQuantity > 0 AND (
    ii.lineCost <= 0 OR ii.lineCost > (ii.unitCost * ii.baseQuantity * 1.5)
  ) THEN ROUND(ii.unitCost * ii.baseQuantity, 2)
  ELSE COALESCE(ii.lineCost, 0)
END`;

const ordinaryNetLineCostSql = componentRightsRawCostSql(sql`CASE
  WHEN ii.baseQuantity <= 0 THEN ${effectiveLineCostSql}
  WHEN COALESCE(ii.returnedRestockedBaseQuantity, 0) >= ii.baseQuantity THEN 0
  ELSE ${effectiveLineCostSql} - ROUND(
    ${effectiveLineCostSql} * COALESCE(ii.returnedRestockedBaseQuantity, 0) / ii.baseQuantity,
    2
  )
END`);
const netLineCostSql = sql`COALESCE(rp.workOrderCost, ${ordinaryNetLineCostSql})`;
const lineShopDeliveryCostSql = sql`COALESCE(rp.shopDeliveryCost, 0)`;

function invoiceLineProjectionWithShopDeliverySql(invoiceScope: ReturnType<typeof sql>) {
  const baseProjection = invoiceLineReportProjectionSql(invoiceScope);
  const invShopFeeExpr = sql`CASE
    WHEN EXISTS (
      SELECT 1 FROM accountingEntries df
      WHERE df.entryType = 'DELIVERY_FEE' AND df.invoiceId = i_dlv.id
    ) THEN GREATEST(0, COALESCE((
      SELECT SUM(df.cost) FROM accountingEntries df
      WHERE df.entryType = 'DELIVERY_FEE' AND df.invoiceId = i_dlv.id
    ), 0))
    ELSE GREATEST(
      COALESCE((
        SELECT SUM(dc.deliveryFee) FROM deliveryConsignments dc
        WHERE dc.invoiceId = i_dlv.id
          AND dc.consignmentFeeCollection = 'SHOP'
          AND dc.parcelStatus = 'DELIVERED'
      ), 0),
      CASE
        WHEN COALESCE(i_dlv.deliveryFee, 0) <= 0
          AND i_dlv.deliveryFree = 1
          AND i_dlv.invoiceStatus <> 'RETURNED'
          AND NOT EXISTS (
            SELECT 1 FROM deliveryConsignments dc2
            WHERE dc2.invoiceId = i_dlv.id
              AND dc2.parcelStatus IN ('CANCELLED', 'RETURNED', 'FAILED')
          )
        THEN COALESCE(i_dlv.deliveryWaivedAmount, 0)
        ELSE 0
      END
    )
  END`;
  return sql`SELECT
      dlv_w.id,
      dlv_w.invoiceId,
      dlv_w.revenue,
      dlv_w.originalRevenue,
      dlv_w.workOrderCost,
      CASE
        WHEN dlv_w.invShopFee <= 0 THEN 0
        WHEN dlv_w.invRevTotal > 0 THEN
          ROUND(dlv_w.invShopFee * dlv_w.invRevCum / dlv_w.invRevTotal, 2)
          - ROUND(dlv_w.invShopFee * (dlv_w.invRevCum - dlv_w.revenue) / dlv_w.invRevTotal, 2)
        WHEN dlv_w.invOrigTotal > 0 THEN
          ROUND(dlv_w.invShopFee * dlv_w.invOrigCum / dlv_w.invOrigTotal, 2)
          - ROUND(dlv_w.invShopFee * (dlv_w.invOrigCum - dlv_w.originalRevenue) / dlv_w.invOrigTotal, 2)
        ELSE
          ROUND(dlv_w.invShopFee * dlv_w.linePos / dlv_w.lineCnt, 2)
          - ROUND(dlv_w.invShopFee * (dlv_w.linePos - 1) / dlv_w.lineCnt, 2)
      END AS shopDeliveryCost
    FROM (
      SELECT
        bp.*,
        (${invShopFeeExpr}) AS invShopFee,
        ROW_NUMBER() OVER (PARTITION BY bp.invoiceId ORDER BY bp.id) AS linePos,
        COUNT(*) OVER (PARTITION BY bp.invoiceId) AS lineCnt,
        SUM(bp.revenue) OVER (PARTITION BY bp.invoiceId) AS invRevTotal,
        SUM(bp.revenue) OVER (PARTITION BY bp.invoiceId ORDER BY bp.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS invRevCum,
        SUM(bp.originalRevenue) OVER (PARTITION BY bp.invoiceId) AS invOrigTotal,
        SUM(bp.originalRevenue) OVER (PARTITION BY bp.invoiceId ORDER BY bp.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS invOrigCum
      FROM (${baseProjection}) bp
      INNER JOIN invoices i_dlv ON i_dlv.id = bp.invoiceId
    ) dlv_w`;
}

export interface SalesAnalyticsFilters {
  from?: string; // YYYY-MM-DD
  to?: string; // YYYY-MM-DD
  branchId?: number;
}

export interface TopProductRow {
  productId: number;
  productName: string;
  categoryName: string | null;
  qtySold: string; // وحدة أساس (صافي بعد المرتجعات)
  revenue: string;
  cost: string;
  profit: string;
  marginPct: string; // (profit/revenue)*100، 0 لو revenue=0
  invoicesCount: number;
}

/**
 * أكثر المنتجات مبيعاً — تجميع على مستوى المنتج (لا المتغيّر) عبر فترة.
 * يستبعد المستندات التي لم يقع بيعها (CANCELLED/SUPERSEDED)، ويصافي RETURNED من عدّادات السطر.
 * الترتيب: revenue أو qty.
 */
export async function getTopProducts(
  opts: SalesAnalyticsFilters & {
    limit?: number;
    by?: "revenue" | "qty" | "profit" | "margin";
    orderDir?: "asc" | "desc";
  } = {},
): Promise<TopProductRow[]> {
  const db = getDb();
  if (!db) return [];
  // سقف رُفع من ١٠٠ (تدقيق التقارير — الكتالوج قد يتجاوز ١٤٥٣ منتجاً): كان يقتطع صامتاً بلا مؤشّر
  // اقتطاع؛ الواجهة تكشف الاقتطاع الآن (rows.length === limit المطلوب) بدل سقفٍ صلبٍ خفيّ.
  const limit = Math.max(1, Math.min(2000, opts.limit ?? 20));
  // ملاحظة: نرتّب على التعبير الرقمي مباشرة لا على الاسم المستعار — لأن
  // العمود في SELECT مُحوَّل CAST AS CHAR ⇒ الترتيب عليه يصبح أبجدياً («50»>«240»).
  const isAsc = opts.orderDir === "asc";
  let orderSql = isAsc
    ? sql`SUM(${netLineRevenueSql}) ASC` : sql`SUM(${netLineRevenueSql}) DESC`;
  if (opts.by === "qty") {
    orderSql = isAsc ? sql`SUM(${netBaseQuantitySql}) ASC` : sql`SUM(${netBaseQuantitySql}) DESC`;
  } else if (opts.by === "profit") {
    orderSql = isAsc
      ? sql`(SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql})) ASC`
      : sql`(SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql})) DESC`;
  } else if (opts.by === "margin") {
    orderSql = isAsc
      ? sql`CASE WHEN SUM(${netLineRevenueSql}) > 0 THEN (SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql})) / SUM(${netLineRevenueSql}) ELSE -999999 END ASC`
      : sql`CASE WHEN SUM(${netLineRevenueSql}) > 0 THEN (SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql})) / SUM(${netLineRevenueSql}) ELSE -999999 END DESC`;
  }
  const fromFilter = opts.from ? sql`AND i.invoiceDate >= ${utcDayStart(opts.from)}` : sql``;
  const toFilter = opts.to ? sql`AND i.invoiceDate < ${utcNextDayStart(opts.to)}` : sql``;
  const branchFilter = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;
  const where = sql`i.invoiceStatus NOT IN ${VOIDED_STATUS_SQL} ${fromFilter} ${toFilter} ${branchFilter}`;
  const projection = invoiceLineProjectionWithShopDeliverySql(where);
  const productIdExpr = sql`COALESCE(p.id, 0)`;
  const productNameExpr = sql`COALESCE(p.name, ii.itemNameSnapshot, 'أمر شغل مخصص')`;
  const categoryNameExpr = sql`CASE WHEN p.id IS NULL THEN 'أوامر شغل وخدمات مخصصة' ELSE c.name END`;

  const rows = await db.execute(sql`
    SELECT
      ${productIdExpr} AS productId,
      ${productNameExpr} AS productName,
      ${categoryNameExpr} AS categoryName,
      CAST(COALESCE(SUM(${netBaseQuantitySql}), 0) AS CHAR) AS qtySold,
      -- #reports-1 (تدقيق التثبيت): كانت الإيرادات تُجمع gross (بلا تصافي المرتجعات) بينما التكلفة
      -- تُخفَّض بالمُعاد للمخزون ⇒ الربح مبالَغ. الآن نصافي الإيرادات على الوحدات المرتجعة تناسبياً
      -- (guard على baseQuantity=0 للخدمات). التكلفة كما هي — الوحدات غير المُعادة للمخزون
      -- (تالف/استهلاك أمر شغل) تبقى تكلفتها خسارةً مطابقةً لدفتر P&L.
      CAST(COALESCE(SUM(${netLineRevenueSql}), 0) AS CHAR) AS revenue,
      CAST(COALESCE(SUM(${netLineCostSql}), 0) AS CHAR) AS cost,
      CAST(COALESCE(
        SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql}),
      0) AS CHAR) AS profit,
      COUNT(DISTINCT ii.invoiceId) AS invoicesCount
    FROM invoiceItems ii
    INNER JOIN invoices i ON i.id = ii.invoiceId
    INNER JOIN (${projection}) rp ON rp.id = ii.id
    LEFT JOIN productVariants v ON v.id = ii.variantId
    LEFT JOIN products p ON p.id = v.productId
    LEFT JOIN categories c ON c.id = p.categoryId
    WHERE ${where}
    GROUP BY ${productIdExpr}, ${productNameExpr}, ${categoryNameExpr}
    -- المرتجع الكامل التالف: qty/revenue = 0 لكن COGS باقٍ، فيجب أن يظهر كخسارة.
    -- المرتجع الكامل المعاد للمخزون صفر الأثر اقتصادياً، فلا يزاحم المبيعات في ترتيب «الأكثر».
    HAVING SUM(${netBaseQuantitySql}) > 0 OR SUM(${netLineCostSql}) > 0 OR SUM(${lineShopDeliveryCostSql}) > 0
    ORDER BY ${orderSql}
    LIMIT ${limit}
  `);
  const data = (rows as any)[0] ?? rows;
  if (!Array.isArray(data)) return [];
  return (data as any[]).map((r) => {
    const revenue = money(r.revenue ?? 0);
    const profit = money(r.profit ?? 0);
    const marginPct = revenue.isZero()
      ? "0.00"
      : profit.div(revenue).mul(100).toFixed(2);
    return {
      productId: Number(r.productId),
      productName: String(r.productName ?? ""),
      categoryName: r.categoryName ? String(r.categoryName) : null,
      qtySold: String(r.qtySold ?? "0"),
      revenue: toDbMoney(revenue),
      cost: toDbMoney(money(r.cost ?? 0)),
      profit: toDbMoney(profit),
      marginPct,
      invoicesCount: Number(r.invoicesCount ?? 0),
    };
  });
}

export interface SlowMoverRow {
  productId: number;
  productName: string;
  categoryName: string | null;
  qtyInStock: string; // مجموع وحدات الأساس عبر متغيّرات المنتج (وفرع لو حُدِّد)
  lastSaleDate: string | null;
  daysSinceLastSale: number | null;
}

/**
 * بطيئات الحركة — منتجات بمخزون موجب لم تُبَع في النافذة (افتراضياً ٩٠ يوماً).
 * إن حُدِّد فرع: يقتصر المخزون والمبيعات على ذلك الفرع.
 */
export async function getSlowMovers(
  opts: { sinceDays?: number; branchId?: number; limit?: number } = {}
): Promise<SlowMoverRow[]> {
  const db = getDb();
  if (!db) return [];
  const sinceDays = Math.max(1, Math.min(365, opts.sinceDays ?? 90));
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const branchStockFilter = opts.branchId ? sql`AND bs.branchId = ${opts.branchId}` : sql``;
  const branchSalesFilter = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;

  // REP-02 (تدقيق ٢٠/٦): المخزون وآخر بيع يُجمَّعان في subquery مستقلّ لكلٍّ ⇒ لا تكرار من ضرب
  // branchStock × invoiceItems على نفس المتغيّر. كان SUM(bs.quantity) يُضرَب بعدد صفوف البيع
  // (انضمام شجري) ⇒ مخزون منفوخ N مرّة. الآن كل مصدر يُجمَّع مرّةً ثم يُنضَمّ على productId.
  const rows = await db.execute(sql`
    SELECT
      p.id AS productId,
      p.name AS productName,
      c.name AS categoryName,
      CAST(COALESCE(st.qty, 0) AS CHAR) AS qtyInStock,
      DATE_FORMAT(sa.lastSale, '%Y-%m-%d') AS lastSaleDate,
      CASE WHEN sa.lastSale IS NULL THEN NULL ELSE DATEDIFF(UTC_DATE(), DATE(sa.lastSale)) END AS daysSinceLastSale
    FROM products p
    LEFT JOIN categories c ON c.id = p.categoryId
    LEFT JOIN (
      SELECT v.productId AS pid, SUM(bs.quantity) AS qty
      FROM productVariants v
      JOIN branchStock bs ON bs.variantId = v.id ${branchStockFilter}
      WHERE v.isActive = TRUE
      GROUP BY v.productId
    ) st ON st.pid = p.id
    LEFT JOIN (
      SELECT v.productId AS pid, MAX(i.invoiceDate) AS lastSale
      FROM productVariants v
      JOIN invoiceItems ii ON ii.variantId = v.id
      JOIN invoices i ON i.id = ii.invoiceId
        AND i.invoiceStatus NOT IN ${VOIDED_STATUS_SQL}
        ${branchSalesFilter}
      WHERE v.isActive = TRUE AND ii.baseQuantity > COALESCE(ii.returnedBaseQuantity, 0)
      GROUP BY v.productId
    ) sa ON sa.pid = p.id
    WHERE p.isActive = TRUE
      AND COALESCE(st.qty, 0) > 0
      AND (sa.lastSale IS NULL OR DATEDIFF(UTC_DATE(), DATE(sa.lastSale)) >= ${sinceDays})
    ORDER BY daysSinceLastSale IS NULL DESC, daysSinceLastSale DESC, qtyInStock DESC
    LIMIT ${limit}
  `);
  const data = (rows as any)[0] ?? rows;
  if (!Array.isArray(data)) return [];
  return (data as any[]).map((r) => ({
    productId: Number(r.productId),
    productName: String(r.productName ?? ""),
    categoryName: r.categoryName ? String(r.categoryName) : null,
    // The product total may exceed one stock row's range; retain its exact
    // decimal string and the existing whole-number presentation.
    qtyInStock: new Decimal(String(r.qtyInStock ?? "0")).toFixed(),
    lastSaleDate: r.lastSaleDate ? String(r.lastSaleDate) : null,
    daysSinceLastSale: r.daysSinceLastSale == null ? null : Number(r.daysSinceLastSale),
  }));
}

export interface CategoryProfitRow {
  categoryId: number | null;
  categoryName: string;
  revenue: string;
  cost: string;
  profit: string;
  marginPct: string;
  itemsCount: number;
}

/** ربح حسب الفئة — تجميع على categories.id (NULL → «بلا فئة»). */
export async function getProfitByCategory(opts: SalesAnalyticsFilters = {}): Promise<CategoryProfitRow[]> {
  const db = getDb();
  if (!db) return [];
  const fromFilter = opts.from ? sql`AND i.invoiceDate >= ${utcDayStart(opts.from)}` : sql``;
  const toFilter = opts.to ? sql`AND i.invoiceDate < ${utcNextDayStart(opts.to)}` : sql``;
  const branchFilter = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;
  const where = sql`i.invoiceStatus NOT IN ${VOIDED_STATUS_SQL} ${fromFilter} ${toFilter} ${branchFilter}`;
  const projection = invoiceLineProjectionWithShopDeliverySql(where);
  const categoryNameExpr = sql`CASE WHEN p.id IS NULL THEN 'أوامر شغل وخدمات مخصصة' ELSE COALESCE(c.name, 'بلا فئة') END`;

  const rows = await db.execute(sql`
    SELECT
      p.categoryId AS categoryId,
      ${categoryNameExpr} AS categoryName,
      -- #reports-1 (تدقيق التثبيت): مرآة إصلاح getTopProducts — الإيرادات تُصافى بالمرتجعات
      -- تناسبياً (باقي التفصيل هناك). ضروري لاتّساق تقرير الربح بالفئة مع تقرير المنتجات وP&L.
      CAST(COALESCE(SUM(${netLineRevenueSql}), 0) AS CHAR) AS revenue,
      CAST(COALESCE(SUM(${netLineCostSql}), 0) AS CHAR) AS cost,
      CAST(COALESCE(
        SUM(${netLineRevenueSql}) - SUM(${netLineCostSql}) - SUM(${lineShopDeliveryCostSql}),
      0) AS CHAR) AS profit,
      COUNT(*) AS itemsCount
    FROM invoiceItems ii
    INNER JOIN invoices i ON i.id = ii.invoiceId
    INNER JOIN (${projection}) rp ON rp.id = ii.id
    LEFT JOIN productVariants v ON v.id = ii.variantId
    LEFT JOIN products p ON p.id = v.productId
    LEFT JOIN categories c ON c.id = p.categoryId
    WHERE ${where}
    GROUP BY p.categoryId, ${categoryNameExpr}
    ORDER BY SUM(${netLineRevenueSql}) DESC
  `);
  const data = (rows as any)[0] ?? rows;
  if (!Array.isArray(data)) return [];
  return (data as any[]).map((r) => {
    const revenue = money(r.revenue ?? 0);
    const profit = money(r.profit ?? 0);
    const marginPct = revenue.isZero()
      ? "0.00"
      : profit.div(revenue).mul(100).toFixed(2);
    return {
      categoryId: r.categoryId == null ? null : Number(r.categoryId),
      categoryName: String(r.categoryName ?? "بلا فئة"),
      revenue: toDbMoney(revenue),
      cost: toDbMoney(money(r.cost ?? 0)),
      profit: toDbMoney(profit),
      marginPct,
      itemsCount: Number(r.itemsCount ?? 0),
    };
  });
}
