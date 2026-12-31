import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, lt, or } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  deliveryConsignments,
  deliveryEvents,
  deliveryShipmentMembers,
  inventoryMovements,
  invoiceItemBundleComponents,
  invoiceItemServiceMaterials,
  invoiceItems,
  invoices,
  productVariants,
  products,
  workOrders,
} from "../../../drizzle/schema";
import {
  aftercareExecutionLines,
  deliveryCustodyEvents,
  deliveryCustodyItems,
  fulfillmentRequestItems,
  type DeliveryCustodyItem,
  DELIVERY_CUSTODY_STATES,
} from "../../../drizzle/fulfillmentSchema";
import { componentRightsAdjustments } from "../../../drizzle/fulfillmentRightsSchema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import { fulfillmentError } from "../fulfillment/core";
import { money, round2, toDbMoney } from "../money";
import { withTx, type Actor } from "../tx";

export type DeliveryCustodyState = (typeof DELIVERY_CUSTODY_STATES)[number];

interface InitializeCustodyInput {
  consignmentId: number;
  actorUserId: number | null;
  operationId: string;
  leaderConsignmentId?: number;
}

interface CustodyDraft {
  sourceLineKey: string;
  itemKind:
    | "STOCKED_ITEM"
    | "BUNDLE_COMPONENT"
    | "WORK_ORDER_OUTPUT"
    | "AFTERCARE_OUTPUT";
  invoiceItemId?: number | null;
  bundleComponentId?: number | null;
  variantId?: number | null;
  originalMovementId?: number | null;
  baseQuantity: number;
  originalIssueUnitCost?: string | null;
  originalIssueValue?: string | null;
  initialOpenBaseQuantity: number;
  restockedClosedBaseQuantity: number;
  damagedClosedBaseQuantity: number;
  reviewStatus: "VERIFIED" | "REVIEW_REQUIRED";
  reviewReason?: string | null;
}

function assertPositiveBaseQuantity(value: number, sourceLineKey: string) {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw fulfillmentError(
      `كمية عهدة غير صالحة في السطر ${sourceLineKey}؛ راجع المستند الأصلي`,
      "CONFLICT",
    );
}

function invoiceReturnBuckets(
  baseQuantity: number,
  returnedBaseQuantity: number,
  returnedRestockedBaseQuantity: number,
  multiplier: number,
  sourceLineKey: string,
) {
  if (
    ![baseQuantity, returnedBaseQuantity, returnedRestockedBaseQuantity].every(
      Number.isSafeInteger,
    ) ||
    !Number.isSafeInteger(multiplier) ||
    baseQuantity <= 0 ||
    multiplier <= 0 ||
    returnedBaseQuantity < 0 ||
    returnedBaseQuantity > baseQuantity ||
    returnedRestockedBaseQuantity < 0 ||
    returnedRestockedBaseQuantity > returnedBaseQuantity
  )
    throw fulfillmentError(
      `عدادات المرتجع غير متسقة في السطر ${sourceLineKey}؛ أوقف الإسناد وراجع أصل البيع والمرتجع`,
      "CONFLICT",
    );
  const totalBaseQuantity = baseQuantity * multiplier;
  const initialOpenBaseQuantity =
    (baseQuantity - returnedBaseQuantity) * multiplier;
  const restockedClosedBaseQuantity =
    returnedRestockedBaseQuantity * multiplier;
  const damagedClosedBaseQuantity =
    (returnedBaseQuantity - returnedRestockedBaseQuantity) * multiplier;
  if (
    ![
      totalBaseQuantity,
      initialOpenBaseQuantity,
      restockedClosedBaseQuantity,
      damagedClosedBaseQuantity,
    ].every(Number.isSafeInteger)
  )
    throw fulfillmentError(
      `كمية عهدة تتجاوز النطاق الآمن في السطر ${sourceLineKey}`,
      "CONFLICT",
    );
  return {
    totalBaseQuantity,
    initialOpenBaseQuantity,
    restockedClosedBaseQuantity,
    damagedClosedBaseQuantity,
  };
}

function initialState(
  row: typeof deliveryConsignments.$inferSelect,
): DeliveryCustodyState {
  if (row.parcelStatus === "DELIVERED" || row.courierDeliveredAt != null)
    return "CUSTOMER_DELIVERED";
  if (
    ["ASSIGNED", "ACCEPTED", "FAILED"].includes(row.parcelStatus) &&
    row.pickedUpAt == null &&
    row.outForDeliveryAt == null
  )
    return "PREPARED_HELD";
  return "CARRIER_CUSTODY";
}

type PhysicalMovementEvidence = {
  movementId: number | null;
  reviewReason: string | null;
};

async function physicalMovementEvidenceByVariantTx(
  tx: Tx,
  invoiceId: number,
  branchId: number,
  physicalExpectedByVariant: Map<number, number>,
  serviceExpectedByVariant: Map<number, number>,
) {
  const result = new Map<number, PhysicalMovementEvidence>();
  const variantIds = Array.from(physicalExpectedByVariant.keys());
  if (!variantIds.length) return result;
  const rows = await tx
    .select({
      id: inventoryMovements.id,
      variantId: inventoryMovements.variantId,
      branchId: inventoryMovements.branchId,
      quantity: inventoryMovements.quantity,
      referenceType: inventoryMovements.referenceType,
    })
    .from(inventoryMovements)
    .where(
      and(
        inArray(inventoryMovements.referenceType, ["INVOICE", "PRINT_SALE"]),
        eq(inventoryMovements.referenceId, invoiceId),
        eq(inventoryMovements.movementType, "OUT"),
        inArray(inventoryMovements.variantId, Array.from(new Set(variantIds))),
      ),
    )
    .orderBy(asc(inventoryMovements.id));
  const rowsByVariant = new Map<number, typeof rows>();
  for (const row of rows) {
    const variantId = Number(row.variantId);
    rowsByVariant.set(variantId, [
      ...(rowsByVariant.get(variantId) ?? []),
      row,
    ]);
  }
  for (const [variantId, physicalExpected] of Array.from(
    physicalExpectedByVariant.entries(),
  )) {
    const candidates = rowsByVariant.get(variantId) ?? [];
    const serviceExpected = serviceExpectedByVariant.get(variantId) ?? 0;
    const expectedMovementCount = serviceExpected > 0 ? 2 : 1;
    const physicalMovement = candidates[0];
    const serviceMovement = candidates[1];
    const verified =
      candidates.length === expectedMovementCount &&
      new Set(candidates.map((row) => row.referenceType)).size === 1 &&
      candidates.every((row) => Number(row.branchId) === branchId) &&
      Number(physicalMovement?.quantity ?? 0) === physicalExpected &&
      (serviceExpected === 0 ||
        Number(serviceMovement?.quantity ?? 0) === serviceExpected);
    result.set(variantId, {
      movementId: verified ? Number(physicalMovement!.id) : null,
      reviewReason: verified
        ? null
        : "لا تطابق بنية حركات الصرف المجمعة لقطة البنود ومكوّنات البكج ومواد الخدمة؛ يلزم تدقيق قبل أي إرجاع مخزني",
    });
  }
  return result;
}

