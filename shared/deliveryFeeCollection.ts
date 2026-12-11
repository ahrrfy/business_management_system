/**
 * deliveryFeeCollection — قاموس «مَن يقبض أجرة التوصيل» (برنامج v2 م١، ٥/٩/٢٦).
 *
 * المصدر الوحيد لتسميات `feeCollection` على مستوى الطرد/الفاتورة. كانت شاشة الاستقبال
 * (`OrderDeliveryDialog`) تُعرّف الخيارات الثلاثة نصّاً محلّياً، وكاشير التجزئة يحتاجها
 * الآن في وضع «توصيل» ⇒ قاموسٌ واحد بدل نسختين تنجرفان (نفس بلاء قواميس invoiceStatus).
 *
 * الدلالة الماليّة (لا تتغيّر بتغيير التسمية):
 *   COURIER — المندوب يقبض الأجرة من الزبون عند التسليم (تمريرٌ لا يدخل درج المكتبة).
 *   COUNTER — الأجرة تُقبض الآن بوسيلة العميل الفعلية، وتبقى أمانةً للمندوب حتى السداد.
 *   SHOP    — على المكتبة (مجّاناً للزبون؛ تلتزم بها المكتبة استقطاعاً من ذمّة/توريد الجهة أو دفعاً لها).
 */
export type DeliveryFeeCollection = "COURIER" | "COUNTER" | "SHOP";

export const DELIVERY_FEE_COLLECTIONS: readonly DeliveryFeeCollection[] = ["COURIER", "COUNTER", "SHOP"] as const;

/** تسمية الخيار في القوائم المنسدلة (واجهة الموظّف). */
export const DELIVERY_FEE_COLLECTION_LABEL_AR: Readonly<Record<DeliveryFeeCollection, string>> = Object.freeze({
  COURIER: "المندوب من الزبون",
  COUNTER: "مقبوضة في الاستقبال الآن",
  SHOP: "على المكتبة",
});

/** شرحٌ قصير يظهر تحت الخيار المختار — يذكّر الكاشير بالأثر النقديّ. */
export const DELIVERY_FEE_COLLECTION_HINT_AR: Readonly<Record<DeliveryFeeCollection, string>> = Object.freeze({
  COURIER: "يقبضها المندوب من الزبون عند التسليم — لا تدخل درجك.",
  COUNTER: "تُقبض الأجرة الآن بوسيلة الدفع المختارة وتبقى أمانةً للناقل — النقد وحده يدخل الدرج.",
  SHOP: "الأجرة على المكتبة — الزبون لا يدفعها، وتُستقطع من ذمّة/توريد جهة التوصيل أو تُدفع لها.",
});

export function isDeliveryFeeCollection(v: unknown): v is DeliveryFeeCollection {
  return typeof v === "string" && (DELIVERY_FEE_COLLECTIONS as readonly string[]).includes(v);
}
