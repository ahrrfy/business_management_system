// تقرير ربحية أوامر الشغل (Job Costing) — للقراءة فقط، يُغذّي شاشة «ربحية أوامر الشغل».
//
// السؤال التجاري: أيّ أنواع الأعمال تربح فعلاً؟ زمن التنفيذ workSeconds مُسجَّل على كل أمر
// (يُحتسَب عند markWorkOrderReady بفارق DB clock) لكنه لم يكن مُستغَلاً في أي تقرير.
//
// **الدلالة المالية (مطابقة للدفتر — server/services/workOrder/deliver.ts):**
//  • الإيراد = صافٍ قبل الضريبة: عند التسليم تُنشأ فاتورة (sourceType=WORKORDER) بـ
//    subtotal=total=salePrice و taxAmount=0، وقيد SALE بـ revenue=salePrice. هنا نقرأ
//    (invoices.total − invoices.taxAmount) عبر workOrders.invoiceId — يُطابق salePrice
//    لفواتير أوامر الشغل الحالية ويبقى صحيحاً لو فُعِّلت ضريبة عليها مستقبلاً.
//    fallback: أمر DELIVERED بلا فاتورة مرتبطة (بيانات قديمة) ⇒ salePrice نفسه.
//  • تكلفة المواد = workOrders.materialsCost: لقطة محسوبة عند startWorkOrder من
//    workOrderMaterials (unitCost snapshot × baseQuantity مع حركات OUT) — نفس القيمة
//    التي تدخل invoice.costTotal وقيد SALE.cost (مع laborCost المسجَّلة).
//  • ساعات العمل = workSeconds / 3600 (منزلتان). NULL للأوامر السابقة للهجرة ⇒ تبقى NULL.
//  • كلفة العمل المحسوبة = الساعات × laborRatePerHour (معامل اختياري «ماذا-لو» يُدخله
//    المدير) — NULL إن غاب المعامل أو غاب workSeconds.
//  • الربح = الإيراد − المواد − كلفة العمل المحسوبة (إن وُجدت، وإلا تُطرح المواد فقط).
//    ملاحظة: laborCost **المسجَّلة** على الأمر (تقدير الاستقبال) تُعاد عموداً معلوماتياً
//    quotedLaborCost ولا تدخل معادلة الربح هنا — معادلة التقرير تقيس كلفة العمل بالزمن
//    الفعلي المُقاس، وهو مقصد التقرير (قرارُ تسعيرٍ بالبيانات لا بالتقدير).
//
// النطاق: أوامر DELIVERED فقط، والفلترة الزمنية على deliveredAt (نطاق sargable
// [from, to+يوم) بمنتصف ليل محلي — لا DATE() الماسح للجدول، اتفاقية حملة الأداء).
// كل الأموال decimal.js عبر money.ts (round2 HALF_UP) وتُعاد نصوصاً — ممنوع parseFloat.
import Decimal from "decimal.js";
import { sql } from "drizzle-orm";
import {
  deriveWorkOrderHistoricalCostStatus,
  type HistoricalWorkOrderCostStatus,
} from "@shared/workOrderInvoiceContract";
import { getDb } from "../../db";
import { utcDayStart, utcNextDayStart } from "../businessDay";
import { money, round2, toDbMoney } from "../money";

/** فكّ نتيجة mysql2 (الصفوف في الفهرس 0) — نمط reportsProductionService. */
function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

export interface WorkOrderProfitabilityInput {
  /** نطاق تاريخ التسليم YYYY-MM-DD (شامل الطرفين). */
  from: string;
  to: string;
  /** عزل الفرع — يُمرَّر من scopedBranchId في الراوتر (undefined/null = كل الفروع للأدمن). */
  branchId?: number | null;
  /** كلفة ساعة العمل (د.ع) — نصّ مالي اختياري؛ غيابه ⇒ laborCost=null ولا تُطرح من الربح. */
  laborRatePerHour?: string | null;
  limit?: number;
  offset?: number;
}