async function invoiceDraftsTx(
  tx: Tx,
  invoiceId: number,
  keyPrefix = "",
): Promise<CustodyDraft[]> {
  const items = await tx
    .select({
      id: invoiceItems.id,
      variantId: invoiceItems.variantId,
      baseQuantity: invoiceItems.baseQuantity,
      returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
      returnedRestockedBaseQuantity: invoiceItems.returnedRestockedBaseQuantity,
      unitCost: invoiceItems.unitCost,
      lineCost: invoiceItems.lineCost,
      branchId: invoices.branchId,
      isService: products.isService,
      isBundle: products.isBundle,
      productType: products.productType,
    })
    .from(invoiceItems)
    .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
    .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .where(eq(invoiceItems.invoiceId, invoiceId));
  const itemIds = items.map((item) => Number(item.id));
  const components = itemIds.length
    ? await tx
        .select()
        .from(invoiceItemBundleComponents)
        .where(inArray(invoiceItemBundleComponents.invoiceItemId, itemIds))
    : [];
  const serviceMaterials = itemIds.length
    ? await tx
        .select()
        .from(invoiceItemServiceMaterials)
        .where(inArray(invoiceItemServiceMaterials.invoiceItemId, itemIds))
    : [];
  const physicalExpectedByVariant = new Map<number, number>();
  for (const item of items) {
    if (item.variantId == null || item.isService || item.productType === "DIGITAL_CARD") continue;
    if (item.isBundle) {
      for (const component of components.filter(
        (row) => Number(row.invoiceItemId) === Number(item.id),
      )) {
        const variantId = Number(component.componentVariantId);
        physicalExpectedByVariant.set(
          variantId,
          (physicalExpectedByVariant.get(variantId) ?? 0) +
            Number(component.componentBaseQuantity) * Number(item.baseQuantity),
        );
      }
    } else {
      const variantId = Number(item.variantId);
      physicalExpectedByVariant.set(
        variantId,
        (physicalExpectedByVariant.get(variantId) ?? 0) +
          Number(item.baseQuantity),
      );
    }
  }
  const serviceExpectedByVariant = new Map<number, number>();
  for (const material of serviceMaterials) {
    const variantId = Number(material.materialVariantId);
    serviceExpectedByVariant.set(
      variantId,
      (serviceExpectedByVariant.get(variantId) ?? 0) +
        Number(material.baseQuantity),
    );
  }
  const movementEvidence = await physicalMovementEvidenceByVariantTx(
    tx,
    invoiceId,
    Number(items[0]?.branchId ?? 0),
    physicalExpectedByVariant,
    serviceExpectedByVariant,
  );
  const drafts: CustodyDraft[] = [];
  for (const item of items) {
    if (item.variantId == null || item.isService || item.productType === "DIGITAL_CARD") continue;
    if (item.isBundle) {
      for (const component of components.filter(
        (row) => Number(row.invoiceItemId) === Number(item.id),
      )) {
        const sourceLineKey = `${keyPrefix}BC:${component.id}`;
        const buckets = invoiceReturnBuckets(
          Number(item.baseQuantity),
          Number(item.returnedBaseQuantity),
          Number(item.returnedRestockedBaseQuantity),
          Number(component.componentBaseQuantity),
          sourceLineKey,
        );
        const baseQuantity = buckets.totalBaseQuantity;
        const evidence = movementEvidence.get(
          Number(component.componentVariantId),
        );
        const valued =
          component.issueUnitCost != null && component.issueLineCost != null;
        const verified = valued && evidence?.movementId != null;
        drafts.push({
          sourceLineKey,
          itemKind: "BUNDLE_COMPONENT",
          invoiceItemId: Number(item.id),
          bundleComponentId: Number(component.id),
          variantId: Number(component.componentVariantId),
          originalMovementId: evidence?.movementId ?? null,
          baseQuantity,
          originalIssueUnitCost: component.issueUnitCost,
          originalIssueValue: component.issueLineCost,
          initialOpenBaseQuantity: buckets.initialOpenBaseQuantity,
          restockedClosedBaseQuantity: buckets.restockedClosedBaseQuantity,
          damagedClosedBaseQuantity: buckets.damagedClosedBaseQuantity,
          reviewStatus: verified ? "VERIFIED" : "REVIEW_REQUIRED",
          reviewReason: verified
            ? null
            : !valued
              ? "لقطة تكلفة مكوّن البكج التاريخية مفقودة؛ يمنع التخمين بسعر اليوم"
              : (evidence?.reviewReason ??
                "تعذر إثبات حركة الصرف المجمعة لمكوّن البكج؛ يلزم تدقيق"),
        });
      }
      continue;
    }
    const sourceLineKey = `${keyPrefix}II:${item.id}`;
    const buckets = invoiceReturnBuckets(
      Number(item.baseQuantity),
      Number(item.returnedBaseQuantity),
      Number(item.returnedRestockedBaseQuantity),
      1,
      sourceLineKey,
    );
    const baseQuantity = buckets.totalBaseQuantity;
    const evidence = movementEvidence.get(Number(item.variantId));
    const verified = evidence?.movementId != null;
    drafts.push({
      sourceLineKey,
      itemKind: "STOCKED_ITEM",
      invoiceItemId: Number(item.id),
      variantId: Number(item.variantId),
      originalMovementId: evidence?.movementId ?? null,
      baseQuantity,
      originalIssueUnitCost: item.unitCost,
      originalIssueValue: item.lineCost,
      initialOpenBaseQuantity: buckets.initialOpenBaseQuantity,
      restockedClosedBaseQuantity: buckets.restockedClosedBaseQuantity,
      damagedClosedBaseQuantity: buckets.damagedClosedBaseQuantity,
      reviewStatus: verified ? "VERIFIED" : "REVIEW_REQUIRED",
      reviewReason: verified
        ? null
        : (evidence?.reviewReason ??
          "تعذر إثبات حركة الصرف المجمعة للبند؛ يمنع أي إرجاع مخزني آلي"),
    });
  }
  return drafts;
}

async function workOrderDraftTx(
  tx: Tx,
  workOrderId: number,
  keyPrefix = "",
): Promise<CustodyDraft> {
  const [row] = await tx
    .select({
      id: workOrders.id,
      quantity: workOrders.quantity,
      invoiceId: workOrders.invoiceId,
      costTotal: invoices.costTotal,
    })
    .from(workOrders)
    .leftJoin(invoices, eq(invoices.id, workOrders.invoiceId))
    .where(eq(workOrders.id, workOrderId))
    .limit(1);
  if (!row)
    throw fulfillmentError(
      "أمر الشغل المرتبط بإرسالية العهدة غير موجود",
      "CONFLICT",
    );
  const baseQuantity = Number(row.quantity);
  assertPositiveBaseQuantity(baseQuantity, `${keyPrefix}WO:${row.id}:OUTPUT`);
  const lineCost = money(row.costTotal ?? "0");
  return {
    sourceLineKey: `${keyPrefix}WO:${row.id}:OUTPUT`,
    itemKind: "WORK_ORDER_OUTPUT",
    baseQuantity,
    originalIssueUnitCost: toDbMoney(lineCost.div(baseQuantity)),
    originalIssueValue: toDbMoney(lineCost),
    initialOpenBaseQuantity: baseQuantity,
    restockedClosedBaseQuantity: 0,
    damagedClosedBaseQuantity: 0,
    reviewStatus: "VERIFIED",
  };
}

