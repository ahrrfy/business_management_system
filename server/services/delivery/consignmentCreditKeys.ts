import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { accountingEntries } from "../../../drizzle/schema";

function literalLikePrefix(value: string): string {
  return `${value.replace(/[!%_]/g, "!$&")}%`;
}

/**
 * مصدر الحقيقة الوحيد لمفاتيح تبرئة ذمّة العميل المرتبطة بإرسالية توصيل معيّنة.
 * يجمع كل مسارات التسوية (تأكيد التسليم، التراجع عن التسليم، التحصيل التكميلي، التوريد غير المعكوس،
 * شطب العهدة، المصالحة الآلية، الكود المباشر للمتجر، وتحصيل الأجور الإضافية/فائض المندوب)
 * لمنع التكرار الصامت أو الخصم المزدوج أو حجب إعادة التوريد بعد عكس سند توريد.
 */
export function consignmentCustomerCreditDedupeFilter(
  consignmentId: number,
  options?: {
    invoiceId?: number | null;
    includeFulfillmentCharges?: boolean;
    includeExcess?: boolean;
  },
): SQL {
  const cnId = Number(consignmentId);
  const clauses: SQL[] = [
    eq(accountingEntries.dedupeKey, `PAYMENT_IN:COURIER_DELIVERY:${cnId}`),
    sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`PAYMENT_IN:COURIER_DELIVERY:${cnId}:R`)} ESCAPE '!'`,
    sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`PAYMENT_IN:COURIER_DELIVERY_UNDO:${cnId}:U`)} ESCAPE '!'`,
    sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`PAYMENT_IN:COURIER_DELIVERY_SUPP:${cnId}:`)} ESCAPE '!'`,
    and(
      sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`PAYMENT_IN:REMIT:${cnId}:`)} ESCAPE '!'`,
      sql`NOT EXISTS (
        SELECT 1 FROM accountingEntries ae_rev
        WHERE ae_rev.entryType = 'PAYMENT_IN'
          AND ae_rev.dedupeKey LIKE 'REV:PAYMENT!_IN:%' ESCAPE '!'
          AND ae_rev.dedupeKey LIKE CONCAT('REV:PAYMENT_IN:', ${accountingEntries.id}, ':%')
      )`,
    )!,
    eq(accountingEntries.dedupeKey, `PAYMENT_IN:WRITEOFF:CN:${cnId}`),
    eq(accountingEntries.dedupeKey, `PAYMENT_IN:DELIVERY_RECONCILE:${cnId}`),
    sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`PAYMENT_IN:DELIVERY_RECONCILE:${cnId}:`)} ESCAPE '!'`,
  ];
  if (options?.invoiceId != null && Number(options.invoiceId) > 0) {
    clauses.push(
      eq(accountingEntries.dedupeKey, `ONLINE_COD_PAY:${Number(options.invoiceId)}`),
    );
  }
  if (options?.includeFulfillmentCharges) {
    clauses.push(
      sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`FULFILLMENT_CHARGE_CUSTODY:${cnId}:`)} ESCAPE '!'`,
      sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`FULFILLMENT_CHARGE_CUSTODY_UNDO:${cnId}:`)} ESCAPE '!'`,
      sql`${accountingEntries.dedupeKey} LIKE CONCAT('FULFILLMENT_CHARGE_CUSTODY:REMIT:%:', ${cnId}, ':%')`,
    );
  }
  if (options?.includeExcess) {
    clauses.push(
      sql`${accountingEntries.dedupeKey} LIKE ${literalLikePrefix(`FULFILLMENT_COURIER_EXCESS:${cnId}:`)} ESCAPE '!'`,
    );
  }
  return or(...clauses)!;
}

/**
 * Extracts a canonical non-negative signed BIGINT from the 2nd colon-delimited
 * segment of `<alias>.dedupeKey` (e.g. `FULFILLMENT_CHARGE_PARTIAL_RETURN:<id>:%`),
 * returning `NULL` for leading zeros, non-digits, or >18-digit values so MySQL
 * can join directly against a signed `BIGINT` primary key via `eq_ref`.
 */
export function dedupeKeySecondSegmentIdSql(alias = "ae"): SQL {
  const table = sql.identifier(alias);
  return sql`CASE
    WHEN SUBSTRING_INDEX(SUBSTRING_INDEX(${table}.dedupeKey, ':', 2), ':', -1) REGEXP '^(0|[1-9][0-9]{0,17})$'
      THEN CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(${table}.dedupeKey, ':', 2), ':', -1) AS SIGNED)
  END`;
}

/**
 * Derived-table SQL returning distinct `consignmentId` values whose customer AR
 * has already been cleared by a matching `accountingEntries.dedupeKey` (optionally
 * on or before `asOf`). Every branch uses a constant `LIKE '...:%' ESCAPE '!'`
 * prefix so MySQL 8.0 performs B-tree range scans on `uq_entry_dedupe` once per
 * query instead of scanning `accountingEntries` per consignment in a correlated
 * `NOT EXISTS`.
 */
export function settledConsignmentsByDedupeKeySubquerySql(asOf?: string): SQL {
  const asOfCond = asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``;
  return sql`
    SELECT DISTINCT
      CASE
        WHEN settledRaw.cnKey REGEXP '^(0|[1-9][0-9]{0,17})$'
          THEN CAST(settledRaw.cnKey AS SIGNED)
      END AS consignmentId
    FROM (
      SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:COURIER!_DELIVERY:%' ESCAPE '!'
        AND (
          ae.dedupeKey = SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
          OR (
            ae.dedupeKey <> SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
            AND SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 4), ':', -1) LIKE 'R%'
          )
        )
        ${asOfCond}
      UNION ALL
      SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:COURIER!_DELIVERY!_SUPP:%' ESCAPE '!'
        AND ae.dedupeKey <> SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
        ${asOfCond}
      UNION ALL
      SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:REMIT:%' ESCAPE '!'
        AND ae.dedupeKey <> SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
        ${asOfCond}
      UNION ALL
      SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 4), ':', -1) AS cnKey
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:WRITEOFF:CN:%' ESCAPE '!'
        AND ae.dedupeKey = SUBSTRING_INDEX(ae.dedupeKey, ':', 4)
        ${asOfCond}
      UNION ALL
      SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:DELIVERY!_RECONCILE:%' ESCAPE '!'
        ${asOfCond}
    ) settledRaw
    WHERE settledRaw.cnKey REGEXP '^(0|[1-9][0-9]{0,17})$'
  `;
}

/**
 * Derived-table SQL returning distinct `invoiceId` values settled via
 * `ONLINE_COD_PAY:<invoiceId>` (optionally on or before `asOf`) using a single
 * constant-prefix B-tree range scan on `uq_entry_dedupe`.
 */
export function settledOnlineCodInvoicesSubquerySql(asOf?: string): SQL {
  const asOfCond = asOf ? sql`AND ae.entryDate <= ${asOf}` : sql``;
  return sql`
    SELECT DISTINCT
      CASE
        WHEN SUBSTRING_INDEX(ae.dedupeKey, ':', -1) REGEXP '^(0|[1-9][0-9]{0,17})$'
          THEN CAST(SUBSTRING_INDEX(ae.dedupeKey, ':', -1) AS SIGNED)
      END AS invoiceId
    FROM accountingEntries ae
    WHERE ae.dedupeKey LIKE 'ONLINE!_COD!_PAY:%' ESCAPE '!'
      AND ae.dedupeKey = SUBSTRING_INDEX(ae.dedupeKey, ':', 2)
      AND SUBSTRING_INDEX(ae.dedupeKey, ':', -1) REGEXP '^(0|[1-9][0-9]{0,17})$'
      ${asOfCond}
  `;
}

/**
 * Derived-table SQL returning `consignmentId` values whose courier-delivery
 * entries (`PAYMENT_IN:COURIER_DELIVERY:<id>` / `:R%`) exist and remain net
 * positive after any `PAYMENT_IN:COURIER_DELIVERY_UNDO:<id>:U%` reversals.
 * Uses two constant-prefix B-tree range scans on `uq_entry_dedupe` once per
 * query instead of a triple-nested correlated `NOT EXISTS` + `SUM`.
 */
export function courierDeliveredNetConsignmentsSubquerySql(): SQL {
  return sql`
    SELECT
      CASE
        WHEN raw.cnKey REGEXP '^(0|[1-9][0-9]{0,17})$'
          THEN CAST(raw.cnKey AS SIGNED)
      END AS consignmentId
    FROM (
      SELECT
        SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey,
        1 AS isDelivery,
        ae.amount AS amount
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:COURIER!_DELIVERY:%' ESCAPE '!'
        AND (
          ae.dedupeKey = SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
          OR (
            ae.dedupeKey <> SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
            AND SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 4), ':', -1) LIKE 'R%'
          )
        )
      UNION ALL
      SELECT
        SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 3), ':', -1) AS cnKey,
        0 AS isDelivery,
        ae.amount AS amount
      FROM accountingEntries ae
      WHERE ae.dedupeKey LIKE 'PAYMENT!_IN:COURIER!_DELIVERY!_UNDO:%' ESCAPE '!'
        AND ae.dedupeKey <> SUBSTRING_INDEX(ae.dedupeKey, ':', 3)
        AND SUBSTRING_INDEX(SUBSTRING_INDEX(ae.dedupeKey, ':', 4), ':', -1) LIKE 'U%'
    ) raw
    WHERE raw.cnKey REGEXP '^(0|[1-9][0-9]{0,17})$'
    GROUP BY raw.cnKey
    HAVING SUM(raw.isDelivery) > 0
      AND COALESCE(SUM(raw.amount), 0) > 0
  `;
}
