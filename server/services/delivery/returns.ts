import { lockEconomicInventoryScope, readEconomicVariant } from "../inventory/economicOwnership";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { returnFulfillmentRequestConsignmentTx } from "../fulfillment/requestSources";
import { routeAftercareDeliveryResultTx } from "../fulfillment/aftercareDelivery";
import { loadRefundCaps } from "../returns/refundCaps";
import {
  lockInvoiceExtraChargesForReversalTx,
  reverseInvoiceExtraChargesInTx,
} from "../returns/invoiceExtraChargesReversal";
import { createPendingDeliveryRefundTx, deliveryRefundError } from "./paymentRefunds";
// إرجاع إرسالية (البضاعة عادت): عكس SALE + إعادة مخزون + عكس العهدة + رد العربون.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  addQuantities,
  multiplyQuantities,
  quantityDecimal,
  quantityNumber,
} from "@shared/quantity";
import Decimal from "decimal.js";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { accountingEntries, deliveryConsignments, deliveryParties, inventoryMovements, invoiceItemBundleComponents, invoiceItems, invoices, onlineOrders, productVariants, products, receipts, workOrderMaterials, workOrders } from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { applyValuedInboundMovement } from "../inventoryService";
import { classifyVariants } from "../bundleService";
import { createPostingIntent, signedPostingLines, type AccountRole, type PostingSourceComponents } from "../accounting/postingEngine";
import { adjustCustomerBalance, adjustDeliveryBalance, adjustSupplierBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { classifyGiftPosting } from "../sale/giftPosting";
import { releaseRedeemedCouponsForFullReturnTx } from "../couponService";
import { resolveBranchCashShiftTx } from "../shiftService";
import {
  assertCashOutAvailable,
  lockCashSourceForUpdate,
  MATERIALIZED_RECEIPT_STATUSES,
} from "../cash/cashAvailability";
import { withTx } from "../tx";
import { appendDeliveryEvent, appendDeliveryLedgerEntry, assertConsignmentStatusTransition } from "./lifecycle";
import {
  deliveryCustomerRefundIntent,
  deliveryFeeAccrualIntent,
  deliveryFeeHeldPayoutIntent,
  deliveryReturnSaleIntent,
  type DeliveryReturnSaleKind,
} from "./posting";
import { verifiedLedgerFeeDue } from "./fees";
import type { DeliveryTxActor } from "./types";
import type { Tx } from "../../db";
import { assertStandaloneConsignmentTx } from "./shipments";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./shopFeeAutoOffset";
import {
  PHYSICAL_RETURN_RECEIVED,
  physicalReturnReceiptTx,
} from "./workflow/returnReceipt";
import { repairDeliveryCustodyFromRecordedEventsTx } from "./custody";
import { requestNoncashWorkOrderFeeRefundTx } from "../workOrder/deliveryFeeRefund";
import { deactivateReleasedFulfillmentItemForConsignmentTx } from "../fulfillment/itemLifecycle";

/** Existing held-fee refund, shared when the original fee invoice has left a shipment. Caller prelocks cash source then party/CNs. */
export async function refundHeldDeliveryFeeForReturnTx(
  tx: Tx,
  cn: typeof deliveryConsignments.$inferSelect,
  actor: DeliveryTxActor,
  prelockedReturnShift: { shiftId: number | null; cashBucket?: "DRAWER" | "TREASURY" } | null,
) {
  if (cn.invoiceId==null)
    throw deliveryRefundError(
      "مصدر الإرسالية لا يحمل فاتورة؛ استخدم مسار المصدر المخصص",
    );
  return refundHeldInvoiceFeeTx(
    tx,
    {
      invoiceId: Number(cn.invoiceId),
      workOrderId: cn.workOrderId == null ? undefined : Number(cn.workOrderId),
      branchId: Number(cn.branchId),
      consignmentId: Number(cn.id),
      consignmentNumber: cn.consignmentNumber,
      feeSettledAt: cn.feeSettledAt,
      consignment: cn,
    },
    actor,
    prelockedReturnShift,
  );
}

/** Actual invoice-fee writer shared by a return and an explicit pre-dispatch excess refund. */
export async function refundHeldInvoiceFeeTx(
  tx: Tx,
  source: {
    invoiceId: number;
    workOrderId?: number;
    workOrderIds?: number[];
    branchId: number;
    consignmentId?: number;
    consignmentNumber?: string;
    feeSettledAt?: Date | null;
    sourceNumber?: string;
    reason?: string;
    purpose?: "CONSOLIDATION";
    approvedByManagerId?: number | null;
    consignment?: typeof deliveryConsignments.$inferSelect;
    refundAmount?: Decimal;
  },
  actor: DeliveryTxActor,
  prelockedReturnShift: { shiftId: number | null; cashBucket?: "DRAWER" | "TREASURY" } | null,
) {
  if (source.invoiceId == null)
    throw deliveryRefundError("مصدر الإرسالية لا يحمل فاتورة؛ استخدم مسار رد مصدر المعالجة المخصص");
  const invHeldRef = `DLV-FEE-INV-${Number(source.invoiceId)}`;
  const scopedWoIds = Array.from(
    new Set(
      [
        ...(source.workOrderIds ?? []),
        ...(source.workOrderId == null ? [] : [Number(source.workOrderId)]),
      ]
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );
  const woHeldRef =
    source.workOrderId != null
      ? `DLV-FEE-WO-${Number(source.workOrderId)}`
      : scopedWoIds.length === 1
        ? `DLV-FEE-WO-${scopedWoIds[0]}`
        : null;
  const heldSourceRefs = [
    invHeldRef,
    ...scopedWoIds.map((id) => `DLV-FEE-WO-${id}`),
  ];
  const allFeeRefs =
    source.consignmentNumber == null
      ? [...heldSourceRefs]
      : [...heldSourceRefs, source.consignmentNumber];
  const feeHeldRows = await tx
    .select({
      id: receipts.id,
      direction: receipts.direction,
      amount: receipts.amount,
      referenceNumber: receipts.referenceNumber,
      paymentMethod: receipts.paymentMethod,
      workOrderId: receipts.workOrderId,
    })
    .from(receipts)
    .where(
      and(
        scopedWoIds.length === 0
          ? eq(receipts.invoiceId, Number(source.invoiceId))
          : or(
              eq(receipts.invoiceId, Number(source.invoiceId)),
              inArray(receipts.workOrderId, scopedWoIds),
            ),
        or(
          inArray(receipts.referenceNumber, allFeeRefs),
          sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
        ),
        inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    )
    // current read after the source mutex: a stale snapshot must never authorize a refund.
    .for("update");
  const feeHeldNet = round2(feeHeldRows.reduce(
    (sum, receipt) => receipt.direction === "IN"
      ? sum.plus(money(receipt.amount))
      : sum.minus(money(receipt.amount)),
    money(0),
  ));
  // الإفصاح: أمانةٌ قُبضت فعلاً (وارِدٌ موجب) ثم غادرت الدرج إلى المندوب أو استحقت له في الدفتر (FEE_EARNED)
  // ⇒ لا التزامَ باقياً نُحرّره، لمنع صرف الأجرة مرّتين للعميل وللمندوب.
  const feeCollected = round2(feeHeldRows.reduce(
    (sum, receipt) =>
      receipt.direction === "IN" &&
      (heldSourceRefs.includes(String(receipt.referenceNumber ?? "")) ||
        String(receipt.referenceNumber ?? "").startsWith("DLV-FEE-"))
        ? sum.plus(money(receipt.amount))
        : sum,
    money(0),
  ));
  let courierFeeDue = money(0);
  const cnIdForFeeCheck = source.consignmentId ?? (source.consignment ? Number(source.consignment.id) : null);
  if (cnIdForFeeCheck != null && source.feeSettledAt == null) {
    let partyIdForCheck = source.consignment?.partyId != null ? Number(source.consignment.partyId) : 0;
    if (partyIdForCheck <= 0) {
      const [cnParty] = await tx
        .select({ partyId: deliveryConsignments.partyId })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, Number(cnIdForFeeCheck)))
        .limit(1);
      partyIdForCheck = Number(cnParty?.partyId ?? 0);
    }
    if (partyIdForCheck > 0) {
      courierFeeDue = await verifiedLedgerFeeDue(tx, {
        id: Number(cnIdForFeeCheck),
        partyId: partyIdForCheck,
        branchId: Number(source.branchId),
      });
    }
  }
  const feeAlreadyPaidToCourier =
    (source.feeSettledAt != null || courierFeeDue.gt(0)) && feeCollected.gt(0);
  let pendingFeeRefundReceiptId: number | null = null;
  let feeRefunded = false;
  if (feeHeldNet.gt(0) && source.feeSettledAt == null && !courierFeeDue.gt(0)) {
    const sources = feeHeldRows.filter(
      (r) =>
        r.direction === "IN" &&
        (heldSourceRefs.includes(String(r.referenceNumber ?? "")) ||
          String(r.referenceNumber ?? "").startsWith("DLV-FEE-")),
    );
    if (sources.length < 1)
      throw deliveryRefundError("إيصال أمانة الأجرة الأصلي غير محدد؛ راجع مصادر القبض قبل الرد");

    const targetRefund =
      source.refundAmount != null
        ? round2(Decimal.min(feeHeldNet, Decimal.max(0, money(source.refundAmount))))
        : feeHeldNet;
    if (targetRefund.gt(0)) {
      const outByMethod = new Map<string, Decimal>();
      for (const row of feeHeldRows) {
        if (row.direction !== "OUT") continue;
        const m = String(row.paymentMethod ?? "CASH");
        outByMethod.set(m, round2((outByMethod.get(m) ?? money(0)).plus(money(row.amount))));
      }
      const remainingSources: Array<typeof sources[number] & { remaining: Decimal }> = [];
      for (const src of sources) {
        const m = String(src.paymentMethod ?? "CASH");
        const priorOut = outByMethod.get(m) ?? money(0);
        const amt = money(src.amount);
        const offset = Decimal.min(amt, priorOut);
        outByMethod.set(m, round2(priorOut.minus(offset)));
        const rem = round2(amt.minus(offset));
        if (rem.gt(0)) remainingSources.push({ ...src, remaining: rem });
      }
      let unallocatedOut = round2(
        Array.from(outByMethod.values()).reduce((s, v) => s.plus(v), money(0)),
      );
      for (const src of remainingSources) {
        if (unallocatedOut.lte(0)) break;
        const offset = Decimal.min(src.remaining, unallocatedOut);
        src.remaining = round2(src.remaining.minus(offset));
        unallocatedOut = round2(unallocatedOut.minus(offset));
      }
      const activeSources = remainingSources.filter((s) => s.remaining.gt(0));
      if (!activeSources.length) {
        throw deliveryRefundError("إيصال أمانة الأجرة الأصلي غير محدد؛ راجع مصادر القبض قبل الرد");
      }

      const cashRemaining = round2(
        activeSources
          .filter((s) => s.paymentMethod === "CASH")
          .reduce((s, r) => s.plus(r.remaining), money(0)),
      );
      const cashRefundTarget = round2(Decimal.min(targetRefund, cashRemaining));
      let nonCashRefundRemaining = round2(targetRefund.minus(cashRefundTarget));

      if (nonCashRefundRemaining.gt(0)) {
        const nonCashSources = activeSources.filter((s) => s.paymentMethod !== "CASH");
        const unsupported = nonCashSources.find(
          (s) => !["CARD", "TRANSFER", "WALLET", "CHECK"].includes(s.paymentMethod),
        );
        if (unsupported || !nonCashSources.length) {
          throw deliveryRefundError("وسيلة قبض الأجرة القديمة تحتاج مسار تسوية متخصص");
        }
        const singleWoSource =
          nonCashSources.length === 1 &&
          sources.length === 1 &&
          woHeldRef != null &&
          nonCashSources[0].referenceNumber === woHeldRef &&
          nonCashRefundRemaining.eq(feeHeldNet);
        if (singleWoSource) {
          const pendingRes = await requestNoncashWorkOrderFeeRefundTx(tx, {
            workOrderId: Number(source.workOrderId),
            branchId: Number(source.branchId),
            actor: {
              userId: actor.userId,
              branchId: Number(actor.branchId ?? source.branchId),
              role: actor.role,
            },
            reason:
              source.reason ??
              `ردّ أمانة أجرة توصيل — إرجاع ${source.consignmentNumber}`,
          });
          await tx
            .update(receipts)
            .set({ invoiceId: Number(source.invoiceId) })
            .where(eq(receipts.id, pendingRes.receiptId));
          pendingFeeRefundReceiptId = pendingRes.receiptId;
        } else {
          const invoice = (
            await tx
              .select({ customerId: invoices.customerId })
              .from(invoices)
              .where(eq(invoices.id, Number(source.invoiceId)))
              .limit(1)
          )[0];
          const byMethod = new Map<
            "CARD" | "TRANSFER" | "WALLET" | "CHECK",
            { amount: Decimal; ids: number[] }
          >();
          for (const src of nonCashSources) {
            if (nonCashRefundRemaining.lte(0)) break;
            const take = round2(Decimal.min(src.remaining, nonCashRefundRemaining));
            if (take.lte(0)) continue;
            nonCashRefundRemaining = round2(nonCashRefundRemaining.minus(take));
            const method = src.paymentMethod as "CARD" | "TRANSFER" | "WALLET" | "CHECK";
            const bucket = byMethod.get(method) ?? { amount: money(0), ids: [] };
            bucket.amount = round2(bucket.amount.plus(take));
            bucket.ids.push(Number(src.id));
            byMethod.set(method, bucket);
          }
          for (const [method, bucket] of Array.from(byMethod.entries())) {
            const createdPendingId = await createPendingDeliveryRefundTx(
              tx,
              {
                ...(source.consignmentId == null
                  ? {
                      invoiceSource: {
                        invoiceId: source.invoiceId,
                        branchId: source.branchId,
                        sourceNumber: source.sourceNumber ?? String(source.invoiceId),
                      },
                    }
                  : { cn: source.consignment! }),
                kind: "FEE",
                method,
                amount: toDbMoney(bucket.amount),
                sourceReceiptIds: bucket.ids,
                customerId: invoice?.customerId ?? null,
              },
              actor,
            );
            if (pendingFeeRefundReceiptId == null) {
              pendingFeeRefundReceiptId = createdPendingId;
            }
          }
        }
      }

      if (cashRefundTarget.gt(0)) {
        const feeShift = prelockedReturnShift;
        if (!feeShift) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "تغيّرت أمانة أجرة التوصيل أثناء الإرجاع؛ أعد المحاولة",
          });
        }
        const cashSources = activeSources.filter((s) => s.paymentMethod === "CASH");
        const isWorkOrderHeldSource =
          woHeldRef != null &&
          cashSources.length > 0 &&
          cashSources.every((s) => s.referenceNumber === woHeldRef);
        const feeBucket: "DRAWER" | "TREASURY" = feeShift.cashBucket ?? "DRAWER";
        const feeCreditRole = feeBucket === "TREASURY" ? "TREASURY_CASH" : "CASH";
        await assertCashOutAvailable(tx, {
          branchId: Number(source.branchId),
          cashBucket: feeBucket,
          shiftId: feeBucket === "DRAWER" ? feeShift.shiftId : null,
          amount: cashRefundTarget,
          operation: "رد أمانة أجرة التوصيل",
        });
        const feeOut = await tx.insert(receipts).values({
          branchId: Number(source.branchId),
          shiftId: feeBucket === "DRAWER" ? feeShift.shiftId : null,
          invoiceId: Number(source.invoiceId),
          ...(isWorkOrderHeldSource
            ? { workOrderId: Number(source.workOrderId) }
            : {}),
          direction: "OUT",
          amount: toDbMoney(cashRefundTarget),
          paymentMethod: "CASH",
          cashBucket: feeBucket,
          status: "COMPLETED",
          partyType: "OTHER",
          referenceNumber: isWorkOrderHeldSource ? woHeldRef! : invHeldRef,
          description:
            source.reason ??
            `ردّ أمانة أجرة توصيل — إرجاع ${source.consignmentNumber}`,
          createdBy: actor.userId,
          ...(source.approvedByManagerId == null
            ? {}
            : { approvedBy: source.approvedByManagerId, approvedAt: new Date() }),
        });
        const feeOutId = extractInsertId(feeOut);
        const baseRefundDedupeKey =
          source.consignmentId == null
            ? `DELIVERY_FEE_HELD_REFUND:INV:${source.invoiceId}`
            : `DELIVERY_FEE_HELD_REFUND:${source.consignmentId}`;
        const [existingRefundEntry] = await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(eq(accountingEntries.dedupeKey, baseRefundDedupeKey))
          .limit(1);
        const resolvedRefundDedupeKey = existingRefundEntry
          ? `${baseRefundDedupeKey}:R:${feeOutId}`
          : baseRefundDedupeKey;
        await postEntry(tx, {
          entryType: "DELIVERY_FEE_HELD",
          postingIntent: deliveryFeeHeldPayoutIntent(cashRefundTarget.neg(), feeBucket),
          postingSourceComponents: {
            roleDebits: { COURIER_PAYABLE: cashRefundTarget },
            roleCredits: { [feeCreditRole]: cashRefundTarget },
          },
          dedupeKey: resolvedRefundDedupeKey,
          branchId: Number(source.branchId),
          invoiceId: Number(source.invoiceId),
          receiptId: feeOutId,
          amount: cashRefundTarget.neg(),
          notes:
            source.reason ??
            `ردّ أمانة أجرة توصيل — إرجاع ${source.consignmentNumber}`,
        });
        feeRefunded = true;
      }
    }
  }
  return { feeAlreadyPaidToCourier, pendingFeeRefundReceiptId, feeRefunded };
}

