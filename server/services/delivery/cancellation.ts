import { TRPCError } from "@trpc/server";
import { assertAftercareAssignmentCancellationTx } from "../fulfillment/aftercareDelivery";
import { appErrorMessage } from "@shared/errors";
import { assertOperationAuthorityTx, hasServiceOperationAuthority } from "../authorization/operationAuthority";
import { assertNotReturnDeclared } from "./declaredReturn";
import { eq, sql } from "drizzle-orm";
import { deliveryConsignments, deliveryParties, onlineOrders } from "../../../drizzle/schema";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { withTx } from "../tx";
import { appendDeliveryEvent, appendDeliveryLedgerEntry, assertConsignmentStatusTransition } from "./lifecycle";
import type { DeliveryTxActor } from "./types";
import type { Tx } from "../../db";
import { assertStandaloneConsignmentTx } from "./shipments";
import { physicalHandoverConsignmentIdsTx } from "./handoverEvidence";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./shopFeeAutoOffset";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";

export interface CancelDeliveryAssignmentInput {
  consignmentId: number;
  reason: string;
  clientRequestId: string;
  /** شهادة تشغيلية صريحة أن كامل الشحنة عاد إلى عهدة المكتبة فعلياً. */
  physicalHeldConfirmed?: boolean;
}

/**
 * يفك عهدة جهة التوصيل بعد عودة كامل الشحنة فعلياً. لا يعكس البيع، ولا يعيد
 * المخزون، ولا يكتب إيصالاً؛ يصبح المصدر حراً لإعادة الإسناد.
 * تحرير تعرّض COD يتم بقيد دفتر غير قابل للتعديل، ويبقى سجل الإرسالية نفسه
 * متاحاً لإعادة التنشيط لاحقاً كي لا نفقد سلسلة المسؤولية.
 */
export async function cancelDeliveryAssignment(
  input: CancelDeliveryAssignmentInput,
  actor: DeliveryTxActor,
) {
  const reason = input.reason.trim();
  if (!reason)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سبب إلغاء الإسناد إلزامي",
    });
  if (reason.length > 500)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سبب إلغاء الإسناد أطول من الحد المسموح",
    });
  const legacyAllowed = actor.role === "manager" || actor.role === "admin" || actor.role === "cashier";
  if (!legacyAllowed && !hasServiceOperationAuthority(actor.operationAuthority, actor.userId, "delivery.cancelAssignment")) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "إلغاء إسناد التوصيل صلاحية كاشير أو مدير",
    });
  }

  return withTx((tx) =>
    cancelDeliveryAssignmentInTx(tx, input, actor, { assertAuthority: true }),
  );
}

