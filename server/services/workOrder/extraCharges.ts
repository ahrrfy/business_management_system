import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { createCheckoutServicesInTx } from "../fulfillment/charges";
import { money, round2, toDbMoney } from "../money";
import { type Actor, withTx } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { logAuditTx } from "../auditService";
import { assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import type { Tx } from "../../db";

export interface AddWorkOrderExtraChargeInput {
  workOrderId: number;
  description: string;
  amount: string;
  clientRequestId: string;
}

/**
 * إضافة أجر إضافي (تصميم، تغليف، قص خاص، إلخ) على أمر شغل وربطه ذرياً بدورة حياته:
 * - يستخدم محرك `createCheckoutServicesInTx` الرسمي (لا تكرار لمنطق القيود المحاسبية).
 * - يوثّق الحدث `CHECKOUT_CHARGES_LINKED` كي يظهر الأجر في بطاقة الأمر وفي `deliver.ts` و`kanbanQueries.ts`.
 */
export async function addWorkOrderExtraChargeInTx(
  tx: Tx,
  input: AddWorkOrderExtraChargeInput,
  actor: Actor & { role?: string },
) {
  const description = input.description.trim();
  if (description.length < 2 || description.length > 250) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "وصف الأجر الإضافي مطلوب",
        why: "يجب أن يكون وصف الأجر بين حرفين و250 محرفاً",
        doThis: "اكتب وصفاً واضحاً للأجر الإضافي (مثل: رسوم تصميم أو تغليف خاص)",
      }),
    });
  }
  const amountDec = round2(money(input.amount));
  if (!amountDec.gt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الأجر الإضافي غير صالح",
        why: "يجب أن يكون مبلغ الأجر أكبر من صفر",
        doThis: "أدخل مبلغاً موجباً للأجر الإضافي",
      }),
    });
  }

  const wo = await loadWorkOrder(tx, input.workOrderId);
  assertWorkOrderBranch(wo, actor);
  if (wo.status === "CANCELLED" || wo.status === "DELIVERED" || wo.invoiceId != null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن إضافة أجر إضافي على أمر مغلق أو مُفوترة",
        why:
          wo.status === "CANCELLED"
            ? "الأمر مغلق بالإلغاء ولا يقبل إضافة أجور جديدة"
            : "تم إصدار الفاتورة أو تسليم الأمر بالفعل؛ إضافة أجر بعد الفوترة تُحدث فرقاً مع الفاتورة المغلقة",
        doThis:
          wo.status === "CANCELLED"
            ? "أنشئ أمر شغل جديداً إذا لزم تنفيذ الخدمة"
            : "استخدم عكس التسليم أولاً إن أردت تعديل الأمر قبل إعادة الفوترة",
      }),
    });
  }
  if (wo.customerId == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "يتطلب الأجر الإضافي المؤجل عميلاً مسجلاً قبل الفوترة",
        why: "الأمر مسجّل كزبون عابر بدون فاتورة بعد؛ وحفظ أجر مؤجل بلا عميل يخالف قيد الذمم",
        doThis: "اربط الطلب بعميل مسجّل من نافذة التعديل أولاً، أو أضف الأجر أثناء شاشة التسليم",
      }),
    });
  }

  const created = await createCheckoutServicesInTx(
    tx,
    {
      branchId: Number(wo.branchId),
      customerId: wo.customerId != null ? Number(wo.customerId) : null,
      invoiceId: wo.invoiceId != null ? Number(wo.invoiceId) : null,
      immediateGuest: false,
      clientRequestId: input.clientRequestId,
      services: [
        {
          description,
          amount: toDbMoney(amountDec),
        },
      ],
      authorityPath: "workOrders.receptionCheckout",
    },
    actor,
  );
  const chargeIds = created.map((row) => Number(row.id));

  await recordWorkOrderEvent(tx, {
    workOrderId: input.workOrderId,
    eventType: "CHECKOUT_CHARGES_LINKED",
    payload: {
      chargeIds,
      description,
      amount: toDbMoney(amountDec),
      invoiceId: wo.invoiceId != null ? Number(wo.invoiceId) : null,
    },
    actorUserId: actor.userId,
    branchId: Number(wo.branchId),
    seq: `chg-${chargeIds.join("-")}`,
  });

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(wo.branchId) },
    {
      action: "workOrder.addExtraCharge",
      entityType: "workOrder",
      entityId: input.workOrderId,
      branchId: Number(wo.branchId),
      newValue: {
        chargeIds,
        description,
        amount: toDbMoney(amountDec),
      },
    },
  );

  return {
    workOrderId: input.workOrderId,
    chargeIds,
    charges: created,
  };
}

export async function addWorkOrderExtraCharge(
  input: AddWorkOrderExtraChargeInput,
  actor: Actor & { role?: string },
) {
  return withTx((tx) => addWorkOrderExtraChargeInTx(tx, input, actor));
}
