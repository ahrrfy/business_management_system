import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { mysqlCodeFrom } from "@shared/errorMap.ar";
import {
  deliveryConsignments,
  deliveryParties,
  invoices,
  onlineOrders,
  workOrders,
} from "../../../../drizzle/schema";
import {
  deliveryDocumentSnapshots,
  fulfillmentRequestItems,
  fulfillmentRequests,
  fulfillmentCharges,
} from "../../../../drizzle/fulfillmentSchema";
import type {
  WorkflowBatchPreview,
  WorkflowDispatchBatchInput,
  WorkflowDispatchBatchResult,
  WorkflowDispatchSource,
  WorkflowScanPreview,
} from "../../../../shared/deliveryWorkflow";
import type { Tx } from "../../../db";
import { trackingCoreKey } from "@shared/barcodeScanner";
import { canonicalIraqiMobile } from "../../../lib/phone";
import { normalizeExternalTrackingRef } from "../trackingRefPolicy";
import { retryOnDup } from "../../../lib/retryDup";
import { assertOperationAuthorityTx } from "../../authorization/operationAuthority";
import {
  assertFulfillmentBranch,
  findFulfillmentReplayTx,
  fulfillmentError,
  fulfillmentMutationContext,
  recordFulfillmentMutationTx,
} from "../../fulfillment/core";
import {
  authorizeWorkflowRequestCompositionTx,
  type WorkflowRequestCompositionAuthority,
  createFulfillmentRequestInTx,
  releaseFulfillmentRequestInTx,
  updateFulfillmentRequestInTx,
  chargeDispatchEligibilityTx,
} from "../../fulfillment/requests";
import { money, toDbMoney } from "../../money";
import { enqueuePostCommit, withTx, type Actor } from "../../tx";
import { publishRealtimeEvent } from "../../../realtime";
import { REALTIME_EVENT_TYPES } from "../../../../shared/realtimeEvents";
import { canUserWaiveDeliveryFee } from "../../../../shared/deliveryFeeCollection";
import type { DeliveryTxActor } from "../types";
import { dispatchInvoiceInTx } from "../dispatchInvoice";
import { dispatchInvoiceShipmentInTx, loadShipmentMembersTx } from "../shipments";
import { dispatchOnlineOrder } from "../../storeAdmin/dispatchOnlineOrder";
import { onlineOrderDispatchSnapshotTx } from "../../storeAdmin/onlineOrderTracking";
import { logAuditTx } from "../../auditService";
import { currentWorkflowActorTx, loadWorkflowPreviewTx } from "./preview";
import { workflowDispatchNativePaths } from "./nativeAuthority";
import { validateDeliveryDriverTx as validateDriverTx } from "../driverValidation";
import {
  hasOperationPolicy,
  operationDecision,
} from "../../../../shared/operationPermissions";
import { idempotencyHash } from "../../idempotency";
import {
  bootstrapHistoricalShipmentDocumentSnapshotsTx,
  createShipmentDispatchDocumentSnapshotsTx,
} from "../documentSnapshots";
import { attachUnattachedInvoiceChargesTx } from "../../fulfillment/chargeDelivery";