async function sourceDraftsTx(
  tx: Tx,
  consignment: typeof deliveryConsignments.$inferSelect,
): Promise<CustodyDraft[]> {
  if (consignment.workOrderId != null)
    return [await workOrderDraftTx(tx, Number(consignment.workOrderId))];
  if (
    consignment.sourceType === "AFTERCARE_EXECUTION" &&
    consignment.aftercareExecutionId != null
  ) {
    const lines = await tx
      .select()
      .from(aftercareExecutionLines)
      .where(
        and(
          eq(
            aftercareExecutionLines.executionId,
            Number(consignment.aftercareExecutionId),
          ),
          eq(aftercareExecutionLines.kind, "OUTPUT"),
        ),
      );
    return lines.map((line) => {
      const baseQuantity = Number(line.baseQuantity);
      assertPositiveBaseQuantity(baseQuantity, `AE:${line.id}`);
      const requiresMovement =
        line.variantId != null && money(line.lineCost).gt(0);
      const verified = !requiresMovement || line.movementId != null;
      return {
        sourceLineKey: `AE:${line.id}`,
        itemKind: "AFTERCARE_OUTPUT" as const,
        variantId: line.variantId == null ? null : Number(line.variantId),
        originalMovementId:
          line.movementId == null ? null : Number(line.movementId),
        baseQuantity,
        originalIssueUnitCost: line.unitCost,
        originalIssueValue: line.lineCost,
        initialOpenBaseQuantity: baseQuantity,
        restockedClosedBaseQuantity: 0,
        damagedClosedBaseQuantity: 0,
        reviewStatus: verified ? "VERIFIED" : "REVIEW_REQUIRED",
        reviewReason: verified
          ? null
          : "دفعة معالجة مادية بلا حركة صرف أصلية؛ يلزم تدقيق قبل الإرجاع",
      };
    });
  }
  if (
    consignment.sourceType === "FULFILLMENT_REQUEST" &&
    consignment.fulfillmentRequestId != null
  ) {
    const members = await tx
      .select()
      .from(fulfillmentRequestItems)
      .where(
        and(
          eq(
            fulfillmentRequestItems.requestId,
            Number(consignment.fulfillmentRequestId),
          ),
          or(
            eq(fulfillmentRequestItems.isActive, true),
            eq(fulfillmentRequestItems.consignmentId, Number(consignment.id)),
          ),
        ),
      );
    const drafts: CustodyDraft[] = [];
    for (const member of members) {
      const prefix = `FRI:${member.id}:`;
      const invoiceId = member.invoiceId ?? member.materializedInvoiceId;
      if (member.workOrderId != null)
        drafts.push(
          await workOrderDraftTx(tx, Number(member.workOrderId), prefix),
        );
      else if (invoiceId != null)
        drafts.push(...(await invoiceDraftsTx(tx, Number(invoiceId), prefix)));
    }
    return drafts;
  }
  if (consignment.invoiceId != null)
    return invoiceDraftsTx(tx, Number(consignment.invoiceId));
  return [];
}

/**
 * Materializes physical custody only.  It deliberately writes no stock movement,
 * receipt, customer balance or accounting entry.
 */
export async function initializeConsignmentCustodyTx(
  tx: Tx,
  input: InitializeCustodyInput,
) {
  const [consignment] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, input.consignmentId))
    .for("update")
    .limit(1);
  if (!consignment)
    throw fulfillmentError("الإرسالية غير موجودة لإنشاء عهدتها", "NOT_FOUND");
  const [membership] = await tx
    .select({
      leaderConsignmentId: deliveryShipmentMembers.leaderConsignmentId,
    })
    .from(deliveryShipmentMembers)
    .where(eq(deliveryShipmentMembers.consignmentId, consignment.id))
    .limit(1);
  const leaderConsignmentId =
    input.leaderConsignmentId ??
    (membership?.leaderConsignmentId == null
      ? Number(consignment.id)
      : Number(membership.leaderConsignmentId));
  const existing = await tx
    .select()
    .from(deliveryCustodyItems)
    .where(eq(deliveryCustodyItems.consignmentId, consignment.id))
    .for("update");
  if (existing.length) {
    if (
      existing.some(
        (row) => Number(row.leaderConsignmentId) !== leaderConsignmentId,
      )
    )
      await tx
        .update(deliveryCustodyItems)
        .set({ leaderConsignmentId, updatedBy: input.actorUserId })
        .where(eq(deliveryCustodyItems.consignmentId, consignment.id));
    return existing;
  }
  const drafts = await sourceDraftsTx(tx, consignment);
  if (!drafts.length) return [];
  const state = initialState(consignment);
  await tx.insert(deliveryCustodyItems).values(
    drafts.map((draft) => ({
      consignmentId: Number(consignment.id),
      leaderConsignmentId,
      branchId: Number(consignment.branchId),
      sourceType: consignment.sourceType,
      sourceId: Number(consignment.sourceId),
      sourceLineKey: draft.sourceLineKey,
      itemKind: draft.itemKind,
      invoiceItemId: draft.invoiceItemId ?? null,
      bundleComponentId: draft.bundleComponentId ?? null,
      variantId: draft.variantId ?? null,
      originalMovementId: draft.originalMovementId ?? null,
      baseQuantity: draft.baseQuantity,
      originalIssueUnitCost: draft.originalIssueUnitCost ?? null,
      originalIssueValue: draft.originalIssueValue ?? null,
      preparedHeldBaseQuantity:
        state === "PREPARED_HELD" ? draft.initialOpenBaseQuantity : 0,
      carrierCustodyBaseQuantity:
        state === "CARRIER_CUSTODY" ? draft.initialOpenBaseQuantity : 0,
      customerDeliveredBaseQuantity:
        state === "CUSTOMER_DELIVERED" ? draft.initialOpenBaseQuantity : 0,
      restockedClosedBaseQuantity: draft.restockedClosedBaseQuantity,
      damagedClosedBaseQuantity: draft.damagedClosedBaseQuantity,
      reviewStatus: draft.reviewStatus,
      reviewReason: draft.reviewReason ?? null,
      createdBy: input.actorUserId,
      updatedBy: input.actorUserId,
    })),
  );
  const rows = await tx
    .select()
    .from(deliveryCustodyItems)
    .where(eq(deliveryCustodyItems.consignmentId, consignment.id))
    .for("update");
  for (const row of rows) {
    const rowQuantities = quantities(row);
    const initializedBuckets: Array<[DeliveryCustodyState, number, string]> = [
      [state, rowQuantities[state], "INIT"],
      [
        "RESTOCKED_CLOSED",
        rowQuantities.RESTOCKED_CLOSED,
        "INIT:RESTOCKED_CLOSED",
      ],
      ["DAMAGED_CLOSED", rowQuantities.DAMAGED_CLOSED, "INIT:DAMAGED_CLOSED"],
    ];
    for (const [toState, baseQuantity, eventSuffix] of initializedBuckets) {
      if (baseQuantity <= 0) continue;
      await tx.insert(deliveryCustodyEvents).values({
        eventKey: `CUSTODY:${row.id}:${eventSuffix}`,
        custodyItemId: Number(row.id),
        consignmentId: Number(consignment.id),
        operationId: input.operationId,
        eventType: "CUSTODY_INITIALIZED",
        fromState: null,
        toState,
        baseQuantity,
        evidence: {
          sourceLineKey: row.sourceLineKey,
          reviewStatus: row.reviewStatus,
          initialBucket: toState,
        },
        actorUserId: input.actorUserId,
      });
    }
  }
  return rows;
}

function quantities(row: DeliveryCustodyItem) {
  return {
    PREPARED_HELD: Number(row.preparedHeldBaseQuantity),
    CARRIER_CUSTODY: Number(row.carrierCustodyBaseQuantity),
    CUSTOMER_DELIVERED: Number(row.customerDeliveredBaseQuantity),
    RETURNED_PENDING_INSPECTION: Number(
      row.returnedPendingInspectionBaseQuantity,
    ),
    CUSTOMER_OWNED_HELD: Number(row.customerOwnedHeldBaseQuantity),
    REWORK_WIP: Number(row.reworkWipBaseQuantity),
    RESTOCKED_CLOSED: Number(row.restockedClosedBaseQuantity),
    DAMAGED_CLOSED: Number(row.damagedClosedBaseQuantity),
  } satisfies Record<DeliveryCustodyState, number>;
}

export interface TransitionDeliveryCustodyInput {
  custodyItemId: number;
  expectedVersion: number;
  fromState: DeliveryCustodyState;
  toState: DeliveryCustodyState;
  baseQuantity: number;
  operationId: string;
  eventKey: string;
  eventType: string;
  evidence: Record<string, unknown>;
  actorUserId: number | null;
}

