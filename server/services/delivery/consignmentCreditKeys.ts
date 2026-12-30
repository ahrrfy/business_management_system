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
