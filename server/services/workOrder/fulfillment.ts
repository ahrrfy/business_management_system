// اِستقبال (تكامل التوصيل، ٤/٨): تصنيف/إعادة تصنيف طريقة التسليم (استلام مباشر ⇄ توصيل) — قبل
// التسليم/الإرسال فقط. يغطي السيناريو (ج): زبون قال «آتي أستلم» ثم غيّر رأيه (أو العكس).
//
// لا يُعدَّل salePrice هنا أبداً — الفرق السعري عند إعادة التصنيف مسؤولية الموظّف (قرار المالك:
// تنبيهٌ واجهيٌّ غير حاجز فقط، لا تعديل تلقائي لمبلغ التزم به العميل مسبقاً).
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { workOrders } from "../../../drizzle/schema";
import { money, round2 } from "../money";
import { type Actor, withTx } from "../tx";
import { assertNoLiveConsignment, assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import { refundWorkOrderDeliveryFeeHeld, workOrderFeeHeldNet } from "./deliveryFeeRefund";
import { detachWorkOrderFromOpenFulfillmentRequestsTx } from "../fulfillment/itemLifecycle";

export interface UpdateWorkOrderDeliveryMethodInput {
  workOrderId: number;
  hasDelivery: boolean;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  deliveryCost?: string | null;
  /** درج ردّ أمانة الأجرة عند التحوّل لاستلام مباشر (يُلزَم فقط حين يتعدّد الدرج المفتوح). */
  refundShiftId?: number | null;
  /** تأكيد الكاشير صرفَ الأمانة نقداً للزبون — إلزاميّ حين توجد أمانةٌ تُردّ (لا حركة نقدٍ صامتة). */
  confirmFeeRefund?: boolean;
  /** هوية المدير الثاني الذي تحقق الراوتر من بياناته؛ لا تُختزل إلى boolean كي يبقى فصل المهام قابلاً للتدقيق. */
  approvedByManagerId?: number | null;
}

export async function updateWorkOrderDeliveryMethod(
  input: UpdateWorkOrderDeliveryMethodInput,
  actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    const wo = await loadWorkOrder(tx, input.workOrderId);
    assertWorkOrderBranch(wo, actor);
    // ⚠️ تصحيح تعليقٍ كان كاذباً (١٨/٨): `dispatchToDelivery` **لا** ينقل الحالة إلى DELIVERED
    // (يكتب `invoiceId` فقط ويترك الأمر READY حتى إثبات التسليم) ⇒ فحص الحالة وحده كان يسمح
    // بقلب `hasDelivery` وردّ أمانة الأجرة **والطرد بيد المندوب**. الحارسان معاً هما العقد.
    if (wo.status === "DELIVERED" || wo.status === "CANCELLED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: wo.status === "DELIVERED" ? "الأمر مُسلَّم/مُرسَل بالفعل — لا يمكن تعديل طريقة التسليم" : "لا يمكن تعديل أمرٍ ملغى",
      });
    }
    await assertNoLiveConsignment(tx, input.workOrderId, "reclassify");
    if (input.hasDelivery && !input.deliveryAddress?.trim()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "عنوان التوصيل مطلوب عند تفعيل التوصيل" });
    }

    // مراجعة عدائية (٤/٨): deliveryCost كان يُصفَّر دائماً حين لا يُمرَّره المستدعي — غير ضارّ حالياً
    // (المستدعي الوحيد Reclassify Dialog يرسله دائماً صراحةً) لكنه فخّ بيانات لأيّ مستدعٍ مستقبلي
    // يتوقّع دلالة «لم يُذكَر = يبقى كما هو». undefined ⇒ يبقى المخزَّن؛ أيّ قيمة صريحة (حتى null) ⇒ تُطبَّق.
    const deliveryCost =
      input.deliveryCost !== undefined
        ? input.deliveryCost
          ? round2(money(input.deliveryCost)).toFixed(2)
          : "0.00"
        : wo.deliveryCost;

    // مراجعة نهائية (١٠/٨) — التحوّل إلى **استلام مباشر** يردّ أمانة أجرة التوصيل (COUNTER) المقبوضة
    // نقداً وغير المصروفة، وإلّا علِقت في الدرج للأبد (deliverWorkOrder التالي لا يمسّها ⇒ Σ FEE_HELD
    // موجب دائم + نقد زبونٍ بلا مسار ردّ). ثلاثة ضوابط: (١) تأكيدٌ صريحٌ من الكاشير أنّه سيصرفها
    // للزبون (لا حركة نقدٍ صامتة تُحدث عجز درجٍ عند الإقفال)، (٢) حوكمة refundDeposit داخل المساعد
    // (اعتماد مدير للردّ عبر-الوردية)، (٣) إعادة الوسم COURIER كي لا يرفض مسارُ الإرسال الطلبَ إن
    // أُعيد توصيلاً (dispatchToDelivery يرفض COUNTER بصافي أمانةٍ صفر). idempotent بصافي الأمانة.
    let refundedFee = "0.00";
    let pendingFeeRefundRequested = false;
    if (!input.hasDelivery) {
      await detachWorkOrderFromOpenFulfillmentRequestsTx(tx, {
        workOrderId: Number(wo.id),
        invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
        actorUserId: actor.userId,
        reason: "تحويل أمر الشغل إلى استلام مباشر بالفرع",
      });
      const feeHeldNet = await workOrderFeeHeldNet(tx, Number(wo.id));
      if (feeHeldNet.gt(0)) {
        if (input.confirmFeeRefund !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `على هذا الطلب أمانة أجرة توصيل ${feeHeldNet.toFixed(2)} مقبوضة نقداً — بالتحويل لاستلامٍ مباشر تُردّ نقداً للزبون. أكّد تسليمها له أولاً.`,
          });
        }
        const r = await refundWorkOrderDeliveryFeeHeld(tx, {
          workOrderId: Number(wo.id),
          branchId: Number(wo.branchId),
          actor,
          refundShiftId: input.refundShiftId ?? null,
          approvedByManagerId: input.approvedByManagerId ?? null,
          reason: "ردّ أمانة أجرة توصيل (تحوّل لاستلام مباشر)",
        });
        refundedFee = r.refunded;
        pendingFeeRefundRequested = Boolean(r.pendingRefundRequested);
      }
    }

    await tx
      .update(workOrders)
      .set({
        hasDelivery: !!input.hasDelivery,
        deliveryAddress: input.hasDelivery ? (input.deliveryAddress?.trim() || null) : null,
        deliveryPhone: input.hasDelivery ? (input.deliveryPhone?.trim() || null) : null,
        deliveryCost: input.hasDelivery ? deliveryCost : "0.00",
        // بعد ردّ أمانة COUNTER (أو فتح طلب ردّها غير النقدي): أعِد وسم التحصيل إلى COURIER كي لا يتوقّع
        // مسارُ الإرسال أمانةً محتجزةً إن أُعيد الطلب توصيلاً لاحقاً.
        ...(money(refundedFee).gt(0) || pendingFeeRefundRequested ? { deliveryFeeCollection: "COURIER" as const } : {}),
      })
      .where(eq(workOrders.id, Number(wo.id)));

    return { workOrderId: Number(wo.id), hasDelivery: !!input.hasDelivery, refundedFee, pendingFeeRefundRequested };
  });
}