export interface CourierReturnTripFeeOption {
  earnForCourier: boolean;
  borneBy?: "SHOP" | "CUSTOMER_HELD";
}

export async function recordReturnTripPhysicalReceiptIfNeededTx(
  tx: Tx,
  cn: typeof deliveryConsignments.$inferSelect,
  hasPriorPhysicalReceipt: boolean,
  actor: DeliveryTxActor & {
    clientRequestId?: string | null;
    returnReason?: string | null;
    courierReturnTripFee?: CourierReturnTripFeeOption | null;
  },
): Promise<void> {
  if (
    hasPriorPhysicalReceipt ||
    actor.courierReturnTripFee?.earnForCourier !== true ||
    round2(money(cn.deliveryFee ?? "0")).lte(0) ||
    cn.feeSettledAt != null
  ) {
    return;
  }
  const rawReason = (actor.returnReason ?? cn.returnDeclaredReason ?? "").trim();
  const receiptEvidence =
    rawReason.length >= 5
      ? rawReason
      : `استلام طرد راجع${rawReason ? `: ${rawReason}` : " مع إثبات مشوار التوصيل"}`;
  await appendDeliveryEvent(tx, {
    eventKey: `CN:${cn.id}:WORKFLOW_RETURN_RECEIVED:${actor.clientRequestId ?? "return-trip"}`,
    consignmentId: Number(cn.id),
    eventType: PHYSICAL_RETURN_RECEIVED,
    fromParcelStatus: cn.parcelStatus,
    toParcelStatus: "RETURNED",
    actorUserId: actor.userId,
    payload: {
      version: 1,
      inspected: true,
      branchId: Number(cn.branchId),
      sourceType: cn.sourceType,
      sourceId: Number(cn.sourceId),
      invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
      workOrderId: cn.workOrderId == null ? null : Number(cn.workOrderId),
      fulfillmentRequestId:
        cn.fulfillmentRequestId == null
          ? null
          : Number(cn.fulfillmentRequestId),
      claimVersion: Number(cn.codClaimVersion ?? 1),
      dispatchedAt: cn.dispatchedAt.toISOString(),
      ownerCustomerId: cn.endCustomerId ?? null,
      evidence: receiptEvidence,
      ...(rawReason ? { returnReason: rawReason } : {}),
      commercialActionPending: false,
    },
  });
}

