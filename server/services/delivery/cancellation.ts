import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { assertAftercareAssignmentCancellationTx } from "../fulfillment/aftercareDelivery";
import { appErrorMessage } from "@shared/errors";
import { assertOperationAuthorityTx, hasServiceOperationAuthority } from "../authorization/operationAuthority";
import { assertNotReturnDeclared } from "./declaredReturn";
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  deliveryParties,
  invoices,
  onlineOrders,
  receipts,
  workOrders,
} from "../../../drizzle/schema";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { withTx } from "../tx";
import {
  adjustCustomerBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { extractInsertId } from "../../lib/insertId";
import { shiftIdForCashTx } from "../shiftService";
import {
  assertCashOutAvailable,
  assertTreasuryOutException,
  lockCashSourceForUpdate,
  MATERIALIZED_RECEIPT_STATUSES,
} from "../cash/cashAvailability";
import { deliveryFeeHeldPayoutIntent, paymentAccountRole } from "./posting";
import { appendDeliveryEvent, appendDeliveryLedgerEntry, assertConsignmentStatusTransition } from "./lifecycle";
import type { DeliveryTxActor } from "./types";
import type { Tx } from "../../db";
import { assertStandaloneConsignmentTx } from "./shipments";
import { assertNoActiveInstallmentPlanAfterInvoiceLockTx } from "../installment/guards";
import { physicalHandoverConsignmentIdsTx } from "./handoverEvidence";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./shopFeeAutoOffset";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";

export type HeldFeeDisposition =
  | "APPLY_TO_INVOICE_OR_CREDIT"
  | "KEEP_FOR_REDISPATCH";

export interface CancelDeliveryAssignmentInput {
  consignmentId: number;
  reason: string;
  clientRequestId: string;
  /** شهادة تشغيلية صريحة أن كامل الشحنة عاد إلى عهدة المكتبة فعلياً. */
  physicalHeldConfirmed?: boolean;
  /** TR-01: مصير أمانة أجرة التوصيل المقبوضة مسبقاً عند إلغاء الإسناد (التحول لاستلام حضوري مقابل الإبقاء لإعادة الإسناد). */
  heldFeeDisposition?: HeldFeeDisposition | null;
  /** اختصار تشغيلي للتحول إلى استلام حضوري من المحل (يُفعّل APPLY_TO_INVOICE_OR_CREDIT افتراضياً). */
  switchToWalkIn?: boolean;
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
    const effectiveHeldFeeDisposition: HeldFeeDisposition =
      input.heldFeeDisposition ??
      (input.switchToWalkIn === true
        ? "APPLY_TO_INVOICE_OR_CREDIT"
        : "KEEP_FOR_REDISPATCH");
    const payloadHash = idempotencyHash({
      consignmentId: Number(input.consignmentId),
      reason,
      physicalHeldConfirmed: input.physicalHeldConfirmed === true,
      ...(effectiveHeldFeeDisposition !== "KEEP_FOR_REDISPATCH"
        ? { heldFeeDisposition: effectiveHeldFeeDisposition }
        : {}),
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
        .select({
          branchId: deliveryConsignments.branchId,
          partyId: deliveryConsignments.partyId,
          invoiceId: deliveryConsignments.invoiceId,
          workOrderId: deliveryConsignments.workOrderId,
          feeSettledAt: deliveryConsignments.feeSettledAt,
        })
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

    let prelockedCashForHeldFee: {
      shiftId: number | null;
      cashBucket: "DRAWER" | "TREASURY";
    } | null = null;
    if (
      owned &&
      effectiveHeldFeeDisposition === "APPLY_TO_INVOICE_OR_CREDIT" &&
      owned.invoiceId != null &&
      owned.feeSettledAt == null
    ) {
      const previewSiblingWoRows = await tx
        .select({ id: workOrders.id })
        .from(workOrders)
        .where(eq(workOrders.invoiceId, Number(owned.invoiceId)));
      const previewWoIds = Array.from(
        new Set([
          ...(owned.workOrderId != null ? [Number(owned.workOrderId)] : []),
          ...previewSiblingWoRows.map((w) => Number(w.id)),
        ]),
      );
      const previewFeeRefs = [
        `DLV-FEE-INV-${owned.invoiceId}`,
        ...previewWoIds.map((id) => `DLV-FEE-WO-${id}`),
      ];
      const cashHeldPreview = await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(
          and(
            or(
              eq(receipts.invoiceId, Number(owned.invoiceId)),
              ...(previewWoIds.length
                ? [inArray(receipts.workOrderId, previewWoIds)]
                : []),
            ),
            or(
              inArray(receipts.referenceNumber, previewFeeRefs),
              sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
            ),
            eq(receipts.paymentMethod, "CASH"),
            eq(receipts.direction, "IN"),
            eq(receipts.status, "COMPLETED"),
          ),
        )
        .limit(1);
      if (cashHeldPreview.length > 0) {
        const src = await shiftIdForCashTx(
          tx,
          {
            userId: actor.userId,
            branchId: actor.branchId ?? Number(owned.branchId),
            role: actor.role,
          },
          Number(owned.branchId),
          "تسوية أمانة أجرة توصيل عند التحول لاستلام حضوري",
          "RECEPTION",
        );
        await lockCashSourceForUpdate(tx, {
          branchId: Number(owned.branchId),
          cashBucket: src.cashBucket,
          shiftId: src.shiftId,
        });
        prelockedCashForHeldFee = src;
      }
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
    const releasedTrackingRef = cn.externalTrackingRef?.trim() || null;
    const archivedReason = releasedTrackingRef
      ? `${reason} [بوليصة محررة: ${releasedTrackingRef}]`.slice(0, 500)
      : reason;
    await tx
      .update(deliveryConsignments)
      .set({
        assignedUserId: null,
        externalTrackingRef: null,
        parcelStatus: "CANCELLED",
        moneyStatus: "CANCELLED",
        status: "CANCELLED",
        cancelledAt,
        cancellationReason: archivedReason,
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
        // فيعبر الحارس بنجاح وتعود الإرسالية لحالة التجهيز بأمان (دون المساس بطلب أُلغي أو سُلّم فعلاً).
        const activeOnlineGuard = and(
          eq(onlineOrders.id, Number(cn.sourceId)),
          notInArray(onlineOrders.status, ["CANCELLED", "DELIVERED"]),
        );
        await tx
          .update(onlineOrders)
          .set({
            reservationExpiresAt: sql`DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)`,
          })
          .where(activeOnlineGuard);
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: null, status: "PROCESSING" })
          .where(activeOnlineGuard);
      } else if (cn.invoiceId != null) {
        const activeInvoiceOnlineGuard = and(
          eq(onlineOrders.invoiceId, Number(cn.invoiceId)),
          notInArray(onlineOrders.status, ["CANCELLED", "DELIVERED"]),
        );
        await tx
          .update(onlineOrders)
          .set({
            reservationExpiresAt: sql`DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)`,
          })
          .where(activeInvoiceOnlineGuard);
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: null, status: "PROCESSING" })
          .where(activeInvoiceOnlineGuard);
      }

    let heldFeeReleasedAmount = money(0);
    let heldFeeAppliedToInvoice = money(0);
    let heldFeeCreditedToCustomer = money(0);
    if (
      effectiveHeldFeeDisposition === "APPLY_TO_INVOICE_OR_CREDIT" &&
      cn.invoiceId != null &&
      cn.feeSettledAt == null
    ) {
      const linkedWoRows = await tx
        .select({ id: workOrders.id })
        .from(workOrders)
        .where(eq(workOrders.invoiceId, Number(cn.invoiceId)))
        .for("share");
      const woIds = Array.from(
        new Set([
          ...(cn.workOrderId != null ? [Number(cn.workOrderId)] : []),
          ...linkedWoRows.map((w) => Number(w.id)),
        ]),
      );
      const feeRefs = [
        `DLV-FEE-INV-${cn.invoiceId}`,
        ...woIds.map((id) => `DLV-FEE-WO-${id}`),
      ];
      const feeRows = await tx
        .select()
        .from(receipts)
        .where(
          and(
            or(
              inArray(receipts.referenceNumber, feeRefs),
              sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
            ),
            inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            eq(receipts.approvalStatus, "APPROVED"),
            or(
              eq(receipts.invoiceId, Number(cn.invoiceId)),
              ...(woIds.length ? [inArray(receipts.workOrderId, woIds)] : []),
            ),
          ),
        )
        .for("update");
      const heldNet = round2(
        feeRows.reduce(
          (sum, r) =>
            r.direction === "IN"
              ? sum.plus(money(r.amount))
              : sum.minus(money(r.amount)),
          money(0),
        ),
      );
      if (heldNet.gt(0)) {
        const [inv] = await tx
          .select()
          .from(invoices)
          .where(eq(invoices.id, Number(cn.invoiceId)))
          .for("update")
          .limit(1);
        const srcRec = feeRows.find(
          (r) => r.direction === "IN" && r.status === "COMPLETED",
        );
        if (inv && srcRec) {
          const method = (["CASH", "CARD", "TRANSFER", "WALLET"].includes(String(srcRec.paymentMethod))
            ? String(srcRec.paymentMethod)
            : "CARD") as "CASH" | "CARD" | "TRANSFER" | "WALLET";
          if (method === "CASH" && !prelockedCashForHeldFee) {
            const src = await shiftIdForCashTx(
              tx,
              {
                userId: actor.userId,
                branchId: actor.branchId ?? Number(cn.branchId),
                role: actor.role,
              },
              Number(cn.branchId),
              "تسوية أمانة أجرة توصيل عند التحول لاستلام حضوري",
              "RECEPTION",
            );
            await lockCashSourceForUpdate(tx, {
              branchId: Number(cn.branchId),
              cashBucket: src.cashBucket,
              shiftId: src.shiftId,
            });
            prelockedCashForHeldFee = src;
          }
          const bucket =
            method === "CASH"
              ? (prelockedCashForHeldFee?.cashBucket ?? "DRAWER")
              : null;
          const shiftId =
            method === "CASH"
              ? (prelockedCashForHeldFee?.shiftId ?? null)
              : null;
          const inAssetRole = paymentAccountRole(method, bucket, "IN");
          const invRemaining = round2(
            Decimal.max(
              0,
              money(inv.total)
                .minus(money(inv.returnedTotal ?? "0"))
                .minus(money(inv.paidAmount ?? "0")),
            ),
          );
          const appliedToInv = Decimal.min(heldNet, invRemaining);
          const excessCredit = round2(heldNet.minus(appliedToInv));

          if (appliedToInv.gt(0)) {
            await assertNoActiveInstallmentPlanAfterInvoiceLockTx(tx, {
              invoiceId: Number(inv.id),
              operationLabel: "تحويل أمانة أجرة التوصيل لسداد الفاتورة",
            });
          }
          if (excessCredit.gt(0) && inv.customerId == null) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "لا يمكن قيد فائض أمانة التوصيل رصيداً دائناً لزبون عابر",
                why: `الفاتورة #${inv.invoiceNumber} غير مرتبطة بحساب عميل مسجّل، ويتبقى فائض أجرة توصيل مقداره ${toDbMoney(excessCredit)} د.ع بعد تغطية الفاتورة`,
                doThis:
                  "اختر «ردّ أجرة التوصيل للعميل» لإرجاع المبلغ للزبون، أو اربط الفاتورة بحساب عميل مسجّل أولاً",
              }),
            });
          }

          if (appliedToInv.gt(0)) {
            const rApplyIn = await tx.insert(receipts).values({
              branchId: Number(cn.branchId),
              shiftId,
              invoiceId: Number(inv.id),
              direction: "IN",
              amount: toDbMoney(appliedToInv),
              paymentMethod: method,
              cashBucket: bucket,
              status: "COMPLETED",
              approvalStatus: "APPROVED",
              partyType: inv.customerId != null ? "CUSTOMER" : "OTHER",
              ...(inv.customerId != null
                ? { partyId: Number(inv.customerId) }
                : {}),
              referenceNumber: `WALKIN-FEE-APPLY-${cn.id}`,
              description: `تحويل أمانة أجرة توصيل لسداد الفاتورة #${inv.invoiceNumber} بعد استلام حضوري`,
              createdBy: actor.userId,
            });
            const applySrc = {
              roleDebits: { [inAssetRole]: appliedToInv },
              roleCredits: { AR: appliedToInv },
            };
            await postEntry(tx, {
              entryType: "PAYMENT_IN",
              dedupeKey: `PAYMENT_IN:WALKIN_FEE_APPLY:${cn.id}:${input.clientRequestId}`,
              branchId: Number(cn.branchId),
              invoiceId: Number(inv.id),
              receiptId: extractInsertId(rApplyIn),
              customerId:
                inv.customerId != null ? Number(inv.customerId) : null,
              amount: appliedToInv,
              notes: `خصم أمانة أجرة التوصيل من متبقي الفاتورة ${inv.invoiceNumber}`,
              postingIntent: createPostingIntent(
                "PAYMENT_IN_CUSTOMER",
                "PAYMENT_IN",
                [
                  debitLine(inAssetRole, appliedToInv),
                  creditLine("AR", appliedToInv),
                ],
                applySrc,
              ),
              postingSourceComponents: applySrc,
            });
            const nextPaid = round2(
              money(inv.paidAmount ?? "0").plus(appliedToInv),
            );
            await tx
              .update(invoices)
              .set({
                paidAmount: toDbMoney(nextPaid),
                status: computeInvoiceStatus(
                  String(inv.total),
                  toDbMoney(nextPaid),
                  String(inv.returnedTotal ?? "0"),
                ),
                paymentDate: cancelledAt,
              })
              .where(eq(invoices.id, Number(inv.id)));
          }

          if (woIds.length > 0) {
            await tx
              .update(workOrders)
              .set({ deliveryFeeCollection: "COURIER" })
              .where(
                and(
                  inArray(workOrders.id, woIds),
                  eq(workOrders.deliveryFeeCollection, "COUNTER"),
                ),
              );
          }
          if (excessCredit.gt(0)) {
            const rCreditIn = await tx.insert(receipts).values({
              branchId: Number(cn.branchId),
              shiftId,
              invoiceId: null,
              direction: "IN",
              amount: toDbMoney(excessCredit),
              paymentMethod: method,
              cashBucket: bucket,
              status: "COMPLETED",
              approvalStatus: "APPROVED",
              partyType: inv.customerId != null ? "CUSTOMER" : "OTHER",
              ...(inv.customerId != null
                ? { partyId: Number(inv.customerId) }
                : {}),
              referenceNumber: `WALKIN-FEE-CREDIT-${cn.id}`,
              description: `قيد أمانة أجرة التوصيل رصيداً دائناً للعميل بعد استلام حضوري (${inv.invoiceNumber})`,
              createdBy: actor.userId,
            });
            const creditSrc = {
              roleDebits: { [inAssetRole]: excessCredit },
              roleCredits: { AR: excessCredit },
            };
            await postEntry(tx, {
              entryType: "PAYMENT_IN",
              dedupeKey: `PAYMENT_IN:WALKIN_FEE_CREDIT:${cn.id}:${input.clientRequestId}`,
              branchId: Number(cn.branchId),
              receiptId: extractInsertId(rCreditIn),
              customerId:
                inv.customerId != null ? Number(inv.customerId) : null,
              amount: excessCredit,
              notes: `رصيد دائن للعميل من أمانة أجرة توصيل ملغاة (${cn.consignmentNumber})`,
              postingIntent: createPostingIntent(
                "PAYMENT_IN_CUSTOMER",
                "PAYMENT_IN",
                [
                  debitLine(inAssetRole, excessCredit),
                  creditLine("AR", excessCredit),
                ],
                creditSrc,
              ),
              postingSourceComponents: creditSrc,
            });
          }

          if (inv.customerId != null && heldNet.gt(0)) {
            await adjustCustomerBalance(
              tx,
              Number(inv.customerId),
              heldNet.neg(),
            );
          }

          if (method === "CASH" && bucket != null) {
            if (bucket === "TREASURY")
              assertTreasuryOutException("DELIVERY_REMITTANCE_CLEARING");
            await assertCashOutAvailable(tx, {
              branchId: Number(cn.branchId),
              cashBucket: bucket,
              shiftId,
              amount: heldNet,
              operation: "تبرئة أمانة أجرة توصيل عند الاستلام الحضوري",
            });
          }
          const outAssetRole = paymentAccountRole(method, bucket, "OUT");
          const rHeldOut = await tx.insert(receipts).values({
            branchId: Number(cn.branchId),
            shiftId,
            invoiceId: Number(inv.id),
            ...(srcRec.workOrderId != null
              ? { workOrderId: Number(srcRec.workOrderId) }
              : {}),
            direction: "OUT",
            amount: toDbMoney(heldNet),
            paymentMethod: method,
            cashBucket: bucket,
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            partyType: "OTHER",
            referenceNumber:
              srcRec.referenceNumber ?? `DLV-FEE-INV-${inv.id}`,
            description: `تبرئة أمانة أجرة توصيل (${cn.consignmentNumber}) وتحويلها لحساب الفاتورة/العميل`,
            createdBy: actor.userId,
          });
          await postEntry(tx, {
            entryType: "DELIVERY_FEE_HELD",
            postingIntent: deliveryFeeHeldPayoutIntent(
              heldNet.neg(),
              bucket,
              method,
            ),
            postingSourceComponents: {
              roleDebits: { COURIER_PAYABLE: heldNet },
              roleCredits: { [outAssetRole]: heldNet },
            },
            dedupeKey: `DELIVERY_FEE_HELD_WALKIN_RELEASE:${cn.id}:${input.clientRequestId}`,
            branchId: Number(cn.branchId),
            invoiceId: Number(inv.id),
            receiptId: extractInsertId(rHeldOut),
            amount: heldNet.neg(),
            notes: `تحرير أمانة أجرة التوصيل عند التحول لاستلام حضوري ${cn.consignmentNumber}`,
          });

          heldFeeReleasedAmount = heldNet;
          heldFeeAppliedToInvoice = appliedToInv;
          heldFeeCreditedToCustomer = excessCredit;
        }
      }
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
        heldFeeDisposition: effectiveHeldFeeDisposition,
        ...(heldFeeReleasedAmount.gt(0)
          ? {
              heldFeeReleasedAmount: toDbMoney(heldFeeReleasedAmount),
              heldFeeAppliedToInvoice: toDbMoney(heldFeeAppliedToInvoice),
              heldFeeCreditedToCustomer: toDbMoney(heldFeeCreditedToCustomer),
            }
          : {}),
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
    return {
      consignmentId: Number(cn.id),
      heldFeeDisposition: effectiveHeldFeeDisposition,
      heldFeeReleasedAmount: toDbMoney(heldFeeReleasedAmount),
      heldFeeAppliedToInvoice: toDbMoney(heldFeeAppliedToInvoice),
      heldFeeCreditedToCustomer: toDbMoney(heldFeeCreditedToCustomer),
      idempotentReplay: false as const,
    };
}