/** Quantity-only custody transition.  Stock restoration remains a separate valued command. */
export async function transitionDeliveryCustodyTx(
  tx: Tx,
  input: TransitionDeliveryCustodyInput,
) {
  if (input.fromState === input.toState)
    throw fulfillmentError(
      "حالة العهدة المصدر والهدف متطابقتان",
      "BAD_REQUEST",
    );
  assertPositiveBaseQuantity(input.baseQuantity, String(input.custodyItemId));
  const [row] = await tx
    .select()
    .from(deliveryCustodyItems)
    .where(eq(deliveryCustodyItems.id, input.custodyItemId))
    .for("update")
    .limit(1);
  if (!row) throw fulfillmentError("سطر العهدة غير موجود", "NOT_FOUND");
  const [prior] = await tx
    .select()
    .from(deliveryCustodyEvents)
    .where(eq(deliveryCustodyEvents.eventKey, input.eventKey))
    .limit(1);
  if (prior) {
    if (
      Number(prior.custodyItemId) !== input.custodyItemId ||
      prior.operationId !== input.operationId ||
      prior.fromState !== input.fromState ||
      prior.toState !== input.toState ||
      Number(prior.baseQuantity) !== input.baseQuantity
    )
      throw fulfillmentError(
        "مفتاح تكرار انتقال العهدة استُعمل بحمولة مختلفة",
        "CONFLICT",
      );
    return { item: row, eventId: Number(prior.id), replay: true };
  }
  if (Number(row.version) !== input.expectedVersion)
    throw fulfillmentError(
      "تغيرت عهدة الطرد منذ المعاينة؛ حدّث البطاقة وأعد المحاولة",
      "CONFLICT",
    );
  if (
    input.toState === "RESTOCKED_CLOSED" &&
    row.reviewStatus === "REVIEW_REQUIRED"
  )
    throw fulfillmentError(
      row.reviewReason ??
        "لا توجد لقطة تكلفة تاريخية موثوقة؛ راجع مسؤول المخزون قبل الإرجاع",
      "CONFLICT",
    );
  const next = quantities(row);
  if (next[input.fromState] < input.baseQuantity)
    throw fulfillmentError(
      "الكمية المطلوبة أكبر من الكمية الموجودة في حالة العهدة الحالية",
      "CONFLICT",
    );
  next[input.fromState] -= input.baseQuantity;
  next[input.toState] += input.baseQuantity;
  const conserved = Object.values(next).reduce((sum, value) => sum + value, 0);
  if (conserved !== Number(row.baseQuantity))
    throw fulfillmentError(
      "تعذر حفظ انتقال العهدة لأن مجموع مصائر الكمية غير متوازن",
      "CONFLICT",
    );
  await tx
    .update(deliveryCustodyItems)
    .set({
      preparedHeldBaseQuantity: next.PREPARED_HELD,
      carrierCustodyBaseQuantity: next.CARRIER_CUSTODY,
      customerDeliveredBaseQuantity: next.CUSTOMER_DELIVERED,
      returnedPendingInspectionBaseQuantity: next.RETURNED_PENDING_INSPECTION,
      customerOwnedHeldBaseQuantity: next.CUSTOMER_OWNED_HELD,
      reworkWipBaseQuantity: next.REWORK_WIP,
      restockedClosedBaseQuantity: next.RESTOCKED_CLOSED,
      damagedClosedBaseQuantity: next.DAMAGED_CLOSED,
      version: Number(row.version) + 1,
      updatedBy: input.actorUserId,
      closedAt:
        next.RESTOCKED_CLOSED + next.DAMAGED_CLOSED === Number(row.baseQuantity)
          ? new Date()
          : null,
    })
    .where(
      and(
        eq(deliveryCustodyItems.id, row.id),
        eq(deliveryCustodyItems.version, input.expectedVersion),
      ),
    );
  const eventId = extractInsertId(
    await tx.insert(deliveryCustodyEvents).values({
      eventKey: input.eventKey,
      custodyItemId: Number(row.id),
      consignmentId: Number(row.consignmentId),
      operationId: input.operationId,
      eventType: input.eventType,
      fromState: input.fromState,
      toState: input.toState,
      baseQuantity: input.baseQuantity,
      evidence: input.evidence,
      actorUserId: input.actorUserId,
    }),
  );
  const [updated] = await tx
    .select()
    .from(deliveryCustodyItems)
    .where(eq(deliveryCustodyItems.id, row.id))
    .limit(1);
  return { item: updated!, eventId, replay: false };
}

type DeliveryCustodyLifecycleEvent = {
  eventId: number;
  eventKey: string;
  consignmentId: number;
  eventType: string;
  actorUserId?: number | null;
  payload?: Record<string, unknown>;
};

type CustodyLifecycleRule = {
  fromStates: DeliveryCustodyState[];
  toState: DeliveryCustodyState;
};

const COMMERCIAL_RETURN_EVENT_TYPES = new Set([
  "RETURNED",
  "PARCEL_RETURNED",
  "RETURN_SETTLEMENT",
]);

const COMMERCIAL_RETURN_SOURCE_STATES: DeliveryCustodyState[] = [
  "RETURNED_PENDING_INSPECTION",
  "CUSTOMER_OWNED_HELD",
  "CUSTOMER_DELIVERED",
  "CARRIER_CUSTODY",
  "PREPARED_HELD",
];

async function deliveryCustodyEventAppliedTx(
  tx: Tx,
  custodyItemId: number,
  input: DeliveryCustodyLifecycleEvent,
) {
  return Boolean(
    (
      await tx
        .select({ id: deliveryCustodyEvents.id })
        .from(deliveryCustodyEvents)
        .where(
          and(
            eq(deliveryCustodyEvents.custodyItemId, custodyItemId),
            eq(
              deliveryCustodyEvents.operationId,
              `delivery.event:${input.eventId}`,
            ),
            eq(deliveryCustodyEvents.eventType, `DELIVERY_${input.eventType}`),
          ),
        )
        .limit(1)
    )[0],
  );
}

async function markDeliveryCustodyEventAppliedTx(
  tx: Tx,
  row: DeliveryCustodyItem,
  input: DeliveryCustodyLifecycleEvent,
  targetState: DeliveryCustodyState,
) {
  if (await deliveryCustodyEventAppliedTx(tx, Number(row.id), input)) return;
  const stateAtApplication = (
    Object.entries(quantities(row)) as Array<[DeliveryCustodyState, number]>
  ).find(([, baseQuantity]) => baseQuantity > 0)?.[0];
  await tx.insert(deliveryCustodyEvents).values({
    eventKey: `CUSTODY:DE:${input.eventId}:I:${row.id}:APPLIED`,
    custodyItemId: Number(row.id),
    consignmentId: Number(row.consignmentId),
    operationId: `delivery.event:${input.eventId}`,
    eventType: `DELIVERY_${input.eventType}`,
    fromState: null,
    toState: stateAtApplication ?? targetState,
    baseQuantity: Number(row.baseQuantity),
    evidence: {
      ...(input.payload ?? {}),
      deliveryEventId: input.eventId,
      deliveryEventKey: input.eventKey,
      deliveryEventType: input.eventType,
      application: "NO_QUANTITY_TRANSITION",
      quantitiesAtApplication: quantities(row),
    },
    actorUserId: input.actorUserId ?? null,
  });
}