export interface WorkOrderProfitabilityRow {
  id: number;
  orderNumber: string;
  title: string;
  customerName: string | null;
  branchName: string | null;
  /** تاريخ التسليم YYYY-MM-DD. */
  deliveredAt: string;
  invoiceId: number | null;
  invoiceNumber: string | null;
  /** الإيراد الصافي قبل الضريبة (invoice.total − invoice.taxAmount؛ fallback: salePrice). */
  revenue: string;
  /** تكلفة المواد (لقطة startWorkOrder من workOrderMaterials). */
  materialsCost: string;
  /** كلفة العمالة المسجَّلة على الأمر عند الاستلام (معلوماتي — لا تدخل ربح هذا التقرير). */
  quotedLaborCost: string;
  /** ساعات العمل الفعلية = workSeconds/3600 بمنزلتين؛ null إن لم يُقَس الزمن. */
  hours: string | null;
  /** كلفة العمل المحسوبة = hours × laborRatePerHour؛ null بلا معامل أو بلا زمن. */
  laborCost: string | null;
  /** مصروف التوصيل المجاني/المتحمَّل من المكتبة (SHOP) المرتبط بالطلب. */
  shopDeliveryCost?: string;
  /** الربح = revenue − materialsCost − (laborCost إن وُجدت) − shopDeliveryCost. */
  profit: string;
  /** هامش الربح ٪ بمنزلتين؛ null عند إيراد صفري. */
  marginPct: string | null;
  /** حالة موثوقية تكلفة المواد للأوامر التاريخية مقابل الموثّقة. */
  historicalCostStatus: HistoricalWorkOrderCostStatus;
}

export interface WorkOrderProfitabilityResult {
  rows: WorkOrderProfitabilityRow[];
  /** عدد كل الأوامر المطابقة (للترقيم) — قد يفوق rows.length عند limit/offset. */
  totalCount: number;
  /** إجماليات **كامل النطاق المطابق** (لا الصفحة وحدها) = مجموع الصفوف بدقّة decimal. */
  totals: {
    count: number;
    revenue: string;
    materialsCost: string;
    quotedLaborCost: string;
    /** مجموع الساعات المُقاسة (الأوامر بلا workSeconds لا تُسهم). */
    hours: string;
    /** مجموع كلفة العمل المحسوبة؛ null إن لم يُمرَّر laborRatePerHour. */
    laborCost: string | null;
    shopDeliveryCost?: string;
    profit: string;
    marginPct: string | null;
  };
}

const SECONDS_PER_HOUR = 3600;

