// خدمة التعرّض الائتماني للعملاء (للقراءة فقط) — تُغذّي تقرير «التعرّض الائتماني» وتنبيه الخطر في الكوكبِت.
//
// تجيب على سؤال البيع الآجل: من أعطيه آجلاً؟ من أوقف عنه؟ من يحتاج اتصال تحصيل؟
// تجمع من جداول موجودة (بلا جدول جديد):
//  • customers.currentBalance/creditLimit — الرصيد الجاري وحدّ الائتمان.
//  • invoices (PENDING/PARTIALLY_PAID) — شرائح الأعمار + أعلى فاتورة غير مسدّدة + أقدم استحقاق.
//  • receipts (IN COMPLETED) — تاريخ آخر دفعة (سند مرتبط بفاتورة أو سند مستقلّ partyType=CUSTOMER).
//
// ⚠️ أسماء أعمدة DB الخام: invoices.invoiceStatus · receipts.receiptStatus/voucherPartyType.
// مرساة «اليوم» UTC_DATE() (نظير getARAging — تفادي انزياح المنطقة الزمنية). كل الأموال بـdecimal (§٥).
import Decimal from "decimal.js";
import { sql, type SQL } from "drizzle-orm";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import { orderPayments, receipts, workOrders } from "../../drizzle/schema";
import {
  digitalIntentSettlements,
  digitalRefundPayments,
} from "../../drizzle/digitalSettlementSchema";
import { getDb } from "../db";
import {
  COD_TRANSIT_GRACE_DAYS,
  getCustomerInTransitCodExposure,
} from "./delivery/inTransitCodExposure";
import { money, toDbMoney } from "./money";
import {
  arAgingDocumentsSql,
  deliveryReturnArMovement,
  invoiceCorrectionArMovement,
} from "./reports/arAging";