async function reconcileCommercialReturnCustodyTx(
  tx: Tx,
  input: DeliveryCustodyLifecycleEvent,
) {
  const invoiceId = Number(input.payload?.invoiceId);
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0)
    return { initialized: 0, transitioned: 0 };
  const actorUserId = input.actorUserId ?? null;
  const rows = await initializeConsignmentCustodyTx(tx, {
    consignmentId: input.consignmentId,
    actorUserId,
    operationId: `delivery.event:${input.eventId}`,
  });
  let transitioned = 0;
  const workOrderDisposition =
    input.payload?.workOrderDisposition === "RETURN_TO_READY"
      ? "PREPARED_HELD"
      : "DAMAGED_CLOSED";
  for (const original of [...rows]
    .filter((r) => r.itemKind === "WORK_ORDER_OUTPUT")
    .sort((a, b) => Number(a.id) - Number(b.id))) {
    if (await deliveryCustodyEventAppliedTx(tx, Number(original.id), input))
      continue;
    let row = original;
    const fromCandidates: DeliveryCustodyState[] =
      workOrderDisposition === "PREPARED_HELD"
        ? [
            "CUSTOMER_DELIVERED",
            "RETURNED_PENDING_INSPECTION",
            "CUSTOMER_OWNED_HELD",
            "CARRIER_CUSTODY",
          ]
        : COMMERCIAL_RETURN_SOURCE_STATES;
    for (const fromState of fromCandidates) {
      const available = quantities(row)[fromState];
      if (available <= 0) continue;
      const result = await transitionDeliveryCustodyTx(tx, {
        custodyItemId: Number(row.id),
        expectedVersion: Number(row.version),
        fromState,
        toState: workOrderDisposition,
        baseQuantity: available,
        operationId: `delivery.event:${input.eventId}`,
        eventKey: `CUSTODY:DE:${input.eventId}:I:${row.id}:${fromState}:${workOrderDisposition}`,
        eventType: `DELIVERY_${input.eventType}`,
        evidence: {
          ...(input.payload ?? {}),
          deliveryEventId: input.eventId,
          deliveryEventKey: input.eventKey,
          sourceLineKey: row.sourceLineKey,
        },
        actorUserId,
      });
      row = result.item;
      transitioned += result.replay ? 0 : 1;
    }
    await markDeliveryCustodyEventAppliedTx(
      tx,
      row,
      input,
      workOrderDisposition,
    );
  }
  const itemIds = Array.from(
    new Set(
      rows
        .map((row) => row.invoiceItemId)
        .filter((id): id is number => id != null),
    ),
  );
  if (!itemIds.length) {
    for (const row of rows)
      if (row.itemKind !== "WORK_ORDER_OUTPUT")
        await markDeliveryCustodyEventAppliedTx(tx, row, input, "DAMAGED_CLOSED");
    return { initialized: rows.length, transitioned };
  }
  const counters = await tx
    .select({
      id: invoiceItems.id,
      invoiceId: invoiceItems.invoiceId,
      baseQuantity: invoiceItems.baseQuantity,
      returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
      returnedRestockedBaseQuantity: invoiceItems.returnedRestockedBaseQuantity,
    })
    .from(invoiceItems)
    .where(inArray(invoiceItems.id, itemIds))
    .for("share");
  const counterByItem = new Map(
    counters
      .filter((counter) => Number(counter.invoiceId) === invoiceId)
      .map((counter) => [Number(counter.id), counter]),
  );
  const componentAdjustedItems = new Set(
    (
      await tx
        .select({ invoiceItemId: componentRightsAdjustments.invoiceItemId })
        .from(componentRightsAdjustments)
        .where(inArray(componentRightsAdjustments.invoiceItemId, itemIds))
        .for("share")
    ).map((row) => Number(row.invoiceItemId)),
  );
  for (const original of [...rows].sort(
    (a, b) => Number(a.id) - Number(b.id),
  )) {
    if (original.itemKind === "WORK_ORDER_OUTPUT") continue;
    if (await deliveryCustodyEventAppliedTx(tx, Number(original.id), input))
      continue;
    if (
      original.itemKind !== "STOCKED_ITEM" &&
      original.itemKind !== "BUNDLE_COMPONENT"
    ) {
      await markDeliveryCustodyEventAppliedTx(
        tx,
        original,
        input,
        "DAMAGED_CLOSED",
      );
      continue;
    }
    const counter = counterByItem.get(Number(original.invoiceItemId));
    if (!counter) {
      await markDeliveryCustodyEventAppliedTx(
        tx,
        original,
        input,
        "DAMAGED_CLOSED",
      );
      continue;
    }
    if (
      original.itemKind === "BUNDLE_COMPONENT" &&
      componentAdjustedItems.has(Number(original.invoiceItemId))
    ) {
      if (original.reviewStatus !== "REVIEW_REQUIRED")
        await tx
          .update(deliveryCustodyItems)
          .set({
            reviewStatus: "REVIEW_REQUIRED",
            reviewReason:
              "مرتجع حقوق مكوّنات البكج لا يحدد مصير بقية المكونات؛ يلزم تدقيق الكميات قبل إغلاق العهدة",
            version: Number(original.version) + 1,
            updatedBy: actorUserId,
          })
          .where(
            and(
              eq(deliveryCustodyItems.id, original.id),
              eq(deliveryCustodyItems.version, original.version),
            ),
          );
      await markDeliveryCustodyEventAppliedTx(
        tx,
        original,
        input,
        "DAMAGED_CLOSED",
      );
      continue;
    }
    const itemBaseDec = new Decimal(String(counter.baseQuantity));
    const originalBaseDec = new Decimal(String(original.baseQuantity));
    if (!itemBaseDec.isInteger() || itemBaseDec.lte(0)) {
      throw fulfillmentError(
        `عدادات المرتجع لا تطابق كمية عهدة السطر ${original.sourceLineKey}`,
        "CONFLICT",
      );
    }
    const desiredReturnedDec = new Decimal(String(counter.returnedBaseQuantity ?? 0))
      .times(originalBaseDec)
      .div(itemBaseDec);
    const desiredRestockedDec = new Decimal(String(counter.returnedRestockedBaseQuantity ?? 0))
      .times(originalBaseDec)
      .div(itemBaseDec);
    const desiredDamagedDec = desiredReturnedDec.minus(desiredRestockedDec);
    if (
      !desiredReturnedDec.isInteger() ||
      !desiredRestockedDec.isInteger() ||
      !desiredDamagedDec.isInteger() ||
      desiredRestockedDec.lt(0) ||
      desiredDamagedDec.lt(0) ||
      desiredReturnedDec.gt(originalBaseDec)
    )
      throw fulfillmentError(
        `عدادات المرتجع لا تطابق كمية عهدة السطر ${original.sourceLineKey}`,
        "CONFLICT",
      );
    const desiredReturned = desiredReturnedDec.toNumber();
    const desiredRestocked = desiredRestockedDec.toNumber();
    const desiredDamaged = desiredDamagedDec.toNumber();
    let row = original;
    for (const [toState, desired] of [
      ["RESTOCKED_CLOSED", desiredRestocked],
      ["DAMAGED_CLOSED", desiredDamaged],
    ] as const) {
      let missing = desired - quantities(row)[toState];
      if (missing < 0)
        throw fulfillmentError(
          `عداد المرتجع تراجع عن مصير عهدة مثبت للسطر ${row.sourceLineKey}`,
          "CONFLICT",
        );
      for (const fromState of COMMERCIAL_RETURN_SOURCE_STATES) {
        if (missing === 0) break;
        const available = quantities(row)[fromState];
        if (available <= 0) continue;
        const baseQuantity = Math.min(missing, available);
        const result = await transitionDeliveryCustodyTx(tx, {
          custodyItemId: Number(row.id),
          expectedVersion: Number(row.version),
          fromState,
          toState,
          baseQuantity,
          operationId: `delivery.event:${input.eventId}`,
          eventKey: `CUSTODY:DE:${input.eventId}:I:${row.id}:${fromState}:${toState}`,
          eventType: `DELIVERY_${input.eventType}`,
          evidence: {
            ...(input.payload ?? {}),
            deliveryEventId: input.eventId,
            deliveryEventKey: input.eventKey,
            invoiceItemId: Number(row.invoiceItemId),
            returnedBaseQuantity: Number(counter.returnedBaseQuantity ?? 0),
            returnedRestockedBaseQuantity: Number(
              counter.returnedRestockedBaseQuantity ?? 0,
            ),
          },
          actorUserId,
        });
        row = result.item;
        missing -= baseQuantity;
        transitioned += result.replay ? 0 : 1;
      }
      if (missing !== 0)
        throw fulfillmentError(
          `لا تكفي كمية العهدة المفتوحة لإغلاق مرتجع السطر ${row.sourceLineKey}`,
          "CONFLICT",
        );
    }
    await markDeliveryCustodyEventAppliedTx(
      tx,
      row,
      input,
      desiredRestocked > 0 ? "RESTOCKED_CLOSED" : "DAMAGED_CLOSED",
    );
  }
  return { initialized: rows.length, transitioned };
}

/**
 * Mirrors already-authorized physical delivery events into quantity custody.
 * The event writer remains the operational authority; this hook adds no stock,
 * sale, collection, receipt or accounting effect.
 */
