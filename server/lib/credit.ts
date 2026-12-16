import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { eq } from "drizzle-orm";
import { customers } from "../../drizzle/schema";
import { getCustomerInTransitCodExposure } from "../services/delivery/inTransitCodExposure";
import { money, round2, type DecimalInput } from "../services/money";

/** يَتحقّق من حدّ الائتمان للعميل قبل بيع آجل/زيادة على الذمم.
 *
 *  دلالة creditLimit (إصلاح H4):
 *  - `null` ⇒ بلا حدّ مفروض (سماح كامل بالبيع الآجل).
 *  - `'0'` أو 0 ⇒ حظر كامل للبيع الآجل (لا ائتمان لهذا العميل).
 *  - موجب (> 0) ⇒ يُفحص: `currentBalance + addAmount ≤ creditLimit`.
 *
 *  paymentMode (٢٨/٨/٢٦، هجرة 0276):
 *  - `'COD'` (Cash on Delivery) ⇒ **يُتجاوز الفحص كلّياً**. المال يأتي مع المندوب لحظة
 *    التسليم — لا يُترك ديناً على العميل، فلا مبرِّرَ لفحص السقف. كان هذا الفحصُ يمنع
 *    زبونَ الاتّصال الجديد من طلب توصيلٍ COD (بلاغ المالك): `creditLimit='0'` الافتراضيّ
 *    كان يحظر كلَّ ما ليس مدفوعاً لحظياً، بينما COD **ليس ائتماناً** — هو تأجيلٌ لساعات.
 *  - `'PREPAID'` / `'CREDIT'` / غير مُمرَّر ⇒ الفحص الكامل (نمط ما قبل الهجرة).
 *
 *  يَقرأ صفّ العميل بـ`.for("update")` لتسلسل البيوع المتزامنة.
 *  يَرمي TRPCError code='FORBIDDEN' عند تجاوز الحدّ أو حظر الائتمان.
 *
 *  ملاحظة: `branchId` مُمرَّر للسجلّ والمراقبة (auditService) لكنه لا يُغيّر القرار
 *  حالياً — حدّ الائتمان عالمي عبر الفروع (الرصيد مُجمَّع على العميل).
 */
export type CreditPaymentMode = "PREPAID" | "COD" | "CREDIT";

export async function assertCreditLimit(
  tx: any,
  customerId: number,
  addAmount: DecimalInput,
  _branchId: number,
  paymentMode?: CreditPaymentMode,
  options?: { alreadyBookedAmount?: DecimalInput },
): Promise<void> {
  const add = money(addAmount);
  if (add.lte(0)) return; // لا زيادة على الذمم ⇒ لا فحص (نقدي بحت أو دفعة).
  // COD: المال يأتي مع المندوب لا يبقى ديناً — لا مبرِّرَ لفحص السقف الائتمانيّ.
  // ⛔ لا يمرّ COD بلا حماية: مسار workOrder.deliver يفرض التحصيل الكامل عند التسليم بشكل
  // منفصل (assertNoUnpaidRemainderOnCOD)، فحماية «لا دينار صامت» مضمونةٌ هناك لا هنا.
  if (paymentMode === "COD") return;
  const alreadyBooked = Decimal.max(0, round2(money(options?.alreadyBookedAmount ?? 0)));
  const netDelta = round2(add.minus(alreadyBooked));

  const rows = await tx
    .select({
      creditLimit: customers.creditLimit,
      currentBalance: customers.currentBalance,
      isActive: customers.isActive,
      deletedAt: customers.deletedAt,
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update")
    .limit(1);

  if (!rows[0]) {
    throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });
  }

  if (rows[0].deletedAt != null || rows[0].isActive === false) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر البيع الآجل للعميل",
        why: "حساب العميل معطّل أو محذوف ولا يُسمح بفتح ذمة ائتمانية جديدة عليه",
        doThis: "فعّل حساب العميل أولاً من ملف العملاء أو أتمم العملية نقداً لعميل فعّال",
      }),
    });
  }

  const rawLimit = rows[0].creditLimit;

  // null ⇒ بلا حدّ مفروض (سماح كامل).
  if (rawLimit === null || rawLimit === undefined) return;

  const limit = money(rawLimit);

  const rawBalance = money(rows[0].currentBalance ?? "0");

  // 0 صريح ⇒ حظر كامل للبيع الآجل لهذا العميل (نقدي فقط).
  // وجود رصيد سابق (ذمم مستحقة) هو دين عليه وليس ترخيصاً بالاقتراض الإضافي (إصلاح VULN-FIN-01).
  // أيّ زيادة على الذمم (addAmount > 0) تُحظر قطعياً لعميل سقف ائتمانه صفر دون استثناء.
  if (limit.isZero()) {
    const debtMsg = rawBalance.gt(0)
      ? ` وعليه رصيد سابق (${rawBalance.toFixed(2)})`
      : "";
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `هذا العميل نقديٌّ فقط (حدّ ائتمانه صفر)${debtMsg} — لا يمكن البيع بالآجل دون موافقة مدير أو رفع حدّ الائتمان من ملف العميل`,
    });
  }

  // موجب ⇒ فحص سريع أولاً قبل الاستعلام الإضافي: إن كان الرصيد الخام + صافي التغيير ضمن السقف فمرّ فوراً.
  if (Decimal.max(0, round2(rawBalance.plus(netDelta))).lte(limit)) return;

  // E3 / R2-10: استثناء مبالغ COD الطازجة قيد التوصيل (<= 7 أيام) فقط من التعرّض الائتماني،
  // بينما يبقى COD المتأخر (> 7 أيام) والآجل الصرف (codAmount = 0) ضمن حد الائتمان.
  let balance = rawBalance;
  if (rawBalance.gt(0)) {
    const exposureMap = await getCustomerInTransitCodExposure(tx, [customerId]);
    const freshInTransitCod = money(exposureMap.get(customerId)?.freshInTransitCod ?? "0");
    balance = Decimal.max(0, round2(rawBalance.minus(freshInTransitCod)));
  }

  // فحص الإسقاط بعد استبعاد COD الطازج قيد التوصيل واستبعاد ما هو مقيّد فعلاً من هذه الفاتورة.
  const projected = Decimal.max(0, round2(balance.plus(netDelta)));
  if (projected.gt(limit)) {
    // الرسالة تحمل الأرقام الثلاثة: ما عليه الآن، وما يضيفه هذا البيع، وسقفه — فيقرّر
    // الموظّف فوراً (يحصّل الفرق أم يستأذن المدير) بدل رفضٍ صامت يعيد المحاولة نفسها.
    const available = limit.minus(balance);
    const addedNote = netDelta.gt(0)
      ? ` وهذا البيع يضيف ${netDelta.toFixed(2)}`
      : " (شاملاً قيمة هذه الفاتورة)";
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `تجاوز حدّ الائتمان: على العميل ${balance.toFixed(2)}${addedNote}، وسقفه ${limit.toFixed(2)} — المتاح ${available.lte(0) ? "0.00" : available.toFixed(2)}. حصّل الفرق أو ارفع الحدّ من ملف العميل`,
    });
  }
}
