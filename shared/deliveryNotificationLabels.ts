/**
 * صياغة عناوين ونصوص إشعارات الطرود والتوصيل باللغة العربية الواضحة والمفهومة.
 *
 * يستبدل العنوان الموحّد («تحديث طرد توصيل») والأكواد الإنكليزية الخام (مثل ASSIGNED أو MONEY_SETTLED)
 * بعناوين وأوصاف دقيقة تعكس الحركة الحقيقية للطرد:
 * - «إسناد طرد للمندوب»
 * - «تم تسليم طرد»
 * - «طرد مرتجع»
 * - «تعذر توصيل طرد»
 * - «تسوية نقدية لطرد»
 * ... إلخ.
 */

import { actorSuffix } from "./notificationActorLabel";

export interface DeliveryNoticeDetails {
  title: string;
  body: string;
}

export interface FormatDeliveryNoticeParams {
  eventType: string;
  topic?: string | null;
  consignmentNumber: string;
  recipientName?: string | null;
  partyName?: string | null;
  payload?: Record<string, unknown> | null;
  actorName?: string | null;
}

/**
 * يُنسّق عنوان الإشعار ونصّه لحركات وأحداث الطرود والتوصيل باللغة العربية.
 */
export function formatDeliveryNotificationText(
  params: FormatDeliveryNoticeParams,
): DeliveryNoticeDetails {
  const {
    eventType,
    topic,
    consignmentNumber,
    recipientName,
    partyName,
    payload,
    actorName,
  } = params;

  const actor = actorSuffix(actorName);
  const recipientPart = recipientName?.trim() ? ` (${recipientName.trim()})` : "";
  const partyPart = partyName?.trim() ? ` مع ${partyName.trim()}` : "";
  const reason =
    payload &&
    typeof payload === "object" &&
    typeof (payload as Record<string, unknown>).reason === "string" &&
    ((payload as Record<string, unknown>).reason as string).trim()
      ? ((payload as Record<string, unknown>).reason as string).trim()
      : null;

  switch (eventType) {
    case "ASSIGNED":
      return {
        title: "إسناد طرد للمندوب",
        body: `طرد ${consignmentNumber}${recipientPart} · أُسند للتوصيل${partyPart}${actor}`,
      };

    case "REASSIGNED":
      return {
        title: "إعادة إسناد طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · أُعيد إسناده${partyPart ? ` إلى ${partyName?.trim()}` : ""}${actor}`,
      };

    case "ASSIGNMENT_CANCELLED":
      return {
        title: "إلغاء إسناد طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · أُلغي إسناده للتوصيل${actor}`,
      };

    case "ASSIGNMENT_REACTIVATED":
      return {
        title: "إعادة تفعيل إسناد طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · أُعيد تفعيل إسناده للتوصيل${partyPart}${actor}`,
      };

    case "ACCEPTED":
      return {
        title: "قبول طرد من المندوب",
        body: `طرد ${consignmentNumber}${recipientPart} · قَبِل المندوب التوصيل${actor}`,
      };

    case "PICKED_UP":
      return {
        title: "استلام طرد من المندوب",
        body: `طرد ${consignmentNumber}${recipientPart} · استلم المندوب الطرد من الفرع${actor}`,
      };

    case "OUT_FOR_DELIVERY":
      return {
        title: "طرد خرج للتوصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · في الطريق إلى العميل${actor}`,
      };

    case "DELIVERED":
      return {
        title: "تم تسليم طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تسليمه بنجاح للعميل${actor}`,
      };

    case "STAFF_CONFIRMED":
      return {
        title: "تأكيد تسليم طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · أُكّد تسليمه من موظف الفرع${actor}`,
      };

    case "FAILED":
    case "PARCEL_FAILED":
      return {
        title: "تعذر توصيل طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تعذر تسليمه للعميل${reason ? ` (${reason})` : ""}${actor}`,
      };

    case "STAFF_FAILED":
      return {
        title: "تعذر تسليم طرد (موظف)",
        body: `طرد ${consignmentNumber}${recipientPart} · وُسم بتعذر التسليم من الفرع${actor}`,
      };

    case "AUTO_FAILED_SLA":
      return {
        title: "تعذر توصيل لتجاوز المهلة",
        body: `طرد ${consignmentNumber}${recipientPart} · تجاوز مهلة التوصيل المحددة (SLA)${actor}`,
      };

    case "STALE_ESCALATED":
      return {
        title: "طرد توصيل جامد يحتاج متابعة",
        body: `طرد ${consignmentNumber}${recipientPart} · معلّق بلا تحديث ويحتاج متابعة إدارية${actor}`,
      };

    case "RETURN_DECLARED":
      return {
        title: "إعلان طرد مرتجع",
        body: `طرد ${consignmentNumber}${recipientPart} · أُعلن عنه كمرتجع وفي انتظار الاستلام${actor}`,
      };

    case "RETURNED":
      return {
        title: "طرد مرتجع",
        body: `طرد ${consignmentNumber}${recipientPart} · تم إرجاعه واكتملت إعادته${actor}`,
      };

    case "RETURN_RESTOCKED":
      return {
        title: "إعادة طرد للمخزن",
        body: `طرد ${consignmentNumber}${recipientPart} · أُعيدت بضاعته بنجاح إلى المخزن${actor}`,
      };

    case "MONEY_SETTLED":
      return {
        title: "تسوية نقدية لطرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تمت تسوية مبلغه بالكامل${actor}`,
      };

    case "MONEY_PARTIAL":
      return {
        title: "تسوية نقدية جزئية",
        body: `طرد ${consignmentNumber}${recipientPart} · تمت تسوية جزء من مبلغه${actor}`,
      };

    case "MONEY_WRITTEN_OFF":
      return {
        title: "شطب مستحقات طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تم شطب مستحقاته${actor}`,
      };

    case "COUNTER_SETTLED":
      return {
        title: "تسوية استلام كاونتر",
        body: `طرد ${consignmentNumber}${recipientPart} · تم استلام مبلغه وتسويته بالكاونتر${actor}`,
      };

    case "SUPPLEMENTARY_COLLECTION":
      return {
        title: "تحصيل إضافي لطرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تحصيل مبلغ إضافي له${actor}`,
      };

    case "PARTIAL_DELIVERY_SCOPE_CORRECTED":
      return {
        title: "تسوية تسليم ومرتجع جزئي",
        body: `طرد ${consignmentNumber}${recipientPart} · تمت تسوية التسليم والمرتجع الجزئي${actor}`,
      };

    case "STATEMENT_DIFFERENCE":
      return {
        title: "توثيق فرق كشف شركة التوصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم توثيق فرق كشف الشركة${actor}`,
      };

    case "WORKFLOW_RETURN_RECEIVED":
    case "RETURN_INSPECTED":
      return {
        title: "استلام وفحص طرد مرتجع",
        body: `طرد ${consignmentNumber}${recipientPart} · تم استلام المرتجع وفحص عهدته${actor}`,
      };

    case "WORKFLOW_PHYSICAL_RETURN_RECEIPT":
      return {
        title: "توثيق محضر استلام المرتجع",
        body: `طرد ${consignmentNumber}${recipientPart} · تم توثيق محضر الاستلام الفعلي للمرتجع${actor}`,
      };

    case "PARCEL_RETURNED":
      return {
        title: "إرجاع طرد بمرتجع تجاري",
        body: `طرد ${consignmentNumber}${recipientPart} · أعيد الطرد كاملا بمرتجع تجاري${actor}`,
      };

    case "RETURN_SETTLEMENT":
      return {
        title: "تسوية مرتجع طرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تمت تسوية المرتجع على الإرسالية${actor}`,
      };

    case "WORKFLOW_CUSTOMER_COLLECTION_CONFIRMED":
      return {
        title: "تأكيد استلام العميل والتحصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تأكيد استلام العميل وتحصيل القيمة${actor}`,
      };

    case "COD_CLAIM_CHANGED":
      return {
        title: "تعديل قيمة مطالبة التحصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تعديل مبلغ المطالبة عند التسليم${actor}`,
      };

    case "COD_CLAIM_ACKNOWLEDGED":
      return {
        title: "إقرار المندوب بتعديل المطالبة",
        body: `طرد ${consignmentNumber}${recipientPart} · أقر المندوب بقيمة المطالبة المعدلة${actor}`,
      };

    case "CREDIT_COLLECTION_TERMS":
    case "CREDIT_COLLECTION_UPDATED":
      return {
        title: "تحديث شروط التحصيل الآجل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تحديث شروط تحصيل الرصيد الآجل${actor}`,
      };

    case "FULFILLMENT_CHARGES_ASSIGNED":
      return {
        title: "ربط أجور التجهيز بالطرد",
        body: `طرد ${consignmentNumber}${recipientPart} · تم ربط أجور التجهيز بالإرسالية${actor}`,
      };

    case "CUSTOMER_EXCESS_HELD":
      return {
        title: "احتجاز فائض مدفوعات العميل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم احتجاز فائض مدفوعات العميل كأمانة${actor}`,
      };

    case "AFTERCARE_DISPATCHED":
      return {
        title: "إسناد دفعة معالجة للتوصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · أسندت دفعة المعالجة للتوصيل${partyPart}${actor}`,
      };

    case "AFTERCARE_PRE_PICKUP_CANCELLED":
      return {
        title: "إلغاء إسناد دفعة المعالجة",
        body: `طرد ${consignmentNumber}${recipientPart} · ألغي إسناد دفعة المعالجة قبل الالتقاط${actor}`,
      };

    case "AFTERCARE_RETURN_DECLARED":
      return {
        title: "إعلان رجوع دفعة المعالجة",
        body: `طرد ${consignmentNumber}${recipientPart} · أعلن عن رجوع دفعة المعالجة${actor}`,
      };

    case "AFTERCARE_DELIVERED":
      return {
        title: "تسليم دفعة المعالجة للعميل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم تسليم دفعة المعالجة للعميل${actor}`,
      };

    case "AFTERCARE_RETURNED":
      return {
        title: "إعادة دفعة المعالجة للفرع",
        body: `طرد ${consignmentNumber}${recipientPart} · أعيدت دفعة المعالجة إلى الفرع${actor}`,
      };

    case "AFTERCARE_FAILED":
      return {
        title: "تعذر تسليم دفعة المعالجة",
        body: `طرد ${consignmentNumber}${recipientPart} · تعذر تسليم دفعة المعالجة${reason ? ` (${reason})` : ""}${actor}`,
      };

    case "SHOP_FEE_AUTO_OFFSET":
      return {
        title: "تسوية تلقائية لأجرة التوصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · تمت التسوية التلقائية لأجرة التوصيل على المكتبة${actor}`,
      };

    case "SHOP_FEE_AUTO_OFFSET_REVERSED":
      return {
        title: "عكس التسوية التلقائية لأجرة التوصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · تم عكس التسوية التلقائية لأجرة التوصيل${actor}`,
      };

    default:
      if (topic === "delivery.delivered") {
        return {
          title: "تم تسليم طرد",
          body: `طرد ${consignmentNumber}${recipientPart} · تم تسليمه للعميل${actor}`,
        };
      }
      if (topic === "delivery.failed") {
        return {
          title: "تعذر توصيل طرد",
          body: `طرد ${consignmentNumber}${recipientPart} · تعذر تسليمه${actor}`,
        };
      }
      if (topic === "delivery.returned") {
        return {
          title: "طرد مرتجع",
          body: `طرد ${consignmentNumber}${recipientPart} · تم إرجاعه${actor}`,
        };
      }
      if (topic === "delivery.assigned" || topic === "delivery.reassigned") {
        return {
          title: "إسناد طرد للمندوب",
          body: `طرد ${consignmentNumber}${recipientPart} · أُسند للتوصيل${partyPart}${actor}`,
        };
      }
      if (topic === "delivery.money_settled") {
        return {
          title: "تسوية نقدية لطرد",
          body: `طرد ${consignmentNumber}${recipientPart} · تمت تسوية مبلغه بالكامل${actor}`,
        };
      }
      return {
        title: "تحديث طرد توصيل",
        body: `طرد ${consignmentNumber}${recipientPart} · ${eventType}${actor}`,
      };
  }
}

const LEGACY_DELIVERY_BODY_REGEX =
  /^([A-Z0-9-]+)\s*—\s*([A-Za-z0-9_]+)(?:\s*·\s*بواسطة\s*(.+))?$/;

/**
 * يُحوّل الإشعارات القديمة المحفوظة بصيغة «CN-x-xxx — ASSIGNED · بواسطة فلان» إلى الصيغة العربية المفهومة.
 */
export function normalizeLegacyDeliveryNotificationText(notice: {
  title: string;
  body: string;
}): DeliveryNoticeDetails {
  if (notice.title !== "تحديث طرد توصيل") {
    return notice;
  }

  const match = LEGACY_DELIVERY_BODY_REGEX.exec(notice.body.trim());
  if (!match) {
    return notice;
  }

  const consignmentNumber = match[1];
  const eventType = match[2];
  const actorName = match[3] ?? null;

  return formatDeliveryNotificationText({
    eventType,
    consignmentNumber,
    actorName,
  });
}