function custodyRuleForEvent(eventType: string): CustodyLifecycleRule | null {
  if (
    [
      "PICKED_UP",
      "OUT_FOR_DELIVERY",
      "REASSIGNED",
      "ASSIGNMENT_REACTIVATED",
    ].includes(eventType)
  )
    return {
      fromStates: ["PREPARED_HELD", "CUSTOMER_OWNED_HELD"],
      toState: "CARRIER_CUSTODY",
    };
  if (eventType === "ASSIGNMENT_CANCELLED")
    return {
      // Assignment means carrier custody in the operating workflow. This
      // reversal is allowed only after the operator confirms that the complete
      // shipment physically returned to the library.
      fromStates: ["CARRIER_CUSTODY"],
      toState: "PREPARED_HELD",
    };
  if (["DELIVERED", "AFTERCARE_DELIVERED"].includes(eventType))
    return {
      fromStates: ["PREPARED_HELD", "CARRIER_CUSTODY"],
      toState: "CUSTOMER_DELIVERED",
    };
  if (eventType === "DELIVERY_CONFIRMATION_UNDONE")
    return {
      fromStates: ["CUSTOMER_DELIVERED"],
      toState: "CARRIER_CUSTODY",
    };
  if (["WORKFLOW_RETURN_RECEIVED", "AFTERCARE_RETURNED"].includes(eventType))
    return {
      // Both events are emitted only by the existing staff-authorized, physically
      // received and inspected workflows. A declaration/failure event never enters here.
      fromStates: ["PREPARED_HELD", "CARRIER_CUSTODY", "CUSTOMER_DELIVERED"],
      toState: "CUSTOMER_OWNED_HELD",
    };
  return null;
}

async function applyCustodyLifecycleRuleTx(
  tx: Tx,
  input: DeliveryCustodyLifecycleEvent,
  rule: CustodyLifecycleRule,
) {
  const actorUserId = input.actorUserId ?? null;
  const rows = await initializeConsignmentCustodyTx(tx, {
    consignmentId: input.consignmentId,
    actorUserId,
    operationId: `delivery.event:${input.eventId}`,
  });
    let transitioned = 0;
  for (const original of [...rows].sort(
    (a, b) => Number(a.id) - Number(b.id),
  )) {
    if (await deliveryCustodyEventAppliedTx(tx, Number(original.id), input))
      continue;
    let row = original;
    for (const fromState of rule.fromStates) {
      const baseQuantity = quantities(row)[fromState];
      if (baseQuantity <= 0) continue;
      const result = await transitionDeliveryCustodyTx(tx, {
        custodyItemId: Number(row.id),
        expectedVersion: Number(row.version),
        fromState,
        toState: rule.toState,
        baseQuantity,
        operationId: `delivery.event:${input.eventId}`,
        eventKey: `CUSTODY:DE:${input.eventId}:I:${row.id}:${fromState}:${rule.toState}`,
        eventType: `DELIVERY_${input.eventType}`,
        evidence: {
          ...(input.payload ?? {}),
          deliveryEventId: input.eventId,
          deliveryEventKey: input.eventKey,
          deliveryEventType: input.eventType,
        },
        actorUserId,
      });
      row = result.item;
      transitioned += result.replay ? 0 : 1;
    }
    await markDeliveryCustodyEventAppliedTx(tx, row, input, rule.toState);
  }
  return { initialized: rows.length, transitioned };
}

function selectedCustodyLines(value: unknown) {
  if (!Array.isArray(value) || !value.length)
    throw fulfillmentError("محضر العهدة الجزئي بلا بنود محددة", "CONFLICT");
  const lines = value.map(
    (line: { invoiceItemId: number; baseQuantity: number }) => ({
      invoiceItemId: line?.invoiceItemId,
      baseQuantity: line?.baseQuantity,
    }),
  );
  if (
    lines.some(
      (line) =>
        !Number.isSafeInteger(line.invoiceItemId) ||
        line.invoiceItemId <= 0 ||
        !Number.isSafeInteger(line.baseQuantity) ||
        line.baseQuantity <= 0,
    ) ||
    new Set(lines.map((line) => line.invoiceItemId)).size !== lines.length
  )
    throw fulfillmentError(
      "بنود محضر العهدة الجزئي غير صالحة أو مكررة",
      "CONFLICT",
    );
  return lines;
}

/** Exact selected quantities only; closed commercial returns supply evidence, never stock again. */
async function applySelectedCustodyTx(
  tx: Tx,
  input: DeliveryCustodyLifecycleEvent,
  correction: boolean,
) {
  const lines = selectedCustodyLines(
    correction ? input.payload?.deliveredLines : input.payload?.receivedLines,
  );
  const rows = await initializeConsignmentCustodyTx(tx, {
    consignmentId: input.consignmentId,
    actorUserId: input.actorUserId ?? null,
    operationId: `delivery.event:${input.eventId}`,
  });
  const priorReceipts = correction
    ? []
    : await tx
        .select({ payload: deliveryEvents.payload })
        .from(deliveryEvents)
        .where(
          and(
            eq(deliveryEvents.consignmentId, input.consignmentId),
            eq(deliveryEvents.eventType, "WORKFLOW_RETURN_RECEIVED"),
            lt(deliveryEvents.id, input.eventId),
          ),
        )
        .for("share");
  let transitioned = 0;
  for (const line of lines) {
    const matching = rows.filter(
      (row) => Number(row.invoiceItemId) === line.invoiceItemId,
    );
    if (matching.length !== 1 || matching[0]!.itemKind !== "STOCKED_ITEM")
      throw fulfillmentError(
        "محضر العهدة الجزئي لا يطابق بنداً مخزنياً منفرداً",
        "CONFLICT",
      );
    let row = matching[0]!;
    if (await deliveryCustodyEventAppliedTx(tx, Number(row.id), input))
      continue;
    if (line.baseQuantity > Number(row.baseQuantity))
      throw fulfillmentError("كمية محضر العهدة تتجاوز أصل البند", "CONFLICT");
    let previousReceived = 0;
    for (const prior of priorReceipts) {
      const payload = prior.payload as Record<string, unknown> | null;
      if (!payload || payload.dispatchedAt !== input.payload?.dispatchedAt) continue;
      if (payload.scope !== "ITEMS") {
        previousReceived = Number(row.baseQuantity);
        break;
      }
      for (const selected of selectedCustodyLines(payload.receivedLines))
        if (selected.invoiceItemId === line.invoiceItemId)
          previousReceived += selected.baseQuantity;
    }
    if (
      !correction &&
      previousReceived + line.baseQuantity > Number(row.baseQuantity)
    )
      throw fulfillmentError(
        "كمية الاستلام الفعلي مكررة أو تتجاوز أصل البند",
        "CONFLICT",
      );
    const toState: DeliveryCustodyState = correction
      ? "CUSTOMER_DELIVERED"
      : "CUSTOMER_OWNED_HELD";
    const closedCredit = Math.max(
      0,
      Number(row.restockedClosedBaseQuantity) +
        Number(row.damagedClosedBaseQuantity) -
        previousReceived,
    );
    let remaining = correction
      ? line.baseQuantity - Number(row.customerDeliveredBaseQuantity)
      : Math.max(0, line.baseQuantity - closedCredit);
    if (remaining < 0)
      throw fulfillmentError(
        "كمية التسليم المصححة أقل من العهدة المسلمة المثبتة",
        "CONFLICT",
      );
    const fromStates: DeliveryCustodyState[] = correction
      ? ["CUSTOMER_OWNED_HELD", "CARRIER_CUSTODY", "PREPARED_HELD"]
      : ["PREPARED_HELD", "CARRIER_CUSTODY", "CUSTOMER_DELIVERED"];
    for (const fromState of fromStates) {
      const baseQuantity = Math.min(remaining, quantities(row)[fromState]);
      if (baseQuantity <= 0) continue;
      const result = await transitionDeliveryCustodyTx(tx, {
        custodyItemId: Number(row.id),
        expectedVersion: Number(row.version),
        fromState,
        toState,
        baseQuantity,
        operationId: `delivery.event:${input.eventId}`,
        eventKey: `CUSTODY:DE:${input.eventId}:I:${row.id}:${fromState}:${toState}`,
        eventType: `DELIVERY_${input.eventType}`,
        actorUserId: input.actorUserId ?? null,
        evidence: {
          ...(input.payload ?? {}),
          deliveryEventId: input.eventId,
          deliveryEventKey: input.eventKey,
        },
      });
      row = result.item;
      remaining -= baseQuantity;
      transitioned += result.replay ? 0 : 1;
    }
    if (remaining !== 0)
      throw fulfillmentError(
        "لا تكفي العهدة المفتوحة لكمية المحضر المحددة",
        "CONFLICT",
      );
    await markDeliveryCustodyEventAppliedTx(tx, row, input, toState);
  }
  return { initialized: rows.length, transitioned };
}

