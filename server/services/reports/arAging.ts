import { and, asc, desc, eq, inArray, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import Decimal from "decimal.js";
import { alias } from "drizzle-orm/mysql-core";
import { openBalanceExpr, openBalanceOf } from "@shared/predicates/openBalance";
import { isDeadInvoiceStatus, isVoidedInvoiceStatus } from "@shared/invoiceStatus";
import {
  accountingEntries,
  customerReceiptSettlements,
  customers,
  invoiceItems,
  invoices,
  journalEntries,
  journalLines,
  orderPayments,
  productVariants,
  products,
  receipts,
  users,
  workOrders,
} from "../../../drizzle/schema";
import {
  digitalIntentSettlements,
  digitalRefundPayments,
} from "../../../drizzle/digitalSettlementSchema";
import { getDb } from "../../db";
import { money, sumMoney, toDbMoney } from "../money";
import { isPreInvoiceHoldReceiptCond } from "../reception/holdReceipts";
import { getCustomerInTransitCodExposure } from "../delivery/inTransitCodExposure";
import { nextDayStr, type StatementPeriod } from "./shared";
import { fulfillmentCharges, fulfillmentChargePayments } from "../../../drizzle/fulfillmentSchema";
import type {
  FinancialCellProvenancePayload,
  ProvenanceDocumentRef,
  ProvenanceMovementType,
  ProvenancePartyKind,
  ProvenanceSubItem,
} from "@shared/financialProvenance";
import { computeProvenanceReconciliation } from "@shared/financialProvenance";

/** Signed AR effects without a receipt; other ADJUST/DELIVERY_REMIT entries stay excluded. */
export function invoiceCorrectionArMovement(
  entryType: SQLWrapper = accountingEntries.entryType,
  dedupeKey: SQLWrapper = accountingEntries.dedupeKey,
) {
  const reclass = "INVOICE_CORRECTION_CUSTOMER_RECLASS:";
  const chargeReclass = "CHARGE_CORRECTION_CUSTOMER_RECLASS:";
  const custody = "INVOICE_AMEND_CUSTODY:";
  const charge = "FULFILLMENT_CHARGE_ACCRUAL:";
  const chargeCredit = "FULFILLMENT_CHARGE_CREDIT:";
  const chargeCancel = "FULFILLMENT_CHARGE_CANCEL:";
  const chargePartialReturn = "FULFILLMENT_CHARGE_PARTIAL_RETURN:";
  const chargeStoreCredit = "FULFILLMENT_CHARGE_STORE_CREDIT:";
  const chargeCourierCancel = "FULFILLMENT_CHARGE_COURIER_CANCEL:";
  const chargeShortfallCancel = "FULFILLMENT_CHARGE_SHORTFALL_CANCEL:";
  const woDepositCarryover = "WO_REISSUE_DEPOSIT_CARRYOVER:";
  const legacyReclassSettle = "LEGACY_RECLASS_SETTLE:";
  const noReceiptCredit = "NO-RECEIPT-CREDIT:";
  return sql`((${entryType} = 'ADJUST' AND (
      LEFT(${dedupeKey}, ${reclass.length}) = ${reclass}
      OR LEFT(${dedupeKey}, ${chargeReclass.length}) = ${chargeReclass}
      OR LEFT(${dedupeKey}, ${charge.length}) = ${charge}
      OR LEFT(${dedupeKey}, ${chargeCredit.length}) = ${chargeCredit}
      OR LEFT(${dedupeKey}, ${chargeCancel.length}) = ${chargeCancel}
      OR LEFT(${dedupeKey}, ${chargePartialReturn.length}) = ${chargePartialReturn}
      OR LEFT(${dedupeKey}, ${chargeStoreCredit.length}) = ${chargeStoreCredit}
      OR LEFT(${dedupeKey}, ${chargeCourierCancel.length}) = ${chargeCourierCancel}
      OR LEFT(${dedupeKey}, ${chargeShortfallCancel.length}) = ${chargeShortfallCancel}
      OR LEFT(${dedupeKey}, ${woDepositCarryover.length}) = ${woDepositCarryover}
      OR LEFT(${dedupeKey}, ${legacyReclassSettle.length}) = ${legacyReclassSettle}
      OR LEFT(${dedupeKey}, ${noReceiptCredit.length}) = ${noReceiptCredit}
    ))
    OR (${entryType} = 'DELIVERY_REMIT' AND LEFT(${dedupeKey}, ${custody.length}) = ${custody}))`;
}

/** Entry-ledger AR debit restoring unremitted courier custody on return/WO reversal (kept out of invoiceCorrectionArMovement so reconcileCustomerBalances does not double-count paidAmount relief). */
export function deliveryReturnArMovement(
  entryType: SQLWrapper = accountingEntries.entryType,
  dedupeKey: SQLWrapper = accountingEntries.dedupeKey,
) {
  const deliveryReturn = "DELIVERY_RETURN:";
  return sql`(${entryType} = 'DELIVERY_REMIT' AND LEFT(${dedupeKey}, ${deliveryReturn.length}) = ${deliveryReturn})`;
}

/** Excludes unapplied held work-order, reception-draft, and digital-intent deposits from branch-ledger AR reconstruction. */
export function notHeldCustomerDepositSql(
  receiptIdCol: SQLWrapper,
  invoiceIdCol: SQLWrapper,
  notesCol: SQLWrapper,
) {
  return sql`(
    NOT (
      (${notesCol} IS NOT NULL AND (${notesCol} LIKE '[DRAFT_DEPOSIT:%' OR ${notesCol} LIKE '[WO_DEPOSIT:%'))
      AND ${invoiceIdCol} IS NULL
      AND (
        ${receiptIdCol} IS NULL
        OR (
          NOT EXISTS (
            SELECT 1 FROM ${receipts} hr
            WHERE hr.id = ${receiptIdCol}
              AND hr.invoiceId IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${orderPayments} hop
            INNER JOIN ${orderPayments} app
              ON app.parentPaymentId = hop.id
              AND app.orderPayKind = 'APPLICATION'
            LEFT JOIN ${workOrders} awo
              ON app.orderPayAppliedKind = 'WORKORDER'
              AND awo.id = app.appliedId
            WHERE hop.receiptId = ${receiptIdCol}
              AND hop.orderPayKind = 'COLLECTION'
              AND hop.orderPayStatus = 'APPLIED'
              AND (app.orderPayAppliedKind = 'INVOICE' OR awo.invoiceId IS NOT NULL)
          )
        )
      )
    )
    AND (
      ${receiptIdCol} IS NULL
      OR (
        NOT EXISTS (
          SELECT 1 FROM ${receipts} hr
          INNER JOIN ${workOrders} hwo ON hwo.id = hr.workOrderId
          WHERE hr.id = ${receiptIdCol}
            AND hwo.invoiceId IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${orderPayments} hop
          WHERE hop.receiptId = ${receiptIdCol}
            AND hop.orderPayKind = 'COLLECTION'
            AND hop.orderPayStatus IN ('HELD', 'REFUNDED')
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${orderPayments} hopr
          INNER JOIN ${orderPayments} hopp ON hopp.id = hopr.parentPaymentId
          WHERE hopr.receiptId = ${receiptIdCol}
            AND hopr.orderPayKind = 'REFUND'
            AND hopp.orderPayStatus IN ('HELD', 'REFUNDED')
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${digitalIntentSettlements} hds
          WHERE hds.collectionReceiptId = ${receiptIdCol}
            AND hds.invoiceId IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${digitalRefundPayments} hdr
          WHERE hdr.receiptId = ${receiptIdCol}
            AND hdr.intentId IS NOT NULL
            AND hdr.invoiceId IS NULL
        )
      )
    )
  )`;
}

/** Real tender can include a customer liability; only claim allocations change AR. */
function customerReceiptArAmount() {
  return sql<string>`CASE WHEN EXISTS (SELECT 1 FROM accountingEntries receiptEffect
    WHERE receiptEffect.receiptId = ${receipts.id} AND
      (receiptEffect.dedupeKey LIKE 'FULFILLMENT_COURIER_EXCESS:%'
        OR receiptEffect.dedupeKey LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:%')) THEN 0
    WHEN EXISTS (SELECT 1 FROM accountingEntries chargeCollectionEffect
      WHERE chargeCollectionEffect.receiptId = ${receipts.id}
        AND (chargeCollectionEffect.dedupeKey LIKE 'FULFILLMENT_CHARGE_COLLECTION:%'
          OR chargeCollectionEffect.dedupeKey LIKE 'FULFILLMENT_CHARGE_CREDIT:%'))
    THEN COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp
      WHERE fcp.receiptId = ${receipts.id} AND fcp.kind IN ('COLLECTION','REFUND')), ${receipts.amount})
    ELSE ${receipts.amount} END`;
}

/** A cancelled posted sale and its dated reversal are separate historical movements. */
export function historicalInvoicePresentSql() {
  return sql`${invoices.status} <> 'CANCELLED' OR EXISTS (
    SELECT 1 FROM accountingEntries history
    WHERE history.invoiceId = ${invoices.id} AND history.entryType IN ('SALE','RETURN')
  )`;
}

function historicalInvoiceAmount() {
  return sql<string>`CASE WHEN (${historicalInvoicePresentSql()}) THEN ${invoices.total} ELSE 0 END`;
}

/** Shared document population for AR summary and drilldown; UNION prevents multiplying payments. */
export function arAgingDocumentsSql() {
  return sql`SELECT id,customerId,branchId,total,paidAmount,returnedTotal,invoiceStatus,dueDate,invoiceDate,
      invoiceNumber AS number,'INVOICE' AS documentType
    FROM invoices
    UNION ALL
    SELECT id,customerId,branchId,amount,paidAmount,0,'PENDING',NULL,COALESCE(approvedAt,completedAt,createdAt),
      CONCAT('CHARGE-',id),'FULFILLMENT_CHARGE'
    FROM fulfillmentCharges WHERE status IN ('APPROVED','COMPLETED') AND amount > paidAmount`;
}

export interface ARAgingRow {
  customerId: number;
  customerName: string;
  phone: string | null;
  customerType: string | null;
  currentBalance: string;
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d91p: string;
  unpaidTotal: string;
  /** الفرق بين الرصيد الجاري والمجموع المُبوَّب (OPENING/سندات مستقلّة خارج دلاء الفواتير، مُوقَّع).
   *  ⇒ d0_30+d31_60+d61_90+d91p + unbucketed === currentBalance (يتّزن دائماً). */
  unbucketed: string;
  oldestInvoiceDate: string | null;
  /** إجمالي مبالغ الدفع عند الاستلام (COD) العالقة في طريق التوصيل (طازج + متأخر). */
  inTransitCodAmount?: string;
  /** COD طازج ضمن مهلة السماح (<= 7 أيام) — مستثنى من حد الائتمان والمطالبات. */
  freshInTransitCod?: string;
  /** COD متأخر (> 7 أيام) — يعود للتعرّض الائتماني بوسم داخلي «راجع المندوب». */
  overdueInTransitCod?: string;
  /** عدد الإرساليات COD المتأخرة (> 7 أيام). */
  overdueInTransitCount?: number;
  /** الذمّة الآجلة الفعلية على العميل بعد استبعاد مبالغ COD في الطريق. */
  realCreditBalance?: string;
}

/** AR aging — buckets per customer. Filters: optional branchId.
 *  تُعمَّر الدلاء من **تاريخ الاستحقاق إن وُجد** (`COALESCE(dueDate, invoiceDate)`): فالبيع الآجل
 *  للشركات/الدوائر يُعمَّر من موعد استحقاقه الحقيقي، والفواتير بلا استحقاق تبقى على تاريخ الفاتورة
 *  (متوافق رجعياً). */
export async function getARAging(opts: { branchId?: number; limit?: number | null } = {}): Promise<ARAgingRow[]> {
  const db = getDb();
  if (!db) return [];
  // مسند «الرصيد المفتوح» من مصدره الواحد (`@shared/predicates/openBalance`) بدل كتابته بيدٍ
  // ستّ مرّاتٍ في استعلامٍ واحد — وكلُّ نسخةٍ يدويةٍ تبدأ عمرها بفرصةِ انحرافٍ جديدة. الأعمدة
  // بالاسم المستعار `i` لأنّ الاستعلام خامّ (الوحدةُ لا تستورد المخطّط عمداً فتصلح للحالتين).
  // والوضع `COLLECTIBLE` (المقصوص بـ`GREATEST(…, 0)`) هو ما كان مكتوباً هنا حرفياً، وهو
  // الصحيح لدلاء التقادم: فاتورةٌ دُفِعت زيادةً رصيدُها سالب، وجمعُه في الدلو يُنقص ذمّةَ
  // فاتورةٍ أخرى مستحقّة فيظهر العميل أقلّ مديونيةً ممّا هو.
  const openBalance = openBalanceExpr(
    { total: sql`i.total`, paidAmount: sql`i.paidAmount`, returnedTotal: sql`i.returnedTotal` },
    "COLLECTIBLE",
  );
  const branchFilter = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;
  // بطاقة العميل currentBalance على مستوى الشركة. عند تقرير فرع نعيد بناء رصيده من
  // القيود ذات المصدر الفرعي. عند غياب الدفتر لا تتجاوز الفواتير القديمة الرصيد
  // الدفتري الموجب للشركة؛ لا نعيد ديناً سُدد ولم تُحدّث تخصيصاته القديمة بعد.
  const branchBalanceJoin = opts.branchId
    ? sql`LEFT JOIN (
        SELECT custId AS customerId, SUM(bal) AS balance
        FROM (
          SELECT ae.customerId AS custId,
            SUM(CASE
              WHEN ae.entryType IN ('SALE','RETURN','OPENING') THEN ae.amount
              WHEN ae.entryType = 'PAYMENT_IN' AND (ae.dedupeKey LIKE 'FULFILLMENT_COURIER_EXCESS:%' OR ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:%') THEN 0
              WHEN ae.entryType = 'PAYMENT_IN' AND NOT ${notHeldCustomerDepositSql(sql`ae.receiptId`, sql`ae.invoiceId`, sql`ae.notes`)} THEN 0
              WHEN ae.entryType = 'PAYMENT_IN' THEN -CASE
                WHEN ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_COLLECTION:%'
                  THEN COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp WHERE fcp.receiptId=ae.receiptId AND fcp.kind='COLLECTION'),0)
                WHEN EXISTS (
                  SELECT 1 FROM ${orderPayments} hop
                  WHERE hop.receiptId = ae.receiptId
                    AND hop.orderPayKind = 'COLLECTION'
                    AND hop.orderPayStatus = 'APPLIED'
                )
                  THEN COALESCE((
                    SELECT SUM(app.amount)
                    FROM ${orderPayments} hop
                    INNER JOIN ${orderPayments} app
                      ON app.parentPaymentId = hop.id
                      AND app.orderPayKind = 'APPLICATION'
                    LEFT JOIN ${workOrders} awo
                      ON app.orderPayAppliedKind = 'WORKORDER'
                      AND awo.id = app.appliedId
                    WHERE hop.receiptId = ae.receiptId
                      AND hop.orderPayKind = 'COLLECTION'
                      AND (app.orderPayAppliedKind = 'INVOICE' OR awo.invoiceId IS NOT NULL)
                  ), 0)
                ELSE ae.amount END
              WHEN ae.entryType = 'PAYMENT_OUT' AND ae.dedupeKey LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:%' THEN 0
              WHEN ae.entryType = 'PAYMENT_OUT' AND NOT ${notHeldCustomerDepositSql(sql`ae.receiptId`, sql`ae.invoiceId`, sql`ae.notes`)} THEN 0
              WHEN ae.entryType = 'PAYMENT_OUT' THEN ae.amount
              WHEN ${invoiceCorrectionArMovement(sql`ae.entryType`, sql`ae.dedupeKey`)} THEN ae.amount
              WHEN ${deliveryReturnArMovement(sql`ae.entryType`, sql`ae.dedupeKey`)} THEN ae.amount
              WHEN ae.entryType = 'ADJUST' AND (
                ae.dedupeKey LIKE 'ADJUST:IQD:%'
                OR ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_OUT:%'
                OR ae.dedupeKey LIKE 'NO-RECEIPT-CREDIT:%'
              ) THEN ae.amount
              WHEN ae.entryType = 'ADJUST' AND (ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_IN:%' OR ae.dedupeKey LIKE 'AR_BAD_DEBT_WRITEOFF:%') THEN -ae.amount
              ELSE 0 END) AS bal
          FROM accountingEntries ae
          WHERE ae.customerId IS NOT NULL
            AND ae.branchId = ${opts.branchId}
            AND (ae.entryType IN ('SALE','RETURN','OPENING','PAYMENT_IN','PAYMENT_OUT')
              OR ${invoiceCorrectionArMovement(sql`ae.entryType`, sql`ae.dedupeKey`)}
              OR ${deliveryReturnArMovement(sql`ae.entryType`, sql`ae.dedupeKey`)}
              OR (ae.entryType = 'ADJUST' AND (
                ae.dedupeKey LIKE 'ADJUST:IQD:%'
                OR ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_OUT:%'
                OR ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_IN:%'
                OR ae.dedupeKey LIKE 'AR_BAD_DEBT_WRITEOFF:%'
                OR ae.dedupeKey LIKE 'NO-RECEIPT-CREDIT:%'
              )))
          GROUP BY ae.customerId
          UNION ALL
          SELECT jl.customerId AS custId,
            SUM(CAST(jl.debit AS DECIMAL(15,2)) - CAST(jl.credit AS DECIMAL(15,2))) AS bal
          FROM journalLines jl
          INNER JOIN journalEntries je ON je.id = jl.journalId
          WHERE jl.customerId IS NOT NULL
            AND jl.role IN ('AR', 'ACCOUNTS_RECEIVABLE')
            AND je.status = 'POSTED'
            AND je.postingProfile = 'MANUAL_JOURNAL'
            AND COALESCE(jl.branchId, je.branchId) = ${opts.branchId}
          GROUP BY jl.customerId
        ) t
        GROUP BY custId
      ) cb ON cb.customerId = c.id`
    : sql``;
  const currentBalanceExpr = opts.branchId
    ? sql`COALESCE(cb.balance, GREATEST(LEAST(c.currentBalance, COALESCE(SUM(${openBalance}), 0)), 0))`
    : sql`c.currentBalance`;
  const branchGroup = opts.branchId ? sql`, cb.balance` : sql``;
  const balanceHaving = opts.branchId
    ? sql`unpaidTotal > 0 OR currentBalance <> 0`
    : sql`unpaidTotal > 0 OR c.currentBalance <> 0`;
  // G13 (١٩/٦/٢٦): LIMIT حارس ضدّ OOM عند تحميل عشرات الآلاف من العملاء في الذاكرة.
  // ORDER BY unpaidTotal DESC ⇒ أكبر الذمم أولاً (المطلوبة فعلياً في المتابعة).
  // ٥٠٠٠ افتراضياً يفوق سقف عملاء أي متجر منفرد، لكن يمنع تسارع الفشل عند نموّ الجدول.
  const limit = Math.max(1, Math.min(opts.limit ?? 5000, 10000));
  // REP-03 (تدقيق ٢٠/٦): مرساة «اليوم» = UTC_DATE() لا CURDATE(). invoiceDate عمود timestamp
  // مخزَّن بـUTC، وdueDate عمود DATE بلا منطقة زمنية؛ CURDATE() يعطي تاريخ خادم MySQL المحلّي ⇒
  // عند حدّ اليوم ينزاح فرق الأيام يوماً واحداً فتقع الفاتورة في دلو خاطئ. UTC_DATE() يوحّد
  // الأساس مع DATE() للطابع الزمني المخزَّن بـUTC (وdueDate الـDATE يُحاذى عليه أيضاً بلا تحويل).
  // حدود الدلاء (<=30 / 31-60 / 61-90 / >90) تبقى كما هي.
  const rows = await db.execute(sql`
    SELECT
      c.id AS customerId,
      c.name AS customerName,
      c.phone,
      c.customerType,
      CAST(${currentBalanceExpr} AS CHAR) AS currentBalance,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) <= 30 THEN ${openBalance} ELSE 0 END), 0) AS CHAR) AS d0_30,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) BETWEEN 31 AND 60 THEN ${openBalance} ELSE 0 END), 0) AS CHAR) AS d31_60,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) BETWEEN 61 AND 90 THEN ${openBalance} ELSE 0 END), 0) AS CHAR) AS d61_90,
      CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) > 90 THEN ${openBalance} ELSE 0 END), 0) AS CHAR) AS d91p,
      CAST(COALESCE(SUM(${openBalance}), 0) AS CHAR) AS unpaidTotal,
      DATE_FORMAT(MIN(CASE WHEN i.invoiceStatus IN ('PENDING','PARTIALLY_PAID','CONFIRMED') THEN DATE(COALESCE(i.dueDate, i.invoiceDate)) END), '%Y-%m-%d') AS oldestInvoiceDate
    FROM customers c
    LEFT JOIN (
      ${arAgingDocumentsSql()}
    ) i
      ON i.customerId = c.id
      AND i.invoiceStatus IN ('PENDING', 'PARTIALLY_PAID', 'CONFIRMED')
      ${branchFilter}
    ${branchBalanceJoin}
    GROUP BY c.id, c.name, c.phone, c.customerType, c.currentBalance ${branchGroup}
    -- الطرف غير النشط لا يعني أن رصيده سقط محاسبياً. في نطاق الشركة نظهر كل رصيد
    -- غير صفري؛ وفي نطاق الفرع لا نُدخل رصيد بطاقة العميل العمومي غير القابل للتوزيع.
    HAVING ${balanceHaving}
    ORDER BY unpaidTotal DESC, c.currentBalance DESC
    ${opts.limit === null ? sql`` : sql`LIMIT ${limit}`}
  `);
  const data = (rows as any)[0] ?? rows;
  if (!Array.isArray(data)) return [];
  const mappedRows = (data as any[])
    .map((r) => {
      const scopedBalance = money(r.currentBalance);
      let d0_30 = money(r.d0_30 || 0);
      let d31_60 = money(r.d31_60 || 0);
      let d61_90 = money(r.d61_90 || 0);
      let d91p = money(r.d91p || 0);
      const rawUnpaid = money(r.unpaidTotal || 0);

      // حارس المبدأ المحاسبي الجوهري (DoD §٥):
      // إذا كان رصيد العميل صفراً أو سالباً (دائن)، فلا توجد ذمم مدينة مستحقة على العميل إطلاقاً
      // وكل الفواتير المفتوحة في الدفتر تخضع للتسوية التلقائية كمسددة
      if (scopedBalance.lte(0)) {
        return {
          ...(r as ARAgingRow),
          currentBalance: toDbMoney(scopedBalance),
          d0_30: "0.00",
          d31_60: "0.00",
          d61_90: "0.00",
          d91p: "0.00",
          unpaidTotal: "0.00",
          unbucketed: toDbMoney(scopedBalance),
          oldestInvoiceDate: null,
        };
      }

      // إذا كان إجمالي الفواتير المفتوحة الخام يفوق الرصيد الفعلي المدين:
      // الفارق يمثل سدادات غير مخصصة تخفض الذمم وفق قاعدة الأسبقية المحاسبية FIFO
      // (الأقدم يُسدد أولاً: >90 ثم 61-90 ثم 31-60 ثم 0-30)
      if (rawUnpaid.gt(scopedBalance)) {
        let unallocatedPayment = rawUnpaid.minus(scopedBalance);

        // تخفيض دلو >90
        const alloc91p = Decimal.min(d91p, unallocatedPayment);
        d91p = d91p.minus(alloc91p);
        unallocatedPayment = unallocatedPayment.minus(alloc91p);

        // تخفيض دلو 61-90
        if (unallocatedPayment.gt(0)) {
          const alloc61_90 = Decimal.min(d61_90, unallocatedPayment);
          d61_90 = d61_90.minus(alloc61_90);
          unallocatedPayment = unallocatedPayment.minus(alloc61_90);
        }

        // تخفيض دلو 31-60
        if (unallocatedPayment.gt(0)) {
          const alloc31_60 = Decimal.min(d31_60, unallocatedPayment);
          d31_60 = d31_60.minus(alloc31_60);
          unallocatedPayment = unallocatedPayment.minus(alloc31_60);
        }

        // تخفيض دلو 0-30
        if (unallocatedPayment.gt(0)) {
          const alloc0_30 = Decimal.min(d0_30, unallocatedPayment);
          d0_30 = d0_30.minus(alloc0_30);
          unallocatedPayment = unallocatedPayment.minus(alloc0_30);
        }

        const effectiveUnpaid = scopedBalance;
        return {
          ...(r as ARAgingRow),
          currentBalance: toDbMoney(scopedBalance),
          d0_30: toDbMoney(d0_30),
          d31_60: toDbMoney(d31_60),
          d61_90: toDbMoney(d61_90),
          d91p: toDbMoney(d91p),
          unpaidTotal: toDbMoney(effectiveUnpaid),
          unbucketed: "0.00",
        };
      }

      // الحالة الطبيعية: rawUnpaid <= scopedBalance
      // الفارق (scopedBalance - rawUnpaid) رصيد افتتاحي/غير مفوتر موجب
      const effectiveUnpaid = rawUnpaid;
      const unbucketed = scopedBalance.minus(effectiveUnpaid);

      return {
        ...(r as ARAgingRow),
        currentBalance: toDbMoney(scopedBalance),
        d0_30: toDbMoney(d0_30),
        d31_60: toDbMoney(d31_60),
        d61_90: toDbMoney(d61_90),
        d91p: toDbMoney(d91p),
        unpaidTotal: toDbMoney(effectiveUnpaid),
        unbucketed: toDbMoney(unbucketed),
      };
    })
    .filter((r) => {
      // استبعاد الحسابات الصفرية تماماً (الرصيد الجاري صفر والذمة المستحقة صفر)
      return !(money(r.currentBalance).isZero() && money(r.unpaidTotal).isZero());
    });

  const codMap = await getCustomerInTransitCodExposure(
    db,
    mappedRows.map((r) => Number(r.customerId)),
    opts.branchId ?? null,
  );
  return mappedRows.map((r) => {
    const cod = codMap.get(Number(r.customerId));
    const totalInTransit = money(cod?.totalInTransitCod ?? 0);
    const bal = money(r.currentBalance);
    const realCredit = bal.gt(0) ? Decimal.max(0, bal.minus(totalInTransit)) : bal;
    return {
      ...r,
      inTransitCodAmount: toDbMoney(totalInTransit),
      freshInTransitCod: cod?.freshInTransitCod ?? "0.00",
      overdueInTransitCod: cod?.overdueInTransitCod ?? "0.00",
      overdueInTransitCount: cod?.overdueConsignmentCount ?? 0,
      realCreditBalance: toDbMoney(realCredit),
    };
  });
}

export interface StatementLineItem {
  id: number;
  productId: number | null;
  variantId: number | null;
  productName: string;
  sku: string | null;
  quantity: string;
  unitPrice: string;
  discount: string;
  total: string;
}

export interface CustomerStatementInvoice {
  id: number;
  invoiceNumber: string;
  invoiceDate: Date;
  dueDate: Date | null;
  total: string;
  /** Original posted obligation used only by the chronological statement. */
  ledgerTotal: string;
  /** Current obligation; original total remains immutable statement evidence. */
  currentTotal: string;
  remainingAmount: string;
  paidAmount: string;
  // REP-06: إجمالي المُرتجَع على الفاتورة — يلزم لحساب المتبقّي الصحيح في الواجهة
  // (total − paidAmount − returnedTotal). إغفاله كان يُظهر متبقّياً موجباً لفاتورة سُدِّد صافيها.
  returnedTotal: string;
  status: string;
  sourceType: string;
  createdBy: number | null;
  createdByName: string | null;
  items?: StatementLineItem[];
  provenance?: FinancialCellProvenancePayload;
}

export interface CustomerStatementPayment {
  id: number;
  invoiceId: number | null;
  invoiceNumber?: string | null;
  direction: "IN" | "OUT";
  amount: string;
  paymentMethod: string;
  status: string;
  createdAt: Date;
  /** سند مستقل (B1): receipt بلا فاتورة بل بطرف partyType=CUSTOMER — دفعة على الحساب/استرداد. */
  isStandalone: boolean;
  voucherNumber: string | null;
  description: string | null;
  createdBy: number | null;
  createdByName: string | null;
  balanceBefore?: string;
  balanceAfter?: string;
  provenance?: FinancialCellProvenancePayload;
}

export interface CustomerStatementResult {
  customer: Pick<typeof customers.$inferSelect, "id" | "name" | "phone" | "customerType" | "creditLimit" | "defaultPriceTier" | "currentBalance">;
  invoices: CustomerStatementInvoice[];
  openInvoices: Array<{
    id: number;
    invoiceNumber: string;
    invoiceDate: Date;
    dueDate: Date | null;
    branchId: number | null;
    total: string;
    paidAmount: string;
    returnedTotal: string;
    remainingAmount: string;
    status: string;
    sourceType: string;
  }>;
  payments: CustomerStatementPayment[];
  fulfillmentCharges: Array<{id:number;description:string;category:string;amount:string;paidAmount:string;refundedAmount:string;remainingAmount:string;createdAt:Date}>;
  fulfillmentHeldExcess: string;
  ledger: {
    openingBeforeFrom: string;
    totalDebit: string;
    totalCredit: string;
    closingBalance: string;
  };
  summary: {
    totalSales: string;
    totalPaid: string;
    unpaid: string;
    currentBalance: string;
    companyCurrentBalance: string;
    scopedBranchId: number | null;
    /** الرصيد المُرحَّل: قيد OPENING المستورد + (مع from) كل النشاط السابق للفترة. */
    openingBalance: string;
    openingBeforeFrom: string;
    unallocatedCredit: string;
    /** ش٤ (I11): صافي عرابين المسوّدات المحتجزة (غير المطبَّقة على فاتورة) — سطر إفصاح. */
    heldDepositsTotal: string;
    /** مبالغ الدفع عند الاستلام (COD) في طريق التوصيل. */
    inTransitCodAmount?: string;
    freshInTransitCod?: string;
    overdueInTransitCod?: string;
    overdueInTransitCount?: number;
    /** الذمّة الآجلة الفعلية على العميل (بعد فصل مبالغ COD في طريق التوصيل). */
    realCreditBalance?: string;
  };
}

/** شرط «دفعات هذا العميل»: receipts مرتبطة بفواتيره (عبر join) **أو** سندات مستقلّة
 *  (بلا invoiceId، partyType=CUSTOMER) — إصلاح علّة: السندات المستقلّة كانت غائبة عن الكشف
 *  فيظهر الرصيد الجاري «منحرفاً» بلا تفسير في الحركة المعروضة. */
function customerPaymentLink(customerId: number) {
  return or(
    and(
      eq(invoices.customerId, customerId),
      // تدقيق ٦/٨ (ث٢/ث٦/ث١٤): إيصالُ أمانة أجرة التوصيل مختومٌ بالفاتورة لأسبابٍ تشغيلية
      // (ربطُ الأمانة بمستندها) لا لأنّه دفعةٌ من العميل — مالُ طرفٍ ثالث لم يمسّ paidAmount
      // ولا currentBalance. عرضُه دفعةً كان يُظهر العميل دائناً بقيمة الأجرة ويُنقص رصيده
      // المُرحَّل بلا سند. البصمة البنيوية: إيصالات التمرير وحدها تحمل partyType='OTHER'،
      // ودفعاتُ العميل الحقيقية تتركه NULL أو 'CUSTOMER'.
      sql`(${receipts.partyType} IS NULL OR ${receipts.partyType} <> 'OTHER')`,
    ),
    and(
      isNull(receipts.invoiceId),
      eq(receipts.partyType, "CUSTOMER"),
      eq(receipts.partyId, customerId),
      // ش٤ (V5 دفاعيّ): إيصال احتجازٍ سابق للفاتورة (عربون WO/مسوّدة) ليس «سنداً مستقلاً» —
      // لم يمسّ currentBalance، وعرضه دفعةً على الحساب يجعل الكشف يكذب (I11). إيصالات
      // الاحتجاز لا تكتب partyType أصلاً (نمط WO القائم) — الشرط صمّام أمانٍ بنيويّ.
      sql`NOT (${isPreInvoiceHoldReceiptCond()})`,
    )
  );
}

/**
 * الرصيد المُرحَّل لعميل:
 *  - دائماً: مجموع قيود OPENING (ترسيخ الرصيد الافتتاحي المستورد — import-integration).
 *  - مع from: + مجموع فواتيره الملتزمة قبل from (CANCELLED مُستثناة — التزامها أُلغي، كما في reconcile)
 *             − صافي دفعاته قبل from (IN ينقص ذمته، OUT يزيدها؛ فقط الإيصالات التي أثّرت على الرصيد:
 *               approvalStatus=APPROVED و status ∈ {COMPLETED، REVERSED} — انظر payRow/F5).
 * كل الجمع بدقّة decimal (§٥).
 */
async function customerOpeningBalance(customerId: number, from?: string, to?: string, branchId?: number, allActivity = false) {
  const db = getDb()!;
  // ب-١ (١٦/٨): تصحيح الرصيد الافتتاحيّ صار **قيد فرقٍ مؤرَّخاً** لا تعديلاً للأصل. لذا
  // «الافتتاحيّ كما في تاريخ س» = مجموع قيود OPENING **حتى س** لا مجموعها كلّها: تصحيحٌ وقع
  // اليوم لا يجوز أن يدخل رصيد كشفٍ بدأ الشهر الماضي — وإلّا تغيّر كشفٌ ماضٍ بلا حركةٍ تفسّره.
  const fromTs = from ? `${from} 00:00:00` : null;
  // مع to وحده تُحمَل قيود الافتتاح حتى نهايته فقط، لا التصحيحات اللاحقة للفترة.
  const openingBeforeDate = from ?? (to ? nextDayStr(to) : null);
  const openRow = await db
    .select({ v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)` })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "OPENING"),
        eq(accountingEntries.customerId, customerId),
        branchId ? eq(accountingEntries.branchId, branchId) : undefined,
        openingBeforeDate ? sql`${accountingEntries.entryDate} < ${openingBeforeDate}` : undefined,
      ),
    );
  let opening = money(openRow[0]?.v ?? 0);
  if (!fromTs && !allActivity) return opening;
  const invRow = await db
    .select({ v: sql<string>`COALESCE(SUM(CAST(${historicalInvoiceAmount()} AS DECIMAL(15,2))), 0)` })
    .from(invoices)
    .where(
      and(
        eq(invoices.customerId, customerId),
        branchId ? eq(invoices.branchId, branchId) : undefined,
        fromTs ? sql`${invoices.invoiceDate} < ${fromTs}` : undefined
      )
    );
  const payRow = await db
    .select({
      v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${customerReceiptArAmount()} ELSE -${customerReceiptArAmount()} END), 0)`,
    })
    .from(receipts)
    .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
    .where(
      and(
        customerPaymentLink(customerId),
        branchId ? eq(receipts.branchId, branchId) : undefined,
        // F5 (تدقيق ٢/٧): الإيصالات التي أثّرت فعلاً على currentBalance (مرّت عبر adjustCustomerBalance) =
        //   approvalStatus=APPROVED و status ∈ (COMPLETED للنشطة + REVERSED للأصل المُعتمَد ثم الملغى، ليوازن
        //   تعويضَه COMPLETED فيصير أثر السند الملغى صفراً). المعلّق/المرفوض (approvalStatus≠APPROVED) لم يمسّ
        //   الرصيد ⇒ يُستبعَد. (سابقاً: COMPLETED فقط ⇒ الأصل REVERSED يُستبعَد بينما تعويضه يُحتسَب = ساق واحدة.)
        sql`${receipts.status} IN ('COMPLETED','REVERSED')`,
        eq(receipts.approvalStatus, "APPROVED"),
        fromTs ? sql`${receipts.createdAt} < ${fromTs}` : undefined
      )
    );
  // AR-OPENING-RETURN (تدقيق ٢/٧): الرصيد المُرحَّل كان يجمع كامل total الفاتورة (الفاتورة المُرتجَعة
  // كلياً تبقى status='RETURNED' لا CANCELLED) وينقص الدفعات فقط — دون طرح المرتجعات ⇒ رصيد مُرحَّل
  // منفوخ بمقدار كل مرتجع سابق للفترة (يُطالَب العميل بدينٍ أسقطه مرتجعٌ موثَّق، ولا يتّزن الكشف مع
  // currentBalance). قيد RETURN يُخزَّن بمبلغ سالب (=returnedTotal الكامل)؛ الاسترداد النقدي مُلتقَط
  // أصلاً في payRow (receipt OUT مربوط بالفاتورة) فلا ازدواج — نُضيف مبلغ المرتجعات (سالباً) هنا.
  const retRow = await db
    .select({ v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)` })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "RETURN"),
        eq(accountingEntries.customerId, customerId),
        isNull(accountingEntries.supplierId),
        branchId ? eq(accountingEntries.branchId, branchId) : undefined,
        from ? sql`${accountingEntries.entryDate} < ${from}` : undefined
      )
    );
  // COD-COURIER (مراجعة عدائية ١٢/٧ + ٩/٨): تحصيلات المندوب تسدّد الذمّة دون أن يلتقطها payRow:
  //   (أ) تحصيل طلب متجر — قيد PAYMENT_IN **بلا إيصال** إطلاقاً (النقد بعهدة المندوب).
  //   (ب) توريد إرسالية استقبال (recordDeliveryRemittance) — قيد PAYMENT_IN مربوطٌ بإيصال درجٍ
  //       **مجمَّع** (invoiceId=NULL، partyType=OTHER) لا يطابقه customerPaymentLink أبداً.
  // بدونهما يُرحَّل كامل total الفاتورة فيظهر العميل مديناً بما سدّده للمندوب. البصمة المشتركة:
  // قيد PAYMENT_IN بفاتورةٍ لكن **بلا إيصالٍ مربوطٍ بفاتورة** (دفعات البيع العادية إيصالها يحمل
  // invoiceId فيلتقطها payRow) ⇒ لا ازدواج مع payRow بالبناء.
  const codReceipts = alias(receipts, "codReceipts");
  const codPayRow = await db
    .select({ v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)` })
    .from(accountingEntries)
    .leftJoin(codReceipts, eq(accountingEntries.receiptId, codReceipts.id))
    .where(
      and(
        eq(accountingEntries.entryType, "PAYMENT_IN"),
        eq(accountingEntries.customerId, customerId),
        branchId ? eq(accountingEntries.branchId, branchId) : undefined,
        sql`(${accountingEntries.invoiceId} IS NOT NULL OR ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_CHARGE_CUSTODY:%' OR ${accountingEntries.dedupeKey} LIKE 'PAYMENT_IN:CUST_OVERPAY:CARD:%')`,
        sql`${codReceipts.invoiceId} IS NULL`,
        from ? sql`${accountingEntries.entryDate} < ${from}` : undefined
      )
    );
  const correctionRow = await db.select({
    v: sql<string>`COALESCE(SUM(CASE
      WHEN ${accountingEntries.entryType} = 'ADJUST' AND (${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_IN:%' OR ${accountingEntries.dedupeKey} LIKE 'AR_BAD_DEBT_WRITEOFF:%') THEN -${accountingEntries.amount}
      ELSE ${accountingEntries.amount}
    END), 0)`,
  })
    .from(accountingEntries).where(and(
      eq(accountingEntries.customerId, customerId),
      sql`(${invoiceCorrectionArMovement()} OR ${deliveryReturnArMovement()} OR (${accountingEntries.entryType} = 'ADJUST' AND (${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_OUT:%' OR ${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_IN:%' OR ${accountingEntries.dedupeKey} LIKE 'AR_BAD_DEBT_WRITEOFF:%' OR ${accountingEntries.dedupeKey} LIKE 'NO-RECEIPT-CREDIT:%')))`,
      branchId ? eq(accountingEntries.branchId, branchId) : undefined,
      from ? sql`${accountingEntries.entryDate} < ${from}` : undefined,
    ));
  const manualArRow = await db
    .select({
      v: sql<string>`COALESCE(SUM(CAST(${journalLines.debit} AS DECIMAL(15,2)) - CAST(${journalLines.credit} AS DECIMAL(15,2))), 0)`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .where(
      and(
        eq(journalLines.customerId, customerId),
        inArray(journalLines.role, ["AR", "ACCOUNTS_RECEIVABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
        branchId
          ? sql`COALESCE(${journalLines.branchId}, ${journalEntries.branchId}) = ${branchId}`
          : undefined,
        from ? sql`${journalEntries.entryDate} < ${from}` : undefined,
      ),
    );
  return opening
    .plus(money(invRow[0]?.v ?? 0))
    .minus(money(payRow[0]?.v ?? 0))
    .minus(money(codPayRow[0]?.v ?? 0))
    .plus(money(correctionRow[0]?.v ?? 0))
    .plus(money(manualArRow[0]?.v ?? 0))
    .plus(money(retRow[0]?.v ?? 0));
}

/** Customer account statement: invoices + payments + running summary.
 *  مع فترة اختيارية: الفواتير على invoiceDate والدفعات على createdAt ضمن [from، to+يوم)،
 *  والملخّص يعكس مستندات الفترة المعروضة. بلا فترة = السلوك القديم نفسه. */
export async function getCustomerStatement(
  customerId: number,
  period: StatementPeriod & { includeItems?: boolean } = {}
): Promise<CustomerStatementResult | null> {
  const db = getDb();
  if (!db) return null;
  const c = (await db.select({
    id: customers.id,
    name: customers.name,
    phone: customers.phone,
    customerType: customers.customerType,
    creditLimit: customers.creditLimit,
    defaultPriceTier: customers.defaultPriceTier,
    currentBalance: customers.currentBalance,
  }).from(customers).where(eq(customers.id, customerId)).limit(1))[0];
  if (!c) return null;
  const { from, to, branchId } = period;

  const invConds = [eq(invoices.customerId, customerId)];
  if (from) invConds.push(sql`${invoices.invoiceDate} >= ${`${from} 00:00:00`}`);
  if (to) invConds.push(sql`${invoices.invoiceDate} < ${`${nextDayStr(to)} 00:00:00`}`);
  if (branchId) invConds.push(eq(invoices.branchId, branchId));
  const invoiceActor = alias(users, "customerStatementInvoiceActor");
  const invs = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      dueDate: invoices.dueDate,
      total: invoices.total,
      ledgerTotal: historicalInvoiceAmount(),
      paidAmount: invoices.paidAmount,
      returnedTotal: invoices.returnedTotal,
      status: invoices.status,
      sourceType: invoices.sourceType,
      createdBy: invoices.createdBy,
      createdByName: sql<string | null>`COALESCE(${invoiceActor.name}, ${invoiceActor.username})`,
      discountAmount: invoices.discountAmount,
      taxAmount: invoices.taxAmount,
      deliveryFee: invoices.deliveryFee,
      deliveryFree: invoices.deliveryFree,
      deliveryWaivedAmount: invoices.deliveryWaivedAmount,
      shopConsignmentFee: sql<string | null>`(SELECT dc.deliveryFee FROM deliveryConsignments dc WHERE dc.invoiceId = ${invoices.id} AND dc.consignmentFeeCollection = 'SHOP' AND dc.parcelStatus NOT IN ('CANCELLED','RETURNED') ORDER BY dc.id DESC LIMIT 1)`,
      cashRoundingAdjustment: invoices.cashRoundingAdjustment,
    })
    .from(invoices)
    .leftJoin(invoiceActor, eq(invoiceActor.id, invoices.createdBy))
    .where(and(...invConds))
    .orderBy(desc(invoices.invoiceDate));

  // الدفعات تُفلتَر على تاريخها هي (createdAt) لا على فواتيرها: دفعةٌ داخل الفترة على
  // فاتورة أقدم منها يجب أن تظهر — هذا جوهر الدلالة المحاسبية للكشف بفترة.
  const payConds = [customerPaymentLink(customerId)];
  if (branchId) payConds.push(eq(receipts.branchId, branchId));
  // لا تدخل الحركة إلا إذا أثرت مالياً فعلاً. السند المعلّق/المرفوض لا قيد له،
  // وREVERSED يبقى ليتصافي مع الإيصال التعويضي.
  payConds.push(eq(receipts.approvalStatus, "APPROVED"));
  payConds.push(sql`${receipts.status} IN ('COMPLETED', 'REVERSED')`);
  if (from) payConds.push(sql`${receipts.createdAt} >= ${`${from} 00:00:00`}`);
  if (to) payConds.push(sql`${receipts.createdAt} < ${`${nextDayStr(to)} 00:00:00`}`);
  const receiptActor = alias(users, "customerStatementReceiptActor");
  const payments = await db
    .select({
      id: receipts.id,
      invoiceId: receipts.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      direction: receipts.direction,
      amount: customerReceiptArAmount(),
      paymentMethod: receipts.paymentMethod,
      status: receipts.status,
      createdAt: receipts.createdAt,
      voucherNumber: receipts.voucherNumber,
      description: receipts.description,
      createdBy: receipts.createdBy,
      createdByName: sql<string | null>`COALESCE(${receiptActor.name}, ${receiptActor.username})`,
    })
    .from(receipts)
    .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
    .leftJoin(receiptActor, eq(receiptActor.id, receipts.createdBy))
    .where(and(...payConds))
    .orderBy(asc(receipts.createdAt), asc(receipts.id));

  // COD-COURIER (مراجعة عدائية ١٢/٧ + ٩/٨): تحصيلات المندوب كدفعات مرئية في الكشف كي يظهر
  // السداد كمستندٍ متتبَّع (لا فاتورة PAID بلا دفعة) — تشمل تحصيل المتجر (بلا إيصال) **وتوريد
  // إرسالية الاستقبال** (إيصاله مجمَّع بلا فاتورة فلا يظهر في payments؛ نفس بصمة codPayRow
  // أعلاه حرفياً وإلا انحرف الكشف عن الرصيد المُرحَّل). المعرّف سالبٌ لتمييزه عن الإيصالات.
  const codStmtReceipts = alias(receipts, "codStmtReceipts");
  const codPayConds = [
    eq(accountingEntries.entryType, "PAYMENT_IN"),
    eq(accountingEntries.customerId, customerId),
    sql`(${accountingEntries.invoiceId} IS NOT NULL OR ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_CHARGE_CUSTODY:%' OR ${accountingEntries.dedupeKey} LIKE 'PAYMENT_IN:CUST_OVERPAY:CARD:%')`,
    sql`${codStmtReceipts.invoiceId} IS NULL`,
  ];
  if (branchId) codPayConds.push(eq(accountingEntries.branchId, branchId));
  if (from) codPayConds.push(sql`${accountingEntries.entryDate} >= ${`${from} 00:00:00`}`);
  if (to) codPayConds.push(sql`${accountingEntries.entryDate} < ${`${nextDayStr(to)} 00:00:00`}`);
  const codPayments = await db
    .select({
      id: accountingEntries.id,
      dedupeKey: accountingEntries.dedupeKey,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      amount: accountingEntries.amount,
      createdAt: accountingEntries.entryDate,
      notes: accountingEntries.notes,
      createdBy: accountingEntries.createdBy,
      createdByName: accountingEntries.createdByNameSnapshot,
    })
    .from(accountingEntries)
    .leftJoin(codStmtReceipts, eq(accountingEntries.receiptId, codStmtReceipts.id))
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .where(and(...codPayConds));

  // مرتجع البيع الائتماني يخفض ذمة العميل بلا receipt. نعرض قيد RETURN نفسه
  // كدائن، ويظل رد النقد (receipt OUT) مديناً؛ فيتطابق صافي الكشف مع currentBalance.
  const returnConds = [
    eq(accountingEntries.entryType, "RETURN"),
    eq(accountingEntries.customerId, customerId),
    isNull(accountingEntries.supplierId),
  ];
  if (from) returnConds.push(sql`${accountingEntries.entryDate} >= ${from}`);
  if (to) returnConds.push(sql`${accountingEntries.entryDate} <= ${to}`);
  if (branchId) returnConds.push(eq(accountingEntries.branchId, branchId));
  const returnPayments = await db
    .select({
      id: accountingEntries.id,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      amount: accountingEntries.amount,
      createdAt: accountingEntries.entryDate,
      notes: accountingEntries.notes,
      createdBy: accountingEntries.createdBy,
      createdByName: accountingEntries.createdByNameSnapshot,
    })
    .from(accountingEntries)
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .where(and(...returnConds));

  const correctionConds = [
    eq(accountingEntries.customerId, customerId),
    sql`(${invoiceCorrectionArMovement()} OR ${deliveryReturnArMovement()} OR (${accountingEntries.entryType} = 'ADJUST' AND (${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_OUT:%' OR ${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_IN:%' OR ${accountingEntries.dedupeKey} LIKE 'AR_BAD_DEBT_WRITEOFF:%' OR ${accountingEntries.dedupeKey} LIKE 'NO-RECEIPT-CREDIT:%')))`,
  ];
  if (from) correctionConds.push(sql`${accountingEntries.entryDate} >= ${`${from} 00:00:00`}`);
  if (to) correctionConds.push(sql`${accountingEntries.entryDate} < ${`${nextDayStr(to)} 00:00:00`}`);
  if (branchId) correctionConds.push(eq(accountingEntries.branchId, branchId));
  const correctionMovements = await db
    .select({
      id: accountingEntries.id,
      dedupeKey: accountingEntries.dedupeKey,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      amount: sql<string>`CASE
        WHEN ${accountingEntries.entryType} = 'ADJUST' AND (${accountingEntries.dedupeKey} LIKE 'CUSTOMER_INTERBRANCH_IN:%' OR ${accountingEntries.dedupeKey} LIKE 'AR_BAD_DEBT_WRITEOFF:%') THEN -${accountingEntries.amount}
        ELSE ${accountingEntries.amount}
      END`,
      createdAt: accountingEntries.entryDate,
      notes: accountingEntries.notes,
      createdBy: accountingEntries.createdBy,
      createdByName: accountingEntries.createdByNameSnapshot,
    })
    .from(accountingEntries)
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .where(and(...correctionConds));

  const manualArMovements = await db
    .select({
      id: journalLines.id,
      entryDate: journalEntries.entryDate,
      debit: journalLines.debit,
      credit: journalLines.credit,
      notes: accountingEntries.notes,
      createdBy: accountingEntries.createdBy,
      createdByName: accountingEntries.createdByNameSnapshot,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .leftJoin(accountingEntries, eq(accountingEntries.id, journalEntries.entryId))
    .where(
      and(
        eq(journalLines.customerId, customerId),
        inArray(journalLines.role, ["AR", "ACCOUNTS_RECEIVABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
        branchId
          ? sql`COALESCE(${journalLines.branchId}, ${journalEntries.branchId}) = ${branchId}`
          : undefined,
        from ? sql`${journalEntries.entryDate} >= ${from}` : undefined,
        to ? sql`${journalEntries.entryDate} <= ${to}` : undefined,
      ),
    );

  // ب-١ (١٦/٨): قيود تصحيح الرصيد الافتتاحيّ **الواقعة داخل الفترة** حركةٌ في الكشف لا رصيدٌ
  // مُرحَّل (المُرحَّل صار مقصوراً على ما قبل `from`). بدون هذا السطر يفقد الكشف اتزانه:
  // المُرحَّل يستبعدها والحركة لا تعرضها ⇒ الختاميّ ≠ الرصيد الجاري بمقدار التصحيح.
  const openingMoveConds = [
    eq(accountingEntries.entryType, "OPENING"),
    eq(accountingEntries.customerId, customerId),
  ];
  if (branchId) openingMoveConds.push(eq(accountingEntries.branchId, branchId));
  if (from) openingMoveConds.push(sql`${accountingEntries.entryDate} >= ${from}`);
  if (to) openingMoveConds.push(sql`${accountingEntries.entryDate} <= ${to}`);
  // بلا فترة: المُرحَّل يشمل كلّ القيود أصلاً ⇒ لا نُكرّرها حركةً.
  const openingAdjustments = from
    ? await db
        .select({
          id: accountingEntries.id,
          amount: accountingEntries.amount,
          createdAt: accountingEntries.entryDate,
          notes: accountingEntries.notes,
          createdBy: accountingEntries.createdBy,
          createdByName: accountingEntries.createdByNameSnapshot,
        })
        .from(accountingEntries)
        .where(and(...openingMoveConds))
    : [];

  const openingBalance = await customerOpeningBalance(customerId, from, to, branchId);
  const currentBalance = branchId
    ? await customerOpeningBalance(customerId, undefined, undefined, branchId, true)
    : money(c.currentBalance ?? 0);
  const chargeConds=[eq(fulfillmentCharges.customerId,customerId),inArray(fulfillmentCharges.status,["APPROVED","COMPLETED"])];
  if(branchId)chargeConds.push(eq(fulfillmentCharges.branchId,branchId));
  if(from)chargeConds.push(sql`COALESCE(${fulfillmentCharges.approvedAt}, ${fulfillmentCharges.completedAt}, ${fulfillmentCharges.createdAt}) >= ${`${from} 00:00:00`}`);
  if(to)chargeConds.push(sql`COALESCE(${fulfillmentCharges.approvedAt}, ${fulfillmentCharges.completedAt}, ${fulfillmentCharges.createdAt}) < ${`${nextDayStr(to)} 00:00:00`}`);
  const chargeRows=await db.select().from(fulfillmentCharges).where(and(...chargeConds));
  const codExposure = (await getCustomerInTransitCodExposure(db, [customerId], branchId ?? null)).get(customerId);
  const excessRows=await db.select({amount:sql<string>`COALESCE(SUM(CASE
    WHEN ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_CHARGE_COLLECTION:%' THEN ${accountingEntries.amount} - COALESCE((SELECT SUM(fcp.amount) FROM fulfillmentChargePayments fcp WHERE fcp.receiptId=${accountingEntries.receiptId} AND fcp.kind='COLLECTION'),0)
    WHEN ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_COURIER_EXCESS:%' THEN ${accountingEntries.amount}
    WHEN ${accountingEntries.dedupeKey} LIKE 'FULFILLMENT_CHARGE_EXCESS_REFUND:%' THEN -${accountingEntries.amount} ELSE 0 END),0)`})
    .from(accountingEntries).where(and(eq(accountingEntries.customerId,customerId),branchId?eq(accountingEntries.branchId,branchId):undefined,
      to?sql`${accountingEntries.entryDate} < ${`${nextDayStr(to)} 00:00:00`}`:undefined));

  // ش٤ (I11): عرابين المسوّدات المحتجزة للعميل — **سطر إفصاحٍ منفصل** لا حركة كشف: المال
  // مقبوضٌ فعلاً (إيصال + قيد) لكنه لم يُطبَّق على فاتورةٍ ولم يمسّ الرصيد الجاري. بدونه
  // يسأل العميل «أين عربوني؟» والكشف صامت. الصافي = Σ COLLECTION(HELD) − ردودها الجزئية.
  const heldRows = await db
    .select({
      id: orderPayments.id,
      amount: orderPayments.amount,
      kind: orderPayments.kind,
      parentPaymentId: orderPayments.parentPaymentId,
      status: orderPayments.status,
    })
    .from(orderPayments)
    .where(
      and(
        eq(orderPayments.customerId, customerId),
        branchId ? eq(orderPayments.branchId, branchId) : undefined,
        sql`${orderPayments.kind} IN ('COLLECTION','APPLICATION','REFUND')`,
      ),
    );
  const collectionRemaining = new Map<number, Decimal>();
  for (const r of heldRows) {
    if (r.kind === "COLLECTION") {
      collectionRemaining.set(Number(r.id), money(r.amount));
    }
  }
  for (const r of heldRows) {
    if (
      (r.kind === "APPLICATION" || r.kind === "REFUND") &&
      r.parentPaymentId != null &&
      collectionRemaining.has(Number(r.parentPaymentId))
    ) {
      const pid = Number(r.parentPaymentId);
      collectionRemaining.set(
        pid,
        Decimal.max(0, collectionRemaining.get(pid)!.minus(money(r.amount))),
      );
    }
  }
  let heldDeposits = money(0);
  for (const rem of Array.from(collectionRemaining.values())) {
    heldDeposits = heldDeposits.plus(rem);
  }
  // إضافة عرابين أوامر الشغل المفتوحة غير المفوترة (دون ازدواج لأن APPLICATION خُصمت أعلاه)
  const openWoConds = [
    eq(workOrders.customerId, customerId),
    inArray(workOrders.status, ["RECEIVED", "IN_PROGRESS", "READY"]),
    isNull(workOrders.invoiceId),
    sql`${workOrders.deposit} > 0`,
  ];
  if (branchId) openWoConds.push(eq(workOrders.branchId, branchId));
  const [openWoDepAgg] = await db
    .select({ total: sql<string>`COALESCE(SUM(${workOrders.deposit}), 0)` })
    .from(workOrders)
    .where(and(...openWoConds));
  heldDeposits = heldDeposits.plus(money(openWoDepAgg?.total ?? 0));

  // أموال بدقّة decimal.js (§٥) — لا Number/toFixed على الأموال.
  // Current sales exclude voided originals and returned goods. Historical rows and
  // their compensating movements remain unchanged in the chronological ledger.
  const currentTotalOf = (i: (typeof invs)[number]) => isVoidedInvoiceStatus(i.status)
    ? money(0) : Decimal.max(0, money(i.total).minus(money(i.returnedTotal)));
  const totalSales = sumMoney(invs.map(currentTotalOf));
  const totalPaid = sumMoney(invs.filter(i => !isVoidedInvoiceStatus(i.status)).map(i => i.paidAmount));
  // REP-06: المتبقّي على الفاتورة المستحقّة = total − paidAmount − returnedTotal (مقصوص ≥ 0)؛
  // إغفال returnedTotal كان يضخّم المتبقّي بعد مرتجع جزئي على فاتورة آجلة.
  // `openBalanceOf` هو النظيرُ الحسابيّ لِـ`openBalance` أعلاه بنفس الوضع — يُثبت اختبارُ
  // التكافؤ في الوحدة أنّ الطرفين يُخرجان الرقم نفسه، فلا ينحرف مجموعُ الكشف عن مجموع الدلاء.
  const unpaid = sumMoney(
    invs
      .filter((i) => i.status === "PENDING" || i.status === "PARTIALLY_PAID")
      .map((i) => openBalanceOf(i, "COLLECTIBLE"))
  ).plus(sumMoney(chargeRows.map(r=>money(r.amount).minus(r.paidAmount))));

  const invoiceIds = invs.map((i) => Number(i.id)).filter((id) => id > 0);
  const invoiceItemMap = new Map<number, ProvenanceSubItem[]>();
  const detailedItemsMap = new Map<number, StatementLineItem[]>();
  const includeItems = period.includeItems !== false;
  if (invoiceIds.length > 0) {
    const itemRows = await db
      .select({
        invoiceId: invoiceItems.invoiceId,
        id: invoiceItems.id,
        productId: productVariants.productId,
        variantId: invoiceItems.variantId,
        name: sql<string>`COALESCE(${invoiceItems.itemNameSnapshot}, ${products.name})`,
        sku: productVariants.sku,
        quantity: invoiceItems.quantity,
        unitPrice: invoiceItems.unitPrice,
        discountAmount: invoiceItems.discountAmount,
        total: invoiceItems.total,
      })
      .from(invoiceItems)
      .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(invoiceItems.invoiceId, invoiceIds));

    for (const it of itemRows) {
      const invId = Number(it.invoiceId);
      const list = invoiceItemMap.get(invId) ?? [];
      list.push({
        id: it.id,
        label: it.name || "بند فاتورة",
        amount: toDbMoney(money(it.total ?? 0)),
        quantity: it.quantity != null ? Number(it.quantity) : undefined,
        unitPrice: it.unitPrice != null ? toDbMoney(money(it.unitPrice)) : undefined,
        type: "item",
      });
      invoiceItemMap.set(invId, list);
      if (includeItems) {
        const dList = detailedItemsMap.get(invId) ?? [];
        dList.push({
          id: Number(it.id),
          productId: it.productId != null ? Number(it.productId) : null,
          variantId: it.variantId != null ? Number(it.variantId) : null,
          productName: it.name || "بند فاتورة",
          sku: it.sku ?? null,
          quantity: String(it.quantity ?? "0"),
          unitPrice: toDbMoney(money(it.unitPrice ?? 0)),
          discount: toDbMoney(money(it.discountAmount ?? 0)),
          total: toDbMoney(money(it.total ?? 0)),
        });
        detailedItemsMap.set(invId, dList);
      }
    }
  }

  const openInvoicesRows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      dueDate: invoices.dueDate,
      branchId: invoices.branchId,
      total: invoices.total,
      paidAmount: invoices.paidAmount,
      returnedTotal: invoices.returnedTotal,
      status: invoices.status,
      sourceType: invoices.sourceType,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.customerId, customerId),
        inArray(invoices.status, ["PENDING", "PARTIALLY_PAID"]),
        branchId ? eq(invoices.branchId, branchId) : undefined,
      ),
    )
    .orderBy(asc(invoices.invoiceDate), asc(invoices.id));

  const unallocRows = await db
    .select({
      amount: sql<string>`COALESCE(SUM(${customerReceiptSettlements.unallocatedAmount}), 0)`,
    })
    .from(customerReceiptSettlements)
    .where(
      and(
        eq(customerReceiptSettlements.customerId, customerId),
        isNull(customerReceiptSettlements.reversalReceiptId),
        branchId ? eq(customerReceiptSettlements.branchId, branchId) : undefined,
      ),
    );
  const trackedUnallocCredit = money(unallocRows[0]?.amount ?? 0);
  const unallocatedCredit = trackedUnallocCredit.gt(0)
    ? trackedUnallocCredit
    : currentBalance.lt(0)
      ? currentBalance.abs()
      : money(0);

  const buildPaymentProvenance = (p: {
    id: number;
    invoiceId: number | null;
    invoiceNumber?: string | null;
    direction: "IN" | "OUT";
    amount: string;
    paymentMethod: string;
    status: string;
    createdAt: Date;
    isStandalone: boolean;
    voucherNumber: string | null;
    description: string | null;
    createdBy: number | null;
    createdByName: string | null;
  }): FinancialCellProvenancePayload => {
    const pAmount = toDbMoney(money(p.amount ?? 0));
    const isRet = p.paymentMethod === "RETURN";
    const isCod = p.paymentMethod === "COD";
    const isOpening = p.paymentMethod === "OPENING_ADJ";
    const isInvoiceAdjustment = p.paymentMethod === "INVOICE_ADJUSTMENT" || p.paymentMethod === "CHARGE_ADJUSTMENT";

    let movementType: ProvenanceMovementType = "collection";
    if (isInvoiceAdjustment) {
      movementType = "difference";
    } else if (p.direction === "OUT") {
      movementType = "delivery";
    } else if (isRet) {
      movementType = "difference";
    } else if (isOpening) {
      movementType = "balance";
    }

    const docRefs: ProvenanceDocumentRef[] = [];
    if (p.voucherNumber) {
      docRefs.push({
        docType: "voucher",
        docNumber: p.voucherNumber,
        date: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      });
    }
    if (p.invoiceId) {
      docRefs.push({
        docType: "invoice",
        docNumber: p.invoiceNumber
          ? p.invoiceNumber.startsWith("INV-")
            ? p.invoiceNumber
            : `INV-${p.invoiceNumber}`
          : `INV-${p.invoiceId}`,
        docId: p.invoiceId,
        date: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      });
    }
    if (p.id > 0) {
      docRefs.push({
        docType: "receipt",
        docNumber: `REC-${p.id}`,
        docId: p.id,
        date: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      });
    }

    const subItems: ProvenanceSubItem[] = [
      {
        id: `pay-${p.id}`,
        label: p.description || (isRet ? "مرتجع مبيعات" : isCod ? "تحصيل مندوب توصيل" : "سداد دفعة عميل"),
        amount: pAmount,
        type: isRet || isInvoiceAdjustment ? "adjustment" : "item",
      },
    ];

    return {
      movementType,
      title: p.description || (p.isStandalone ? "سند قبض مستقل" : "دفعة سداد"),
      totalAmount: pAmount,
      party: {
        name: c.name,
        kind: "customer",
        id: c.id,
        phone: c.phone,
      },
      documentRef: docRefs[0] ?? null,
      docRefs,
      paymentMethod: p.paymentMethod,
      actorName: p.createdByName,
      actor: p.createdByName ? { name: p.createdByName, id: p.createdBy } : null,
      notes: p.description,
      subItems,
      reconciliation: computeProvenanceReconciliation(pAmount, subItems),
    };
  };

  return {
    customer: c,
    fulfillmentCharges:chargeRows.map(r=>({id:r.id,description:r.description,category:r.category,amount:r.amount,paidAmount:r.paidAmount,refundedAmount:r.refundedAmount,remainingAmount:toDbMoney(Decimal.max(0,money(r.amount).minus(r.paidAmount))),createdAt:r.approvedAt??r.completedAt??r.createdAt})),
    fulfillmentHeldExcess:toDbMoney(money(excessRows[0]?.amount??"0")),
    invoices: invs.map((i) => {
      const invTotal = toDbMoney(money(i.total ?? 0));
      const rawItems = invoiceItemMap.get(Number(i.id)) ?? [];
      const subItems: ProvenanceSubItem[] = [...rawItems];

      if (i.discountAmount && money(i.discountAmount).gt(0)) {
        subItems.push({
          id: `disc-${i.id}`,
          label: "خصم تجاري / ترويجي",
          amount: `-${toDbMoney(money(i.discountAmount))}`,
          type: "discount",
        });
      }
      if (i.taxAmount && money(i.taxAmount).gt(0)) {
        subItems.push({
          id: `tax-${i.id}`,
          label: "ضريبة",
          amount: toDbMoney(money(i.taxAmount)),
          type: "tax",
        });
      }
      if (i.deliveryFee && money(i.deliveryFee).gt(0)) {
        subItems.push({
          id: `deliv-${i.id}`,
          label: "أجرة توصيل",
          amount: toDbMoney(money(i.deliveryFee)),
          type: "shipping",
        });
      }
      if (i.cashRoundingAdjustment && !money(i.cashRoundingAdjustment).isZero()) {
        const isNeg = money(i.cashRoundingAdjustment).isNegative();
        subItems.push({
          id: `round-${i.id}`,
          label: "تقريب نقدي د.ع",
          amount: isNeg
            ? `-${toDbMoney(money(i.cashRoundingAdjustment).abs())}`
            : toDbMoney(money(i.cashRoundingAdjustment)),
          type: "rounding",
        });
      }

      if (subItems.length === 0) {
        subItems.push({
          id: `inv-${i.id}`,
          label: `فاتورة مبيعات #${i.invoiceNumber}`,
          amount: invTotal,
        });
      } else {
        const currentSum = subItems.reduce((acc, it) => acc.plus(money(it.amount)), money(0));
        const diff = money(invTotal).minus(currentSum);
        if (!diff.isZero() && diff.abs().lte(100)) {
          subItems.push({
            id: `adj-${i.id}`,
            label: "تسوية فروق / تقريب",
            amount: diff.isNegative() ? `-${toDbMoney(diff.abs())}` : toDbMoney(diff),
            type: "adjustment",
          });
        }
      }

      if (
        (!i.deliveryFee || money(i.deliveryFee).lte(0)) &&
        (i.deliveryFree || money(i.shopConsignmentFee ?? "0").gt(0))
      ) {
        const waivedAmt = money(i.deliveryWaivedAmount ?? "0").gt(0)
          ? money(i.deliveryWaivedAmount ?? "0")
          : money(i.shopConsignmentFee ?? "0");
        subItems.push({
          id: `deliv-shop-${i.id}`,
          label: waivedAmt.gt(0)
            ? `توصيل مجاني على حساب المكتبة (تحمّلتها المكتبة: ${toDbMoney(waivedAmt)} د.ع)`
            : "توصيل مجاني على حساب المكتبة",
          amount: "0.00",
          type: "shipping",
        });
      }

      const reconciliation = computeProvenanceReconciliation(invTotal, subItems);

      const invoiceProvenance: FinancialCellProvenancePayload = {
        movementType: "revenue",
        title: `فاتورة مبيعات #${i.invoiceNumber}`,
        totalAmount: invTotal,
        party: {
          name: c.name,
          kind: "customer",
          id: c.id,
          phone: c.phone,
        },
        documentRef: {
          docType: "invoice",
          docNumber: i.invoiceNumber,
          docId: Number(i.id),
          date: i.invoiceDate instanceof Date ? i.invoiceDate.toISOString() : String(i.invoiceDate),
        },
        docRefs: [
          {
            docType: "invoice",
            docNumber: i.invoiceNumber,
            docId: Number(i.id),
            date: i.invoiceDate instanceof Date ? i.invoiceDate.toISOString() : String(i.invoiceDate),
          },
        ],
        actorName: i.createdByName,
        actor: i.createdByName ? { name: i.createdByName, id: i.createdBy ? Number(i.createdBy) : null } : null,
        notes: `حالة الفاتورة: ${i.status}`,
        subItems,
        reconciliation,
      };

      return {
        id: Number(i.id),
        invoiceNumber: i.invoiceNumber,
        invoiceDate: i.invoiceDate,
        dueDate: i.dueDate,
        total: String(i.total),
        ledgerTotal: toDbMoney(money(i.ledgerTotal)),
        currentTotal: toDbMoney(currentTotalOf(i)),
        remainingAmount: isDeadInvoiceStatus(i.status) ? "0.00" : toDbMoney(openBalanceOf(i, "COLLECTIBLE")),
        paidAmount: String(i.paidAmount),
        returnedTotal: String(i.returnedTotal ?? "0"),
        status: i.status,
        sourceType: i.sourceType,
        createdBy: i.createdBy ? Number(i.createdBy) : null,
        createdByName: i.createdByName,
        ...(includeItems ? { items: detailedItemsMap.get(Number(i.id)) ?? [] } : {}),
        provenance: invoiceProvenance,
      };
    }),
    openInvoices: openInvoicesRows.map((o) => ({
      id: Number(o.id),
      invoiceNumber: o.invoiceNumber,
      invoiceDate: o.invoiceDate,
      dueDate: o.dueDate,
      branchId: o.branchId != null ? Number(o.branchId) : null,
      total: toDbMoney(money(o.total)),
      paidAmount: toDbMoney(money(o.paidAmount)),
      returnedTotal: toDbMoney(money(o.returnedTotal ?? 0)),
      remainingAmount: toDbMoney(openBalanceOf(o, "COLLECTIBLE")),
      status: o.status,
      sourceType: o.sourceType,
    })),
    payments: [
      ...correctionMovements.map((e) => {
        const item = {
          id: -3_000_000_000 - Number(e.id),
          invoiceId: e.invoiceId == null ? null : Number(e.invoiceId),
          invoiceNumber: e.invoiceNumber ? String(e.invoiceNumber) : null,
          direction: (money(e.amount).isNegative() ? "IN" : "OUT") as "IN" | "OUT",
          amount: money(e.amount).abs().toFixed(2),
          paymentMethod: e.dedupeKey?.startsWith("FULFILLMENT_CHARGE_") ? "CHARGE_ADJUSTMENT" : "INVOICE_ADJUSTMENT",
          status: "COMPLETED",
          createdAt: e.createdAt,
          isStandalone: false,
          voucherNumber: null,
          description: e.notes ?? "تسوية ذمة الفاتورة دون حركة نقدية",
          createdBy: e.createdBy == null ? null : Number(e.createdBy),
          createdByName: e.createdByName,
        };
        return { ...item, provenance: buildPaymentProvenance(item) };
      }),
      ...payments.map((p) => {
        const item = {
          id: Number(p.id),
          invoiceId: p.invoiceId ? Number(p.invoiceId) : null,
          invoiceNumber: p.invoiceNumber ? String(p.invoiceNumber) : null,
          direction: p.direction as "IN" | "OUT",
          amount: String(p.amount),
          paymentMethod: String(p.paymentMethod),
          status: String(p.status),
          createdAt: p.createdAt,
          isStandalone: p.invoiceId == null,
          voucherNumber: p.voucherNumber ? String(p.voucherNumber) : null,
          description: p.description ? String(p.description) : null,
          createdBy: p.createdBy ? Number(p.createdBy) : null,
          createdByName: p.createdByName,
        };
        return {
          ...item,
          provenance: buildPaymentProvenance(item),
        };
      }),
      ...codPayments.map((e) => {
        const isCardOverpay = String(e.dedupeKey ?? "").startsWith(
          "PAYMENT_IN:CUST_OVERPAY:CARD:",
        );
        const item = {
          id: -Number(e.id),
          invoiceId: e.invoiceId ? Number(e.invoiceId) : null,
          invoiceNumber: e.invoiceNumber ? String(e.invoiceNumber) : null,
          direction: "IN" as const,
          amount: String(e.amount),
          paymentMethod: isCardOverpay ? "CARD" : "COD",
          status: "COMPLETED",
          createdAt: e.createdAt,
          isStandalone: isCardOverpay,
          voucherNumber: null,
          description: e.notes
            ? String(e.notes)
            : isCardOverpay
              ? "رصيد فائض للعميل بالبطاقة"
              : "تحصيل مندوب التوصيل",
          createdBy: e.createdBy ? Number(e.createdBy) : null,
          createdByName: e.createdByName,
        };
        return {
          ...item,
          provenance: buildPaymentProvenance(item),
        };
      }),
      ...returnPayments.map((e) => {
        const item = {
          id: -1_000_000_000 - Number(e.id),
          invoiceId: e.invoiceId ? Number(e.invoiceId) : null,
          invoiceNumber: e.invoiceNumber ? String(e.invoiceNumber) : null,
          direction: "IN" as const,
          amount: money(e.amount).abs().toFixed(2),
          paymentMethod: "RETURN",
          status: "COMPLETED",
          createdAt: e.createdAt,
          isStandalone: false,
          voucherNumber: null,
          description: e.notes ? String(e.notes) : "مرتجع مبيعات",
          createdBy: e.createdBy ? Number(e.createdBy) : null,
          createdByName: e.createdByName,
        };
        return {
          ...item,
          provenance: buildPaymentProvenance(item),
        };
      }),
      ...openingAdjustments.map((e) => {
        const item = {
          id: -2_000_000_000 - Number(e.id),
          invoiceId: null as number | null,
          invoiceNumber: null as string | null,
          direction: (money(e.amount).isNegative() ? "IN" : "OUT") as "IN" | "OUT",
          amount: money(e.amount).abs().toFixed(2),
          paymentMethod: "OPENING_ADJ",
          status: "COMPLETED",
          createdAt: e.createdAt,
          isStandalone: true,
          voucherNumber: null,
          description: e.notes ? String(e.notes) : "تصحيح رصيد افتتاحي",
          createdBy: e.createdBy ? Number(e.createdBy) : null,
          createdByName: e.createdByName,
        };
        return {
          ...item,
          provenance: buildPaymentProvenance(item),
        };
      }),
      ...manualArMovements.flatMap((m): CustomerStatementPayment[] => {
        const debit = money(m.debit);
        const credit = money(m.credit);
        const out: CustomerStatementPayment[] = [];
        if (debit.gt(0)) {
          const item = {
            id: -4_000_000_000 - Number(m.id),
            invoiceId: null as number | null,
            invoiceNumber: null as string | null,
            direction: "OUT" as const,
            amount: debit.toFixed(2),
            paymentMethod: "MANUAL_JOURNAL",
            status: "COMPLETED",
            createdAt: new Date(m.entryDate),
            isStandalone: true,
            voucherNumber: null,
            description: m.notes ? String(m.notes) : "قيد يدوي على ذمة العميل",
            createdBy: m.createdBy ? Number(m.createdBy) : null,
            createdByName: m.createdByName ?? null,
          };
          out.push({ ...item, provenance: buildPaymentProvenance(item) });
        }
        if (credit.gt(0)) {
          const item = {
            id: -4_500_000_000 - Number(m.id),
            invoiceId: null as number | null,
            invoiceNumber: null as string | null,
            direction: "IN" as const,
            amount: credit.toFixed(2),
            paymentMethod: "MANUAL_JOURNAL",
            status: "COMPLETED",
            createdAt: new Date(m.entryDate),
            isStandalone: true,
            voucherNumber: null,
            description: m.notes ? String(m.notes) : "قيد يدوي على ذمة العميل",
            createdBy: m.createdBy ? Number(m.createdBy) : null,
            createdByName: m.createdByName ?? null,
          };
          out.push({ ...item, provenance: buildPaymentProvenance(item) });
        }
        return out;
      }),
    ].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    ...(() => {
      const invDebit = invs.reduce((acc, i) => acc.plus(money(i.ledgerTotal ?? 0)), money(0));
      const allPayments = [
        ...correctionMovements.map((e) => ({ dir: money(e.amount).isNegative() ? "IN" : "OUT", amt: money(e.amount).abs() })),
        ...payments.map((p) => ({ dir: p.direction, amt: money(p.amount) })),
        ...codPayments.map((e) => ({ dir: "IN", amt: money(e.amount) })),
        ...returnPayments.map((e) => ({ dir: "IN", amt: money(e.amount).abs() })),
        ...openingAdjustments.map((e) => ({ dir: money(e.amount).isNegative() ? "IN" : "OUT", amt: money(e.amount).abs() })),
        ...manualArMovements.flatMap((m) => [
          ...(money(m.debit).gt(0) ? [{ dir: "OUT" as const, amt: money(m.debit) }] : []),
          ...(money(m.credit).gt(0) ? [{ dir: "IN" as const, amt: money(m.credit) }] : []),
        ]),
      ];
      let ledgerDebit = invDebit;
      let ledgerCredit = money(0);
      for (const mv of allPayments) {
        if (mv.dir === "OUT") ledgerDebit = ledgerDebit.plus(mv.amt);
        else ledgerCredit = ledgerCredit.plus(mv.amt);
      }
      const closingBalance = openingBalance.plus(ledgerDebit).minus(ledgerCredit);
      return {
        ledger: {
          openingBeforeFrom: toDbMoney(openingBalance),
          totalDebit: toDbMoney(ledgerDebit),
          totalCredit: toDbMoney(ledgerCredit),
          closingBalance: toDbMoney(closingBalance),
        },
      };
    })(),
    summary: {
      totalSales: toDbMoney(totalSales),
      totalPaid: toDbMoney(totalPaid),
      unpaid: toDbMoney(unpaid),
      currentBalance: toDbMoney(currentBalance),
      companyCurrentBalance: String(c.currentBalance ?? "0"),
      scopedBranchId: branchId ?? null,
      openingBalance: toDbMoney(openingBalance),
      openingBeforeFrom: toDbMoney(openingBalance),
      unallocatedCredit: toDbMoney(unallocatedCredit),
      heldDepositsTotal: toDbMoney(heldDeposits),
      inTransitCodAmount: codExposure?.totalInTransitCod ?? "0.00",
      freshInTransitCod: codExposure?.freshInTransitCod ?? "0.00",
      overdueInTransitCod: codExposure?.overdueInTransitCod ?? "0.00",
      overdueInTransitCount: codExposure?.overdueConsignmentCount ?? 0,
      realCreditBalance: toDbMoney(
        currentBalance.gt(0)
          ? Decimal.max(0, currentBalance.minus(money(codExposure?.totalInTransitCod ?? 0)))
          : currentBalance,
      ),
    },
  };
}
