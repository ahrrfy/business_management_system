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

/** تسمية الخيار عند الإنشاء أو الدفع المباشر (واضحة لا تقبل أكثر من معنى). */
export const DELIVERY_FEE_COLLECTION_LABEL_AR: Readonly<Record<DeliveryFeeCollection, string>> = Object.freeze({
  COURIER: "يدفعها الزبون للمندوب عند التسليم",
  COUNTER: "يدفعها الزبون الآن مع الفاتورة",
  SHOP: "مجانا للزبون (تتحملها المكتبة)",
});

/** تسمية الخيار عند إسناد فاتورة أو طلب موجود مسبقا للمندوب. */
export const DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR: Readonly<Record<DeliveryFeeCollection, string>> = Object.freeze({
  COURIER: "يدفعها الزبون للمندوب عند التسليم",
  COUNTER: "مدفوعة مسبقا مع الفاتورة (امانة للمندوب)",
  SHOP: "مجانا للزبون (تتحملها المكتبة)",
});

/** شرح قصير يظهر تحت الخيار المختار — يذكر الموظف بالأثر النقدي بلا لبس. */
export const DELIVERY_FEE_COLLECTION_HINT_AR: Readonly<Record<DeliveryFeeCollection, string>> = Object.freeze({
  COURIER: "يقبضها المندوب من الزبون عند التسليم — لا تضاف للفاتورة ولا تدخل درجك.",
  COUNTER: "تقبض الاجرة الان مع دفعة الزبون (نقدي او بطاقة) وتبقى امانة للمندوب — لا تطلب من الزبون عند التسليم.",
  SHOP: "الأجرة على المكتبة (توصيل مجاني للزبون) — الزبون لا يدفعها، وتُستقطع من ذمّة/توريد جهة التوصيل أو تُدفع لها.",
});

export function isDeliveryFeeCollection(v: unknown): v is DeliveryFeeCollection {
  return typeof v === "string" && (DELIVERY_FEE_COLLECTIONS as readonly string[]).includes(v);
}

/**
 * فحص صلاحية منح توصيل مجاني على حساب المكتبة (SHOP) يدويا أو تجاوز سقف تسعيرة الأجرة الرسمية.
 * يُسمح تلقائيا للمالك/الأدمن والمدير ولمن يحمل الصلاحية الذرية `delivery.fee.waive_shipping`.
 */
export function canUserWaiveDeliveryFee(
  user:
    | {
        role?: string | null;
        isOwner?: boolean | null;
        resolvedAtomicPermissions?: Record<string, boolean | undefined> | null;
        atomicPermissions?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!user) return false;
  if (user.isOwner === true || user.role === "admin") return true;
  const resolved = user.resolvedAtomicPermissions;
  const raw =
    user.atomicPermissions && typeof user.atomicPermissions === "object"
      ? (user.atomicPermissions as Record<string, boolean | undefined>)
      : null;
  if (resolved?.["delivery.fee.waive_shipping"] === false || raw?.["delivery.fee.waive_shipping"] === false) {
    return false;
  }
  if (resolved?.["delivery.fee.waive_shipping"] === true || raw?.["delivery.fee.waive_shipping"] === true) {
    return true;
  }
  if (resolved?.["governance.limit.override"] === true || raw?.["governance.limit.override"] === true) {
    return true;
  }
  return user.role === "manager";
}