export async function applyCourierReturnTripFeeOrRefundHeldTx(
  tx: Tx,
  cn: typeof deliveryConsignments.$inferSelect,
  actor: DeliveryTxActor & {
    clientRequestId?: string | null;
    returnReason?: string | null;
    courierReturnTripFee?: CourierReturnTripFeeOption | null;
  },
  prelockedReturnShift: { shiftId: number | null; cashBucket?: "DRAWER" | "TREASURY" } | null | undefined,
) {
  if (actor.courierReturnTripFee?.earnForCourier !== true) {
    return refundHeldDeliveryFeeForReturnTx(tx, cn, actor, prelockedReturnShift ?? null);
  }
  const tripFee = round2(money(cn.deliveryFee ?? "0"));
  if (tripFee.lte(0) || cn.feeSettledAt != null) {
    return refundHeldDeliveryFeeForReturnTx(tx, cn, actor, prelockedReturnShift ?? null);
  }
  const existingDue = await verifiedLedgerFeeDue(tx, {
    id: Number(cn.id),
    partyId: Number(cn.partyId),
    branchId: Number(cn.branchId),
  });
  const borneBy =
    actor.courierReturnTripFee.borneBy ??
    (cn.feeCollection === "COUNTER" ? "CUSTOMER_HELD" : "SHOP");
  const keyTag = actor.clientRequestId ?? `ret-${cn.id}`;

  if (borneBy === "CUSTOMER_HELD" && cn.feeCollection === "COUNTER") {
    if (existingDue.lte(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:FEE_EARNED:RETURN_TRIP:${keyTag}`,
        partyId: Number(cn.partyId),
        consignmentId: Number(cn.id),
        branchId: Number(cn.branchId),
        entryType: "FEE_EARNED",
        amount: toDbMoney(tripFee),
        notes: `استحقاق أجرة مشوار طرد راجع من أمانة العميل — ${cn.consignmentNumber}`,
        actorUserId: actor.userId,
      });
      // إن كانت أجرة مشوار الإرجاع أكبر من أمانة التوصيل المقبوضة بالمكتبة، نقيّد الفرق
      // كـ COUNTER_DIFF على مصروف التوصيل حتى لا يصبح رصيد DELIVERY_FEE_HELD سالباً.
      const heldRows =
        cn.invoiceId == null && cn.workOrderId == null
          ? []
          : await tx
              .select({ direction: receipts.direction, amount: receipts.amount })
              .from(receipts)
              .where(
                and(
                  cn.workOrderId == null
                    ? eq(receipts.invoiceId, Number(cn.invoiceId))
                    : cn.invoiceId == null
                      ? eq(receipts.workOrderId, Number(cn.workOrderId))
                      : or(
                          eq(receipts.invoiceId, Number(cn.invoiceId)),
                          eq(receipts.workOrderId, Number(cn.workOrderId)),
                        ),
                  sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
                  inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
                  eq(receipts.approvalStatus, "APPROVED"),
                ),
              );
      const heldNet = round2(
        heldRows.reduce(
          (sum, r) => (r.direction === "IN" ? sum.plus(money(r.amount)) : sum.minus(money(r.amount))),
          money(0),
        ),
      );
      const shopDiff = round2(Decimal.max(0, tripFee.minus(Decimal.max(0, heldNet))));
      if (shopDiff.gt(0)) {
        await postEntry(tx, {
          entryType: "DELIVERY_FEE",
          postingIntent: deliveryFeeAccrualIntent(shopDiff),
          dedupeKey: `DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:${cn.id}:${keyTag}`,
          branchId: Number(cn.branchId),
          invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
          deliveryPartyId: Number(cn.partyId),
          amount: shopDiff,
          cost: shopDiff,
          profit: shopDiff.neg(),
          notes: `فرق أجرة مشوار طرد راجع فوق أمانة العميل ${cn.consignmentNumber}`,
        });
      }
    }
    return {
      feeAlreadyPaidToCourier: false,
      pendingFeeRefundReceiptId: null,
      feeRefunded: false,
    };
  }

  const refundRes = await refundHeldDeliveryFeeForReturnTx(
    tx,
    cn,
    actor,
    prelockedReturnShift ?? null,
  );
  await tx
    .update(deliveryConsignments)
    .set({ feeCollection: "SHOP" })
    .where(eq(deliveryConsignments.id, Number(cn.id)));
  if (existingDue.lte(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${cn.id}:FEE_EARNED:RETURN_TRIP:${keyTag}`,
      partyId: Number(cn.partyId),
      consignmentId: Number(cn.id),
      branchId: Number(cn.branchId),
      entryType: "FEE_EARNED",
      amount: toDbMoney(tripFee),
      notes: `استحقاق أجرة مشوار طرد راجع على المكتبة — ${cn.consignmentNumber}`,
      actorUserId: actor.userId,
    });
    await postEntry(tx, {
      entryType: "DELIVERY_FEE",
      postingIntent: deliveryFeeAccrualIntent(tripFee),
      dedupeKey: `DELIVERY_FEE_ACCRUAL:RETURN_TRIP:${cn.id}:${keyTag}`,
      branchId: Number(cn.branchId),
      invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
      deliveryPartyId: Number(cn.partyId),
      amount: tripFee,
      cost: tripFee,
      profit: tripFee.neg(),
      notes: `استحقاق أجرة مشوار طرد راجع ${cn.consignmentNumber}`,
    });
  }
  return refundRes;
}

