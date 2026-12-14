/**
 * تسوية إرساليات التوصيل تلقائياً عند إرجاع الفاتورة (R1 & R2).
 *
 * عند تسجيل مرتجع مبيعات (كامل أو جزئي) لفاتورة مرتبطة بإرسالية توصيل نشطة:
 * 1. حساب المتبقي الحي غير المحصل:
 *    `liveRemaining = max(0, codAmount - collectedAmount - counterSettledAmount)`.
 * 2. تحرير تعرّض الـ COD المتبقي عبر قيد `COD_RELEASED` في `deliveryLedgerEntries`.
 * 3. تحديث `counterSettledAmount` على الإرسالية.
 * 4. في المرتجع الكامل:
 *    - للطرود قيد التوصيل (OUT_FOR_DELIVERY / PICKED_UP / ACCEPTED / ASSIGNED / FAILED):
 *      `parcelStatus = "RETURNED"`, `status = "RETURNED"`, `returnedAt = now`, `settledAt = now`.
 *      `moneyStatus = (collectedAmount > 0 ? "SETTLED" : "CANCELLED")`.
 *    - للطرود المسلّمة (DELIVERED):
 *      `parcelStatus = "DELIVERED"`, `status = "DELIVERED"`, `moneyStatus = "SETTLED"`, `settledAt = now`.
 * 5. في المرتجع الجزئي:
 *    - تحرير تعرّض الـ COD بنسبة ما أُرجع.
 *    - إذا كان الطرد مسلماً (DELIVERED) وصار المتبقي الحي صفراً، تتسوى حالة المال (`SETTLED`).
 * 6. توثيق حدث `RETURN_SETTLEMENT` في `deliveryEvents`.
 * 7. صفر حركات مخزنية هنا (إعادة المخزون تتولاها returnSaleInTx حصراً).
 */

