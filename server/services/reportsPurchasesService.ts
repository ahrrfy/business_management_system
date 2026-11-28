// خدمة تقارير المشتريات (للقراءة فقط) — تُغذّي مركز التقارير. مرآة تقرير المبيعات.
// المصدر: جداول المشتريات purchaseOrders + purchaseOrderItems (لا تخمين).
//
// ⚠️ ملاحظات حاكمة:
//  • أعمدة DB الخام: purchaseOrders.status ⇒ العمود poStatus (الوسيط الأول لـmysqlEnum).
//    باقي الأعمدة على purchaseOrders/purchaseOrderItems تطابق أسماء الحقول (orderDate/total/paidAmount/
//    poNumber/quantity/unitPrice/total) — تحقّق من drizzle/schema.ts.
//  • التصفية الزمنية على DATE(orderDate) BETWEEN from AND to (orderDate عمود timestamp ⇒ DATE() يثبّت اليوم).
//  • للإجماليات المالية (الملخّص حسب المورّد) تُحتسب الحالات الملتزمة فقط: CONFIRMED + RECEIVED
//    (تُستبعَد DRAFT/SENT/CANCELLED). أما سجلّ البنود فيستبعد CANCELLED فقط (يعرض المسوّدات/المرسلة للمتابعة).
//  • كل الأموال عبر decimal.js + money/toDbMoney — ممنوع parseFloat/Number على المال.
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { escapeLike } from "../lib/sqlLike";
import { localDayStart, localNextDayStart } from "./dateRange";
import { money, toDbMoney } from "./money";
import {
  GRNI_SUPPLIER_INVOICE_FORWARD_REGEXP,
  GRNI_SUPPLIER_INVOICE_REVERSAL_REGEXP,
  isSupplierApLedgerEntrySql,
} from "./ledger/supplierApEffect";

// أثر «حجم الشراء» الموقَّع لقيود GRNI/ADJUST الحديثة (فاتورة المورّد تدائن AP، وعكسها يَدينها).
// يُلحَق بفروع PURCHASE/RETURN القديمة كي يظهر الشراء الحديث في تقرير المشتريات. راجع
// [[supplier-statement-grni-adjust-blindness-2026-09-11]] و supplierApEffect.ts.
const GRNI_PURCHASE_VOLUME_CASE = sql`
  WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey REGEXP ${GRNI_SUPPLIER_INVOICE_FORWARD_REGEXP} THEN CAST(ae.amount AS DECIMAL(15,2))
  WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey REGEXP ${GRNI_SUPPLIER_INVOICE_REVERSAL_REGEXP} THEN -CAST(ae.amount AS DECIMAL(15,2))`;
const GRNI_LEDGER_ENTRY_COND = sql`(ae.entryType = 'ADJUST' AND (ae.dedupeKey REGEXP ${GRNI_SUPPLIER_INVOICE_FORWARD_REGEXP} OR ae.dedupeKey REGEXP ${GRNI_SUPPLIER_INVOICE_REVERSAL_REGEXP}))`;

/** فكّ نتيجة mysql2 (الصفوف في الفهرس 0). */
function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

/* ============================ ١) ملخّص المشتريات حسب المورّد ============================ */

export interface PurchasesReportRow {
  supplierId: number | null;
  supplierName: string | null;
  orders: number;
  total: string;
  paid: string;
  unpaid: string;
}

export interface PurchasesReportResult {
  rows: PurchasesReportRow[];
  totals: { count: number; total: string; paid: string; unpaid: string };
}

export function buildPurchasesPeriodEntryFilterSql(opts: {
  from: string;
  to: string;
  branchId?: number;
}) {
  const branchPo = opts.branchId ? sql`AND ae.branchId = ${opts.branchId}` : sql``;
  return sql`ae.supplierId IS NOT NULL
    AND (ae.entryType IN ('PURCHASE','RETURN','PAYMENT_IN','PAYMENT_OUT','EXCHANGE_SETTLE') OR ${GRNI_LEDGER_ENTRY_COND})
    AND ${isSupplierApLedgerEntrySql({ entryType: sql`ae.entryType`, dedupeKey: sql`ae.dedupeKey`, liabilityAccount: sql`ae.purchaseLiabilityAccount` })}
    AND ae.entryDate >= ${opts.from} AND ae.entryDate <= ${opts.to}
    ${branchPo}`;
}