function notHeldCustomerDepositSql(
  receiptIdCol: SQL,
  invoiceIdCol: SQL,
  notesCol: SQL,
): SQL {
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

/** فكّ نتيجة mysql2 (الصفوف في الفهرس 0). */
function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

export type CreditRisk = "high" | "medium" | "low";

export interface CreditExposureRow {
  customerId: number;
  customerName: string;
  phone: string | null;
  customerType: string | null;
  /** الرصيد الجاري (موجب = مدين لنا). */
  currentBalance: string;
  /** حدّ الائتمان إن وُجد (NULL = غير محدّد). */
  creditLimit: string | null;
  /** المتأخّر من الرصيد (فواتير تجاوزت ٣٠ يوماً: 31-60 + 61-90 + 90+). */
  overdueAmount: string;
  /** أعلى فاتورة غير مسدّدة (المتبقّي عليها). */
  highestUnpaid: string;
  /** أقصى أيام تأخّر على أقدم فاتورة مستحقّة (0 إن لا تأخّر). */
  daysOverdue: number;
  /** تاريخ آخر دفعة (YYYY-MM-DD) أو null. */
  lastPaymentDate: string | null;
  /** الائتمان المتاح = الحدّ − الرصيد (null إن لا حدّ). */
  availableCredit: string | null;
  /** نسبة استخدام الحدّ % (null إن لا حدّ). */
  utilizationPct: number | null;
  /** تجاوز الحدّ؟ */
  overLimit: boolean;
  /** مبلغ التجاوز (0 إن لا تجاوز). */
  overLimitAmount: string;
  /** تصنيف الخطر. */
  risk: CreditRisk;
  inTransitCodAmount?: string;
  freshInTransitCod?: string;
  overdueInTransitCod?: string;
  overdueInTransitCount?: number;
  realCreditBalance?: string;
}

export interface CreditExposureResult {
  rows: CreditExposureRow[];
  summary: {
    /** عدد العملاء المدينين. */
    customers: number;
    /** إجمالي التعرّض (مجموع الأرصدة الموجبة). */
    totalExposure: string;
    /** إجمالي المتأخّر (+٣٠ يوم). */
    totalOverdue: string;
    /** عدد المتجاوزين للحدّ. */
    overLimitCount: number;
    /** إجمالي مبالغ التجاوز. */
    overLimitAmount: string;
    /** عدد عالي الخطورة. */
    highRiskCount: number;
  };
}

/**
 * التعرّض الائتماني لكل عميل مدين. الفرع يُصفّي شرائح الفواتير (نظير getARAging)؛ الرصيد الجاري
 * عالميّ على العميل. التصنيف:
 *  - high  : تجاوز الحدّ، أو وجود ذمم +٩٠ يوم.
 *  - medium: ذمم ٦١–٩٠ يوم، أو استخدام >٨٠٪ من الحدّ.
 *  - low   : غير ذلك.
 */
export async function getCreditExposure(opts: { branchId?: number; limit?: number } = {}): Promise<CreditExposureResult> {
  const empty: CreditExposureResult = {
    rows: [],
    summary: { customers: 0, totalExposure: "0", totalOverdue: "0", overLimitCount: 0, overLimitAmount: "0", highRiskCount: 0 },
  };
  const db = getDb();
  if (!db) return empty;

  // مسند «الرصيد المفتوح» من مصدره الواحد (`@shared/predicates/openBalance`) بالاسم المستعار
  // `i`، ستُّ مرّاتٍ في استعلامٍ واحد كانت مكتوبةً بيد. الوضع `COLLECTIBLE` (المقصوص) هو
  // القائم حرفياً وهو الصحيح هنا: الشرائح تُجمَع، و«أعلى فاتورة» تُقارَن، وشرط `HAVING`
  // يُقارِن بصفر — والسالبُ في أيٍّ منها يخترع ائتماناً لم يُمنَح.
  const openBalance = openBalanceExpr(
    { total: sql`i.total`, paidAmount: sql`i.paidAmount`, returnedTotal: sql`i.returnedTotal` },
    "COLLECTIBLE",
  );
  const branchFilter = opts.branchId ? sql`AND i.branchId = ${opts.branchId}` : sql``;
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
              WHEN ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'CUSTOMER_INTERBRANCH_IN:%' THEN -ae.amount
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
  const payBranchFilter = opts.branchId ? sql`AND r.branchId = ${opts.branchId}` : sql``;
  const limit = Math.max(1, Math.min(opts.limit ?? 5000, 10000));

  const effectiveOpen = sql`GREATEST(0, ${openBalance} - COALESCE(itc.freshCod, 0))`;
  const raw = rowsOf(
    await db.execute(sql`
      SELECT
        c.id AS customerId,
        c.name AS customerName,
        c.phone,
        c.customerType,
        CAST(${currentBalanceExpr} AS CHAR) AS currentBalance,
        CASE WHEN c.creditLimit IS NULL THEN NULL ELSE CAST(c.creditLimit AS CHAR) END AS creditLimit,
        CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) BETWEEN 31 AND 60 THEN ${effectiveOpen} ELSE 0 END), 0) AS CHAR) AS d31_60,
        CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) BETWEEN 61 AND 90 THEN ${effectiveOpen} ELSE 0 END), 0) AS CHAR) AS d61_90,
        CAST(COALESCE(SUM(CASE WHEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) > 90 THEN ${effectiveOpen} ELSE 0 END), 0) AS CHAR) AS d91p,
        CAST(COALESCE(MAX(${effectiveOpen}), 0) AS CHAR) AS highestUnpaid,
        COALESCE(MAX(CASE WHEN ${effectiveOpen} > 0 THEN DATEDIFF(UTC_DATE(), DATE(COALESCE(i.dueDate, i.invoiceDate))) END), 0) AS daysOverdue
      FROM customers c
      LEFT JOIN (
        ${arAgingDocumentsSql()}
      ) i
        ON i.customerId = c.id
        AND i.invoiceStatus IN ('PENDING', 'PARTIALLY_PAID', 'CONFIRMED')
        ${branchFilter}
      LEFT JOIN (
        SELECT
          dc.invoiceId,
          SUM(GREATEST(0, COALESCE(dc.codAmount, 0) - COALESCE(dc.collectedAmount, 0) - COALESCE(dc.counterSettledAmount, 0))) AS freshCod
        FROM deliveryConsignments dc
        WHERE dc.invoiceId IS NOT NULL
          AND dc.codAmount > 0
          AND dc.consignmentStatus IN ('DISPATCHED', 'DELIVERED', 'PARTIAL')
          AND dc.moneyStatus <> 'SETTLED'
          AND TIMESTAMPDIFF(DAY, COALESCE(dc.dispatchedAt, dc.createdAt), UTC_TIMESTAMP()) <= ${COD_TRANSIT_GRACE_DAYS}
        GROUP BY dc.invoiceId
      ) itc ON i.documentType = 'INVOICE' AND itc.invoiceId = i.id
      ${branchBalanceJoin}
      WHERE c.isActive = TRUE
      GROUP BY c.id, c.name, c.phone, c.customerType, c.currentBalance, c.creditLimit${branchGroup}
      HAVING ${currentBalanceExpr} > 0 OR COALESCE(SUM(${openBalance}), 0) > 0
      ORDER BY CAST(${currentBalanceExpr} AS DECIMAL(15,2)) DESC
      LIMIT ${limit}
    `),
  );

  // آخر دفعة لكل عميل: receipts IN COMPLETED — مرتبطة بفاتورته (عبر invoiceId→customerId) أو سند مستقلّ.
  const payRows = rowsOf(
    await db.execute(sql`
      SELECT cid, DATE_FORMAT(MAX(createdAt), '%Y-%m-%d') AS lastPaymentDate
      FROM (
        SELECT COALESCE(iv.customerId, r.partyId) AS cid, r.createdAt
        FROM receipts r
        LEFT JOIN invoices iv ON iv.id = r.invoiceId
        WHERE r.direction = 'IN' AND r.receiptStatus = 'COMPLETED'
          ${payBranchFilter}
          AND (iv.customerId IS NOT NULL OR (r.voucherPartyType = 'CUSTOMER' AND r.partyId IS NOT NULL))
      ) t
      WHERE cid IS NOT NULL
      GROUP BY cid
    `),
  );
  const lastPayBy = new Map<number, string>();
  for (const p of payRows) lastPayBy.set(Number(p.cid), p.lastPaymentDate ?? null);

  let totalExposure = money(0);
  let totalOverdue = money(0);
  let overLimitAmount = money(0);
  let overLimitCount = 0;
  let highRiskCount = 0;

  const codMap = await getCustomerInTransitCodExposure(
    db,
    raw.map((r) => Number(r.customerId)),
    opts.branchId ?? null,
  );

  const rows: CreditExposureRow[] = raw.map((r) => {
    const cid = Number(r.customerId);
    const cod = codMap.get(cid);
    const totalInTransit = money(cod?.totalInTransitCod ?? 0);
    const freshInTransit = money(cod?.freshInTransitCod ?? 0);
    const balance = money(r.currentBalance ?? 0);
    const effectiveBalance = balance.greaterThan(0)
      ? Decimal.max(0, balance.sub(freshInTransit))
      : balance;
    const realCredit = balance.greaterThan(0)
      ? Decimal.max(0, balance.sub(totalInTransit))
      : balance;
    const limitVal = r.creditLimit == null ? null : money(r.creditLimit);
    const rawOverdue = money(r.d31_60 ?? 0).add(money(r.d61_90 ?? 0)).add(money(r.d91p ?? 0));
    const positiveBalance = effectiveBalance.greaterThan(0) ? effectiveBalance : money(0);
    const overdue = rawOverdue.greaterThan(positiveBalance) ? positiveBalance : rawOverdue;
    const d91p = money(r.d91p ?? 0);
    const d61_90 = money(r.d61_90 ?? 0);
    const days = Number(r.daysOverdue ?? 0) || 0;

    const overLimit = limitVal != null && effectiveBalance.greaterThan(limitVal);
    const overAmt = overLimit && limitVal ? effectiveBalance.sub(limitVal) : money(0);
    const available = limitVal ? limitVal.sub(effectiveBalance) : null;
    const utilizationPct =
      limitVal && limitVal.greaterThan(0)
        ? Number(effectiveBalance.div(limitVal).times(100).toDecimalPlaces(1))
        : null;

    let risk: CreditRisk = "low";
    if (overLimit || d91p.greaterThan(0)) risk = "high";
    else if (d61_90.greaterThan(0) || (utilizationPct != null && utilizationPct > 80)) risk = "medium";

    if (effectiveBalance.greaterThan(0)) totalExposure = totalExposure.add(effectiveBalance);
    totalOverdue = totalOverdue.add(overdue);
    if (overLimit) { overLimitCount++; overLimitAmount = overLimitAmount.add(overAmt); }
    if (risk === "high") highRiskCount++;

    return {
      customerId: cid,
      customerName: String(r.customerName ?? "—"),
      phone: r.phone ?? null,
      customerType: r.customerType ?? null,
      currentBalance: toDbMoney(balance),
      creditLimit: limitVal ? toDbMoney(limitVal) : null,
      overdueAmount: toDbMoney(overdue),
      highestUnpaid: toDbMoney(money(r.highestUnpaid ?? 0)),
      daysOverdue: days,
      lastPaymentDate: lastPayBy.get(cid) ?? null,
      availableCredit: available ? toDbMoney(available) : null,
      utilizationPct,
      overLimit,
      overLimitAmount: toDbMoney(overAmt),
      risk,
      inTransitCodAmount: toDbMoney(totalInTransit),
      freshInTransitCod: cod?.freshInTransitCod ?? "0.00",
      overdueInTransitCod: cod?.overdueInTransitCod ?? "0.00",
      overdueInTransitCount: cod?.overdueConsignmentCount ?? 0,
      realCreditBalance: toDbMoney(realCredit),
    };
  });

  // ترتيب: الخطر الأعلى أولاً، ثم الأكبر رصيداً.
  const riskOrder: Record<CreditRisk, number> = { high: 0, medium: 1, low: 2 };
  rows.sort((a, b) => riskOrder[a.risk] - riskOrder[b.risk] || Number(money(b.currentBalance).sub(money(a.currentBalance))));

  return {
    rows,
    summary: {
      customers: rows.length,
      totalExposure: toDbMoney(totalExposure),
      totalOverdue: toDbMoney(totalOverdue),
      overLimitCount,
      overLimitAmount: toDbMoney(overLimitAmount),
      highRiskCount,
    },
  };
}