function validateSources(sources: WorkflowDispatchSource[]) {
  if (
    !sources.length ||
    sources.length > 30 ||
    sources.some(
      (s) => !Number.isSafeInteger(s.id) || s.id <= 0 || !s.expectedVersion,
    )
  )
    throw fulfillmentError(
      "اختر من مستند واحد إلى30 مستنداً صالحاً بنسخها الحالية",
    );
}
export function canonicalWorkflowSources(previews: WorkflowScanPreview[]) {
  const seen = new Set<string>();
  const duplicateCanonicalKeys: string[] = [];
  const sources = previews.filter((p) => {
    const key = p.group?.key ?? p.source.canonicalKey;
    if (seen.has(key)) {
      duplicateCanonicalKeys.push(key);
      return false;
    }
    seen.add(key);
    return true;
  });
  return { sources, duplicateCanonicalKeys };
}
function batchPreview(previews: WorkflowScanPreview[]): WorkflowBatchPreview {
  const { sources, duplicateCanonicalKeys } =
    canonicalWorkflowSources(previews);
  const blockedReasons: string[] = [];
  const first = sources[0];
  for (const p of sources) {
    if (first && p.source.branchId !== first.source.branchId)
      blockedReasons.push("لا يمكن تجميع فروع مختلفة");
    if (first && p.recipient.customerId !== first.recipient.customerId)
      blockedReasons.push("كل المستندات يجب أن تتبع العميل الحقيقي نفسه");
    if (
      sources.length > 1 &&
      first &&
      p.recipient.customerId == null &&
      (!p.recipient.phone || p.recipient.phone !== first.recipient.phone)
    )
      blockedReasons.push("هاتف المستندات العابرة يجب أن يتطابق بعد التطبيع");
    if (
      sources.length > 1 &&
      p.source.kind === "charge" &&
      p.recipient.customerId == null
    )
      blockedReasons.push(
        "خدمة العابر المدفوعة ترسل منفردة بهوية مستلم صريحة؛ لا يمكن دمج هويات غير مثبتة",
      );
    const dispatch = p.actions.find((a) => a.action === "dispatch");
    if (!dispatch?.allowed)
      blockedReasons.push(dispatch?.reason ?? "المصدر لا يقبل الإرسال");
  }
  if (
    sources.length > 1 &&
    sources.some(
      (p) =>
        p.source.kind === "onlineOrder" ||
        p.relations.onlineOrderId != null ||
        p.source.kind === "aftercareExecution" ||
        p.source.kind === "fulfillmentRequest" ||
        p.relations.fulfillmentRequestId != null,
    )
  )
    blockedReasons.push(
      "طلب المتجر أو دفعة المعالجة أو طلب التجهيز القائم يرسل من مجموعته الحالية منفرداً",
    );
  const sum = (
    key:
      | "currentTotal"
      | "paidAmount"
      | "remainingAmount"
      | "codAmount"
      | "heldDeliveryFee"
      | "serviceCharges",
  ) =>
    toDbMoney(sources.reduce((acc, row) => acc.plus(row.money[key]), money(0)));
  return {
    sources,
    duplicateCanonicalKeys,
    summary: {
      currentTotal: sum("currentTotal"),
      paidAmount: sum("paidAmount"),
      remainingAmount: sum("remainingAmount"),
      codAmount: sum("codAmount"),
      heldDeliveryFee: sum("heldDeliveryFee"),
      serviceCharges: sum("serviceCharges"),
      goodsCodAmount: sum("codAmount"),
      courierFeeAmount: "0.00",
    },
    blockedReasons: Array.from(new Set(blockedReasons)),
  };
}
export async function previewWorkflowBatch(
  input: {
    sources: WorkflowDispatchSource[];
    branchId?: number;
    deliveryFee?: string;
    collectCreditOnDelivery?: boolean;
    feeCollection?: "COURIER" | "COUNTER" | "SHOP";
  },
  actor: Actor,
): Promise<WorkflowBatchPreview> {
  validateSources(input.sources);
  return withTx(
    async (tx) => {
      const auth = await currentWorkflowActorTx(tx, actor, input.branchId);
      const previews = [];
      for (const source of input.sources)
        previews.push(
          await loadWorkflowPreviewTx(tx, source, auth.current, input.branchId, false, "dispatch", input.collectCreditOnDelivery),
        );
      const result = batchPreview(previews);
      if (input.deliveryFee != null) {
        const held = money(result.summary.heldDeliveryFee);
        const fee = money(input.deliveryFee);
        result.summary.courierFeeAmount =
          input.feeCollection === "COURIER" ? toDbMoney(fee) : "0.00";
        result.summary.codAmount = toDbMoney(
          money(result.summary.goodsCodAmount).plus(
            result.summary.courierFeeAmount,
          ),
        );
        const refund =
          input.feeCollection !== "COUNTER"
            ? held
            : held.gt(fee)
              ? held.minus(fee)
              : money(0);
        const reason =
          held.gt(0) && (input.feeCollection !== "COUNTER" || !held.eq(fee))
            ? "أمانة الأجرة مقبوضة على مصادرها الأصلية؛ أكمل رد الفرق الفعلي أو اضبط أجرة واحدة مساوية للأمانة الباقية قبل الإرسال"
            : null;
        result.feeRequirement = {
          heldAmount: toDbMoney(held),
          requestedFee: toDbMoney(fee),
          refundRequired: toDbMoney(refund),
          receiptIds: result.sources.flatMap((p) =>
            p.money.heldReceipts
              .filter((r) => r.direction === "IN" && r.status === "COMPLETED")
              .map((r) => r.id),
          ),
          reason,
        };
        if (reason) result.blockedReasons.push(reason);
      }
      return result;
    },
    { gate: "NONE" },
  );
}
async function resultTx(
  tx: Tx,
  consignmentId: number,
  idempotentReplay: boolean,
  input: WorkflowDispatchBatchInput,
  actorUserId: number,
): Promise<WorkflowDispatchBatchResult> {
  const [row] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, consignmentId))
    .limit(1);
  if (!row)
    throw fulfillmentError(
      "تعذر استعادة الإرسالية الملتزمة؛ راجع مسؤول النظام",
      "CONFLICT",
    );
  const shipmentRows = await loadShipmentMembersTx(tx, row.id, {
    currentRead: true,
  });
  const members = (shipmentRows.length ? shipmentRows : [row]).map((m) => ({
    id: m.id,
    consignmentNumber: m.consignmentNumber,
    invoiceId: m.invoiceId,
    sourceType: m.sourceType,
    sourceId: m.sourceId,
    codAmount: m.codAmount,
    deliveryFee: m.deliveryFee,
  }));
  const invoiceIds = Array.from(
    new Set(
      members.flatMap((member) =>
        member.invoiceId == null ? [] : [Number(member.invoiceId)],
      ),
    ),
  );
  const operationId = `workflow.dispatchBatch:${input.clientRequestId}`;
  const eventKey = `${operationId}:${row.id}`;
  const sourceVersion = idempotencyHash({
    consignmentId: row.id,
    claimVersion: row.codClaimVersion,
    parcelStatus: row.parcelStatus,
    moneyStatus: row.moneyStatus,
    status: row.status,
    dispatchedAt: row.dispatchedAt,
    members,
  });
  const snapshotCandidates = await tx
    .select({
      id: deliveryDocumentSnapshots.id,
      documentType: deliveryDocumentSnapshots.documentType,
      eventKey: deliveryDocumentSnapshots.eventKey,
      eventOccurredAt: deliveryDocumentSnapshots.eventOccurredAt,
    })
    .from(deliveryDocumentSnapshots)
    .where(
      and(
        eq(deliveryDocumentSnapshots.sourceType, "SHIPMENT"),
        eq(deliveryDocumentSnapshots.sourceId, Number(row.id)),
        inArray(deliveryDocumentSnapshots.documentType, [
          "DISPATCH_SLIP",
          "SHIPPING_LABEL",
          "DELIVERY_MANIFEST",
        ]),
      ),
    )
    .orderBy(desc(deliveryDocumentSnapshots.id));
  const dispatchSecond = Math.floor(row.dispatchedAt.getTime() / 1_000);
  const existingSnapshots = (
    ["DISPATCH_SLIP", "SHIPPING_LABEL", "DELIVERY_MANIFEST"] as const
  ).flatMap((documentType) => {
    const snapshot = snapshotCandidates.find(
      (candidate) =>
        candidate.documentType === documentType &&
        (candidate.eventKey === eventKey ||
          Math.floor(candidate.eventOccurredAt.getTime() / 1_000) ===
            dispatchSecond),
    );
    return snapshot ? [snapshot] : [];
  });
  let snapshotIds: number[] = existingSnapshots.map((snapshot) =>
    Number(snapshot.id),
  );
  if (existingSnapshots.length < 3) {
    if (idempotentReplay) {
      snapshotIds = await bootstrapHistoricalShipmentDocumentSnapshotsTx(tx, {
        consignmentId: Number(row.id),
        branchId: Number(row.branchId),
      });
    } else {
      const [partySnapshot] = await tx
        .select({ id: deliveryParties.id, name: deliveryParties.name })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, row.partyId))
        .limit(1);
      const invoiceSnapshots = invoiceIds.length
        ? await tx
            .select({
              id: invoices.id,
              invoiceNumber: invoices.invoiceNumber,
              total: invoices.total,
              paidAmount: invoices.paidAmount,
              returnedTotal: invoices.returnedTotal,
              status: invoices.status,
            })
            .from(invoices)
            .where(inArray(invoices.id, invoiceIds))
        : [];
      const currentTotal = invoiceSnapshots
        .reduce(
          (sum, invoice) =>
            sum.plus(money(invoice.total).minus(invoice.returnedTotal ?? "0")),
          money(0),
        )
        .toFixed(2);
      const paidAmount = invoiceSnapshots
        .reduce((sum, invoice) => sum.plus(money(invoice.paidAmount)), money(0))
        .toFixed(2);
      const shipmentCodAmount = members
        .reduce((sum, member) => sum.plus(money(member.codAmount)), money(0))
        .toFixed(2);
      const shipmentDeliveryFee = members
        .reduce((sum, member) => sum.plus(money(member.deliveryFee)), money(0))
        .toFixed(2);
      const shipmentMembers = members.map(
        ({ codAmount: _codAmount, deliveryFee: _deliveryFee, ...member }) =>
          member,
      );
      const payload = {
        schemaVersion: 1 as const,
        operationId,
        eventOccurredAt: row.dispatchedAt.toISOString(),
        evidence: {
          mode: "COMMITTED_DISPATCH_EVENT" as const,
          eventKey,
          unavailableFields: [],
        },
        shipment: {
          consignmentId: Number(row.id),
          consignmentNumber: row.consignmentNumber,
          fulfillmentRequestId: row.fulfillmentRequestId,
          branchId: Number(row.branchId),
          partyId: Number(row.partyId),
          assignedUserId: row.assignedUserId,
          sourceType: row.sourceType,
          sourceId: Number(row.sourceId),
          members: shipmentMembers,
        },
        party: {
          id: Number(row.partyId),
          name: partySnapshot?.name ?? "جهة توصيل",
        },
        recipient: {
          name: row.recipientName,
          phone: row.recipientPhone,
          address: row.deliveryAddress,
          governorate: row.governorate,
        },
        money: {
          codAmount: shipmentCodAmount,
          deliveryFee: shipmentDeliveryFee,
          feeCollection: row.feeCollection,
          customerCollectionAtDispatch: "0.00" as const,
          currentTotal,
          paidAmount,
        },
        invoiceIds,
        invoices: invoiceSnapshots,
        aftercareNotice:
          row.sourceType === "AFTERCARE_EXECUTION"
            ? "تحصيل العميل صفر — الأجرة على المكتبة"
            : null,
      };
      snapshotIds.push(
        ...(await createShipmentDispatchDocumentSnapshotsTx(tx, {
          consignmentId: Number(row.id),
          branchId: Number(row.branchId),
          eventKey,
          eventOccurredAt: row.dispatchedAt,
          createdBy: actorUserId,
          sourceVersion,
          payload,
          documentTypes: [
            "DISPATCH_SLIP",
            "SHIPPING_LABEL",
            "DELIVERY_MANIFEST",
          ].filter(
            (type) =>
              !existingSnapshots.some(
                (snapshot) => snapshot.documentType === type,
              ),
          ) as Array<"DISPATCH_SLIP" | "SHIPPING_LABEL" | "DELIVERY_MANIFEST">,
        })),
      );
    }
  }
  const [requestItemEffects] =
    row.fulfillmentRequestId == null
      ? []
      : await tx
          .select({ id: fulfillmentRequestItems.id })
          .from(fulfillmentRequestItems)
          .where(
            and(
              eq(
                fulfillmentRequestItems.requestId,
                Number(row.fulfillmentRequestId),
              ),
              inArray(
                fulfillmentRequestItems.materializedInvoiceId,
                invoiceIds.length ? invoiceIds : [-1],
              ),
            ),
          )
          .limit(1);
  return {
    operationId,
    consignmentId: row.id,
    consignmentNumber: row.consignmentNumber,
    fulfillmentRequestId: row.fulfillmentRequestId,
    invoiceIds,
    newVersion: sourceVersion,
    nextAction: "print",
    documentSnapshotIds: snapshotIds.sort((a, b) => a - b),
    actualEffects: {
      saleCreated:
        row.sourceType === "ONLINE_ORDER" || requestItemEffects != null,
      inventoryIssued: row.sourceType === "ONLINE_ORDER",
      customerCollectionCreated: false,
      deliveryFeePosted: false,
    },
    idempotentReplay,
  };
}
export { validateDeliveryDriverTx as validateDriverTx } from "../driverValidation";