export async function applyDeliveryCustodyEventTx(
  tx: Tx,
  input: DeliveryCustodyLifecycleEvent,
) {
  if (
    input.eventType === "WORKFLOW_RETURN_RECEIVED" &&
    input.payload?.scope === "ITEMS"
  )
    return applySelectedCustodyTx(tx, input, false);
  if (input.eventType === "PARTIAL_DELIVERY_SCOPE_CORRECTED")
    return applySelectedCustodyTx(tx, input, true);
  // إرجاع طرد أمر شغل إلى «جاهز للتسليم» (RETURN_TO_READY) أو طلب متجر إلى «قيد التجهيز»
  // (RETURN_TO_PROCESSING) يعيد المخرج المادي إلى عهدة المكتبة (PREPARED_HELD) دون عكس البيع التجاري.
  if (
    input.eventType === "RETURNED" &&
    (input.payload?.workOrderDisposition === "RETURN_TO_READY" ||
      input.payload?.onlineOrderDisposition === "RETURN_TO_PROCESSING")
  ) {
    return applyCustodyLifecycleRuleTx(tx, input, {
      fromStates: [
        "CUSTOMER_DELIVERED",
        "CARRIER_CUSTODY",
        "RETURNED_PENDING_INSPECTION",
        "CUSTOMER_OWNED_HELD",
      ],
      toState: "PREPARED_HELD",
    });
  }
  if (COMMERCIAL_RETURN_EVENT_TYPES.has(input.eventType))
    return reconcileCommercialReturnCustodyTx(tx, input);
  const rule = custodyRuleForEvent(input.eventType);
  if (!rule) return { initialized: 0, transitioned: 0 };
  return applyCustodyLifecycleRuleTx(tx, input, rule);
}

const RECORDED_CUSTODY_EVENT_TYPES = [
  "PICKED_UP",
  "OUT_FOR_DELIVERY",
  "REASSIGNED",
  "ASSIGNMENT_REACTIVATED",
  "ASSIGNMENT_CANCELLED",
  "DELIVERED",
  "DELIVERY_CONFIRMATION_UNDONE",
  "AFTERCARE_DELIVERED",
  "WORKFLOW_RETURN_RECEIVED",
  "PARTIAL_DELIVERY_SCOPE_CORRECTED",
  "AFTERCARE_RETURNED",
  "RETURNED",
  "PARCEL_RETURNED",
  "RETURN_SETTLEMENT",
] as const;

/**
 * Repairs custody only from definitive physical/commercial-return events which
 * already committed in this consignment's append-only history. Used by command
 * replay paths which return before writing the event again. It never infers a
 * return from cancellation/declaration and never writes stock or finance.
 */
export async function repairDeliveryCustodyFromRecordedEventsTx(
  tx: Tx,
  consignmentId: number,
) {
  const events = await tx
    .select({
      id: deliveryEvents.id,
      eventKey: deliveryEvents.eventKey,
      eventType: deliveryEvents.eventType,
      actorUserId: deliveryEvents.actorUserId,
      payload: deliveryEvents.payload,
    })
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, consignmentId),
        inArray(deliveryEvents.eventType, [...RECORDED_CUSTODY_EVENT_TYPES]),
      ),
    )
    .orderBy(asc(deliveryEvents.id))
    .for("share");
  let initialized = 0;
  let transitioned = 0;
  for (const event of events) {
    const result = await applyDeliveryCustodyEventTx(tx, {
      eventId: Number(event.id),
      eventKey: event.eventKey,
      consignmentId,
      eventType: event.eventType,
      actorUserId: event.actorUserId,
      payload: (event.payload ?? {}) as Record<string, unknown>,
    });
    initialized = Math.max(initialized, result.initialized);
    transitioned += result.transitioned;
  }
  return { initialized, transitioned, custodyEventCount: events.length };
}

/**
 * يُغلق عهدة المخرج المادي لأمر شغل أُعيد سابقاً من التوصيل إلى «جاهز للتسليم» (PREPARED_HELD)
 * ثم تحوّل إلى استلام مباشر وسُلِّم للعميل في المكتبة (CUSTOMER_DELIVERED).
 */
export async function closeWorkOrderDirectHandoverCustodyTx(
  tx: Tx,
  input: {
    workOrderId: number;
    branchId: number;
    invoiceId: number;
    actorUserId: number | null;
    operationId: string;
  },
) {
  const cnsByWo = await tx
    .select({ id: deliveryConsignments.id })
    .from(deliveryConsignments)
    .where(
      and(
        eq(deliveryConsignments.workOrderId, input.workOrderId),
        eq(deliveryConsignments.branchId, input.branchId),
      ),
    )
    .for("share");
  const cnsByInv =
    input.invoiceId > 0
      ? await tx
          .select({ id: deliveryConsignments.id })
          .from(deliveryConsignments)
          .where(
            and(
              eq(deliveryConsignments.invoiceId, input.invoiceId),
              eq(deliveryConsignments.branchId, input.branchId),
            ),
          )
          .for("share")
      : [];
  const cnIds = Array.from(
    new Set([...cnsByWo, ...cnsByInv].map((c) => Number(c.id))),
  );
  const rows = await tx
    .select()
    .from(deliveryCustodyItems)
    .where(
      and(
        eq(deliveryCustodyItems.branchId, input.branchId),
        cnIds.length
          ? or(
              inArray(deliveryCustodyItems.consignmentId, cnIds),
              and(
                eq(deliveryCustodyItems.sourceType, "WORK_ORDER"),
                eq(deliveryCustodyItems.sourceId, input.workOrderId),
              ),
            )
          : and(
              eq(deliveryCustodyItems.sourceType, "WORK_ORDER"),
              eq(deliveryCustodyItems.sourceId, input.workOrderId),
            ),
      ),
    )
    .for("update");
  const openStates: DeliveryCustodyState[] = [
    "PREPARED_HELD",
    "CUSTOMER_OWNED_HELD",
    "RETURNED_PENDING_INSPECTION",
  ];
  let transitioned = 0;
  for (const original of [...rows].sort(
    (a, b) => Number(a.id) - Number(b.id),
  )) {
    let row = original;
    for (const fromState of openStates) {
      const baseQuantity = quantities(row)[fromState];
      if (baseQuantity <= 0) continue;
      const result = await transitionDeliveryCustodyTx(tx, {
        custodyItemId: Number(row.id),
        expectedVersion: Number(row.version),
        fromState,
        toState: "CUSTOMER_DELIVERED",
        baseQuantity,
        operationId: input.operationId,
        eventKey: `CUSTODY:WO_DIRECT_HANDOVER:${input.operationId}:I:${row.id}:${fromState}:CUSTOMER_DELIVERED`,
        eventType: "WORK_ORDER_DIRECT_HANDOVER",
        evidence: {
          workOrderId: input.workOrderId,
          invoiceId: input.invoiceId,
          sourceLineKey: row.sourceLineKey,
        },
        actorUserId: input.actorUserId,
      });
      row = result.item;
      transitioned += result.replay ? 0 : 1;
    }
  }
  return { transitioned };
}

export interface ResolveCustodyReviewInput {
  custodyItemId: number;
  expectedVersion: number;
  reviewNote: string;
  verifiedUnitCost?: string | null;
  clientRequestId: string;
}

