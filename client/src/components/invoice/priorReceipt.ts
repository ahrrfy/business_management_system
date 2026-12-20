/**
 * استنتاج «كم استُلم فعلاً» من المقبوض المسجَّل على فاتورةٍ تُصحَّح — منطقٌ نقيّ بلا واجهة.
 *
 * قرار المالك: الموظّف لا يسوّي إيصالاً إيصالاً؛ النظام يستنتج من كان/أصبح:
 *  • لا مقبوض ⇒ لا شيء يُرسَل (null).
 *  • الأصل مسدَّد (نقديّ) ثم صار «آجل» ⇒ المال لم يُستلم (بيعٌ آجل سُجِّل نقداً خطأً).
 *  • NET_AFTER_EDIT ⇒ الزبون دفع الصافي بعد التعديل/الخصم فقط (تصحيح مبلغ الإيصال بلا خروج نقدي).
 *  • غير ذلك ⇒ استُلم كاملاً ويُحمَل إلى الفاتورة البديلة (ولو تغيّر العميل).
 * المفتاح الصريح (RECEIVED/NET_AFTER_EDIT/NOT_RECEIVED) يغلب الاستنتاج دائماً. الخادم هو الحكم النهائيّ.
 */
import { D, round2 } from "@/lib/money";
import type { PaymentTerm } from "./types";

/** AUTO = يستنتجه النظام من الفرق؛ البقيّة تجاوزٌ صريح من الموظّف. */
export type PriorReceiptMode = "AUTO" | "RECEIVED" | "NET_AFTER_EDIT" | "NOT_RECEIVED";

export function resolvePriorReceipt(input: {
  recordedPaid: string;
  grandTotal?: string;
  originalTerms: PaymentTerm;
  targetTerms: PaymentTerm;
  mode: PriorReceiptMode;
}): { amount: string | null; inferredNotReceived: boolean } {
  const paid = D(input.recordedPaid || "0");
  if (!paid.gt(0)) return { amount: null, inferredNotReceived: false };
  const inferredNotReceived = input.originalTerms !== "CREDIT" && input.targetTerms === "CREDIT";
  if (input.mode === "NET_AFTER_EDIT") {
    const netTarget = round2(D(input.grandTotal || "0").clamp(0, paid));
    return { amount: netTarget.toFixed(2), inferredNotReceived };
  }
  const received = input.mode === "RECEIVED"
    ? true
    : input.mode === "NOT_RECEIVED"
      ? false
      : !inferredNotReceived;
  return { amount: received ? paid.toFixed(2) : "0.00", inferredNotReceived };
}

/**
 * يحسب صافي النقد المثبت القابل للردّ من درج النقد على الفاتورة الأصلية (نقد + رصيد زين مطويّ في النقد).
 * يمنع عرض «استرداد نقدي من الدرج» على فاتورةٍ مدفوعةٍ بالبطاقة/الحوالة فقط (صفر نقد دخل الدرج).
 */
export function computeOriginalCashRefundCap(original: {
  paidAmount?: string | number | null;
  paymentMethod?: string | null;
  payments?: ReadonlyArray<{
    direction?: string | null;
    amount?: string | number | null;
    paymentMethod?: string | null;
    status?: string | null;
    isExtraCharge?: boolean;
  }> | null;
} | null | undefined): ReturnType<typeof D> {
  if (!original) return D(0);
  const rows = (original.payments ?? []).filter(
    (p) => !p.isExtraCharge && p.status === "COMPLETED",
  );
  if (rows.length > 0) {
    let cashIn = D(0);
    let cashOut = D(0);
    for (const r of rows) {
      const m = String(r.paymentMethod ?? "");
      const isCashLike = m === "CASH" || m === "TELECOM";
      if (!isCashLike) continue;
      const amt = D(r.amount ?? 0);
      if (r.direction === "IN") cashIn = cashIn.plus(amt);
      else if (r.direction === "OUT") cashOut = cashOut.plus(amt);
    }
    return round2(cashIn.minus(cashOut).clamp(0, Infinity));
  }
  const headerMethod = String(original.paymentMethod ?? "");
  if (headerMethod === "CARD" || headerMethod === "TRANSFER" || headerMethod === "WALLET" || headerMethod === "CHECK") {
    return D(0);
  }
  return round2(D(original.paidAmount ?? 0).clamp(0, Infinity));
}