export async function getPeriodPurchaseOrderIds(opts: {
  from: string;
  to: string;
  branchId?: number;
  supplierIds: number[];
}): Promise<number[]> {
  const db = getDb();
  if (!db || opts.supplierIds.length === 0) return [];
  const supList = sql.join(opts.supplierIds.map((id) => sql`${id}`), sql`, `);
  const periodFilter = buildPurchasesPeriodEntryFilterSql(opts);
  const raw = rowsOf(
    await db.execute(sql`
      SELECT DISTINCT ae.purchaseOrderId AS poId
      FROM accountingEntries ae
      WHERE ae.purchaseOrderId IS NOT NULL
        AND ae.supplierId IN (${supList})
        AND ${periodFilter}
    `),
  );
  return raw.map((r) => Number(r.poId)).filter((id) => Number.isSafeInteger(id) && id > 0);
}

export async function getPurchasesReport(opts: {
  from: string;
  to: string;
  branchId?: number;
}): Promise<PurchasesReportResult> {
  const db = getDb();
  const empty: PurchasesReportResult = {
    rows: [],
    totals: { count: 0, total: "0", paid: "0", unpaid: "0" },
  };
  if (!db) return empty;

  const periodFilter = buildPurchasesPeriodEntryFilterSql(opts);

  // ملخّص لكل مورّد على أوامر الشراء الملتزمة (CONFIRMED/RECEIVED) ضمن النطاق.
  // unpaid = SUM(GREATEST(total - paidAmount, 0)) — لا قيم سالبة (الدفع الزائد لا يقلب الذمّة).
  const rawRows = rowsOf(
    await db.execute(sql`
      SELECT
        ae.supplierId AS supplierId,
        s.name AS supplierName,
        COUNT(DISTINCT ae.purchaseOrderId) AS orders,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType IN ('PURCHASE','RETURN') THEN ae.amount ${GRNI_PURCHASE_VOLUME_CASE} ELSE 0 END), 0) AS CHAR) AS total,
        CAST(COALESCE(SUM(CASE WHEN ae.entryType IN ('PAYMENT_OUT','EXCHANGE_SETTLE') THEN ae.amount WHEN ae.entryType = 'PAYMENT_IN' THEN -ae.amount ELSE 0 END), 0) AS CHAR) AS paid,
        CAST(GREATEST(COALESCE(SUM(CASE
          WHEN ae.entryType IN ('PURCHASE','RETURN','PAYMENT_IN') THEN ae.amount
          WHEN ae.entryType IN ('PAYMENT_OUT','EXCHANGE_SETTLE') THEN -ae.amount
          ${GRNI_PURCHASE_VOLUME_CASE}
          ELSE 0 END), 0), 0) AS CHAR) AS unpaid
      FROM accountingEntries ae
      JOIN suppliers s ON s.id = ae.supplierId
      WHERE ${periodFilter}
      GROUP BY ae.supplierId, s.name
      ORDER BY SUM(CASE WHEN ae.entryType IN ('PURCHASE','RETURN') THEN ae.amount ${GRNI_PURCHASE_VOLUME_CASE} ELSE 0 END) DESC
    `),
  );

  const rows: PurchasesReportRow[] = rawRows.map((r) => ({
    supplierId: r.supplierId != null ? Number(r.supplierId) : null,
    supplierName: r.supplierName ?? null,
    orders: Number(r.orders ?? 0),
    total: toDbMoney(money(r.total ?? 0)),
    paid: toDbMoney(money(r.paid ?? 0)),
    unpaid: toDbMoney(money(r.unpaid ?? 0)),
  }));

  // الإجماليات بـdecimal (لا parseFloat) — تفادي انجراف 0.01 على آلاف الأوامر.
  const totals = rows.reduce(
    (acc, r) => {
      acc.count += r.orders;
      acc.total = acc.total.add(money(r.total));
      acc.paid = acc.paid.add(money(r.paid));
      acc.unpaid = acc.unpaid.add(money(r.unpaid));
      return acc;
    },
    { count: 0, total: money(0), paid: money(0), unpaid: money(0) },
  );

  return {
    rows,
    totals: {
      count: totals.count,
      total: toDbMoney(totals.total),
      paid: toDbMoney(totals.paid),
      unpaid: toDbMoney(totals.unpaid),
    },
  };
}

/* ============================ ٢) سجلّ المشتريات (تفصيل البنود) ============================ */

export interface PurchaseRegisterRow {
  id: number;
  poId: number;
  poNumber: string | null;
  orderDate: string; // YYYY-MM-DD
  /**
   * إسناد الصفّ — دوران متمايزان (shared/uiContracts):
   *   • `supplierName`   = «الطرف الآخر» — الجهة المقابلة في المستند.
   *   • `orderedByName`  = «نفّذها»      — مَن أنشأ أمر الشراء (`purchaseOrders.createdBy`).
   * كان السجلّ يعرض المورّد وحده: تعرف ممّن اشتُري ولا تعرف مَن اشترى.
   */
  supplierName: string | null;
  orderedByName: string | null;
  productName: string | null;
  quantity: string;
  unitPrice: string;
  total: string;
}