/** جسم الإلغاء داخل معاملة قائمة؛ يستعمله إلغاء فاتورة COD كي تكون العمليتان ذرة واحدة. */
export async function cancelDeliveryAssignmentInTx(
  tx: Tx,
  input: CancelDeliveryAssignmentInput,
  actor: DeliveryTxActor,
  options: {
    assertAuthority?: boolean;
    shipmentMember?: boolean;
    preserveFulfillmentItems?: boolean;
  } = {},
) {
  const reason = input.reason.trim();
    if (!reason || reason.length > 500)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إلغاء إسناد التوصيل",
          why: "سبب الإلغاء إلزامي ويجب ألا يتجاوز 500 حرف",
          doThis: "اكتب سبباً مختصراً وواضحاً ثم أعد تنفيذ الإلغاء",
        }),
      });
    const legacyAllowed = actor.role === "manager" || actor.role === "admin" || actor.role === "cashier";
    if (options.assertAuthority !== false)
      await assertOperationAuthorityTx(tx, actor, "delivery.cancelAssignment", legacyAllowed, actor.operationAuthority);
    const payloadHash = idempotencyHash({
      consignmentId: Number(input.consignmentId),
      reason,
      physicalHeldConfirmed: input.physicalHeldConfirmed === true,
    });
    // افحص الفرع قبل إعادة نتيجة idempotent كي لا تتحول إعادة التشغيل إلى قناة IDOR.
    const scopedBranch =
      actor.role === "admin" ? null : (actor.branchId ?? null);
    if (actor.role !== "admin" && scopedBranch == null) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا فرع مُسنَد لهذا الموظف",
      });
    }
    const owned = (
      await tx
        .select({ branchId: deliveryConsignments.branchId, partyId: deliveryConsignments.partyId })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .limit(1)
    )[0];
    if (
      owned &&
      scopedBranch != null &&
      Number(owned.branchId) !== Number(scopedBranch)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "الإرسالية تخصّ فرعاً آخر",
      });
    }

    if (owned) {
      await tx.select({ id: deliveryParties.id }).from(deliveryParties).where(eq(deliveryParties.id, Number(owned.partyId))).for("update").limit(1);
      if (!options.shipmentMember) await assertStandaloneConsignmentTx(tx, input.consignmentId, "إلغاء الإسناد", { currentRead: true });
    }
    const replay = await checkIdempotency(
      tx,
      "delivery.cancelAssignment",
      input.clientRequestId,
      payloadHash,
      { forUpdate: true },
    );
    if (replay != null) {
      if (Number(replay) !== Number(input.consignmentId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح الإلغاء مرتبط بإرسالية أخرى",
        });
      }
      return { consignmentId: Number(replay), idempotentReplay: true as const };
    }

    const cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .for("update")
        .limit(1)
    )[0];
    if (cn) await assertAftercareAssignmentCancellationTx(tx, cn.id);
    if (!cn)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "الإرسالية غير موجودة",
      });
    if (scopedBranch != null && Number(cn.branchId) !== Number(scopedBranch)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "الإرسالية تخصّ فرعاً آخر",
      });
    }

    // يغلق سباق طلبين وصلا قبل تسجيل مفتاح العملية الأول.
    const replayAfterLock = await checkIdempotency(
      tx,
      "delivery.cancelAssignment",
      input.clientRequestId,
      payloadHash,
      { forUpdate: true },
    );
    if (replayAfterLock != null) {
      return {
        consignmentId: Number(replayAfterLock),
        idempotentReplay: true as const,
      };
    }

    // رجوعٌ مُعلَن: تعرّضُه حُرِّر سلفاً، وإلغاءُ الإسناد يكتب `COD_RELEASED` ثانياً ⇒ تحريرٌ
    // مزدوج (ولا فهرسَ فريد على `eventKey` يمنعه). المخرجُ الوحيد: الاسترجاع بعد الاستلام.
    assertNotReturnDeclared(cn, "cancel");
    if (
      cn.parcelStatus !== "ASSIGNED" &&
      cn.parcelStatus !== "ACCEPTED" &&
      cn.parcelStatus !== "OUT_FOR_DELIVERY" &&
      cn.parcelStatus !== "FAILED"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "لا يُلغى الإسناد بعد تسليم الطرد أو بدء تحصيله؛ أعد العهدة مادياً أولاً",
      });
    }
    if (
      !round2(money(cn.collectedAmount ?? "0")).isZero() ||
      cn.remittanceId != null
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "لا يُلغى إسناد بدأ تحصيله أو رُبط بتوريد",
      });
    }
    if (input.physicalHeldConfirmed !== true) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إلغاء الإسناد وتحرير الطلب",
          why: "لم يُثبت أن كامل الشحنة عاد فعلياً إلى عهدة المكتبة",
          doThis:
            "استلم كامل الشحنة أولاً، ثم فعّل تأكيد العودة وأعد تنفيذ إلغاء الإسناد",
        }),
      });
    }
    const physicalHandoverIds = await physicalHandoverConsignmentIdsTx(tx, [
      Number(cn.id),
    ]);
    if (cn.pickedUpAt != null || physicalHandoverIds.has(Number(cn.id))) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إلغاء الإسناد مباشرةً",
          why: "توجد حركة استلام أو خروج لاحقة للإسناد الحالي",
          doThis:
            "أعلن الرجوع، ثم أثبت الاستلام المادي والفحص قبل تسوية العهدة",
        }),
      });
    }

    const remaining = round2(
      money(cn.codAmount)
        .minus(money(cn.collectedAmount ?? "0"))
        .minus(money(cn.counterSettledAmount ?? "0")),
    );
    if (remaining.lt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "بيانات تحصيل الإرسالية غير متسقة",
      });
    }

    const cancelledAt = new Date();
    if (remaining.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:COD_RELEASED:CANCEL:${input.clientRequestId}`,
        partyId: Number(cn.partyId),
        consignmentId: Number(cn.id),
        branchId: Number(cn.branchId),
        entryType: "COD_RELEASED",
        amount: toDbMoney(remaining),
        notes: reason,
        actorUserId: actor.userId,
        occurredAt: cancelledAt,
      });
    }

    await reverseAutoOffsetShopDeliveryFeeTx(tx, {
      consignmentId: Number(cn.id),
      actor,
      operationKey: `delivery.cancelAssignment:${input.clientRequestId}`,
      reason,
    });

    assertConsignmentStatusTransition(cn.status, "CANCELLED");
    await tx
      .update(deliveryConsignments)
      .set({
        assignedUserId: null,
        parcelStatus: "CANCELLED",
        moneyStatus: "CANCELLED",
        status: "CANCELLED",
        cancelledAt,
        cancellationReason: reason,
        cancelledBy: actor.userId,
        settledAt: cancelledAt,
      })
      .where(eq(deliveryConsignments.id, Number(cn.id)));
    if (!options.preserveFulfillmentItems) {
      const { deactivateReleasedFulfillmentItemForConsignmentTx } = await import(
        "../fulfillment/itemLifecycle"
      );
      await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);
    }

      if (cn.sourceType === "ONLINE_ORDER" && cn.sourceId != null) {
        // حارس القاعدة trg_online_orders_expired_activation_bu يمنع الانتقال إلى PROCESSING
        // إذا كان OLD.orderStatus هو SHIPPED ومضى أكثر من 24 ساعة على إنشاء الطلب (reservationExpiresAt في الماضي).
        // نجدد مهلة الحجز لـ 24 ساعة قادمة بينما الطلب لا يزال في حالته الحالية (SHIPPED) قبل تحويله إلى PROCESSING،
        // فيعبر الحارس بنجاح وتعود الإرسالية لحالة التجهيز بأمان.
        await tx
          .update(onlineOrders)
          .set({
            reservationExpiresAt: sql`DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)`,
          })
          .where(eq(onlineOrders.id, Number(cn.sourceId)));
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: null, status: "PROCESSING" })
          .where(eq(onlineOrders.id, Number(cn.sourceId)));
      } else if (cn.invoiceId != null) {
        await tx
          .update(onlineOrders)
          .set({
            reservationExpiresAt: sql`DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)`,
          })
          .where(eq(onlineOrders.invoiceId, Number(cn.invoiceId)));
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: null, status: "PROCESSING" })
          .where(eq(onlineOrders.invoiceId, Number(cn.invoiceId)));
      }

    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:ASSIGNMENT_CANCELLED:${input.clientRequestId}`,
      consignmentId: Number(cn.id),
      eventType: "ASSIGNMENT_CANCELLED",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: "CANCELLED",
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: "CANCELLED",
      actorUserId: actor.userId,
      payload: {
        reason,
        partyId: Number(cn.partyId),
        assignedUserId:
          cn.assignedUserId == null ? null : Number(cn.assignedUserId),
        releasedCod: remaining.toFixed(2),
        physicalHeldConfirmed: true,
      },
    });

    if (cn.invoiceId != null) {
      await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), actor.userId);
    }

    await recordIdempotencyKey(
      tx,
      "delivery.cancelAssignment",
      input.clientRequestId,
      Number(cn.id),
      payloadHash,
    );
    return { consignmentId: Number(cn.id), idempotentReplay: false as const };
}