/** إرجاع إرسالية (البضاعة عادت): عكس SALE + إعادة مخزون + عكس العهدة + رد العربون. مقيَّد بـDISPATCHED (collected==0). */
export async function returnConsignment(
  consignmentId: number,
  actor: DeliveryTxActor & {
    clientRequestId?: string | null;
    refundShiftId?: number | null;
    /**
     * سببُ رجوع الطرد — **إلزاميّ عملياً حين يكون الطرد بيد السائق** (١٨/٨): عندئذٍ يُوسَم
     * متعذّراً داخل نفس المعاملة قبل إرجاعه، والسببُ هو ما يميّز «العميل رفض» من «العنوان
     * خاطئ» من «تعذّر الوصول» في تقارير المتابعة. غيابه على طردٍ لم يخرج بعد لا يضرّ.
     */
    returnReason?: string | null;
    /** مصير أمر الشغل عند إرجاع طرد غير محصّل: إعادته لـ READY أو إلغاؤه نهائياً (الافتراضي CANCEL_FINAL). */
    workOrderDisposition?: "RETURN_TO_READY" | "CANCEL_FINAL" | null;
    /** O2 (PR #5): مصير طلب المتجر الإلكتروني عند إرجاع الطرد: إعادته لـ PROCESSING لإعادة الشحن أو إلغاؤه نهائياً. */
    onlineOrderDisposition?: "RETURN_TO_PROCESSING" | "CANCEL_FINAL" | null;
    /** D2 (PR #5): وعاء صرف الرد النقدي عند إرجاع الطرد (درج الوردية DRAWER أو الخزينة TREASURY). */
    cashBucket?: "DRAWER" | "TREASURY" | null;
    /** TR-02: خيار إثبات استحقاق أجرة المشوار للمندوب عند رفض الزبون للطرد بباب منزله. */
    courierReturnTripFee?: CourierReturnTripFeeOption | null;
  },
  existingTx?: Tx,
  options: { shipmentMember?: boolean } = {},
) {
  const run = async (tx: Tx) => {
    const sourcePreview=(await tx.select({sourceType:deliveryConsignments.sourceType,invoiceId:deliveryConsignments.invoiceId,workOrderId:deliveryConsignments.workOrderId}).from(deliveryConsignments).where(eq(deliveryConsignments.id,consignmentId)).limit(1))[0];
    if(sourcePreview?.sourceType==="AFTERCARE_EXECUTION"){
    const sourceResult=await routeAftercareDeliveryResultTx(tx,{consignmentId,result:"RETURNED",proof:actor.returnReason??"",clientRequestId:actor.clientRequestId??`aftercare-return:${consignmentId}`,
      authorization:{kind:"STAFF",operationPath:"delivery.returnConsignment",operationAuthority:actor.operationAuthority}},actor);
    if(sourceResult.handled)return{consignmentId,reversed:true as const,idempotentReplay:sourceResult.replay,invoiceId:null,feeAlreadyPaidToCourier:false,pendingFeeRefundReceiptId:null,pendingGoodsRefundReceiptIds:[] as number[],deliveryFee:"0.00"};
    }
    if(sourcePreview?.sourceType==="FULFILLMENT_REQUEST"&&sourcePreview.invoiceId==null){
    const requestSource=await returnFulfillmentRequestConsignmentTx(tx,{consignmentId,reason:actor.returnReason??"",clientRequestId:actor.clientRequestId??`request-return:${consignmentId}`},actor);
    if(requestSource.handled)return{consignmentId,reversed:true as const,idempotentReplay:false,invoiceId:null,feeAlreadyPaidToCourier:false,pendingFeeRefundReceiptId:null,pendingGoodsRefundReceiptIds:[] as number[],deliveryFee:"0.00"};
    }
    const workOrderDisposition = actor.workOrderDisposition ?? "CANCEL_FINAL";
    const onlineOrderDisposition = actor.onlineOrderDisposition ?? "CANCEL_FINAL";
    const refundCashBucket: "DRAWER" | "TREASURY" =
      actor.cashBucket === "TREASURY" ? "TREASURY" : "DRAWER";
    if (
      refundCashBucket === "TREASURY" &&
      actor.role !== "admin" &&
      actor.role !== "manager"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الصرف المباشر من الخزينة عند إرجاع الإرسالية محصور بالمدير أو الأدمن",
          why: "صرف الاسترداد من الخزينة الإدارية بدلاً من درج الوردية يتطلب صلاحية مدير أو أدمن.",
          doThis: "اختر درج الوردية المفتوحة أو اطلب من المدير تنفيذ الإرجاع من الخزينة.",
        }),
      });
    }
    const payloadHash = idempotencyHash({
      consignmentId,
      refundShiftId: actor.refundShiftId ?? null,
      ...(workOrderDisposition === "RETURN_TO_READY"
        ? { workOrderDisposition: "RETURN_TO_READY" }
        : {}),
      ...(onlineOrderDisposition === "RETURN_TO_PROCESSING"
        ? { onlineOrderDisposition: "RETURN_TO_PROCESSING" }
        : {}),
      ...(refundCashBucket === "TREASURY" ? { cashBucket: "TREASURY" } : {}),
    });
    // مراجعة PR #495 (عزل الفرع) — الإرجاع صار `cashierProcedure` بقرار المالك ٦/٨، وبخلاف
    // remit/settle لا يمرّ بـassertPartyInScope في الراوتر (الجهة تُعرَف من الإرسالية لا من
    // المدخل) ⇒ كاشير فرعٍ كان يعكس فاتورة فرعٍ آخر ومخزونَه ويُنقص عهدة مندوبه ويردّ عربوناً
    // من أحد أدراجه بمجرّد تمرير مُعرّف إرسالية. الحارس **قبل** إعادة التشغيل idempotent وقبل
    // أيّ كتابة (قراءة خفيفة بلا قفل — القفل الحقيقيّ أدناه يعيد قراءة الصفّ كاملاً).
    // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران الفروع (owner مُطبَّع ⇒ admin)؛
    // المدير صار مقيَّداً بفرعه (كان `|| manager` يعكس إرسالية فرعٍ آخر ويردّ عربوناً من أدراجه).
    const cnPreview = (
      await tx
        .select({
          id: deliveryConsignments.id,
          branchId: deliveryConsignments.branchId,
          partyId: deliveryConsignments.partyId,
          invoiceId: deliveryConsignments.invoiceId,
          sourceType: deliveryConsignments.sourceType,
          workOrderId: deliveryConsignments.workOrderId,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          feeSettledAt: deliveryConsignments.feeSettledAt,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, consignmentId))
        .limit(1)
    )[0];
    if (!cnPreview) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
    if(cnPreview.invoiceId==null)throw deliveryRefundError("مصدر الإرسالية لا يحمل فاتورة صالحة لمسار مرتجع البيع؛ استخدم مسار المصدر المخصص");
    const scopedBranch = actor.role === "admin" ? null : (actor.branchId ?? null);
    if (scopedBranch != null && Number(cnPreview.branchId) !== scopedBranch) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخصّ فرعاً آخر" });
    }
    const isPreviewReturnToReady =
      cnPreview.workOrderId != null && workOrderDisposition === "RETURN_TO_READY";
    const isPreviewOnlineReturnToProcessing =
      onlineOrderDisposition === "RETURN_TO_PROCESSING" &&
      (cnPreview.sourceType === "ONLINE_ORDER" || cnPreview.sourceType === "INVOICE");
    if (actor.clientRequestId) {
      const existingId = await checkIdempotency(tx, "delivery.return", actor.clientRequestId, payloadHash);
      if (existingId != null) {
        if (Number(existingId) !== Number(consignmentId)) throw new TRPCError({ code: "CONFLICT", message: "مفتاح الإرجاع مرتبط بإرسالية أخرى" });
        await repairDeliveryCustodyFromRecordedEventsTx(tx, consignmentId);
        if (isPreviewReturnToReady) {
          return { consignmentId, reversed: false as const, reopenedToReady: true as const, idempotentReplay: true as const };
        }
        return { consignmentId, reversed: true as const, idempotentReplay: true as const };
      }
    }
    if (cnPreview.sourceType === "WORK_ORDER" && !isPreviewReturnToReady) {
      const workOrder = cnPreview.workOrderId == null
        ? null
        : (await tx.select({ materialsCost: workOrders.materialsCost, laborCost: workOrders.laborCost, workStartedAt: workOrders.workStartedAt })
          .from(workOrders).where(eq(workOrders.id, Number(cnPreview.workOrderId))).for("share").limit(1))[0];
      const postedCost = cnPreview.invoiceId == null
        ? money(0)
        : money((await tx.select({ cost: sql<string>`COALESCE(SUM(${accountingEntries.cost}),0)` })
          .from(accountingEntries).where(and(
            eq(accountingEntries.invoiceId, Number(cnPreview.invoiceId)),
            eq(accountingEntries.entryType, "SALE"),
          )))[0]?.cost ?? "0");
      const materialEvidence = workOrder == null
        ? null
        : (await tx.select({ id: workOrderMaterials.id }).from(workOrderMaterials)
          .where(and(
            eq(workOrderMaterials.workOrderId, Number(cnPreview.workOrderId)),
            sql`${workOrderMaterials.baseQuantity} > 0`,
            sql`${workOrderMaterials.unitCost} > 0`,
          )).for("share").limit(1))[0];
      const movementEvidence = workOrder == null
        ? null
        : (await tx.select({ id: inventoryMovements.id }).from(inventoryMovements).where(and(
          eq(inventoryMovements.referenceType, "WORK_ORDER"),
          eq(inventoryMovements.referenceId, Number(cnPreview.workOrderId)),
          eq(inventoryMovements.movementType, "OUT"),
        )).for("share").limit(1))[0];
      const executionCost = workOrder == null
        ? null
        : round2(money(workOrder.materialsCost).plus(money(workOrder.laborCost)).plus(postedCost));
      if (executionCost == null || executionCost.gt(0) || workOrder?.workStartedAt != null || materialEvidence || movementEvidence)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تنفيذ مرتجع بيع مباشر لأمر الشغل",
            why: workOrder == null
              ? "تعذر إثبات أمر الشغل الأصلي ومصير تكلفته"
              : "أمر الشغل بدأ تنفيذه أو يحمل تكلفة أو خامات أو حركة صرف فعلية؛ إلغاؤه هنا سيعكس البيع ويبقي التنفيذ بلا مصير محاسبي ومخزني موثّق",
            doThis:
              "استعمل النقص والمعالجة أو عكس تسليم أمر الشغل المعتمد، وحدد إعادة الإرسال أو إعادة العمل أو الهدر/التلف ثم سوّ حق العميل",
          }),
        });
    }
    const invPreview = (
      await tx.select({ paidAmount: invoices.paidAmount }).from(invoices)
        .where(eq(invoices.id, Number(cnPreview.invoiceId))).limit(1)
    )[0];
    if (!invPreview) throw new TRPCError({ code: "NOT_FOUND", message: "فاتورة الإرسالية غير موجودة" });
    const feeRefs = [
      `DLV-FEE-INV-${Number(cnPreview.invoiceId)}`,
      ...(cnPreview.workOrderId == null
        ? []
        : [`DLV-FEE-WO-${Number(cnPreview.workOrderId)}`]),
      String(cnPreview.consignmentNumber),
    ];
    const previewFeeRows = cnPreview.feeSettledAt == null
      ? await tx.select({ direction: receipts.direction, amount: receipts.amount, paymentMethod: receipts.paymentMethod }).from(receipts).where(and(
          cnPreview.workOrderId == null
            ? eq(receipts.invoiceId, Number(cnPreview.invoiceId))
            : or(
                eq(receipts.invoiceId, Number(cnPreview.invoiceId)),
                eq(receipts.workOrderId, Number(cnPreview.workOrderId)),
              ),
          inArray(receipts.referenceNumber, [...feeRefs]),
          inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
          eq(receipts.approvalStatus, "APPROVED"),
        ))
      : [];
    const previewFeeNet = previewFeeRows.reduce(
      (sum, receipt) => receipt.paymentMethod!=="CASH"?sum:receipt.direction === "IN" ? sum.plus(money(receipt.amount)) : sum.minus(money(receipt.amount)),
      money(0),
    );
    const previewGoodsCap =
      !isPreviewReturnToReady && !isPreviewOnlineReturnToProcessing
        ? await loadRefundCaps(tx, Number(cnPreview.invoiceId), { includeExtraCharges: true })
        : null;
    const previewNeedsCash = (previewGoodsCap?.netByMethod.get("CASH")??money(0)).gt(0) || previewFeeNet.gt(0);
    let prelockedReturnShift: { shiftId: number | null; cashBucket?: "DRAWER" | "TREASURY"; openingBalance?: string } | null = null;
    if (previewNeedsCash) {
      if (refundCashBucket === "TREASURY") {
        await lockCashSourceForUpdate(tx, {
          branchId: Number(cnPreview.branchId),
          cashBucket: "TREASURY",
          shiftId: null,
        });
        prelockedReturnShift = { shiftId: null, cashBucket: "TREASURY" };
      } else {
        const resolvedDrawer = await resolveBranchCashShiftTx(
          tx,
          Number(cnPreview.branchId),
          actor.refundShiftId ?? null,
        );
        await lockCashSourceForUpdate(tx, {
          branchId: Number(cnPreview.branchId),
          cashBucket: "DRAWER",
          shiftId: resolvedDrawer.shiftId,
        });
        prelockedReturnShift = {
          shiftId: resolvedDrawer.shiftId,
          cashBucket: "DRAWER",
          openingBalance: resolvedDrawer.openingBalance,
        };
      }
    }
    // الترتيب الموحد لمسارات التوصيل: source→party→consignment→invoice.
    const party = (
      await tx.select().from(deliveryParties).where(eq(deliveryParties.id, Number(cnPreview.partyId)))
        .for("update").limit(1)
    )[0];
    if (!party) throw new TRPCError({ code: "CONFLICT", message: "جهة توصيل الإرسالية غير موجودة" });
    if (!options.shipmentMember) await assertStandaloneConsignmentTx(tx, consignmentId, "استلام المرتجع", { currentRead: true });
    const cn = (await tx.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, consignmentId)).for("update").limit(1))[0];
    if (!cn) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
    if (
      Number(cn.branchId) !== Number(cnPreview.branchId) ||
      Number(cn.partyId) !== Number(cnPreview.partyId) ||
      Number(cn.invoiceId) !== Number(cnPreview.invoiceId) ||
      cn.sourceType !== cnPreview.sourceType ||
      Number(cn.workOrderId ?? 0) !== Number(cnPreview.workOrderId ?? 0)
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت أطراف الإرسالية أثناء الإرجاع؛ أعد المحاولة" });
    }
    const isReturnToReady = cn.workOrderId != null && workOrderDisposition === "RETURN_TO_READY";
    const replayAfterLock = await checkIdempotency(tx, "delivery.return", actor.clientRequestId, payloadHash);
    if (replayAfterLock != null) {
      await repairDeliveryCustodyFromRecordedEventsTx(tx, consignmentId);
      if (isReturnToReady) {
        return { consignmentId, reversed: false as const, reopenedToReady: true as const, idempotentReplay: true as const };
      }
      return { consignmentId, reversed: true as const, idempotentReplay: true as const };
    }
    if (isReturnToReady && money(cn.collectedAmount ?? "0").gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إعادة الطرد إلى جاهز للتسليم وعليه مبلغ محصّل بيد جهة التوصيل؛ استخدم الإرجاع الكامل أو سوِّ التحصيل أولاً",
          why: `سُجِّل مبلغ محصّل على الإرسالية بقيمة ${money(cn.collectedAmount ?? "0").toFixed(2)} د.ع`,
          doThis: "سوِّ التحصيل مع جهة التوصيل أولاً أو نفّذ الإرجاع الكامل عند الحاجة",
        }),
      });
    }
    if (cn.status !== "DISPATCHED" || cn.moneyStatus === "PARTIAL" || cn.moneyStatus === "SETTLED") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "يُرجَع فقط طرد لم يُحصَّل منه شيء؛ بعد التحصيل استعمل مرتجعات البيع" });
    }
    const physicalReceipt = await physicalReturnReceiptTx(tx, cn);
    if (cn.parcelStatus === "DELIVERED" || (cn.parcelStatus === "RETURNED" && !physicalReceipt)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "الطرد مسلّم للعميل؛ نفّذ مرتجع بيع موثقاً بدل إرجاع الشحنة" });
    }
    // ١٨/٨ (بلاغ المالك: «المندوب يرجع الفاتورة والطلب إلى المكتبة» — حدثٌ يوميّ):
    // كان الإرجاع محصوراً بـASSIGNED|FAILED، وتسجيلُ FAILED **حصريٌّ ببوّابة المندوب**؛ وأغلب
    // الجهات بلا حسابات ⇒ طردٌ بيد السائق لا مخرج له إطلاقاً. الآن: الطرد الراجع فعلاً إلى
    // الفرع يُوسَم متعذّراً **داخل نفس المعاملة** بسببٍ إلزاميّ (سلسلة أحداث سليمة: FAILED ثم
    // RETURNED) بدل مطالبة الموظّف بزرٍّ لا يملكه.
    const inTransitParcel = cn.parcelStatus === "ACCEPTED"
      || cn.parcelStatus === "PICKED_UP"
      || cn.parcelStatus === "OUT_FOR_DELIVERY";
    if (inTransitParcel) {
      const reason = (actor.returnReason ?? cn.returnDeclaredReason ?? "").trim();
      if (reason.length < 2) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الطرد بعهدة السائق — اذكر سبب رجوعه (رفض العميل / عنوان خاطئ / تعذّر الوصول…)",
        });
      }
      const fromParcelStatus = cn.parcelStatus;
      await tx
        .update(deliveryConsignments)
        .set({ parcelStatus: "FAILED", failedAt: new Date(), failureReason: reason.slice(0, 255) })
        .where(eq(deliveryConsignments.id, consignmentId));
      await appendDeliveryEvent(tx, {
        eventKey:
          isReturnToReady && actor.clientRequestId
            ? `PARCEL_FAILED:RETURN:${consignmentId}:${actor.clientRequestId}`
            : `PARCEL_FAILED:RETURN:${consignmentId}`,
        consignmentId,
        eventType: "PARCEL_FAILED",
        fromParcelStatus,
        toParcelStatus: "FAILED",
        actorUserId: actor.userId,
        payload: { reason, returnReason: reason, source: "STAFF_RETURN" },
      });
      cn.parcelStatus = "FAILED";
    } else if (cn.parcelStatus !== "ASSIGNED" && cn.parcelStatus !== "FAILED" && !physicalReceipt) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "حالة الطرد لا تسمح بالإرجاع من هنا" });
    }
    const inv = (await tx.select().from(invoices).where(eq(invoices.id, Number(cn.invoiceId))).for("update").limit(1))[0];
    if (!inv) throw new TRPCError({ code: "NOT_FOUND", message: "فاتورة الإرسالية غير موجودة" });

    const receiptEvidenceReason =
      typeof (physicalReceipt?.payload as { evidence?: unknown } | null)?.evidence === "string"
        ? ((physicalReceipt?.payload as { evidence: string }).evidence).trim()
        : "";
    const resolvedReturnReason =
      (actor.returnReason ?? "").trim() ||
      (cn.returnDeclaredReason ?? "").trim() ||
      receiptEvidenceReason ||
      (cn.failureReason ?? "").trim() ||
      null;

    const isOnlineReturnToProcessing =
      onlineOrderDisposition === "RETURN_TO_PROCESSING" &&
      (cn.sourceType === "ONLINE_ORDER" ||
        (cn.sourceType === "INVOICE" && inv.sourceType === "ONLINE"));

    if (isOnlineReturnToProcessing && money(cn.collectedAmount ?? "0").gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إعادة طلب المتجر إلى قيد التجهيز وعليه مبلغ محصّل بيد جهة التوصيل",
          why: `سُجِّل مبلغ محصّل على الإرسالية بقيمة ${money(cn.collectedAmount ?? "0").toFixed(2)} د.ع`,
          doThis: "سوِّ التحصيل مع جهة التوصيل أولاً أو نفّذ الإرجاع الكامل عند الحاجة.",
        }),
      });
    }

    if (isReturnToReady || isOnlineReturnToProcessing) {
      const alreadyReleasedOnDeclaration = cn.returnDeclaredAt != null;
      const outstanding = round2(
        Decimal.max(
          0,
          money(cn.codAmount)
            .minus(money(cn.collectedAmount))
            .minus(money(cn.counterSettledAmount ?? "0")),
        ),
      );
      if (outstanding.gt(0) && !alreadyReleasedOnDeclaration) {
        const cachedCustody = money(party?.currentBalance ?? "0");
        const legacyCustody =
          cn.custodyRecognizedAt == null
            ? money(0)
            : round2(outstanding.lt(cachedCustody) ? outstanding : cachedCustody);
        if (legacyCustody.gt(0)) {
          await adjustDeliveryBalance(tx, Number(cn.partyId), legacyCustody.neg());
          await appendDeliveryLedgerEntry(tx, {
            eventKey: `CN:${consignmentId}:COD_REMITTED:LEGACY_RETURN:${actor.clientRequestId ?? "reopen"}`,
            partyId: Number(cn.partyId),
            consignmentId,
            branchId: Number(cn.branchId),
            entryType: "COD_REMITTED",
            amount: toDbMoney(legacyCustody),
            actorUserId: actor.userId,
            notes: `عكس عهدة مرحّلة بعد إرجاع ${cn.consignmentNumber} وإعادته لجاهز للتسليم`,
          });
        }

        const exposureToRelease = round2(outstanding.minus(legacyCustody));
        if (exposureToRelease.gt(0)) {
          await appendDeliveryLedgerEntry(tx, {
            eventKey: `CN:${consignmentId}:COD_RELEASED:RETURN:${actor.clientRequestId ?? "reopen"}`,
            partyId: Number(cn.partyId),
            consignmentId,
            branchId: Number(cn.branchId),
            entryType: "COD_RELEASED",
            amount: toDbMoney(exposureToRelease),
            actorUserId: actor.userId,
            notes: `تحرير تحصيل متوقع بعد إرجاع ${cn.consignmentNumber} لإعادة الشحن أو تسليم المحل`,
          });
        }
      }

      await reverseAutoOffsetShopDeliveryFeeTx(tx, {
        consignmentId,
        actor,
        operationKey: `delivery.returnToReady:${actor.clientRequestId ?? consignmentId}`,
        reason: actor.returnReason ?? null,
      });
      const { feeAlreadyPaidToCourier, pendingFeeRefundReceiptId, feeRefunded } =
        await applyCourierReturnTripFeeOrRefundHeldTx(tx, cn, actor, prelockedReturnShift);

      assertConsignmentStatusTransition(cn.status, "RETURNED");
      const returnedAt = new Date();
      await tx
        .update(deliveryConsignments)
        .set({
          status: "RETURNED",
          parcelStatus: "RETURNED",
          moneyStatus: "CANCELLED",
          returnedAt,
          settledAt: returnedAt,
        })
        .where(eq(deliveryConsignments.id, consignmentId));
      await recordReturnTripPhysicalReceiptIfNeededTx(
        tx,
        cn,
        Boolean(physicalReceipt),
        actor,
      );
      await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);

      if (isReturnToReady && cn.workOrderId != null) {
        await tx
          .update(workOrders)
          .set({
            status: "READY",
            ...(feeRefunded || pendingFeeRefundReceiptId != null
              ? { deliveryFeeCollection: "COURIER" as const }
              : {}),
          })
          .where(eq(workOrders.id, Number(cn.workOrderId)));
      } else if (isOnlineReturnToProcessing) {
        const processingReset = {
          status: "PROCESSING" as const,
          deliveryPartyId: null,
          reservationExpiresAt: sql`DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)`,
        };
        if (cn.sourceType === "ONLINE_ORDER") {
          await tx
            .update(onlineOrders)
            .set(processingReset)
            .where(eq(onlineOrders.id, Number(cn.sourceId)));
        } else {
          await tx
            .update(onlineOrders)
            .set(processingReset)
            .where(eq(onlineOrders.invoiceId, Number(cn.invoiceId)));
        }
      }

      await appendDeliveryEvent(tx, {
        eventKey: `CN:${consignmentId}:RETURNED:${actor.clientRequestId ?? "legacy"}`,
        consignmentId,
        eventType: "RETURNED",
        fromParcelStatus: cn.parcelStatus,
        toParcelStatus: "RETURNED",
        fromMoneyStatus: cn.moneyStatus,
        toMoneyStatus: "CANCELLED",
        actorUserId: actor.userId,
        payload: {
          invoiceId: Number(cn.invoiceId),
          ...(resolvedReturnReason
            ? { returnReason: resolvedReturnReason, reason: resolvedReturnReason }
            : {}),
          ...(isReturnToReady ? { workOrderDisposition: "RETURN_TO_READY" } : {}),
          ...(isOnlineReturnToProcessing
            ? { onlineOrderDisposition: "RETURN_TO_PROCESSING" }
            : {}),
        },
      });

      if (cn.invoiceId != null) {
        await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), actor.userId, {
          effectiveDate: returnedAt,
        });
      }

      if (actor.clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "delivery.return",
          actor.clientRequestId,
          consignmentId,
          payloadHash,
        );
      }

      return {
        consignmentId,
        reversed: false as const,
        reopenedToReady: isReturnToReady,
        reopenedToProcessing: isOnlineReturnToProcessing,
        invoiceId: Number(cn.invoiceId),
        feeAlreadyPaidToCourier,
        pendingFeeRefundReceiptId,
        pendingGoodsRefundReceiptIds: [] as number[],
        deliveryFee: String(cn.deliveryFee ?? "0"),
      };
    }
    // تدقيق ٦/٨ (ث٤): حارسٌ متبادل مع شاشة المرتجعات — فاتورةٌ أُرجع منها شيءٌ سلفاً يقيّد هنا
    // RETURN بكامل الإجمالي ويُعيد **كل** البنود للمخزون ⇒ إيرادٌ معكوسٌ مرّتين ومخزونٌ مضاعف.
    if (money(inv.returnedTotal ?? "0").gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `الفاتورة أُرجع منها سلفاً (${money(inv.returnedTotal ?? "0").toFixed(2)}) — أكمل الإرجاع من شاشة المرتجعات لا من هنا (وإلّا انعكس البيع مرّتين)`,
      });
    }

    const items = await tx
      .select({
        id: invoiceItems.id,
        variantId: invoiceItems.variantId,
        total: invoiceItems.total,
        unitCost: invoiceItems.unitCost,
        lineCost: invoiceItems.lineCost,
        baseQuantity: invoiceItems.baseQuantity,
        isGift: invoiceItems.isGift,
        isService: products.isService,
        isConsignment: products.isConsignment,
        consignorId: products.consignorId,
        productType: products.productType,
      })
      .from(invoiceItems)
      .leftJoin(productVariants, eq(invoiceItems.variantId, productVariants.id))
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(eq(invoiceItems.invoiceId, Number(cn.invoiceId)));

    const itemVariantIds = Array.from(
      new Set(
        items
          .map((item) => (item.variantId != null ? Number(item.variantId) : 0))
          .filter((id) => id > 0),
      ),
    );
    const savedPhysical = items.length ? await tx.select({ id: invoiceItemBundleComponents.componentVariantId }).from(invoiceItemBundleComponents).where(inArray(invoiceItemBundleComponents.invoiceItemId, items.map(i => Number(i.id)))) : [];
    const scope = await lockEconomicInventoryScope(tx, itemVariantIds.concat(savedPhysical.map(p => p.id)));
    const kindByVariant = new Map<number, "STOCKED" | "BUNDLE" | "SERVICE">();
    for (const id of itemVariantIds) {
      const current = await readEconomicVariant(tx, scope, id);
      kindByVariant.set(id, current.product.isService ? "SERVICE" : current.product.isBundle ? "BUNDLE" : "STOCKED");
      for (const item of items.filter(i => Number(i.variantId) === id)) {
        item.isService = current.product.isService; item.isConsignment = current.product.isConsignment; item.consignorId = current.product.consignorId; item.productType = current.product.productType;
      }
    }
    const bundleItemIds = items
      .filter((item) => kindByVariant.get(Number(item.variantId)) === "BUNDLE")
      .map((item) => Number(item.id));
    const bundleSnapshotByItem = new Map<number, Array<{
      componentVariantId: number;
      componentBaseQuantity: number;
      issueUnitCost: string | null;
      issueLineCost: string | null;
    }>>();
    if (bundleItemIds.length) {
      const snapshots = await tx
        .select({
          invoiceItemId: invoiceItemBundleComponents.invoiceItemId,
          componentVariantId: invoiceItemBundleComponents.componentVariantId,
          componentBaseQuantity: invoiceItemBundleComponents.componentBaseQuantity,
          issueUnitCost: invoiceItemBundleComponents.issueUnitCost,
          issueLineCost: invoiceItemBundleComponents.issueLineCost,
        })
        .from(invoiceItemBundleComponents)
        .where(inArray(invoiceItemBundleComponents.invoiceItemId, bundleItemIds));
      for (const snapshot of snapshots) {
        const itemId = Number(snapshot.invoiceItemId);
        const list = bundleSnapshotByItem.get(itemId) ?? [];
        list.push({
          componentVariantId: Number(snapshot.componentVariantId),
          componentBaseQuantity: quantityNumber(snapshot.componentBaseQuantity),
          issueUnitCost: snapshot.issueUnitCost,
          issueLineCost: snapshot.issueLineCost,
        });
        bundleSnapshotByItem.set(itemId, list);
      }
    }

    // نبني العائد المادي من لقطة البيع نفسها: السلعة المخزنية وقِطع البكج فقط. سطر الخدمة
    // وخاماتُه المستهلكة لا يعودان تلقائياً لمجرد رجوع الطرد، وناتج أمر الشغل ملكٌ للعميل
    // وليس صنفاً جاهزاً في branchStock. ثم نطابق الكميات مع OUT الأصلي كدليل خروج.
    const stockOps = new Map<number, { quantity: number; historicalValue: Decimal }>();
    const restockedItemIds = new Set<number>();
    if (inv.sourceType !== "WORKORDER") {
      for (const item of items) {
        if (item.variantId == null) continue;
        const itemId = Number(item.id);
        const variantId = Number(item.variantId);
        const kind = kindByVariant.get(variantId) ?? "STOCKED";
        if (kind === "SERVICE") continue;
        if (kind === "BUNDLE") {
          const snapshots = bundleSnapshotByItem.get(itemId) ?? [];
          if (!snapshots.length) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر استلام بكج الإرسالية إلى المخزون",
                why: `البند ${itemId} لا يحمل لقطة مكوّنات البيع، وإرجاع وصفة اليوم قد يضيف أصنافاً لم تخرج أصلاً`,
                doThis: "أوقف الإرجاع وافتح مهمة مراجعة للمستند الأصلي لتوثيق المكونات والكميات التاريخية ثم أعد المحاولة",
              }),
            });
          }
          for (const snapshot of snapshots) {
            const quantity = multiplyQuantities(
              snapshot.componentBaseQuantity,
              item.baseQuantity,
            );
            const historicalValue = snapshot.issueLineCost != null
              ? money(snapshot.issueLineCost)
              : snapshot.issueUnitCost != null
                ? round2(
                    money(snapshot.issueUnitCost).times(
                      quantityDecimal(quantity),
                    ),
                  )
                : null;
            if (historicalValue == null) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تقييم مكوّن البكج الراجع",
                  why: `لقطة البند ${itemId} لا تحمل قيمة صرف تاريخية للمكوّن #${snapshot.componentVariantId}، ولا يجوز استعمال تكلفة اليوم`,
                  doThis: "أوقف الإرجاع وافتح مهمة مراجعة تكلفة للمستند الأصلي؛ بعد توثيق قيمة الصرف التاريخية أعد المحاولة",
                }),
              });
            }
            const current = stockOps.get(snapshot.componentVariantId) ?? {
              quantity: 0,
              historicalValue: money(0),
            };
            current.quantity = addQuantities(current.quantity, quantity);
            current.historicalValue = current.historicalValue.plus(historicalValue);
            stockOps.set(snapshot.componentVariantId, current);
          }
          restockedItemIds.add(itemId);
          continue;
        }
        const current = stockOps.get(variantId) ?? {
          quantity: 0,
          historicalValue: money(0),
        };
        current.quantity = addQuantities(current.quantity, item.baseQuantity);
        current.historicalValue = current.historicalValue.plus(money(item.lineCost));
        stockOps.set(variantId, current);
        restockedItemIds.add(itemId);
      }
    }

    const originalOut = await tx
      .select({
        variantId: inventoryMovements.variantId,
        quantity: inventoryMovements.quantity,
      })
      .from(inventoryMovements)
      .where(and(
        eq(inventoryMovements.branchId, Number(cn.branchId)),
        eq(inventoryMovements.movementType, "OUT"),
        /**
         * ⭐ رافدا خصمِ المخزون كلاهما (تدقيق ١/٩/٢٦): `sale/create.ts` يَسِم حركاته
         * `INVOICE`، بينما `printSaleService.ts` يَسِمها **`PRINT_SALE`** (:606 و:624).
         * الشرط على `INVOICE` وحده كان يُرجع **صفرَ حركات** لفاتورة كاشير الطباعة، فيُعكَس
         * البيع في الدفتر والذمّة ولا تعود قطعةٌ واحدة إلى الرفّ: انفصالٌ تامّ بين الدفتر
         * والمخزون على القناة التي تعمل — «يبتلع المخزن ولا يعكس المخزنية» حرفياً.
         * `referenceId` هو `invoiceId` في كلتا الحالتين، والاختلاف في الوسم وحده.
         */
        inArray(inventoryMovements.referenceType, ["INVOICE", "PRINT_SALE"]),
        eq(inventoryMovements.referenceId, Number(cn.invoiceId)),
      ));
    const issuedByVariant = new Map<number, number>();
    for (const movement of originalOut) {
      const variantId = Number(movement.variantId);
      issuedByVariant.set(
        variantId,
        addQuantities(issuedByVariant.get(variantId) ?? 0, movement.quantity),
      );
    }
    for (const [variantId, operation] of Array.from(stockOps.entries())) {
      const issued = issuedByVariant.get(variantId) ?? 0;
      if (issued < operation.quantity) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إثبات كمية البضاعة الراجعة",
            why: `المستند يطلب إعادة ${operation.quantity} من الصنف #${variantId} بينما حركات الصرف الأصلية المثبتة ${issued} فقط`,
            doThis: "أوقف الإرجاع وافتح مهمة مراجعة للمستند وحركات الصرف؛ صحّح الدليل التاريخي قبل أي إضافة للمخزون",
          }),
        });
      }
    }
    // تطبيق مجمَّع بترتيب variantId تصاعدي، بالقيمة التاريخية لا بتكلفة الصنف الحالية.
    const sortedVids = Array.from(stockOps.keys()).sort((a, b) => a - b);
    for (const vid of sortedVids) {
      const operation = stockOps.get(vid)!;
      if (operation.quantity <= 0) continue;
      await applyValuedInboundMovement(tx, {
        variantId: vid, branchId: Number(cn.branchId), baseQuantity: operation.quantity,
        historicalValue: operation.historicalValue,
        movementType: "RETURN", referenceType: "DELIVERY_RETURN", referenceId: consignmentId,
        documentNumber: cn.consignmentNumber, createdBy: actor.userId,
      });
    }

    // عكس البيع: قيد RETURN بقيم سالبة.
    // تدقيق ٦/٨ (ث٣): الفاتورة قد تحمل عميلاً مسجَّلاً (مسار إسناد الفاتورة يُبقي customerId
    // بخلاف مسار أمر الشغل) ⇒ التعليق القديم «لا AR — customerId=NULL» صار خاطئاً: البضاعة
    // عادت للرفّ والعميل يبقى مديناً بها للأبد. القيد يُختَم بالعميل، والذمّة تُخصَم أدناه.
    const total = money(inv.total);
    const tax = round2(money(inv.taxAmount ?? "0"));
    const deliveryRevenue = round2(money(inv.deliveryFee ?? "0"));
    const sectorRevenue = round2(total.minus(tax).minus(deliveryRevenue));

    // Mirror sale/create.ts exactly: discounts are allocated over paid lines,
    // and each source sector reverses the revenue role it originally credited.
    const revenueItems = items
      .filter((item) => !item.isGift && money(item.total).gt(0))
      .sort((a, b) => Number(a.id) - Number(b.id));
    const revenueBasis = revenueItems.reduce((sum, item) => sum.plus(money(item.total)), money(0));
    const revenueByRole = new Map<AccountRole, Decimal>();
    const returnClasses = new Set<"DIGITAL" | "SERVICE" | "CONSIGNMENT" | "INVENTORY">();
    let allocatedRevenue = money(0);
    for (let index = 0; index < revenueItems.length; index++) {
      const item = revenueItems[index]!;
      const amount = index === revenueItems.length - 1
        ? round2(sectorRevenue.minus(allocatedRevenue))
        : round2(sectorRevenue.times(money(item.total)).div(revenueBasis));
      allocatedRevenue = allocatedRevenue.plus(amount);
      const returnClass = item.productType === "DIGITAL_CARD"
        ? "DIGITAL"
        : item.isService
          ? "SERVICE"
          : item.isConsignment
            ? "CONSIGNMENT"
            : "INVENTORY";
      returnClasses.add(returnClass);
      const role: AccountRole = inv.sourceType === "WORKORDER"
        ? "SALES_FLEX"
        : returnClass === "DIGITAL"
          ? "OTHER_REVENUE"
          : returnClass === "SERVICE"
            ? "SALES_PRINT"
            : "SALES_STATIONERY";
      revenueByRole.set(role, round2((revenueByRole.get(role) ?? money(0)).plus(amount)));
    }
    const returnKind: DeliveryReturnSaleKind = inv.sourceType === "WORKORDER"
      ? "WORK_ORDER_SERVICE"
      : returnClasses.size > 1
        ? "MIXED"
        : returnClasses.has("DIGITAL")
          ? "DIGITAL"
          : returnClasses.has("SERVICE")
            ? "SERVICE"
            : returnClasses.has("CONSIGNMENT")
              ? "CONSIGNMENT"
              : "INVENTORY";

    const byConsignor = new Map<number, { paid: Decimal; gift: Decimal }>();
    let ownedInventoryCost = money(0);
    let giftCost = money(0);
    let ownedGiftCost = money(0);
    for (const item of items) {
      // لا نعكس تكلفةً ولا استحقاق مودِع إلا لما عاد فعلياً إلى المخزون. الخدمة
      // وناتج أمر الشغل يبقيان خارج حركة IN حتى لو عُكست تجارتهما.
      if (!restockedItemIds.has(Number(item.id))) continue;
      const share = money(item.lineCost);
      if (item.isGift) {
        giftCost = giftCost.plus(share);
        if (!item.isConsignment) ownedGiftCost = ownedGiftCost.plus(share);
      } else if (!item.isConsignment) {
        ownedInventoryCost = ownedInventoryCost.plus(share);
      }
      if (item.isConsignment) {
        if (item.consignorId == null) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `صنف أمانة بلا مودع في الفاتورة ${inv.invoiceNumber}` });
        }
        const consignorId = Number(item.consignorId);
        const split = byConsignor.get(consignorId) ?? { paid: money(0), gift: money(0) };
        if (item.isGift) split.gift = split.gift.plus(share);
        else split.paid = split.paid.plus(share);
        byConsignor.set(consignorId, split);
      }
    }
    ownedInventoryCost = round2(ownedInventoryCost);
    giftCost = round2(giftCost);
    ownedGiftCost = round2(ownedGiftCost);

    const invCustomerId = inv.customerId != null ? Number(inv.customerId) : null;
    const revenueBeforeTax = round2(total.minus(tax));
    // أمر الشغل والخدمة لا يعيدان مخزوناً في هذا المسار؛ تكلفة العائد التشغيلي تقتصر
    // على السلعة أو مكوّنات البكج التي ثبت استلامها وأضيفت فعلياً إلى المخزون.
    const operationalReturnCost = inv.sourceType === "WORKORDER"
      ? money(0)
      : ownedInventoryCost.neg();
    const operationalReturnRevenue = revenueBeforeTax.neg();
    const rawRevenueRoleEntries = Array.from(revenueByRole.entries()).map(([role, amount]) => ({
      role: role as "SALES_FLEX" | "SALES_PRINT" | "SALES_STATIONERY" | "OTHER_REVENUE",
      amount,
    }));
    const revenueRoleEntries: Array<{
      role: "SALES_FLEX" | "SALES_PRINT" | "SALES_STATIONERY" | "OTHER_REVENUE";
      amount: Decimal;
    }> =
      inv.sourceType === "WORKORDER" && rawRevenueRoleEntries.length === 0 && sectorRevenue.gt(0)
        ? [{ role: "SALES_FLEX", amount: sectorRevenue }]
        : rawRevenueRoleEntries;
    const accountingReturnKind: DeliveryReturnSaleKind =
      returnKind === "SERVICE" && ownedInventoryCost.gt(0) ? "MIXED" : returnKind;
    const reversesOwnedInventory = accountingReturnKind === "INVENTORY" ||
      accountingReturnKind === "DIGITAL" || accountingReturnKind === "MIXED";
    const roleDebits: Partial<Record<AccountRole, Decimal>> = {};
    for (const { role, amount } of revenueRoleEntries) roleDebits[role] = amount;
    if (deliveryRevenue.gt(0)) roleDebits.DELIVERY_REVENUE = deliveryRevenue;
    if (tax.gt(0)) roleDebits.TAX_PAYABLE = tax;
    if (reversesOwnedInventory && ownedInventoryCost.gt(0)) {
      roleDebits.INVENTORY = ownedInventoryCost;
    }
    const returnPostingSourceComponents: PostingSourceComponents = {
      roleDebits,
      roleCredits: {
        AR: total,
        ...(reversesOwnedInventory && ownedInventoryCost.gt(0)
          ? { COGS: ownedInventoryCost }
          : {}),
      },
    };
    if (total.gt(0)) {
      await postEntry(tx, {
        entryType: "RETURN", branchId: Number(cn.branchId), invoiceId: Number(cn.invoiceId),
        customerId: invCustomerId,
        revenue: operationalReturnRevenue,
        cost: operationalReturnCost,
        profit: round2(operationalReturnRevenue.minus(operationalReturnCost)),
        amount: total.neg(),
        taxAmount: tax.neg(),
        postingSourceComponents: returnPostingSourceComponents,
        postingIntent: deliveryReturnSaleIntent({
          kind: accountingReturnKind,
          sectorRevenue,
          revenueByRole: revenueRoleEntries,
          deliveryRevenue,
          tax,
          total,
          ownedInventoryCost,
        }),
        notes: `إرجاع إرسالية ${cn.consignmentNumber}`,
      });
    }

    // Gift expense reverses only for goods that physically returned. The
    // consignor part is a memo here because its GIFTS_PROMO leg is reversed by
    // PURCHASE_CONSIGNMENT below; owned goods restore INVENTORY directly.
    if (giftCost.gt(0)) {
      const giftPosting = classifyGiftPosting(giftCost, ownedGiftCost, -1);
      await postEntry(tx, {
        entryType: "GIFT_OUT",
        dedupeKey: `GIFT:DELIVERY_RETURN:${Number(cn.invoiceId)}`,
        branchId: Number(cn.branchId),
        invoiceId: Number(cn.invoiceId),
        customerId: invCustomerId,
        revenue: money(0),
        cost: giftCost.neg(),
        profit: giftCost,
        amount: giftCost.neg(),
        postingSourceComponents: giftPosting.sourceComponents,
        notes: `عكس هدايا إرسالية ${cn.consignmentNumber}; consignmentRemainder=${toDbMoney(giftPosting.consignmentRemainder)}`,
        postingIntent: giftPosting.intent,
      });
    }

    // Returned consignment goods no longer create a debt to the consignor.
    // Reverse both paid and gift shares with the original invoice link so the
    // commission/net-sales filters also see the exact mirror entry.
    for (const consignorId of Array.from(byConsignor.keys()).sort((a, b) => a - b)) {
      const split = byConsignor.get(consignorId)!;
      const paidShare = round2(split.paid);
      const giftShare = round2(split.gift);
      const share = round2(paidShare.plus(giftShare));
      if (share.lte(0)) continue;
      await postEntry(tx, {
        entryType: "PURCHASE",
        dedupeKey: `CONSIG:DELIVERY_RETURN:${Number(cn.invoiceId)}:${consignorId}`,
        supplierId: consignorId,
        invoiceId: Number(cn.invoiceId),
        branchId: Number(cn.branchId),
        amount: share.neg(),
        revenue: money(0),
        cost: money(0),
        profit: money(0),
        notes: `عكس استحقاق أمانة — إرجاع إرسالية ${cn.consignmentNumber}`,
        postingIntent: createPostingIntent("PURCHASE_CONSIGNMENT", "PURCHASE", [
          ...signedPostingLines("COGS", "CONSIGNMENT_PAYABLE", paidShare.neg()),
          ...signedPostingLines("GIFTS_PROMO", "CONSIGNMENT_PAYABLE", giftShare.neg()),
        ], {
          roleDebits: { CONSIGNMENT_PAYABLE: share },
          roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
        }),
        postingSourceComponents: {
          roleDebits: { CONSIGNMENT_PAYABLE: share },
          roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
        },
      });
      await adjustSupplierBalance(tx, consignorId, share.neg());
    }
    await tx.update(invoices).set({ status: "RETURNED", returnedTotal: toDbMoney(total) }).where(eq(invoices.id, Number(cn.invoiceId)));

    // عدّادات الأسطر — كانت مُغفَلةً هنا وحدها (returnService يكتبها في كل مرتجع).
    // أثرُ الإغفال أنّ عائلتَي التقارير تتناقضان على نفس اليوم: مجاميعُ الرأس تُصفّر الإيراد
    // عبر `returnedTotal`، بينما بُعد «الصنف» في `reportsSalesService` يشتقّ من السطر
    // (`ii.total × (baseQuantity − returnedBaseQuantity) / baseQuantity`) فيُبقي الإرسالية
    // المُرجَعة **بيعاً كاملاً إلى الأبد**، وتكلفتُها تُحيَّد أو لا حسب `returnedRestocked`.
    // المرتجع هنا كامل بحكم التصميم (الحالة RETURNED و`returnedTotal` = الإجمالي)، لكن
    // «المُعاد للرفّ» يتبع خطة العائد المادي أعلاه: السلعة المخزنية أو البكج الذي عادت
    // مكوّناته فقط. الخدمة وناتج أمر الشغل لا يسجلان عودة مخزنية.
    for (const item of items) {
      const itemBaseQty = quantityNumber(item.baseQuantity);
      const restocked = restockedItemIds.has(Number(item.id))
        ? itemBaseQty
        : 0;
      await tx
        .update(invoiceItems)
        .set({
          returnedBaseQuantity: itemBaseQty,
          returnedRestockedBaseQuantity: restocked,
        })
        .where(eq(invoiceItems.id, Number(item.id)));
    }

    // تحرير التعرض التشغيلي. في المرحلة الثانية لا ترتفع العهدة النقدية عند
    // الإسناد. أما الصفوف المرحّلة فتحمل custodyRecognizedAt لأن رصيدها القديم
    // كان تعرّضاً مُسجلاً في currentBalance؛ نعكس منه ما بقي فعلاً، ثم نحرر
    // الباقي كتعرّض غير محصّل حتى تبقى معادلتا العهدة والتعرض متوازنتين.
    // ⚠️ **تحريرٌ واحدٌ لا اثنان** (0246): إن كان الرجوعُ **مُعلَناً** سلفاً فتعرّضُه حُرِّر
    // لحظةَ الإعلان. و`deliveryLedgerEntries.eventKey` **بلا فهرسٍ فريد** في المخطّط ⇒ إدراجٌ
    // ثانٍ يمرّ بلا خطأ ويُحرّر المبلغ **مرّتين**، فيظهر للجهة رصيدٌ دائنٌ وهميّ. الحارسُ
    // صريحٌ هنا لأنّ القاعدة لا تحرسه.
    const alreadyReleasedOnDeclaration = cn.returnDeclaredAt != null;
    const outstanding = round2(
      Decimal.max(
        0,
        money(cn.codAmount)
          .minus(money(cn.collectedAmount))
          .minus(money(cn.counterSettledAmount ?? "0")),
      ),
    );
    if (outstanding.gt(0) && !alreadyReleasedOnDeclaration) {
      const cachedCustody = money(party?.currentBalance ?? "0");
      const legacyCustody = cn.custodyRecognizedAt == null
        ? money(0)
        : round2(outstanding.lt(cachedCustody) ? outstanding : cachedCustody);
      const claimSuffix =
        Number(cn.codClaimVersion ?? 1) > 1
          ? `:V${Number(cn.codClaimVersion)}`
          : "";
      if (legacyCustody.gt(0)) {
        await adjustDeliveryBalance(tx, Number(cn.partyId), legacyCustody.neg());
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${consignmentId}:COD_REMITTED:LEGACY_RETURN${claimSuffix}`,
          partyId: Number(cn.partyId),
          consignmentId,
          branchId: Number(cn.branchId),
          entryType: "COD_REMITTED",
          amount: toDbMoney(legacyCustody),
          actorUserId: actor.userId,
          notes: `عكس عهدة مرحّلة بعد إرجاع ${cn.consignmentNumber}`,
        });
      }

      const exposureToRelease = round2(outstanding.minus(legacyCustody));
      if (exposureToRelease.gt(0)) {
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${consignmentId}:COD_RELEASED:RETURN${claimSuffix}`,
          partyId: Number(cn.partyId),
          consignmentId,
          branchId: Number(cn.branchId),
          entryType: "COD_RELEASED",
          amount: toDbMoney(exposureToRelease),
          actorUserId: actor.userId,
          notes: `تحرير تحصيل متوقع بعد إرجاع ${cn.consignmentNumber}`,
        });
      }
    }

    // الرد على رافد القبض المثبت: النقد فعلي الآن وغير النقد طلب تنفيذ خارجي معلق.
    const deposit = round2(money(inv.paidAmount));
    let materializedGoodsRefund=money(0);
    const pendingGoodsRefundReceiptIds:number[]=[];
    if(deposit.gt(0)){
      const caps=await loadRefundCaps(tx,Number(inv.id),{lock:true});
      if(deposit.gt(caps.pool))throw deliveryRefundError("مبلغ الفاتورة المقبوض لا يطابق وعاء الإيصالات الأصلي غير المردود");
      const cashCap=caps.netByMethod.get("CASH")??money(0);
      materializedGoodsRefund=round2(deposit.lt(cashCap)?deposit:cashCap);
      if(materializedGoodsRefund.gt(0)){
        const resolved=prelockedReturnShift;
        if(!resolved)throw deliveryRefundError("تغيّر القبض النقدي أثناء الإرجاع؛ أعد المحاولة لقفل مصدر الرد");
        const goodsBucket: "DRAWER" | "TREASURY" = resolved.cashBucket ?? "DRAWER";
        const goodsCreditRole = goodsBucket === "TREASURY" ? "TREASURY_CASH" : "CASH";
        await assertCashOutAvailable(tx,{branchId:Number(cn.branchId),cashBucket:goodsBucket,shiftId:goodsBucket==="DRAWER"?resolved.shiftId:null,amount:materializedGoodsRefund,operation:"رد عربون إرجاع الإرسالية"});
        const rOut=await tx.insert(receipts).values({branchId:Number(cn.branchId),shiftId:goodsBucket==="DRAWER"?resolved.shiftId:null,direction:"OUT",amount:toDbMoney(materializedGoodsRefund),paymentMethod:"CASH",cashBucket:goodsBucket,status:"COMPLETED",invoiceId:Number(cn.invoiceId),referenceNumber:`RET-${cn.consignmentNumber}`,description:`رد عربون إرجاع ${cn.consignmentNumber}`,createdBy:actor.userId});
        await postEntry(tx,{entryType:"PAYMENT_OUT",branchId:Number(cn.branchId),invoiceId:Number(cn.invoiceId),postingIntent:deliveryCustomerRefundIntent(materializedGoodsRefund,goodsBucket),postingSourceComponents:{roleDebits:{AR:materializedGoodsRefund},roleCredits:{[goodsCreditRole]:materializedGoodsRefund}},customerId:invCustomerId,receiptId:extractInsertId(rOut),amount:materializedGoodsRefund,notes:`رد عربون ${cn.consignmentNumber}`});
      }
      let noncashLeft=deposit.minus(materializedGoodsRefund);
      for(const method of ["CARD","TRANSFER","WALLET","CHECK"] as const){
        const cap=caps.netByMethod.get(method)??money(0),amount=round2(noncashLeft.lt(cap)?noncashLeft:cap);
        if(!amount.gt(0))continue;
        const original=await tx.select({id:receipts.id,referenceNumber:receipts.referenceNumber}).from(receipts).where(and(eq(receipts.invoiceId,Number(inv.id)),eq(receipts.direction,"IN"),eq(receipts.paymentMethod,method),eq(receipts.status,"COMPLETED")));
        pendingGoodsRefundReceiptIds.push(await createPendingDeliveryRefundTx(tx,{cn,kind:"GOODS",method,amount:toDbMoney(amount),sourceReceiptIds:original.filter(r=>!r.referenceNumber?.startsWith("DLV-FEE-")).map(r=>Number(r.id)),customerId:invCustomerId},actor));
        noncashLeft=noncashLeft.minus(amount);
      }
      if(noncashLeft.gt(0))throw deliveryRefundError("بقي مبلغ مقبوض لا يملك وسيلة قبض أصلية مثبتة؛ راجع تخصيصات الإيصالات");
      await tx.update(invoices).set({paidAmount:toDbMoney(deposit.minus(materializedGoodsRefund))}).where(eq(invoices.id,Number(inv.id)));
    }

    // تدقيق ٦/٨ (ث٣) — **خصم ذمّة العميل** (طلب المالك الحرفيّ: «لكي يتم خصم الذمم منه»):
    // ما لم يُستردّ نقداً من المدفوع يبقى ديناً على العميل عن بضاعةٍ عادت للرفّ. يُخصَم هنا
    // بنفس دلالة returnService (الجزء غير المستردّ نقداً يسقط من الذمّة).
    if (invCustomerId != null) {
      const arDrop = round2(total.minus(materializedGoodsRefund));
      if (arDrop.gt(0)) await adjustCustomerBalance(tx, invCustomerId, arDrop.neg());
    }

    // عكس/ردّ أي أجور إضافية مرتبطة بالفاتورة عند إرجاع الطرد حتى لا تبقى معلّقة على العميل أو الفاتورة.
    const lockedReturnExtra = await lockInvoiceExtraChargesForReversalTx(tx, Number(inv.id));
    if (lockedReturnExtra.summary.hasRemaining) {
      const extraReversedOnReturn = await reverseInvoiceExtraChargesInTx(tx, {
        invoiceId: Number(inv.id),
        invoiceNumber: inv.invoiceNumber,
        locked: lockedReturnExtra,
        refundMethod:
          prelockedReturnShift != null && money(lockedReturnExtra.summary.storePaidRemaining).gt(0)
            ? "CASH"
            : "NONE",
        cashSource:
          prelockedReturnShift != null
            ? {
                shiftId:
                  (prelockedReturnShift.cashBucket ?? "DRAWER") === "DRAWER"
                    ? prelockedReturnShift.shiftId
                    : null,
                cashBucket: prelockedReturnShift.cashBucket ?? "DRAWER",
              }
            : null,
        onlyOriginalMethodsForImmediatePayout: new Set(["CASH"]),
        deferredCustomerId: invCustomerId,
        deferNonCashRefund: ({ method, amount, sourceReceiptIds }) =>
          createPendingDeliveryRefundTx(
            tx,
            {
              cn,
              kind: "EXTRA_CHARGE",
              method,
              amount,
              sourceReceiptIds,
              customerId: invCustomerId,
            },
            actor,
          ),
        allowCourierCustodyRelease: true,
        reason: actor.returnReason ?? `إرجاع إرسالية ${cn.consignmentNumber}`,
        requestKeyPrefix: `DLV-RET-EXTRA:${consignmentId}`,
        actor: {
          userId: actor.userId,
          branchId: Number(actor.branchId ?? cn.branchId),
          role: actor.role,
        },
      });
      for (const rId of extraReversedOnReturn.receiptIds) {
        if (!pendingGoodsRefundReceiptIds.includes(rId)) {
          // Only pending non-cash refund receipts (created when prelockedReturnShift didn't pay them in CASH)
          // are surfaced alongside pendingGoodsRefundReceiptIds if their status is PENDING.
          const [rec] = await tx
            .select({ status: receipts.status })
            .from(receipts)
            .where(eq(receipts.id, rId))
            .limit(1);
          if (rec?.status === "PENDING") {
            pendingGoodsRefundReceiptIds.push(rId);
          }
        }
      }
    }

    // تدقيق ٦/٨ (ث٢) — **ردّ أمانة أجرة التوصيل** إن قُبضت في الاستقبال ولم تُصرف للمندوب:
    // التوصيل لم يقع، فالأمانة مالُ الزبون لا مالُ المكتبة ولا المندوب. بلا هذا الردّ تبقى
    // في الدرج بلا مالكٍ وتُرحَّل للخزينة كأنها إيراد.
    //
    // ⚠️ مراجعة PR #495 (ازدواج ردّ الأمانة): «مقبوضةٌ في الاستقبال» (COUNTER) تُصرَف للمندوب
    // **لحظة الإسناد** (dispatchInvoice/dispatch: settleFeeNow) بإيصال OUT مرجعُه **رقم
    // الإرسالية** لا `DLV-FEE-INV-{الفاتورة}` ⇒ الاستعلام القديم كان لا يرى الصرف فيرى الوارد
    // الأصليّ موجباً ويردّه **ثانيةً**: خروجُ نقدٍ مرّتين مقابل قبضةٍ واحدة، وΣ(DELIVERY_FEE_HELD)
    // ينقلب −الأجرة بدل صفر (ينسف ثابت «الأمانة مُبرَّأة ⇔ Σ=0»). الآن حارسان:
    //   (١) `feeSettledAt` — الأمانة غادرت الدرج إلى المندوب فلا التزامَ باقياً يُحرَّر.
    //   (٢) صافي الإيصالات يشمل صرف الأجرة برقم الإرسالية أيضاً (تصفيةٌ ذاتية للحالات القديمة).
    // ما دُفع للمندوب فعلاً ثم أراد المالك ردّه للزبون = **مصروفٌ على المكتبة** بسند صرفٍ
    // صريح، لا تحريرٌ ثانٍ لنفس الأمانة. (يُعلَن للواجهة بـ`feeAlreadyPaidToCourier`.)
    await reverseAutoOffsetShopDeliveryFeeTx(tx, {
      consignmentId,
      actor,
      operationKey: `delivery.return:${actor.clientRequestId ?? consignmentId}`,
      reason: actor.returnReason ?? null,
    });
    const { feeAlreadyPaidToCourier,pendingFeeRefundReceiptId } = await applyCourierReturnTripFeeOrRefundHeldTx(tx, cn, actor, prelockedReturnShift);

    assertConsignmentStatusTransition(cn.status, "RETURNED");
    const returnedAt = new Date();
    await tx.update(deliveryConsignments).set({
      status: "RETURNED",
      parcelStatus: "RETURNED",
      moneyStatus: "CANCELLED",
      returnedAt,
      settledAt: returnedAt,
    }).where(eq(deliveryConsignments.id, consignmentId));
    await recordReturnTripPhysicalReceiptIfNeededTx(
      tx,
      cn,
      Boolean(physicalReceipt),
      actor,
    );
    await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);
    if (cn.workOrderId != null) {
      await tx.update(workOrders).set({
        status: "CANCELLED",
        kanbanState: "NORMAL",
        blockedReason: null,
      }).where(eq(workOrders.id, Number(cn.workOrderId)));
    }
    if (cn.sourceType === "ONLINE_ORDER") {
      await tx.update(onlineOrders).set({ status: "CANCELLED" }).where(eq(onlineOrders.id, Number(cn.sourceId)));
    } else if (cn.sourceType === "INVOICE" && inv.sourceType === "ONLINE") {
      await tx
        .update(onlineOrders)
        .set({ status: "CANCELLED" })
        .where(eq(onlineOrders.invoiceId, Number(cn.invoiceId)));
    }
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${consignmentId}:RETURNED:${actor.clientRequestId ?? "legacy"}`,
      consignmentId,
      eventType: "RETURNED",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: "RETURNED",
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: "CANCELLED",
      actorUserId: actor.userId,
      payload: {
        invoiceId: Number(cn.invoiceId),
        ...(resolvedReturnReason
          ? { returnReason: resolvedReturnReason, reason: resolvedReturnReason }
          : {}),
      },
    });
    if (cn.invoiceId != null) {
      await releaseRedeemedCouponsForFullReturnTx(tx, {
        invoiceId: Number(cn.invoiceId),
        reason: resolvedReturnReason ?? `مرتجع إرسالية ${cn.consignmentNumber}`,
      });
      await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), actor.userId);
    }
    if (actor.clientRequestId)
      await recordIdempotencyKey(
        tx,
        "delivery.return",
        actor.clientRequestId,
        consignmentId,
        payloadHash,
      );
    void party;
    return {
      consignmentId,
      reversed: true as const,
      invoiceId: Number(cn.invoiceId),
      /** أمانة أجرةٍ صُرفت للمندوب قبل الإرجاع ⇒ لم تُردّ هنا (ردُّها للزبون قرارُ مالكٍ = مصروف). */
      feeAlreadyPaidToCourier,pendingFeeRefundReceiptId,pendingGoodsRefundReceiptIds,
      deliveryFee: String(cn.deliveryFee ?? "0"),
    };
  };
  return existingTx ? run(existingTx) : withTx(run);
}