export async function workOrderProfitability(
  input: WorkOrderProfitabilityInput,
): Promise<WorkOrderProfitabilityResult> {
  const limit = Math.max(1, Math.min(input.limit ?? 500, 2000));
  const offset = Math.max(0, input.offset ?? 0);
  const empty: WorkOrderProfitabilityResult = {
    rows: [],
    totalCount: 0,
    totals: {
      count: 0,
      revenue: "0.00",
      materialsCost: "0.00",
      quotedLaborCost: "0.00",
      hours: "0.00",
      laborCost: input.laborRatePerHour ? "0.00" : null,
      profit: "0.00",
      marginPct: null,
    },
  };
  const db = getDb();
  if (!db) return empty;

  const rate = input.laborRatePerHour != null && input.laborRatePerHour !== ""
    ? round2(money(input.laborRatePerHour))
    : null;

  // عمود enum الخام اسمه workOrderStatus (الوسيط الأول لـmysqlEnum) لا status — فخّ موثَّق.
  const branchCond = input.branchId ? sql`AND wo.branchId = ${input.branchId}` : sql``;
  const scope = sql`wo.workOrderStatus = 'DELIVERED'
    AND wo.deliveredAt >= ${utcDayStart(input.from)}
    AND wo.deliveredAt < ${utcNextDayStart(input.to)} ${branchCond}`;
  const shopDeliveryCostSql = sql`ROUND(CASE
    WHEN inv.invoiceStatus IN ('CANCELLED', 'RETURNED', 'SUPERSEDED') THEN 0
    WHEN inv.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM accountingEntries df
      WHERE df.entryType = 'DELIVERY_FEE'
        AND (df.invoiceId = inv.id OR (wo.invoiceId IS NOT NULL AND df.invoiceId = wo.invoiceId))
    ) THEN GREATEST(0, COALESCE((
      SELECT SUM(df.cost) FROM accountingEntries df
      WHERE df.entryType = 'DELIVERY_FEE'
        AND (df.invoiceId = inv.id OR (wo.invoiceId IS NOT NULL AND df.invoiceId = wo.invoiceId))
    ), 0))
    ELSE GREATEST(
      COALESCE((
        SELECT SUM(dc.deliveryFee) FROM deliveryConsignments dc
        WHERE ((inv.id IS NOT NULL AND dc.invoiceId = inv.id) OR dc.workOrderId = wo.id)
          AND dc.consignmentFeeCollection = 'SHOP'
          AND dc.parcelStatus = 'DELIVERED'
      ), 0),
      CASE
        WHEN inv.id IS NOT NULL
          AND inv.invoiceStatus NOT IN ('RETURNED', 'CANCELLED')
          AND COALESCE(inv.deliveryFee, 0) <= 0
          AND inv.deliveryFree = 1
          AND NOT EXISTS (
            SELECT 1 FROM deliveryConsignments dc2
            WHERE ((inv.id IS NOT NULL AND dc2.invoiceId = inv.id) OR dc2.workOrderId = wo.id)
              AND dc2.parcelStatus IN ('CANCELLED', 'RETURNED', 'FAILED')
          )
        THEN COALESCE(inv.deliveryWaivedAmount, 0)
        ELSE 0
      END
    )
  END, 2)`;
  const raw = rowsOf(
    await db.execute(sql`
      SELECT
        wo.id AS id,
        wo.orderNumber AS orderNumber,
        wo.title AS title,
        c.name AS customerName,
        b.name AS branchName,
        DATE_FORMAT(wo.deliveredAt, '%Y-%m-%d') AS deliveredDate,
        COALESCE(inv.id, wo.invoiceId) AS invoiceId,
        inv.invoiceNumber AS invoiceNumber,
        inv.invoiceStatus AS invStatus,
        CAST(COALESCE(wo.salePrice, 0) AS CHAR) AS salePrice,
        CAST(inv.total AS CHAR) AS invTotal,
        CAST(inv.taxAmount AS CHAR) AS invTax,
        CAST(inv.returnedTotal AS CHAR) AS invReturnedTotal,
        CAST(inv.cashRoundingAdjustment AS CHAR) AS invCashRounding,
        CAST(COALESCE(inv.deliveryFee, 0) AS CHAR) AS invDeliveryFee,
        CAST(COALESCE(${shopDeliveryCostSql}, 0) AS CHAR) AS shopDeliveryCost,
        CAST(COALESCE(wo.materialsCost, 0) AS CHAR) AS materialsCost,
        CAST(COALESCE(wo.laborCost, 0) AS CHAR) AS quotedLaborCost,
        wo.workSeconds AS workSeconds,
        (SELECT COUNT(*) FROM workOrderMaterials wom WHERE wom.workOrderId = wo.id) AS materialsCount,
        COALESCE((
          SELECT MAX(CASE WHEN ii.serviceMaterialsSnapshotted = 1 THEN 1 ELSE 0 END)
          FROM invoiceItems ii
          WHERE ii.invoiceId = COALESCE(inv.id, wo.invoiceId)
        ), 0) AS serviceMaterialsSnapshotted,
        COALESCE(baseProd.allowZeroMaterialsWorkOrder, 0) AS allowZeroMaterials
      FROM workOrders wo
      LEFT JOIN customers c ON c.id = wo.customerId
      LEFT JOIN branches b ON b.id = wo.branchId
      LEFT JOIN invoices origInv ON origInv.id = wo.invoiceId
      LEFT JOIN invoices inv ON inv.id = COALESCE(origInv.correctedByInvoiceId, origInv.id)
      LEFT JOIN productVariants basePv ON basePv.id = wo.baseVariantId
      LEFT JOIN products baseProd ON baseProd.id = basePv.productId
      WHERE ${scope}
      ORDER BY wo.deliveredAt DESC, wo.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  );

  const allRows: WorkOrderProfitabilityRow[] = raw.map((r) => {
    let revenue: Decimal;
    if (r.invTotal == null) {
      revenue = round2(Decimal.max(0, money(r.salePrice ?? 0)));
    } else if (
      r.invStatus === "CANCELLED" ||
      r.invStatus === "RETURNED" ||
      r.invStatus === "SUPERSEDED"
    ) {
      revenue = money(0);
    } else {
      const grossExRounding = Decimal.max(
        0,
        money(r.invTotal)
          .minus(money(r.invCashRounding ?? 0))
          .minus(money(r.invDeliveryFee ?? 0)),
      );
      const remainingGross = Decimal.max(
        0,
        grossExRounding.minus(money(r.invReturnedTotal ?? 0)),
      );
      const tax = money(r.invTax ?? 0);
      if (tax.lte(0) || grossExRounding.lte(0)) {
        revenue = round2(remainingGross);
      } else {
        const netBeforeReturn = Decimal.max(0, grossExRounding.minus(tax));
        revenue = round2(remainingGross.times(netBeforeReturn).div(grossExRounding));
      }
    }
    const materials = round2(money(r.materialsCost ?? 0));
    const quotedLabor = round2(money(r.quotedLaborCost ?? 0));
    const shopDeliveryCost = round2(Decimal.max(0, money(r.shopDeliveryCost ?? 0)));

    const seconds = r.workSeconds == null ? null : Number(r.workSeconds);
    const hoursD = seconds == null ? null : round2(new Decimal(seconds).div(SECONDS_PER_HOUR));
    const laborD = rate != null && seconds != null
      ? round2(rate.times(new Decimal(seconds).div(SECONDS_PER_HOUR)))
      : null;

    const profit = round2(
      revenue
        .minus(materials)
        .minus(laborD ?? new Decimal(0))
        .minus(shopDeliveryCost),
    );
    const marginPct = revenue.gt(0) ? round2(profit.div(revenue).times(100)).toFixed(2) : null;
    const historicalCostStatus = deriveWorkOrderHistoricalCostStatus({
      sourceType: "WORKORDER",
      invoiceStatus: r.invStatus ?? null,
      workOrderId: Number(r.id),
      workOrderStatus: "DELIVERED",
      materialsCost: toDbMoney(materials),
      materialsCount: Number(r.materialsCount ?? 0),
      serviceMaterialsSnapshotted: Number(r.serviceMaterialsSnapshotted ?? 0) === 1,
      allowZeroMaterials: Number(r.allowZeroMaterials ?? 0) === 1,
    });

    return {
      id: Number(r.id),
      orderNumber: String(r.orderNumber ?? ""),
      title: String(r.title ?? ""),
      customerName: r.customerName ?? null,
      branchName: r.branchName ?? null,
      deliveredAt: String(r.deliveredDate ?? ""),
      invoiceId: r.invoiceId == null ? null : Number(r.invoiceId),
      invoiceNumber: r.invoiceNumber ?? null,
      revenue: toDbMoney(revenue),
      materialsCost: toDbMoney(materials),
      quotedLaborCost: toDbMoney(quotedLabor),
      hours: hoursD == null ? null : hoursD.toFixed(2),
      laborCost: laborD == null ? null : toDbMoney(laborD),
      shopDeliveryCost: toDbMoney(shopDeliveryCost),
      profit: toDbMoney(profit),
      marginPct,
      historicalCostStatus,
    };
  });

  // Aggregate the complete filter with the same per-row rounding, independently of pagination.
  const grossExRoundSql = sql`GREATEST(COALESCE(inv.total, 0) - COALESCE(inv.cashRoundingAdjustment, 0) - COALESCE(inv.deliveryFee, 0), 0)`;
  const remGrossSql = sql`GREATEST(${grossExRoundSql} - COALESCE(inv.returnedTotal, 0), 0)`;
  const revenueSql = sql`CASE
    WHEN inv.id IS NULL THEN ROUND(GREATEST(COALESCE(wo.salePrice, 0), 0), 2)
    WHEN inv.invoiceStatus IN ('CANCELLED', 'RETURNED', 'SUPERSEDED') THEN 0
    WHEN COALESCE(inv.taxAmount, 0) <= 0 OR ${grossExRoundSql} <= 0 THEN ROUND(${remGrossSql}, 2)
    ELSE ROUND(${remGrossSql} * GREATEST(${grossExRoundSql} - COALESCE(inv.taxAmount, 0), 0) / NULLIF(${grossExRoundSql}, 0), 2)
  END`;
  const materialsSql = sql`ROUND(COALESCE(wo.materialsCost, 0), 2)`;
  const laborSql = rate != null
    ? sql`CASE WHEN wo.workSeconds IS NULL THEN 0 ELSE ROUND(CAST(${toDbMoney(rate)} AS DECIMAL(15,2)) * wo.workSeconds / 3600, 2) END`
    : sql`0`;
  const summary = rowsOf(await db.execute(sql`
    SELECT COUNT(*) AS count,
      CAST(COALESCE(SUM(${revenueSql}), 0) AS CHAR) AS revenue,
      CAST(COALESCE(SUM(${materialsSql}), 0) AS CHAR) AS materials,
      CAST(COALESCE(SUM(ROUND(COALESCE(wo.laborCost, 0), 2)), 0) AS CHAR) AS quotedLabor,
      CAST(COALESCE(SUM(CASE WHEN wo.workSeconds IS NULL THEN 0 ELSE ROUND(wo.workSeconds / 3600, 2) END), 0) AS CHAR) AS hours,
      CAST(COALESCE(SUM(${laborSql}), 0) AS CHAR) AS labor,
      CAST(COALESCE(SUM(${shopDeliveryCostSql}), 0) AS CHAR) AS shopDelivery,
      CAST(COALESCE(SUM(${revenueSql} - ${materialsSql} - ${laborSql} - ${shopDeliveryCostSql}), 0) AS CHAR) AS profit
    FROM workOrders wo
    LEFT JOIN invoices origInv ON origInv.id = wo.invoiceId
    LEFT JOIN invoices inv ON inv.id = COALESCE(origInv.correctedByInvoiceId, origInv.id)
    WHERE ${scope}
  `))[0] ?? {};
  const totalsAcc = {
    revenue: money(summary.revenue ?? 0), materials: money(summary.materials ?? 0),
    quotedLabor: money(summary.quotedLabor ?? 0), hours: money(summary.hours ?? 0),
    labor: money(summary.labor ?? 0), shopDelivery: money(summary.shopDelivery ?? 0),
    profit: money(summary.profit ?? 0),
  };
  const totalMargin = totalsAcc.revenue.gt(0)
    ? round2(totalsAcc.profit.div(totalsAcc.revenue).times(100)).toFixed(2)
    : null;

  return {
    rows: allRows,
    totalCount: Number(summary.count ?? 0),
    totals: {
      count: Number(summary.count ?? 0),
      revenue: toDbMoney(totalsAcc.revenue),
      materialsCost: toDbMoney(totalsAcc.materials),
      quotedLaborCost: toDbMoney(totalsAcc.quotedLabor),
      hours: totalsAcc.hours.toFixed(2),
      laborCost: rate != null ? toDbMoney(totalsAcc.labor) : null,
      shopDeliveryCost: toDbMoney(totalsAcc.shopDelivery),
      profit: toDbMoney(totalsAcc.profit),
      marginPct: totalMargin,
    },
  };
}