/** One server command, one real fulfillment transaction, one sale/materialization per source. */
export async function dispatchWorkflowBatch(
  input: WorkflowDispatchBatchInput,
  actor: Actor,
): Promise<WorkflowDispatchBatchResult> {
  validateSources(input.sources);
  // Online orders retain their coupon/reservation/inventory transaction and recovery contract.
  // They cannot be mixed into a fulfillment request which explicitly forbids ONLINE sources.
  if (input.sources.length === 1 && input.sources[0]!.kind === "onlineOrder")
    return dispatchOnlineSingleton(input, actor);
  return retryOnDup(() =>
    withTx(async (tx) => {
      const auth = await currentWorkflowActorTx(tx, actor, input.branchId);
      await assertOperationAuthorityTx(
        tx,
        auth.actor,
        "delivery.workflow.dispatchBatch",
        (current) =>
          current.isOwner === true ||
          current.resolvedPermissions?.store === "FULL",
      );
      const previews = [];
      for (const source of [...input.sources].sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.id - b.id,
      ))
        previews.push(
          await loadWorkflowPreviewTx(
            tx,
            source,
            auth.current,
            input.branchId,
            true,
            "dispatch",
            input.collectCreditOnDelivery === true,
          ),
        );
      const branchId = previews[0]!.source.branchId;
      assertFulfillmentBranch(auth.actor, branchId);
      const nativePaths: string[] = [];
      for (const preview of previews) {
        const paths = workflowDispatchNativePaths(
          preview.source.kind,
          preview.relations.invoiceId != null,
        );
        const path =
          paths.find((path) =>
            hasOperationPolicy(auth.current)
              ? operationDecision(auth.current, path).allowed
              : auth.current.isOwner === true ||
                auth.current.role === "admin" ||
                auth.current.resolvedPermissions?.store === "FULL",
          ) ?? paths[0]!;
        await assertOperationAuthorityTx(
          tx,
          auth.actor,
          path,
          (current) =>
            current.isOwner === true ||
            current.resolvedPermissions?.store === "FULL",
        );
        nativePaths.push(path);
      }
      const context = fulfillmentMutationContext(
        "workflow.dispatchBatch",
        input,
        input,
        auth.actor,
        branchId,
      );
      const replay = await findFulfillmentReplayTx(tx, context);
      if (replay) return resultTx(tx, replay, true, input, auth.actor.userId);
      for (const p of previews) {
        const expected = input.sources.find(
          (s) => s.kind === p.source.kind && s.id === p.source.id,
        )!;
        if (expected.expectedVersion !== p.source.version)
          throw fulfillmentError(
            "تغير المستند أو المال أو الإسناد منذ المعاينة؛ حدّثه قبل التأكيد",
            "CONFLICT",
          );
      }
      const preview = batchPreview(previews);
      if (preview.duplicateCanonicalKeys.length)
        throw fulfillmentError(
          "مسحت المصدر الاقتصادي نفسه مرتين؛ احتفظ باختيار واحد لأمر الشغل وفاتورته",
          "CONFLICT",
        );
      if (preview.blockedReasons.length)
        throw fulfillmentError(preview.blockedReasons.join("؛ "));
      await validateDriverTx(tx, input, branchId);
      const first = preview.sources[0]!;
      if (first.source.kind === "aftercareExecution") {
        const { aftercareExecutions } =
          await import("../../../../drizzle/fulfillmentSchema");
        const { dispatchAftercareExecutionTx } =
          await import("../../fulfillment/aftercare");
        const [execution] = await tx
          .select()
          .from(aftercareExecutions)
          .where(eq(aftercareExecutions.id, first.source.id))
          .for("update")
          .limit(1);
        if (
          !execution ||
          input.feeCollection !== "SHOP" ||
          !money(input.deliveryFee).eq(execution.deliveryFee) ||
          input.recipientName.trim() !== first.recipient.name?.trim() ||
          canonicalIraqiMobile(input.recipientPhone) !==
            first.recipient.phone ||
          input.deliveryAddress.trim() !== first.recipient.address?.trim()
        )
          throw fulfillmentError(
            "دفعة المعالجة بلا COD وأجرتها المعتمدة تتحملها المكتبة؛ حدّث المعاينة",
          );
        const dispatched = await dispatchAftercareExecutionTx(
          tx,
          {
            id: execution.id,
            expectedVersion: execution.version,
            clientRequestId: input.clientRequestId,
            partyId: input.partyId,
            externalTrackingRef: input.externalTrackingRef,
            assignedUserId: input.assignedUserId,
          },
          auth.actor,
        );
        if (!dispatched.consignmentId)
          throw fulfillmentError(
            "لم ينتج إسناد فعلي لدفعة المعالجة",
            "CONFLICT",
          );
        await recordFulfillmentMutationTx(
          tx,
          context,
          dispatched.consignmentId,
        );
        return resultTx(
          tx,
          dispatched.consignmentId,
          false,
          input,
          auth.actor.userId,
        );
      }
      const explicitChargeIdsForPath = preview.sources
        .filter((source) => source.source.kind === "charge")
        .map((source) => source.source.id);
      const canUseDirectInvoicePath =
        first.relations.fulfillmentRequestId == null &&
        explicitChargeIdsForPath.length === 0 &&
        preview.sources.every((p) => p.relations.invoiceId != null);
      const directInvIds = canUseDirectInvoicePath
        ? preview.sources.map((p) => p.relations.invoiceId!)
        : [];
      const directWoIds = canUseDirectInvoicePath
        ? preview.sources.flatMap((p) =>
            p.relations.workOrderId != null ? [p.relations.workOrderId] : [],
          )
        : [];
      const directInvPlanRows = directInvIds.length
        ? await tx
            .select({
              id: invoices.id,
              hasDelivery: invoices.hasDelivery,
              deliveryGovernorate: invoices.deliveryGovernorate,
            })
            .from(invoices)
            .where(inArray(invoices.id, directInvIds))
        : [];
      const directWoPlanRows = directWoIds.length
        ? await tx
            .select({ id: workOrders.id, status: workOrders.status })
            .from(workOrders)
            .where(inArray(workOrders.id, directWoIds))
        : [];
      const useDirectInvoiceDispatch =
        canUseDirectInvoicePath &&
        (directInvPlanRows.some((r) => r.hasDelivery === true) ||
          directWoPlanRows.some((r) => r.status === "DELIVERED"));

      const phone = canonicalIraqiMobile(input.recipientPhone);
      if (
        first.recipient.customerId == null &&
        !(
          preview.sources.length === 1 &&
          first.source.kind === "charge" &&
          phone
        ) &&
        !(useDirectInvoiceDispatch && first.recipient.phone == null && phone) &&
        phone !== first.recipient.phone
      )
        throw fulfillmentError("هاتف المستلم العابر يختلف عن المصدر الحقيقي");
      const hasFreeShippingSource =
        money(preview.summary.heldDeliveryFee).isZero() &&
        preview.sources.some((s) => s.money.feeCollection === "SHOP");
      const effectiveBatchFeeCollection = hasFreeShippingSource
        ? ("SHOP" as const)
        : input.feeCollection;
      let effectiveBatchFee = input.deliveryFee;
      if (hasFreeShippingSource && money(effectiveBatchFee ?? "0").lte(0)) {
        const previewFee = preview.sources
          .map((s) => money(s.money.deliveryFee ?? "0"))
          .find((f) => f.gt(0));
        if (previewFee) {
          effectiveBatchFee = toDbMoney(previewFee);
        } else {
          const [partyRow] = await tx
            .select({ defaultFee: deliveryParties.defaultFee })
            .from(deliveryParties)
            .where(eq(deliveryParties.id, input.partyId))
            .limit(1);
          const partyDef = money(partyRow?.defaultFee ?? "0");
          if (partyDef.gt(0)) effectiveBatchFee = toDbMoney(partyDef);
        }
      }
      const fields = {
        branchId,
        customerId: first.recipient.customerId,
        recipientName: input.recipientName,
        recipientPhone: input.recipientPhone,
        deliveryAddress: input.deliveryAddress,
        partyId: input.partyId,
        deliveryFee: effectiveBatchFee,
        feeCollection: effectiveBatchFeeCollection,
        notes: input.notes,
      };
      const findEligibleUnlinkedInvoiceChargesTx = async (
        invIds: number[],
        expectedCustomerId: number | null,
      ) => {
        if (!invIds.length || expectedCustomerId == null) return [];
        const invRows = await tx
          .select({ id: invoices.id, paymentMode: invoices.paymentMode })
          .from(invoices)
          .where(inArray(invoices.id, invIds));
        const collectibleInvIds = invRows
          .filter(
            (inv) =>
              inv.paymentMode !== "CREDIT" ||
              input.collectCreditOnDelivery === true,
          )
          .map((inv) => inv.id);
        if (!collectibleInvIds.length) return [];
        const candidates = await tx
          .select()
          .from(fulfillmentCharges)
          .where(
            and(
              inArray(fulfillmentCharges.invoiceId, collectibleInvIds),
              isNull(fulfillmentCharges.requestId),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .for("update");
        const eligible: typeof candidates = [];
        for (const ch of candidates) {
          if (ch.branchId !== branchId || ch.customerId !== expectedCustomerId)
            continue;
          const res = await chargeDispatchEligibilityTx(tx, ch);
          if (res.eligible) eligible.push(ch);
        }
        return eligible;
      };
      if (useDirectInvoiceDispatch) {
        const deliveryActor: DeliveryTxActor = {
          ...auth.actor,
          canWaiveShipping:
            (actor as Actor & { canWaiveShipping?: boolean }).canWaiveShipping ??
            canUserWaiveDeliveryFee(auth.current),
        };
        if (preview.sources.length === 1) {
          const invId = directInvIds[0]!;
          const invPlan = directInvPlanRows.find((r) => r.id === invId);
          const dispatched = await dispatchInvoiceInTx(
            tx,
            {
              invoiceId: invId,
              partyId: input.partyId,
              collectCreditOnDelivery: input.collectCreditOnDelivery,
              deliveryFee: effectiveBatchFee,
              feeCollection: effectiveBatchFeeCollection,
              recipientName: input.recipientName,
              recipientPhone: input.recipientPhone,
              deliveryAddress: input.deliveryAddress,
              governorate: invPlan?.deliveryGovernorate ?? null,
              clientRequestId: `${input.clientRequestId}:invoiceDispatch`,
              assignedUserId: input.assignedUserId ?? null,
              externalTrackingRef: input.externalTrackingRef ?? null,
              notes: input.notes ?? null,
            },
            deliveryActor,
            { deferDocumentSnapshots: true },
          );
          enqueuePostCommit(tx, () => {
            publishRealtimeEvent(
              REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
              {
                deliveryId: dispatched.consignmentId,
                invoiceId: dispatched.invoiceId,
                orderId: directWoPlanRows[0]?.id,
                trackingNumber: dispatched.consignmentNumber,
                driverId: input.assignedUserId ?? input.partyId,
                branchId: dispatched.branchId,
              },
              { branchId: dispatched.branchId },
            );
          });
          await recordFulfillmentMutationTx(
            tx,
            context,
            dispatched.consignmentId,
          );
          return resultTx(
            tx,
            dispatched.consignmentId,
            false,
            input,
            auth.actor.userId,
          );
        }
        const shipment = await dispatchInvoiceShipmentInTx(
          tx,
          {
            invoiceId: directInvIds[0]!,
            invoiceIds: directInvIds,
            partyId: input.partyId,
            collectCreditOnDelivery: input.collectCreditOnDelivery,
            deliveryFee: effectiveBatchFee,
            feeCollection: effectiveBatchFeeCollection,
            recipientName: input.recipientName,
            recipientPhone: input.recipientPhone,
            deliveryAddress: input.deliveryAddress,
            governorate:
              directInvPlanRows.find((r) => r.deliveryGovernorate)?.deliveryGovernorate ??
              null,
            clientRequestId: `${input.clientRequestId}:invoiceShipment`,
            assignedUserId: input.assignedUserId ?? null,
            externalTrackingRef: input.externalTrackingRef ?? null,
            notes: input.notes ?? null,
          },
          deliveryActor,
          { deferDocumentSnapshots: true },
        );
        await recordFulfillmentMutationTx(tx, context, shipment.consignmentId);
        return resultTx(
          tx,
          shipment.consignmentId,
          false,
          input,
          auth.actor.userId,
        );
      }

      let request;
      let requestAuthority: WorkflowRequestCompositionAuthority;
      const requestId = first.relations.fulfillmentRequestId;
      if (requestId != null) {
        const [existing] = await tx
          .select()
          .from(fulfillmentRequests)
          .where(eq(fulfillmentRequests.id, requestId))
          .for("update")
          .limit(1);
        if (!existing)
          throw fulfillmentError("طلب التجهيز المرتبط غير موجود", "CONFLICT");
        if (
          !money(input.deliveryFee).eq(existing.deliveryFee) ||
          input.feeCollection !== existing.feeCollection ||
          input.recipientName.trim() !== existing.recipientName.trim() ||
          canonicalIraqiMobile(input.recipientPhone) !==
            canonicalIraqiMobile(existing.recipientPhone) ||
          input.deliveryAddress.trim() !== existing.deliveryAddress.trim()
        )
          throw fulfillmentError(
            "أجرة طلب التجهيز ومستلمه محفوظان؛ عدّل الطلب من مساره المحكوم قبل إرساله",
          );
        const items = await tx
          .select()
          .from(fulfillmentRequestItems)
          .where(
            and(
              eq(fulfillmentRequestItems.requestId, requestId),
              eq(fulfillmentRequestItems.isActive, true),
            ),
          )
          .for("update");
        const canReleaseRequest = hasOperationPolicy(auth.current)
          ? operationDecision(
              auth.current,
              "delivery.fulfillment.requests.release",
            ).allowed
          : auth.current.isOwner === true ||
            auth.current.role === "admin" ||
            auth.current.resolvedPermissions?.store === "FULL";
        if (canReleaseRequest)
          nativePaths.push("delivery.fulfillment.requests.release");
        else
          for (const item of items) {
            const member = await loadWorkflowPreviewTx(
              tx,
              item.invoiceId != null
                ? { kind: "invoice", id: item.invoiceId }
                : { kind: "workOrder", id: item.workOrderId! },
              auth.current,
              branchId,
              true,
            );
            const paths = workflowDispatchNativePaths(
              member.source.kind,
              member.relations.invoiceId != null,
            );
            const path =
              paths.find((path) =>
                hasOperationPolicy(auth.current)
                  ? operationDecision(auth.current, path).allowed
                  : auth.current.isOwner === true ||
                    auth.current.role === "admin" ||
                    auth.current.resolvedPermissions?.store === "FULL",
              ) ?? paths[0]!;
            await assertOperationAuthorityTx(
              tx,
              auth.actor,
              path,
              (current) =>
                current.isOwner === true ||
                current.resolvedPermissions?.store === "FULL",
            );
            nativePaths.push(path);
          }
        const compositionSources = items.map((r) =>
          r.invoiceId != null
            ? { invoiceId: r.invoiceId }
            : { workOrderId: r.workOrderId! },
        );
        const currentCharges = await tx
          .select({ id: fulfillmentCharges.id })
          .from(fulfillmentCharges)
          .where(
            and(
              eq(fulfillmentCharges.requestId, requestId),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .for("update");
        const unlinkedInvoiceCharges =
          await findEligibleUnlinkedInvoiceChargesTx(
            items.flatMap((r) => (r.invoiceId != null ? [r.invoiceId] : [])),
            existing.customerId ?? null,
          );
        const allChargeIds = Array.from(
          new Set([
            ...currentCharges.map((row) => row.id),
            ...unlinkedInvoiceCharges.map((row) => row.id),
          ]),
        );
        requestAuthority = await authorizeWorkflowRequestCompositionTx(
          tx,
          auth.actor,
          {
            fields: { ...fields, sources: compositionSources },
            nativePaths,
            requestId,
            chargeIds: allChargeIds,
          },
        );
        request = await updateFulfillmentRequestInTx(
          tx,
          {
            ...fields,
            id: requestId,
            expectedVersion: existing.version,
            clientRequestId: `${input.clientRequestId}:header`,
            sources: items.map((r) =>
              r.invoiceId != null
                ? { invoiceId: r.invoiceId }
                : { workOrderId: r.workOrderId! },
            ),
          },
          auth.actor,
          requestAuthority,
        );
        for (const ch of unlinkedInvoiceCharges) {
          await tx
            .update(fulfillmentCharges)
            .set({ requestId: request.id, version: ch.version + 1 })
            .where(eq(fulfillmentCharges.id, ch.id));
          await logAuditTx(tx, auth.actor, {
            action: "fulfillment.charge.linkDelivery",
            entityType: "fulfillmentCharge",
            entityId: ch.id,
            oldValue: { requestId: null, version: ch.version },
            newValue: { requestId: request.id, version: ch.version + 1 },
          });
        }
      } else {
        const sources = preview.sources
          .filter((p) => p.source.kind !== "charge")
          .map((p) =>
            p.relations.invoiceId != null
              ? { invoiceId: p.relations.invoiceId }
              : p.relations.workOrderId != null
                ? { workOrderId: p.relations.workOrderId }
                : null,
          );
        if (sources.some((s) => !s))
          throw fulfillmentError(
            "المصدر يحتاج طلب تجهيز قائماً أو مسار إسناده الأصلي",
          );
        const explicitChargeIds = preview.sources
          .filter((source) => source.source.kind === "charge")
          .map((source) => source.source.id);
        const unlinkedInvoiceCharges =
          await findEligibleUnlinkedInvoiceChargesTx(
            sources.flatMap((s) =>
              s && "invoiceId" in s && s.invoiceId != null ? [s.invoiceId] : [],
            ),
            first.recipient.customerId ?? null,
          );
        const allChargeIds = Array.from(
          new Set([
            ...explicitChargeIds,
            ...unlinkedInvoiceCharges.map((c) => c.id),
          ]),
        );
        requestAuthority = await authorizeWorkflowRequestCompositionTx(
          tx,
          auth.actor,
          {
            fields: {
              ...fields,
              sources: sources.filter((source) => source != null),
            },
            nativePaths,
            chargeIds: allChargeIds,
          },
        );
        request = await createFulfillmentRequestInTx(
          tx,
          {
            ...fields,
            sources: sources.filter((s) => s != null),
            clientRequestId: `${input.clientRequestId}:create`,
          },
          auth.actor,
          requestAuthority,
        );
        const linkChargeIds = Array.from(
          new Set([
            ...explicitChargeIds,
            ...unlinkedInvoiceCharges.map((c) => c.id),
          ]),
        );
        for (const chargeId of linkChargeIds) {
          const [charge] = await tx
            .select()
            .from(fulfillmentCharges)
            .where(eq(fulfillmentCharges.id, chargeId))
            .for("update")
            .limit(1);
          if (
            !charge ||
            charge.requestId != null ||
            charge.branchId !== branchId ||
            charge.customerId !== first.recipient.customerId
          )
            throw fulfillmentError(
              "مستند الأجر تغير أو مرتبط بطلب آخر؛ حدّث المعاينة قبل ربط التحصيل",
              "CONFLICT",
            );
          const eligibility = await chargeDispatchEligibilityTx(tx, charge);
          if (!eligibility.eligible)
            throw fulfillmentError(
              eligibility.reason ?? "مصدر الأجر غير صالح للإرسال",
            );
          await tx
            .update(fulfillmentCharges)
            .set({ requestId: request.id, version: charge.version + 1 })
            .where(eq(fulfillmentCharges.id, charge.id));
          await logAuditTx(tx, auth.actor, {
            action: "fulfillment.charge.linkDelivery",
            entityType: "fulfillmentCharge",
            entityId: charge.id,
            oldValue: { requestId: null, version: charge.version },
            newValue: { requestId: request.id, version: charge.version + 1 },
          });
        }
      }
      const released = await releaseFulfillmentRequestInTx(
        tx,
        {
          id: request.id,
          expectedVersion: request.version,
          clientRequestId: `${input.clientRequestId}:release`,
          collectCreditOnDelivery: input.collectCreditOnDelivery,
          assignedUserId: input.assignedUserId,
          externalTrackingRef: input.externalTrackingRef,
        },
        auth.actor,
        requestAuthority,
      );
      for (const member of await loadShipmentMembersTx(tx, released.consignmentId)) {
        await attachUnattachedInvoiceChargesTx(tx, Number(member.id), auth.actor);
      }
      await recordFulfillmentMutationTx(tx, context, released.consignmentId);
      return resultTx(
        tx,
        released.consignmentId,
        false,
        input,
        auth.actor.userId,
      );
    }),
  );
}

async function dispatchOnlineSingleton(
  input: WorkflowDispatchBatchInput,
  actor: Actor,
): Promise<WorkflowDispatchBatchResult> {
  const source = input.sources[0]!;
  const before = await withTx(
    async (tx) => {
      const auth = await currentWorkflowActorTx(tx, actor, input.branchId);
      await assertOperationAuthorityTx(
        tx,
        auth.actor,
        "delivery.workflow.dispatchBatch",
        (current) =>
          current.isOwner === true ||
          current.resolvedPermissions?.store === "FULL",
      );
      const preview = await loadWorkflowPreviewTx(
        tx,
        source,
        auth.current,
        input.branchId,
        false,
        "dispatch",
        input.collectCreditOnDelivery === true,
      );
      const onlinePaths = workflowDispatchNativePaths("onlineOrder");
      const chosenOnlinePath =
        onlinePaths.find(
          (candidate) => operationDecision(auth.current, candidate).allowed,
        ) ?? onlinePaths[0]!;
      await assertOperationAuthorityTx(
        tx,
        auth.actor,
        chosenOnlinePath,
        (current) =>
          current.isOwner === true ||
          current.resolvedPermissions?.store === "FULL",
      );
      const context = fulfillmentMutationContext(
        "workflow.dispatchBatch",
        input,
        input,
        auth.actor,
        preview.source.branchId,
      );
      const replay = await findFulfillmentReplayTx(tx, context);
      if (replay)
        return {
          replay: await resultTx(tx, replay, true, input, auth.actor.userId),
          actor: auth.actor,
          context,
        };
      const intent = fulfillmentMutationContext(
        "workflow.onlineIntent",
        input,
        input,
        auth.actor,
        preview.source.branchId,
      );
      const pending = await findFulfillmentReplayTx(tx, intent);
      // Domain replay is recoverable even if the process stopped after online dispatch committed.
      // Existing order.invoiceId and consignment source prevent any second sale/material issue.
      const [order] = await tx
        .select()
        .from(onlineOrders)
        .where(eq(onlineOrders.id, source.id))
        .limit(1);
      const legacyRecovery = pending != null && order != null && ["SHIPPED", "DELIVERED"].includes(order.status);
      if (legacyRecovery) {
        const [parcel] = await tx.select().from(deliveryConsignments)
          .where(and(eq(deliveryConsignments.invoiceId, order.invoiceId!),
            eq(deliveryConsignments.sourceType, "ONLINE_ORDER"), eq(deliveryConsignments.sourceId, source.id)))
          .for("update", { noWait: true }).limit(1);
        const [currentOrder] = await tx.select().from(onlineOrders).where(eq(onlineOrders.id, source.id)).for("update", { noWait: true }).limit(1);
        const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim() === (b ?? "").trim();
        const sameTracking = (a: string | null | undefined, b: string | null | undefined) => {
          const na = normalizeExternalTrackingRef(a);
          const nb = normalizeExternalTrackingRef(b);
          if (na === nb) return true;
          if (!na || !nb) return false;
          const ca = trackingCoreKey(na);
          const cb = trackingCoreKey(nb);
          return Boolean(ca && cb && ca === cb);
        };
        if (!parcel || !currentOrder || !["SHIPPED", "DELIVERED"].includes(currentOrder.status) || currentOrder.invoiceId !== parcel.invoiceId
          || !["DISPATCHED", "PARTIAL", "DELIVERED"].includes(parcel.status)
          || ["CANCELLED", "RETURNED"].includes(parcel.parcelStatus)
          || parcel.partyId !== input.partyId || parcel.assignedUserId !== (input.assignedUserId ?? null)
          || !money(parcel.deliveryFee).eq(input.deliveryFee) || parcel.feeCollection !== input.feeCollection
          || !sameTracking(parcel.externalTrackingRef, input.externalTrackingRef)
          || !sameText(parcel.deliveryAddress, input.deliveryAddress ?? order.shippingAddress)
          || (input.recipientName != null && !sameText(parcel.recipientName, input.recipientName))
          || (input.recipientPhone != null && canonicalIraqiMobile(parcel.recipientPhone) !== canonicalIraqiMobile(input.recipientPhone))
          || !sameText(parcel.notes, input.notes))
          throw fulfillmentError("تعذر مطابقة إرسال الطلب السابق مع المحاولة المحفوظة؛ افتح الإرسالية الحالية", "CONFLICT");
        // An older deployment persisted intent separately. Recover the proven parcel only;
        // never reopen the sale writer without its approved snapshot.
        await recordFulfillmentMutationTx(tx, context, parcel.id);
        return { replay: await resultTx(tx, parcel.id, true, input, auth.actor.userId), actor: auth.actor, context };
      }
      if (
        source.expectedVersion !== preview.source.version
      )
        throw fulfillmentError("تغير طلب المتجر منذ المعاينة", "CONFLICT");
      if (
        !preview.actions.some((a) => a.action === "dispatch" && a.allowed)
      )
        throw fulfillmentError(
          "طلب المتجر ليس جاهزاً لإسناد جديد؛ افتح إرساليته الحالية",
        );
      if (
        (!money(input.deliveryFee).eq(preview.money.deliveryFee) ||
          input.feeCollection !== preview.money.feeCollection)
      )
        throw fulfillmentError(
          "أجرة طلب المتجر وطريقة تحملها محفوظتان على الطلب؛ حدّث المعاينة",
        );
      await validateDriverTx(tx, input, preview.source.branchId);
      if (!pending) await recordFulfillmentMutationTx(tx, intent, source.id);
      return { actor: auth.actor, context, expectedOrderSnapshot: order ? await onlineOrderDispatchSnapshotTx(tx, order) : undefined };
    },
    { gate: "NONE" },
  ).catch((error: unknown) => {
    if (mysqlCodeFrom(error) === "ER_LOCK_NOWAIT")
      throw fulfillmentError("إرسالية الطلب قيد إجراء آخر الآن؛ أعد المحاولة بالمفتاح نفسه بعد اكتماله", "CONFLICT");
    throw error;
  });
  if (before.replay) return before.replay;
  const dispatched = await dispatchOnlineOrder(
    {
      onlineOrderId: source.id,
      partyId: input.partyId,
      assignedUserId: input.assignedUserId,
      externalTrackingRef: input.externalTrackingRef,
      deliveryAddress: input.deliveryAddress,
      notes: input.notes,
      recipientName: input.recipientName,
      recipientPhone: input.recipientPhone,
      deliveryFee: input.deliveryFee,
      expectedOrderSnapshot: before.expectedOrderSnapshot,
      workflowMutation: before.context,
    },
    before.actor,
  );
  return retryOnDup(() =>
    withTx(async (tx) => {
      const auth = await currentWorkflowActorTx(tx, actor, input.branchId);
      const [cn] = await tx
        .select()
        .from(deliveryConsignments)
        .where(
          dispatched.consignmentId != null
            ? eq(deliveryConsignments.id, dispatched.consignmentId)
            : and(
                eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
                eq(deliveryConsignments.sourceId, source.id),
              ),
        )
        .limit(1);
      if (!cn)
        throw fulfillmentError(
          "الطلب التزم؛ أعد المحاولة بالمفتاح نفسه لاستعادة إرساليته",
          "CONFLICT",
        );
      assertFulfillmentBranch(auth.actor, cn.branchId);
      if (cn.partyId !== input.partyId)
        throw fulfillmentError(
          "طلب المتجر مسند لجهة أخرى؛ افتح الإرسالية الحالية",
          "CONFLICT",
        );
      const replay = await findFulfillmentReplayTx(tx, before.context);
      if (!replay) await recordFulfillmentMutationTx(tx, before.context, cn.id);
      return resultTx(
        tx,
        replay ?? cn.id,
        dispatched.alreadyDispatched === true,
        input,
        auth.actor.userId,
      );
    }),
  );
}
