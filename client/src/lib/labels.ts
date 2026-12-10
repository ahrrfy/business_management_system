/**
 * قواميس التعريب المركزية للأكواد المعروضة — تُستهلك في الشاشات والتصدير والطباعة معاً.
 * (نمط عرضي كشفه تدقيق الشاشات ٣/٨/٢٦: التصدير كان يُخرج PENDING/POS خاماً بينما الشاشة معرّبة.)
 * طرق الدفع في lib/paymentMethod.ts والأدوار في lib/roles.ts — لا تكرّرها هنا.
 */

/**
 * ⛔ حالة فاتورة البيع **ليست هنا** — مصدرها الوحيد `@shared/invoiceStatus`
 * (`INVOICE_STATUS_AR` · `invoiceStatusLabel` · `isDeadInvoiceStatus` · `INVOICE_STATUSES`).
 * كانت نسخةٌ محلّية هنا فانجرفت عن الخادم: أُضيفت `SUPERSEDED` إلى enum المخطّط (هجرة 0168)
 * ولم تصل هذا القاموس ⇒ تسرّب الرمز الإنجليزيّ الخام إلى ٦ شاشاتٍ وملفات Excel والطباعة.
 * الخادم يحتاج المفهوم نفسه في استعلاماته، فمكانُه `shared/` لا هنا. **لا تُعِد تعريفه.**
 */

import {
  INVOICE_SOURCE_TYPE_LABELS,
  SHIFT_STATION_TYPE_LABELS,
} from "@shared/terms";

/** مصدر الفاتورة (invoices.sourceType). */
export const SOURCE_TYPE_AR: Record<string, string> = INVOICE_SOURCE_TYPE_LABELS;
export function sourceTypeLabel(s: string | null | undefined): string {
  if (!s) return "—";
  return SOURCE_TYPE_AR[s] ?? s;
}

/** نوع الوردية (`shifts.shiftType`) — المصدر الموحّد في `@shared/terms`. */
export const SHIFT_TYPE_AR: Record<string, string> = SHIFT_STATION_TYPE_LABELS;
export function shiftTypeLabel(t: string | null | undefined): string {
  if (!t) return "—";
  return SHIFT_TYPE_AR[t] ?? "تجزئة";
}

/** فئة السعر (productPrices.tier / customers.defaultPriceTier). */
export { PRICE_TIER_LABELS as PRICE_TIER_AR, priceTierLabel } from "@shared/terms";