/**
 * حسم بند عهدة عالق في حالة `REVIEW_REQUIRED` بعد التحقق الإداري أو تزويد التكلفة التاريخية،
 * لإعادة فتح مسارات الإرجاع المخزني (`RESTOCKED_CLOSED`) وتسوية التسليم الجزئي.
 */
export async function resolveDeliveryCustodyReview(
  input: ResolveCustodyReviewInput,
  actor: Actor & { isOwner?: boolean },
) {
  const note = input.reviewNote.trim();
  if (note.length < 3 || note.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "ملاحظة حسم مراجعة العهدة غير صالحة",
        why: "يجب توثيق سبب الحسم أو مرجع التحقق (بين 3 و500 حرف).",
        doThis: "أدخل توثيقاً واضحاً لحسم مراجعة العهدة ثم أعد المحاولة.",
      }),
    });
  }
  const eventKey = `CUSTODY:REVIEW_RESOLVED:${input.custodyItemId}:${input.clientRequestId}`;
  return withTx(async (tx) => {
    const [existingEvent] = await tx
      .select()
      .from(deliveryCustodyEvents)
      .where(eq(deliveryCustodyEvents.eventKey, eventKey))
      .limit(1);
    const [row] = await tx
      .select()
      .from(deliveryCustodyItems)
      .where(eq(deliveryCustodyItems.id, input.custodyItemId))
      .for("update")
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "بند العهدة غير موجود",
          why: `لم يُعثر على بند عهدة بالمعرّف #${input.custodyItemId}.`,
          doThis: "حدّث الشاشة وتحقق من رقم الإرسالية.",
        }),
      });
    }
    const crossBranch = actor.isOwner === true || actor.role === "admin";
    if (!crossBranch && Number(row.branchId) !== Number(actor.branchId ?? 0)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "بند العهدة يتبع فرعاً آخر",
          why: `لا تملك صلاحية حسم مراجعة عهدة الفرع #${row.branchId}.`,
          doThis: "اطلب من مدير الفرع المختص أو المالك تنفيذ الحسم.",
        }),
      });
    }
    if (existingEvent) {
      return {
        custodyItemId: Number(row.id),
        consignmentId: Number(row.consignmentId),
        reviewStatus: row.reviewStatus,
        version: Number(row.version),
        idempotentReplay: true as const,
      };
    }
    if (row.reviewStatus !== "REVIEW_REQUIRED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "بند العهدة ليس بحالة تتطلب مراجعة",
          why: `الحالة الحالية للبند هي ${row.reviewStatus}.`,
          doThis: "حدّث الشاشة؛ البند محسوم بالفعل ولا يحتاج تدخلاً إضافياً.",
        }),
      });
    }
    if (Number(row.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر بند العهدة منذ آخر معاينة",
          why: `النسخة المتوقعة (${input.expectedVersion}) لا تطابق النسخة الحالية (${row.version}).`,
          doThis: "حدّث بطاقة العهدة ثم أعد الحسم.",
        }),
      });
    }

    let nextUnitCost = row.originalIssueUnitCost;
    let nextIssueValue = row.originalIssueValue;
    if (input.verifiedUnitCost != null && input.verifiedUnitCost.trim() !== "") {
      const parsedCost = round2(money(input.verifiedUnitCost));
      if (!parsedCost.isFinite() || parsedCost.lt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تكلفة الوحدة الموثّقة غير صالحة",
            why: "يجب أن تكون تكلفة الوحدة رقماً غير سالب.",
            doThis: "أدخل تكلفة وحدة صحيحة (صفر فأكثر) ثم أعد المحاولة.",
          }),
        });
      }
      nextUnitCost = toDbMoney(parsedCost);
      nextIssueValue = toDbMoney(round2(parsedCost.mul(Number(row.baseQuantity))));
    }

    const q = quantities(row);
    const activeState =
      (DELIVERY_CUSTODY_STATES.find((state) => q[state] > 0) ??
        "PREPARED_HELD") as DeliveryCustodyState;
    const nextVersion = Number(row.version) + 1;

    await tx
      .update(deliveryCustodyItems)
      .set({
        reviewStatus: "VERIFIED",
        reviewReason: null,
        originalIssueUnitCost: nextUnitCost,
        originalIssueValue: nextIssueValue,
        version: nextVersion,
        updatedBy: actor.userId,
      })
      .where(
        and(
          eq(deliveryCustodyItems.id, Number(row.id)),
          eq(deliveryCustodyItems.version, input.expectedVersion),
        ),
      );

    await tx.insert(deliveryCustodyEvents).values({
      eventKey,
      custodyItemId: Number(row.id),
      consignmentId: Number(row.consignmentId),
      operationId: `delivery.custody.resolveReview:${input.clientRequestId}`,
      eventType: "CUSTODY_REVIEW_RESOLVED",
      fromState: null,
      toState: activeState,
      baseQuantity: Number(row.baseQuantity),
      evidence: {
        previousReviewStatus: row.reviewStatus,
        previousReviewReason: row.reviewReason,
        reviewNote: note,
        verifiedUnitCost: nextUnitCost,
        verifiedIssueValue: nextIssueValue,
      },
      actorUserId: actor.userId,
    });

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(row.branchId) },
      {
        action: "delivery.custody.resolveReview",
        entityType: "deliveryCustodyItem",
        entityId: Number(row.id),
        branchId: Number(row.branchId),
        oldValue: {
          reviewStatus: row.reviewStatus,
          reviewReason: row.reviewReason,
          originalIssueUnitCost: row.originalIssueUnitCost,
          originalIssueValue: row.originalIssueValue,
        },
        newValue: {
          reviewStatus: "VERIFIED",
          reviewNote: note,
          originalIssueUnitCost: nextUnitCost,
          originalIssueValue: nextIssueValue,
        },
      },
    );

    return {
      custodyItemId: Number(row.id),
      consignmentId: Number(row.consignmentId),
      reviewStatus: "VERIFIED" as const,
      version: nextVersion,
      idempotentReplay: false as const,
    };
  });
}

export async function listConsignmentCustodyReviewItems(
  consignmentId: number,
  actor: Actor & { isOwner?: boolean },
  options?: { includeCost?: boolean },
) {
  const includeCost = options?.includeCost === true;
  return withTx(
    async (tx) => {
      const [cn] = await tx
        .select({ id: deliveryConsignments.id, branchId: deliveryConsignments.branchId })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, consignmentId))
        .limit(1);
      if (!cn) return [];
      const crossBranch = actor.isOwner === true || actor.role === "admin";
      if (!crossBranch && Number(cn.branchId) !== Number(actor.branchId ?? 0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "الإرسالية تتبع فرعاً آخر",
            why: `لا تملك صلاحية استعراض عهدة الفرع #${cn.branchId}.`,
            doThis: "استعرض الإرسالية من حساب الفرع المختص.",
          }),
        });
      }
      const rows = await tx
        .select({
          id: deliveryCustodyItems.id,
          consignmentId: deliveryCustodyItems.consignmentId,
          sourceLineKey: deliveryCustodyItems.sourceLineKey,
          itemKind: deliveryCustodyItems.itemKind,
          baseQuantity: deliveryCustodyItems.baseQuantity,
          originalIssueUnitCost: deliveryCustodyItems.originalIssueUnitCost,
          originalIssueValue: deliveryCustodyItems.originalIssueValue,
          reviewStatus: deliveryCustodyItems.reviewStatus,
          reviewReason: deliveryCustodyItems.reviewReason,
          version: deliveryCustodyItems.version,
        })
        .from(deliveryCustodyItems)
        .where(
          and(
            eq(deliveryCustodyItems.consignmentId, consignmentId),
            eq(deliveryCustodyItems.reviewStatus, "REVIEW_REQUIRED"),
          ),
        )
        .orderBy(asc(deliveryCustodyItems.id));
      if (includeCost) return rows;
      return rows.map((row) => ({
        ...row,
        originalIssueUnitCost: null,
        originalIssueValue: null,
      }));
    },
    { gate: "NONE" },
  );
}