import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, eq, gt, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  deliveryEvents,
  deliveryShipmentMembers,
  onlineOrders,
  workOrders,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { money, round2, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";
import { physicalReturnReceiptTx } from "./workflow/returnReceipt";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./shopFeeAutoOffset";
import { deactivateReleasedFulfillmentItemForConsignmentTx } from "../fulfillment/itemLifecycle";

export interface ReconcileDeliveryOnReturnInput {
  invoiceId: number;
  returnedTotal: Decimal | string;
  isFullReturn: boolean;
  actor: Actor;
  clientRequestId?: string | null;
}

export interface ReconcileDeliveryOnReturnResult {
  reconciled: boolean;
  consignmentId?: number;
  amountReleased?: string;
  liveRemaining?: string;
  parcelStatus?: string;
  moneyStatus?: string;
  status?: string;
}

export async function reconcileDeliveryOnReturnTx(
  tx: Tx,
  input: ReconcileDeliveryOnReturnInput,
): Promise<ReconcileDeliveryOnReturnResult | null> {
  const cnRows = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
    .for("update");

  if (!cnRows.length) return null;

  // فحص الإرساليات الحية التي تحتاج إلى تسوية
  const activeConsignments = cnRows.filter((cn) => {
    // ملغاة كلياً: مغلقة مسبقاً
    if (
      cn.status === "CANCELLED" &&
      cn.parcelStatus === "CANCELLED" &&
      cn.moneyStatus === "CANCELLED"
    ) {
      return false;
    }
    // راجعة ومسواة/ملغاة مالياً
    if (
      cn.status === "RETURNED" &&
      cn.parcelStatus === "RETURNED" &&
      (cn.moneyStatus === "CANCELLED" || cn.moneyStatus === "SETTLED")
    ) {
      return false;
    }
    // الإرسالية المسلّمة والمسواة مالياً لا تحتاج تحرير COD، لكنها تبقى هنا عمداً:
    // حدث RETURN_SETTLEMENT هو الدليل الذي يصالح كميات العهدة مع عدادات مرتجع البيع.
    return true;
  });

  if (!activeConsignments.length) return null;

  let lastResult: ReconcileDeliveryOnReturnResult | null = null;

  for (const cn of activeConsignments) {
    const liveRemainingBefore = round2(
      Decimal.max(
        0,
        money(cn.codAmount)
          .minus(money(cn.collectedAmount ?? "0"))
          .minus(money(cn.counterSettledAmount ?? "0")),
      ),
    );

    const alreadyReleasedOnDeclaration = cn.returnDeclaredAt != null;
    const rawAmountToRelease = input.isFullReturn
      ? liveRemainingBefore
      : round2(
          Decimal.min(
            liveRemainingBefore,
            Decimal.max(0, money(input.returnedTotal)),
          ),
        );
    const amountToRelease = alreadyReleasedOnDeclaration
      ? money(0)
      : rawAmountToRelease;

    const newCounterSettled = round2(
      money(cn.counterSettledAmount ?? "0").plus(amountToRelease),
    );
    const liveRemainingAfter = alreadyReleasedOnDeclaration
      ? money(0)
      : round2(liveRemainingBefore.minus(amountToRelease));

    const keySuffix = input.clientRequestId
      ? `${input.clientRequestId}-${cn.id}`
      : `ret-${input.invoiceId}-${cn.id}-${cn.counterSettledAmount ?? "0"}-${Date.now()}`;

    if (amountToRelease.gt(0) && !alreadyReleasedOnDeclaration) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${Number(cn.id)}:COD_RELEASED:RETURN_SALE:${keySuffix}`,
        partyId: Number(cn.partyId),
        consignmentId: Number(cn.id),
        branchId: Number(cn.branchId ?? input.actor.branchId),
        entryType: "COD_RELEASED",
        amount: toDbMoney(amountToRelease),
        actorUserId: input.actor.userId,
        notes: `تحرير تعرّض إرسالية ${cn.consignmentNumber} عند مرتجع بيع الفاتورة ${input.invoiceId}`,
      });
    }

    const now = new Date();
    let targetParcelStatus = cn.parcelStatus;
    let targetStatus = cn.status;
    let targetMoneyStatus = cn.moneyStatus;
    let targetReturnedAt = cn.returnedAt;
    let targetSettledAt = cn.settledAt;

    if (input.isFullReturn) {
      if (cn.parcelStatus === "DELIVERED") {
        targetParcelStatus = "DELIVERED";
        targetStatus = "DELIVERED";
        targetMoneyStatus = "SETTLED";
        targetSettledAt = now;
      } else {
        // طرد قيد التوصيل (OUT_FOR_DELIVERY / PICKED_UP / ACCEPTED / ASSIGNED / FAILED)
        await reverseAutoOffsetShopDeliveryFeeTx(tx, {
          consignmentId: Number(cn.id),
          actor: {
            userId: input.actor.userId,
            branchId: Number(cn.branchId ?? input.actor.branchId ?? 0),
            role: (input.actor as { role?: string }).role ?? "admin",
          },
          operationKey: `delivery.returnReconciliation:${input.clientRequestId ?? input.invoiceId}`,
          reason: `مرتجع كامل للفاتورة #${input.invoiceId}`,
        });
        await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);
        targetParcelStatus = "RETURNED";
        targetStatus = "RETURNED";
        const hasCollected = money(cn.collectedAmount ?? "0").gt(0);
        targetMoneyStatus = hasCollected ? "SETTLED" : "CANCELLED";
        targetReturnedAt = cn.parcelStatus === "RETURNED" ? cn.returnedAt ?? now : now;
        targetSettledAt = now;

        if (cn.workOrderId != null) {
          await tx
            .update(workOrders)
            .set({
              status: "CANCELLED",
              kanbanState: "NORMAL",
              blockedReason: null,
            })
            .where(eq(workOrders.id, Number(cn.workOrderId)));
        }
        if (cn.sourceType === "ONLINE_ORDER") {
          await tx
            .update(onlineOrders)
            .set({ status: "CANCELLED" })
            .where(eq(onlineOrders.id, Number(cn.sourceId)));
        }
      }
    } else {
      // مرتجع جزئي
      if (cn.parcelStatus === "DELIVERED" && liveRemainingAfter.lte(0)) {
        targetStatus = "DELIVERED";
        targetMoneyStatus = "SETTLED";
        targetSettledAt = now;
      }
    }

    await tx
      .update(deliveryConsignments)
      .set({
        counterSettledAmount: toDbMoney(newCounterSettled),
        parcelStatus: targetParcelStatus,
        status: targetStatus,
        moneyStatus: targetMoneyStatus,
        returnedAt: targetReturnedAt,
        settledAt: targetSettledAt,
      })
      .where(eq(deliveryConsignments.id, Number(cn.id)));

    // A return changes the amount the courier was told to collect. Bump the
    // physical shipment leader's claim inside the same transaction so a stale
    // confirmation cannot silently collect against the old amount.
    const wasOperational = !["CANCELLED", "RETURNED", "WRITTEN_OFF"].includes(cn.status) &&
      !["CANCELLED", "RETURNED"].includes(cn.parcelStatus);
    const activeClaimChanged = cn.parcelStatus !== "DELIVERED" && cn.parcelStatus !== "RETURNED" &&
      (amountToRelease.gt(0) || (input.isFullReturn && wasOperational));
    if (activeClaimChanged || cn.parcelStatus === "RETURNED") {
      const [membership] = await tx.select().from(deliveryShipmentMembers)
        .where(eq(deliveryShipmentMembers.consignmentId, Number(cn.id))).for("share").limit(1);
      const leaderId = Number(membership?.leaderConsignmentId ?? cn.id);
      const remainingMembers = membership ? await tx.select({ cn: deliveryConsignments })
        .from(deliveryShipmentMembers)
        .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId))
        .where(eq(deliveryShipmentMembers.leaderConsignmentId, leaderId)).for("share") : [];
      const liveMembers = remainingMembers.filter(({ cn: member }) =>
        !["CANCELLED", "RETURNED", "WRITTEN_OFF"].includes(member.status) &&
        !["CANCELLED", "RETURNED"].includes(member.parcelStatus));
      const leader = leaderId === Number(cn.id) ? cn : (await tx.select().from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, leaderId)).for("update").limit(1))[0];
      if (!leader) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: "تعذر تحديث مطالبة شحنة المرتجع", why: "قائد الشحنة غير موجود",
          doThis: "راجع ارتباط فواتير الشحنة وجهتها قبل إعادة تسجيل المرتجع",
        }) });
      }
      const inconsistentMember = remainingMembers.some(({ cn: member }) =>
        Number(member.branchId) !== Number(cn.branchId) ||
        ((liveMembers.some(({ cn: active }) => Number(active.id) === Number(member.id)) || money(member.deliveryFee).gt(0)) &&
          Number(member.partyId) !== Number(leader.partyId)));
      // Legacy physical receipts predate the membership-version event. If a
      // live sibling remains, invalidate the old courier claim once at the
      // first commercial return. A linked receipt event proves a newer receipt
      // already did so; do not bump again for later partial returns.
      const received = cn.parcelStatus === "RETURNED" && membership && liveMembers.length
        ? await physicalReturnReceiptTx(tx, cn, { currentRead: true }) : null;
      const [recorded] = received ? await tx.select({ id: deliveryEvents.id }).from(deliveryEvents)
        .where(and(
          eq(deliveryEvents.consignmentId, leaderId), eq(deliveryEvents.eventType, "COD_CLAIM_CHANGED"),
          gt(deliveryEvents.id, Number(received.id)),
          sql`BINARY JSON_UNQUOTE(JSON_EXTRACT(${deliveryEvents.payload}, '$.source')) IN (BINARY 'PHYSICAL_RETURN', BINARY 'SALE_RETURN')`,
          sql`JSON_TYPE(JSON_EXTRACT(${deliveryEvents.payload}, '$.claimVersion')) IN ('INTEGER', 'DOUBLE', 'DECIMAL')`,
          sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${deliveryEvents.payload}, '$.claimVersion')) AS DOUBLE) > 0`,
          sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${deliveryEvents.payload}, '$.claimVersion')) AS DOUBLE) = FLOOR(CAST(JSON_UNQUOTE(JSON_EXTRACT(${deliveryEvents.payload}, '$.claimVersion')) AS DOUBLE))`,
          sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${deliveryEvents.payload}, '$.claimVersion')) AS DOUBLE) <= ${leader.codClaimVersion}`,
          sql`JSON_CONTAINS(JSON_EXTRACT(${deliveryEvents.payload}, '$.removedReceiptEventIds'), JSON_ARRAY(${Number(received.id)})) = 1`,
        )).for("share").limit(1) : [];
      const legacyMembershipChanged = cn.parcelStatus === "RETURNED" && !!membership && liveMembers.length > 0 && !recorded;
      const hasLiveClaim = activeClaimChanged ? (!input.isFullReturn || liveMembers.length > 0) : legacyMembershipChanged;
      if ((activeClaimChanged || hasLiveClaim) &&
          ((activeClaimChanged && Number(leader.partyId) !== Number(cn.partyId)) ||
            Number(leader.branchId) !== Number(cn.branchId) || inconsistentMember ||
            (membership && !remainingMembers.some(({ cn: member }) => Number(member.id) === leaderId)))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: "تعذر تحديث مطالبة شحنة المرتجع", why: "قائد الشحنة لا يطابق روابط الجهة أو الفرع",
          doThis: "راجع ارتباط فواتير الشحنة وجهتها قبل إعادة تسجيل المرتجع",
        }) });
      }
      if (hasLiveClaim) {
        // A physically received leader can still anchor the active members' claim.
        // Link its existing immutable receipt before advancing the group version.
        const receipt = leader.parcelStatus === "RETURNED"
          ? await physicalReturnReceiptTx(tx, leader, { currentRead: true }) : null;
        const claimVersion = Number(leader.codClaimVersion) + 1;
        const remainingClaim = membership ? liveMembers.reduce((total, { cn: member }) => total.plus(Decimal.max(
          0, money(member.codAmount).minus(money(member.collectedAmount ?? "0")).minus(money(member.counterSettledAmount ?? "0")),
        )), money(0)) : liveRemainingAfter;
        await tx.update(deliveryConsignments).set({ codClaimVersion: claimVersion })
          .where(eq(deliveryConsignments.id, leaderId));
        if (activeClaimChanged && leaderId !== Number(cn.id)) await tx.update(deliveryConsignments)
          .set({ codClaimVersion: Number(cn.codClaimVersion) + 1 })
          .where(eq(deliveryConsignments.id, Number(cn.id)));
        await appendDeliveryEvent(tx, {
          eventKey: `CN:${cn.id}:CLAIM_CHANGED:RETURN:${keySuffix}`,
          consignmentId: leaderId,
          eventType: "COD_CLAIM_CHANGED",
          actorUserId: input.actor.userId,
          payload: { source: "SALE_RETURN", invoiceId: input.invoiceId,
            consignmentId: Number(cn.id), amountReleased: toDbMoney(amountToRelease), claimVersion,
            ...(receipt ? { physicalReturnReceiptEventId: Number(receipt.id) } : {}),
            ...(legacyMembershipChanged && received ? { removedReceiptEventIds: [Number(received.id)] } : {}),
            ackRequired: remainingClaim.gt(0) },
        });
      }
    }

    await appendDeliveryEvent(tx, {
      eventKey: `CN:${Number(cn.id)}:RETURN_SETTLEMENT:${keySuffix}`,
      consignmentId: Number(cn.id),
      eventType: "RETURN_SETTLEMENT",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: targetParcelStatus,
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: targetMoneyStatus,
      actorUserId: input.actor.userId,
      payload: {
        invoiceId: input.invoiceId,
        amountReleased: toDbMoney(amountToRelease),
        liveRemaining: toDbMoney(liveRemainingAfter),
        isFullReturn: input.isFullReturn,
        returnedTotal: toDbMoney(input.returnedTotal),
      },
    });

    lastResult = {
      reconciled: true,
      consignmentId: Number(cn.id),
      amountReleased: toDbMoney(amountToRelease),
      liveRemaining: toDbMoney(liveRemainingAfter),
      parcelStatus: targetParcelStatus,
      moneyStatus: targetMoneyStatus,
      status: targetStatus,
    };
  }

  return lastResult;
}