export interface PurchaseRegisterResult {
  rows: PurchaseRegisterRow[];
  total: number; // عدد البنود الكلّي (للترقيم)
  totals: { amount: string };
}

export async function getPurchaseRegister(opts: {
  from: string;
  to: string;
  branchId?: number;
  supplierId?: number;
  /** بحث نصّي حرّ — رقم الأمر/اسم المورّد/اسم المنتج. */
  q?: string;
  limit?: number;
  offset?: number;
}): Promise<PurchaseRegisterResult> {
  const db = getDb();
  if (!db) return { rows: [], total: 0, totals: { amount: "0" } };

  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 2000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const branchPo = opts.branchId ? sql`AND po.branchId = ${opts.branchId}` : sql``;
  const supplierCond = opts.supplierId ? sql`AND po.supplierId = ${opts.supplierId}` : sql``;
  const q = opts.q?.trim();
  const qPattern = q ? `%${escapeLike(q)}%` : null;
  const fromStart = localDayStart(opts.from);
  const toExclusive = localNextDayStart(opts.to);
  // EXISTS بدل الاعتماد على JOIN موردين/منتجات — استعلام الإجماليات أدناه لا ينضمّ لهما.
  const qCond = qPattern
    ? sql`AND (
        po.poNumber LIKE ${qPattern}
        OR EXISTS (SELECT 1 FROM suppliers s2 WHERE s2.id = po.supplierId AND s2.name LIKE ${qPattern})
        OR EXISTS (
          SELECT 1 FROM productVariants pv2 JOIN products p2 ON p2.id = pv2.productId
          WHERE pv2.id = poi.variantId AND p2.name LIKE ${qPattern}
        )
      )`
    : sql``;

  // تفصيل بنود أوامر الشراء — كل البنود عدا الملغاة (CANCELLED) ضمن النطاق.
  // الترتيب: الأحدث أولاً (orderDate desc) ثم بند الـid (desc) لاستقرار الترقيم.
  const rawRows = rowsOf(
    await db.execute(sql`
      SELECT
        poi.id AS id,
        po.id AS poId,
        po.poNumber AS poNumber,
        DATE_FORMAT(DATE_ADD(po.orderDate, INTERVAL 3 HOUR), '%Y-%m-%d') AS orderDate,
        s.name AS supplierName,
        ou.name AS orderedByName,
        p.name AS productName,
        CAST(poi.quantity AS CHAR) AS quantity,
        CAST(poi.unitPrice AS CHAR) AS unitPrice,
        CAST(poi.total AS CHAR) AS total
      FROM purchaseOrderItems poi
      JOIN purchaseOrders po ON po.id = poi.purchaseOrderId
      JOIN productVariants pv ON pv.id = poi.variantId
      JOIN products p ON p.id = pv.productId
      LEFT JOIN suppliers s ON s.id = po.supplierId
      LEFT JOIN users ou ON ou.id = po.createdBy
      WHERE po.poStatus <> 'CANCELLED'
        AND po.orderDate >= ${fromStart} AND po.orderDate < ${toExclusive}
        ${branchPo}
        ${supplierCond}
        ${qCond}
      ORDER BY po.orderDate DESC, poi.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  );

  const rows: PurchaseRegisterRow[] = rawRows.map((r) => ({
    id: Number(r.id),
    poId: Number(r.poId),
    poNumber: r.poNumber ?? null,
    orderDate: String(r.orderDate ?? ""),
    supplierName: r.supplierName ?? null,
    orderedByName: (r.orderedByName as string | null) ?? null,
    productName: r.productName ?? null,
    quantity: String(r.quantity ?? "0"),
    unitPrice: toDbMoney(money(r.unitPrice ?? 0)),
    total: toDbMoney(money(r.total ?? 0)),
  }));

  // عد كلي + اجمالي المبلغ على الاوامر المعتمدة (CONFIRMED/RECEIVED) ضمن النطاق لـKPI والترقيم.
  const aggRow = rowsOf(
    await db.execute(sql`
      SELECT
        COUNT(*) AS cnt,
        CAST(COALESCE(SUM(CASE WHEN po.poStatus IN ('CONFIRMED', 'RECEIVED') THEN poi.total ELSE 0 END), 0) AS CHAR) AS amount
      FROM purchaseOrderItems poi
      JOIN purchaseOrders po ON po.id = poi.purchaseOrderId
      WHERE po.poStatus <> 'CANCELLED'
        AND po.orderDate >= ${fromStart} AND po.orderDate < ${toExclusive}
        ${branchPo}
        ${supplierCond}
        ${qCond}
    `),
  )[0] ?? { cnt: 0, amount: "0" };

  return {
    rows,
    total: Number(aggRow.cnt ?? 0),
    totals: { amount: toDbMoney(money(aggRow.amount ?? 0)) },
  };
}
