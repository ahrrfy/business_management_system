/**
 * العكسُ الوحيد لتسليم أمر الشغل، سواء كانت فاتورته صفريّة البنود أم ذات بنود.
 * الطلب غير المعتمد صفر الأثر، والحقيقة النقدية مشتقة من أدلة IN/OUT لا من رأس الفاتورة.
 */
import { TRPCError } from "@trpc/server";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { appErrorMessage } from "@shared/errors";
import { assertNoActiveAftercareForInvoiceTx } from "../fulfillment/aftercareSources";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, isNull, like, notLike, or, sql } from "drizzle-orm";
import {
  accountingEntries,
  deliveryConsignments,
  deliveryLedgerEntries,
  deliveryParties,
  deliveryRemittanceLines,
  deliveryRemittances,
  fulfillmentChargePayments,
  fulfillmentCharges,
  invoiceItems,
  invoices,
  receipts,
  shifts,
  users,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import { lockEconomicInventoryScope } from "../inventory/economicOwnership";
import type { Tx } from "../../db";
import { logAuditTx } from "../auditService";
import { extractInsertId } from "../../lib/insertId";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import {
  assertCashOutAvailable,
  assertTreasuryOutException,
  computeDrawerCashBalance,
  lockMaterializedCashReceiptSourceForWrite,
} from "../cash/cashAvailability";
import { postEntry } from "../ledgerService";
import { createPendingDeliveryRefundTx } from "../delivery/paymentRefunds";
import { effectiveDeliveryLedgerEntrySql } from "../delivery/legacyLedger";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "../delivery/lifecycle";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { appliedCollectionsForWorkOrder } from "../deposits";
import type { WorkOrderShortfallCustodyPlan } from "../reversal/executors/workOrderDelivery";
import { reverseWorkOrderDeliveryEffectsInTx } from "../reversal/workOrderDeliveryReversal";
import { type Actor, withTx } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import { reopenWorkOrderStatusInTx } from "./reopenStatus";
import { updateWorkOrderInTx, type UpdateWorkOrderInput } from "./update";
import {
  releaseHistoricalCreditOnInvoiceCancelTx,
  transferCustomerReceiptAllocationsTx,
} from "../customerReceiptSettlement";
import { reverseAutoOffsetShopDeliveryFeeTx } from "../delivery/shopFeeAutoOffset";
import { detachWorkOrderFromOpenFulfillmentRequestsTx } from "../fulfillment/itemLifecycle";
import {
  invoiceFeeHeldStatsTx,
  refundWorkOrderDeliveryFeeHeld,
  workOrderFeeHeldCashNet,
  workOrderFeeHeldNet,
  workOrderPendingFeeOutTotalTx,
} from "./deliveryFeeRefund";
import { refundHeldInvoiceFeeTx } from "../delivery/returns";
import { loadInvoiceDeliveryFeeHeldTx } from "../delivery/dispatchInvoice";
import {
  cancelUnpaidInvoiceChargeInTx,
  refundFulfillmentChargeInTx,
  releaseUnremittedCourierCollectionOnCancelTx,
} from "../fulfillment/charges";

type ReceiptMethod = typeof receipts.$inferSelect["paymentMethod"];
type RefundMethod = Exclude<ReceiptMethod, "EXCHANGE" | "TELECOM">;
export type WorkOrderRefundCounterRole = "OTHER_LIABILITY" | "AR";

export interface WorkOrderRefundSourcePlan {
  sourceReceiptId: number;
  amount: string;
  collectedMethod: ReceiptMethod;
  refundMethod: RefundMethod;
  counterRole: WorkOrderRefundCounterRole;
}

export interface ReverseDeliveryMaterialDecision {
  workOrderMaterialId: number;
  returnBase: number;
  wasteBase: number;
}

export interface ReverseWorkOrderDeliveryInput {
  workOrderId: number;
  expectedVersion: number;
  reason: string;
  reopen?: boolean;
  /** عند إعادة الفتح: إبقاء كامل المقبوض كعربون محتجز على الأمر بدلاً من صرف ردّ نقدي/بطاقة. */
  preserveDepositAsLiability?: boolean;
  /** المرحلة المستهدفة بعد إعادة الفتح (الافتراضي READY؛ ويمكن الرجوع مباشرة إلى IN_PROGRESS أو RECEIVED). */
  reopenTargetStatus?: "READY" | "IN_PROGRESS" | "RECEIVED";
  /** تعديل تجاري ذريّ يُطبَّق فوراً بعد إعادة الفتح داخل المعاملة نفسها. */
  postReopenEdit?: Omit<UpdateWorkOrderInput, "workOrderId" | "expectedVersion" | "reason"> | null;
  refundShiftId?: number | null;
  forceTreasury?: boolean;
  refundSources: WorkOrderRefundSourcePlan[];
  materials?: ReverseDeliveryMaterialDecision[];
  clientRequestId: string;
}

export interface ApprovedReverseDeliveryControl {
  approvedControlRequestId: number;
  requestedByUserId?: number | null;
}

interface CollectionSource {
  receiptId: number;
  amount: ReturnType<typeof money>;
  method: ReceiptMethod;
}

interface OutgoingEvidence {
  receiptId: number;
  amount: ReturnType<typeof money>;
  status: "COMPLETED" | "PENDING";
  sourceReceiptId: number | null;
  counterRole: WorkOrderRefundCounterRole | null;
}

interface ReverseEvidence {
  sources: CollectionSource[];
  /** المصادرُ التي بقي فيها ما يُردّ بعد الردود السابقة — أساسُ تجسيد `PAID_AMOUNT` لكلّ مصدر. */
  remaining: CollectionSource[];
  completedOut: ReturnType<typeof money>;
  pendingOut: ReturnType<typeof money>;
  netPaid: ReturnType<typeof money>;
  plans: WorkOrderRefundSourcePlan[];
  unsupportedMethods: ReceiptMethod[];
}

export interface ReverseDeliveryApprovalLocks {
  workOrder: typeof workOrders.$inferSelect;
  /** درجُ الاستقبال المقفول للردود النقديّة — `null` حين لا ردَّ نقديّاً أو حين المصدرُ الخزينة. */
  cashShiftId: number | null;
  /** مصدرُ النقد المقفول: درجٌ، أو **الخزينة** حين لا وردية استقبال مفتوحة والمعتمِدُ يملكها. */
  cashBucket: "DRAWER" | "TREASURY" | null;
}

/** الصرفُ من الخزينة بلا وردية استقبال — سلطةُ الإداريّ وحده (مرآةُ `shiftIdForCashTx`). */
function actorMayDrawFromTreasury(actor: Actor & { role?: string }): boolean {
  return actor.role === "admin" || actor.role === "manager" || actor.isOwner === true;
}

const auditCtx = (actor: Actor, branchId: number) =>
  ({ user: { id: actor.userId, branchId }, req: undefined }) as unknown as Parameters<typeof logAuditTx>[1];

function normalizedPlan(plan: WorkOrderRefundSourcePlan): WorkOrderRefundSourcePlan {
  const amount = round2(money(plan.amount));
  if (!Number.isInteger(plan.sourceReceiptId) || plan.sourceReceiptId <= 0 || amount.lte(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "خطة مصدر الرد غير صالحة" });
  }
  if (String(plan.refundMethod) === "EXCHANGE" || String(plan.refundMethod) === "TELECOM") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "طريقة الرد المطلوبة غير مدعومة تشغيلياً" });
  }
  return {
    sourceReceiptId: Number(plan.sourceReceiptId),
    amount: amount.toFixed(2),
    collectedMethod: plan.collectedMethod,
    refundMethod: plan.refundMethod,
    counterRole: plan.counterRole,
  };
}

function normalizedPlans(plans: readonly WorkOrderRefundSourcePlan[]): WorkOrderRefundSourcePlan[] {
  return plans.map(normalizedPlan).sort((a, b) =>
    a.sourceReceiptId - b.sourceReceiptId
    || a.counterRole.localeCompare(b.counterRole)
    || a.refundMethod.localeCompare(b.refundMethod),
  );
}

function parseOutgoingSource(internalNote: string | null): {
  sourceReceiptId: number | null;
  counterRole: WorkOrderRefundCounterRole | null;
} {
  if (!internalNote?.startsWith("WORK_ORDER_CUSTOMER_REFUND:")) {
    return { sourceReceiptId: null, counterRole: null };
  }
  const parts = internalNote.split(":");
  const sourceReceiptId = Number(parts[3] ?? 0);
  return {
    sourceReceiptId: sourceReceiptId > 0 ? sourceReceiptId : null,
    counterRole: parts[1] === "REVERSE_AR" ? "AR" : "OTHER_LIABILITY",
  };
}

interface WorkOrderInvoiceChargeState {
  charges: Array<typeof fulfillmentCharges.$inferSelect>;
  payments: Array<typeof fulfillmentChargePayments.$inferSelect>;
  refundedByOrigPaymentId: Map<number, Decimal>;
  methodByReceiptId: Map<number, ReceiptMethod>;
  collectionChargeReceiptIds: Set<number>;
  refundChargeReceiptIds: Set<number>;
  courierRemitByReceiptId: Map<number, Decimal>;
  hasCashRefundNeeded: boolean;
  nonCashRefundSources: Array<{
    chargeId: number;
    receiptId: number;
    method: ReceiptMethod;
    amount: string;
  }>;
}

const NON_CASH_EXTRA_CHARGE_REVERSAL_REASON =
  "يتضمن أمر الشغل أجوراً إضافية مقبوضة بوسيلة غير نقدية؛ ردّها من سجل الأجور الإضافية بمرجع المزود قبل عكس التسليم";

async function loadWorkOrderInvoiceChargeStateTx(
  tx: Tx,
  invoiceId: number,
  lock: boolean,
): Promise<WorkOrderInvoiceChargeState> {
  const chargesQuery = tx
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id));
  const charges = lock ? await chargesQuery.for("update") : await chargesQuery;
  const cnRows = await tx
    .select({ id: deliveryConsignments.id })
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.invoiceId, invoiceId));
  const chargeIds = charges.map((c) => c.id);
  const cnIds = cnRows.map((c) => Number(c.id));
  const conds = [
    ...(chargeIds.length
      ? [inArray(fulfillmentChargePayments.chargeId, chargeIds)]
      : []),
    ...(cnIds.length
      ? [inArray(fulfillmentChargePayments.consignmentId, cnIds)]
      : []),
  ];
  const payments = conds.length
    ? await (lock
        ? tx
            .select()
            .from(fulfillmentChargePayments)
            .where(or(...conds))
            .orderBy(asc(fulfillmentChargePayments.id))
            .for("update")
        : tx
            .select()
            .from(fulfillmentChargePayments)
            .where(or(...conds))
            .orderBy(asc(fulfillmentChargePayments.id)))
    : [];

  const refundedByOrigPaymentId = new Map<number, Decimal>();
  const collectionChargeReceiptIds = new Set<number>();
  const refundChargeReceiptIds = new Set<number>();
  const courierRemitByReceiptId = new Map<number, Decimal>();
  for (const p of payments) {
    if (p.kind === "REFUND") {
      if (p.receiptId != null) refundChargeReceiptIds.add(Number(p.receiptId));
      if (p.originalPaymentId != null) {
        refundedByOrigPaymentId.set(
          p.originalPaymentId,
          round2(
            (refundedByOrigPaymentId.get(p.originalPaymentId) ?? money(0)).plus(
              money(p.amount),
            ),
          ),
        );
      }
    } else if (p.kind === "COLLECTION" && p.receiptId != null) {
      collectionChargeReceiptIds.add(Number(p.receiptId));
    } else if (p.kind === "COURIER_REMITTANCE" && p.receiptId != null) {
      const rId = Number(p.receiptId);
      courierRemitByReceiptId.set(
        rId,
        round2(
          (courierRemitByReceiptId.get(rId) ?? money(0)).plus(money(p.amount)),
        ),
      );
    }
  }

  const chargeIdsSet = new Set(chargeIds);
  const receiptIdsToInspect = Array.from(
    new Set(
      payments
        .filter(
          (p) =>
            chargeIdsSet.has(p.chargeId) &&
            (p.kind === "COLLECTION" || p.kind === "COURIER_REMITTANCE") &&
            p.receiptId != null,
        )
        .map((p) => Number(p.receiptId)),
    ),
  );
  const methodByReceiptId = new Map<number, ReceiptMethod>();
  if (receiptIdsToInspect.length > 0) {
    const rRows = await tx
      .select({ id: receipts.id, paymentMethod: receipts.paymentMethod })
      .from(receipts)
      .where(inArray(receipts.id, receiptIdsToInspect));
    for (const r of rRows) {
      methodByReceiptId.set(Number(r.id), r.paymentMethod);
    }
  }

  let hasCashRefundNeeded = false;
  const nonCashRefundSources: WorkOrderInvoiceChargeState["nonCashRefundSources"] =
    [];
  for (const p of payments) {
    if (!chargeIdsSet.has(p.chargeId)) continue;
    if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") continue;
    if (p.receiptId == null) continue;
    const origNet = round2(
      Decimal.max(
        0,
        money(p.amount).minus(refundedByOrigPaymentId.get(p.id) ?? money(0)),
      ),
    );
    if (!origNet.gt(0)) continue;
    const rId = Number(p.receiptId);
    const method = methodByReceiptId.get(rId);
    if (p.kind === "COURIER_REMITTANCE" || method === "CASH") {
      hasCashRefundNeeded = true;
    } else if (method) {
      nonCashRefundSources.push({
        chargeId: p.chargeId,
        receiptId: rId,
        method,
        amount: toDbMoney(origNet),
      });
    }
  }

  return {
    charges,
    payments,
    refundedByOrigPaymentId,
    methodByReceiptId,
    collectionChargeReceiptIds,
    refundChargeReceiptIds,
    courierRemitByReceiptId,
    hasCashRefundNeeded,
    nonCashRefundSources,
  };
}

async function collectionSources(
  tx: Tx,
  workOrderId: number,
  invoiceId: number,
  lock: boolean,
  chargeState: WorkOrderInvoiceChargeState,
): Promise<CollectionSource[]> {
  const directQuery = tx
    .select({ id: receipts.id, amount: receipts.amount, method: receipts.paymentMethod })
    .from(receipts)
    .where(and(
      or(eq(receipts.invoiceId, invoiceId), eq(receipts.workOrderId, workOrderId)),
      eq(receipts.direction, "IN"),
      eq(receipts.status, "COMPLETED"),
      eq(receipts.approvalStatus, "APPROVED"),
      or(isNull(receipts.referenceNumber), notLike(receipts.referenceNumber, "DLV-FEE-%")),
    ));
  const directRows = lock ? await directQuery.for("update") : await directQuery;

  // إيصال توريد المندوب قد يجمع عدة إرساليات ولا يحمل invoiceId؛ مبلغ الفاتورة مخصص في القيد.
  const postingQuery = tx
    .select({ id: receipts.id, amount: accountingEntries.amount, method: receipts.paymentMethod })
    .from(accountingEntries)
    .innerJoin(receipts, eq(receipts.id, accountingEntries.receiptId))
    .where(and(
      eq(accountingEntries.invoiceId, invoiceId),
      eq(accountingEntries.entryType, "PAYMENT_IN"),
      eq(receipts.direction, "IN"),
      eq(receipts.status, "COMPLETED"),
      eq(receipts.approvalStatus, "APPROVED"),
    ));
  const postingRows = lock ? await postingQuery.for("update") : await postingQuery;

  // التوريد النقدي للجهة قد يكون إيصالاً تجميعياً بلا invoiceId، وقد لا ينشئ PAYMENT_IN
  // مخصّصاً إذا كانت الفاتورة قد قُيّدت عند تأكيد التسليم. تخصيص كشف التوريد immutable هو
  // الدليل الوحيد عندئذٍ؛ cashReceived لا grossApplied كي لا نردّ عجزاً لم يدخل الخزينة.
  const remittanceQuery = tx
    .select({
      id: receipts.id,
      amount: deliveryRemittanceLines.cashReceived,
      method: receipts.paymentMethod,
    })
    .from(deliveryRemittanceLines)
    .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryRemittanceLines.consignmentId))
    .innerJoin(deliveryRemittances, eq(deliveryRemittances.id, deliveryRemittanceLines.remittanceId))
    .innerJoin(receipts, eq(receipts.id, deliveryRemittances.receiptInId))
    .where(and(
      eq(deliveryConsignments.invoiceId, invoiceId),
      eq(receipts.direction, "IN"),
      eq(receipts.status, "COMPLETED"),
      eq(receipts.approvalStatus, "APPROVED"),
    ));
  const remittanceRows = lock ? await remittanceQuery.for("update") : await remittanceQuery;

  const applied = await appliedCollectionsForWorkOrder(tx, workOrderId);
  if (applied.some((part) => part.receiptId == null)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "عربون أمر الشغل يحتوي حصة قبض بلا إيصال مصدر؛ أوقف العكس وراجع سجل القبض",
    });
  }
  const byReceipt = new Map<number, CollectionSource>();
  const appliedIds = new Set<number>();
  const directIds = new Set<number>();
  for (const part of applied) {
    const receiptId = Number(part.receiptId);
    appliedIds.add(receiptId);
    const prior = byReceipt.get(receiptId);
    byReceipt.set(receiptId, {
      receiptId,
      amount: round2((prior?.amount ?? money(0)).plus(money(part.amount))),
      method: part.method,
    });
  }
  for (const row of directRows) {
    const receiptId = Number(row.id);
    if (
      appliedIds.has(receiptId) ||
      chargeState.collectionChargeReceiptIds.has(receiptId)
    )
      continue;
    const remitExtra = chargeState.courierRemitByReceiptId.get(receiptId);
    const amount = round2(
      Decimal.max(0, money(row.amount).minus(remitExtra ?? money(0))),
    );
    if (amount.lte(0)) continue;
    directIds.add(receiptId);
    byReceipt.set(receiptId, { receiptId, amount, method: row.method });
  }
  for (const row of postingRows) {
    const receiptId = Number(row.id);
    if (
      appliedIds.has(receiptId) ||
      directIds.has(receiptId) ||
      chargeState.collectionChargeReceiptIds.has(receiptId)
    )
      continue;
    const amount = round2(money(row.amount ?? "0"));
    if (amount.lte(0)) continue;
    const prior = byReceipt.get(receiptId);
    byReceipt.set(receiptId, {
      receiptId,
      amount: round2((prior?.amount ?? money(0)).plus(amount)),
      method: row.method,
    });
  }
  for (const row of remittanceRows) {
    const receiptId = Number(row.id);
    // إن كان لنفس الإيصال تخصيص PAYMENT_IN صريح، فهو الأدق ويمنع العدّ المزدوج.
    if (byReceipt.has(receiptId)) continue;
    const remitExtra = chargeState.courierRemitByReceiptId.get(receiptId);
    const amount = round2(
      Decimal.max(0, money(row.amount ?? "0").minus(remitExtra ?? money(0))),
    );
    if (amount.lte(0)) continue;
    byReceipt.set(receiptId, { receiptId, amount, method: row.method });
  }
  return Array.from(byReceipt.values()).filter((source) => source.amount.gt(0)).sort((a, b) => a.receiptId - b.receiptId);
}

async function outgoingEvidence(
  tx: Tx,
  workOrderId: number,
  invoiceId: number,
  lock: boolean,
  chargeState: WorkOrderInvoiceChargeState,
): Promise<OutgoingEvidence[]> {
  const query = tx
    .select({
      id: receipts.id,
      amount: receipts.amount,
      status: receipts.status,
      internalNote: receipts.internalNote,
    })
    .from(receipts)
    .where(and(
      or(eq(receipts.invoiceId, invoiceId), eq(receipts.workOrderId, workOrderId)),
      eq(receipts.direction, "OUT"),
      inArray(receipts.status, ["COMPLETED", "PENDING"]),
      or(
        and(eq(receipts.status, "COMPLETED"), eq(receipts.approvalStatus, "APPROVED")),
        and(eq(receipts.status, "PENDING"), eq(receipts.approvalStatus, "PENDING_APPROVAL")),
      ),
      or(isNull(receipts.referenceNumber), notLike(receipts.referenceNumber, "DLV-FEE-%")),
    ));
  const rows = lock ? await query.for("update") : await query;
  return rows
    .filter((row) => !chargeState.refundChargeReceiptIds.has(Number(row.id)))
    .map((row) => ({
      receiptId: Number(row.id),
      amount: round2(money(row.amount)),
      status: row.status as "COMPLETED" | "PENDING",
      ...parseOutgoingSource(row.internalNote),
    }));
}

async function reverseEvidence(
  tx: Tx,
  args: { workOrderId: number; invoiceId: number; deposit: string | null; lock: boolean },
): Promise<ReverseEvidence & { chargeState: WorkOrderInvoiceChargeState }> {
  const chargeState = await loadWorkOrderInvoiceChargeStateTx(
    tx,
    args.invoiceId,
    args.lock,
  );
  const sources = await collectionSources(
    tx,
    args.workOrderId,
    args.invoiceId,
    args.lock,
    chargeState,
  );
  const outs = await outgoingEvidence(
    tx,
    args.workOrderId,
    args.invoiceId,
    args.lock,
    chargeState,
  );
  const totalIn = round2(sources.reduce((sum, source) => sum.plus(source.amount), money(0)));
  const completedOut = round2(outs.filter((row) => row.status === "COMPLETED")
    .reduce((sum, row) => sum.plus(row.amount), money(0)));
  const pendingOut = round2(outs.filter((row) => row.status === "PENDING")
    .reduce((sum, row) => sum.plus(row.amount), money(0)));
  const committedOut = round2(completedOut.plus(pendingOut));
  if (committedOut.gt(totalIn)) {
    throw new TRPCError({ code: "CONFLICT", message: "إيصالات الرد المرتبطة تتجاوز المقبوض المثبت لأمر الشغل" });
  }

  const usedBySource = new Map<number, ReturnType<typeof money>>();
  let unmatched = money(0);
  let liabilityAlreadyCommitted = money(0);
  for (const out of outs) {
    if (out.counterRole === "OTHER_LIABILITY") liabilityAlreadyCommitted = liabilityAlreadyCommitted.plus(out.amount);
    if (out.sourceReceiptId != null && sources.some((source) => source.receiptId === out.sourceReceiptId)) {
      usedBySource.set(out.sourceReceiptId, round2((usedBySource.get(out.sourceReceiptId) ?? money(0)).plus(out.amount)));
    } else {
      unmatched = unmatched.plus(out.amount);
    }
  }
  const remaining: CollectionSource[] = [];
  for (const source of sources) {
    let amount = round2(source.amount.minus(usedBySource.get(source.receiptId) ?? money(0)));
    if (amount.lt(0)) throw new TRPCError({ code: "CONFLICT", message: `ردود المصدر #${source.receiptId} تتجاوز قبضه` });
    if (unmatched.gt(0) && amount.gt(0)) {
      const take = amount.lte(unmatched) ? amount : unmatched;
      amount = round2(amount.minus(take));
      unmatched = round2(unmatched.minus(take));
    }
    if (amount.gt(0)) remaining.push({ ...source, amount });
  }
  if (unmatched.gt(0)) throw new TRPCError({ code: "CONFLICT", message: "تعذّر إسناد رد سابق إلى مصدر قبض مثبت" });

  const rawDeposit = money(args.deposit ?? "0");
  const depositClosed = round2(rawDeposit.lt(totalIn) ? rawDeposit : totalIn);
  let liabilityLeft = round2(depositClosed.minus(liabilityAlreadyCommitted));
  if (liabilityLeft.lt(0)) liabilityLeft = money(0);
  const plans: WorkOrderRefundSourcePlan[] = [];
  const unsupportedMethods = Array.from(new Set(
    remaining.filter((source) => source.method === "EXCHANGE").map((source) => source.method),
  ));
  for (const source of remaining) {
    // EXCHANGE تسوية صيرفة لا تمثل قناة رد عميل ولا يجوز تحويلها افتراضياً إلى نقد.
    if (source.method === "EXCHANGE") continue;
    const refundMethod: RefundMethod = source.method === "TELECOM" ? "CASH" : source.method;
    const liabilityPart = source.amount.lte(liabilityLeft) ? source.amount : liabilityLeft;
    const arPart = round2(source.amount.minus(liabilityPart));
    if (liabilityPart.gt(0)) {
      plans.push({ sourceReceiptId: source.receiptId, amount: liabilityPart.toFixed(2), collectedMethod: source.method, refundMethod, counterRole: "OTHER_LIABILITY" });
      liabilityLeft = round2(liabilityLeft.minus(liabilityPart));
    }
    if (arPart.gt(0)) {
      plans.push({ sourceReceiptId: source.receiptId, amount: arPart.toFixed(2), collectedMethod: source.method, refundMethod, counterRole: "AR" });
    }
  }
  return {
    sources,
    remaining,
    completedOut,
    pendingOut,
    netPaid: round2(totalIn.minus(completedOut)),
    plans: normalizedPlans(plans),
    unsupportedMethods,
    chargeState,
  };
}

export async function getWorkOrderReverseDeliveryPreflightInTx(
  tx: Tx,
  workOrderId: number,
  actor: Actor & { role?: string },
) {
  const wo = (await tx.select().from(workOrders).where(eq(workOrders.id, workOrderId)).limit(1))[0];
  if (!wo) throw new TRPCError({ code: "NOT_FOUND", message: "طلب الخدمة غير موجود" });
  assertWorkOrderBranch(wo, actor);
  if ((wo.status !== "DELIVERED" && wo.status !== "READY") || wo.invoiceId == null) {
    return {
      eligible: false as const,
      workOrderId,
      branchId: Number(wo.branchId),
      status: wo.status,
      version: Number(wo.version),
      invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
      ineligibleReason: "أمر الشغل ليس مفوتراً في حالة قابلة للعكس",
      netPaid: "0.00",
      heldDeliveryFee: "0.00",
      heldCashDeliveryFee: "0.00",
      priorCompletedOut: "0.00",
      priorPendingOut: "0.00",
      refundSources: [] as WorkOrderRefundSourcePlan[],
      openReceptionShifts: [],
      consignment: null,
    };
  }
  const invoiceId = Number(wo.invoiceId);
  const [invRow] = await tx
    .select({ invoiceDate: invoices.invoiceDate, status: invoices.status })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  if (!invRow || invRow.status === "RETURNED" || invRow.status === "CANCELLED" || invRow.status === "SUPERSEDED") {
    return {
      eligible: false as const,
      workOrderId,
      branchId: Number(wo.branchId),
      status: wo.status,
      version: Number(wo.version),
      invoiceId,
      ineligibleReason: "فاتورة أمر الشغل غير موجودة أو معكوسة/ملغاة سلفاً",
      netPaid: "0.00",
      heldDeliveryFee: "0.00",
      heldCashDeliveryFee: "0.00",
      priorCompletedOut: "0.00",
      priorPendingOut: "0.00",
      refundSources: [] as WorkOrderRefundSourcePlan[],
      openReceptionShifts: [],
      consignment: null,
    };
  }
  try {
    await assertPeriodOpen(tx, invRow.invoiceDate);
    if (wo.deliveredAt) await assertPeriodOpen(tx, wo.deliveredAt);
  } catch (err) {
    return {
      eligible: false as const,
      workOrderId,
      branchId: Number(wo.branchId),
      status: wo.status,
      version: Number(wo.version),
      invoiceId,
      ineligibleReason: err instanceof Error ? err.message : "الفترة المحاسبية للفاتورة مقفلة",
      netPaid: "0.00",
      heldDeliveryFee: "0.00",
      heldCashDeliveryFee: "0.00",
      priorCompletedOut: "0.00",
      priorPendingOut: "0.00",
      refundSources: [] as WorkOrderRefundSourcePlan[],
      openReceptionShifts: [],
      consignment: null,
    };
  }
  const evidence = await reverseEvidence(tx, { workOrderId, invoiceId, deposit: wo.deposit, lock: false });
  const invHeldMap = await loadInvoiceDeliveryFeeHeldTx(tx, [invoiceId], { lock: false });
  const invHeldTotal = invHeldMap.get(invoiceId) ?? money(0);
  const woHeldFee = await workOrderFeeHeldNet(tx, workOrderId);
  const invFeeStats = await invoiceFeeHeldStatsTx(tx, invoiceId);
  const heldDeliveryFee = round2(Decimal.max(woHeldFee.plus(invFeeStats.net), invHeldTotal)).toFixed(2);
  const heldCashDeliveryFee = round2((await workOrderFeeHeldCashNet(tx, workOrderId)).plus(invFeeStats.cashNet)).toFixed(2);
  const openReceptionShifts = await tx
    .select({ id: shifts.id, userId: shifts.userId, userName: users.name, openingBalance: shifts.openingBalance })
    .from(shifts)
    .innerJoin(users, eq(users.id, shifts.userId))
    .where(and(eq(shifts.branchId, Number(wo.branchId)), eq(shifts.status, "OPEN"), eq(shifts.shiftType, "RECEPTION")));
  let consignmentRows = await tx.select({
    id: deliveryConsignments.id,
    number: deliveryConsignments.consignmentNumber,
    status: deliveryConsignments.status,
    parcelStatus: deliveryConsignments.parcelStatus,
    moneyStatus: deliveryConsignments.moneyStatus,
    invoiceId: deliveryConsignments.invoiceId,
  }).from(deliveryConsignments)
    .where(eq(deliveryConsignments.workOrderId, workOrderId))
    .orderBy(desc(deliveryConsignments.id))
    .limit(1);
  if (!consignmentRows.length) {
    consignmentRows = await tx.select({
      id: deliveryConsignments.id,
      number: deliveryConsignments.consignmentNumber,
      status: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      invoiceId: deliveryConsignments.invoiceId,
    }).from(deliveryConsignments)
      .where(eq(deliveryConsignments.invoiceId, invoiceId))
      .orderBy(desc(deliveryConsignments.id))
      .limit(1);
  }
  const consignment = consignmentRows.length > 0 ? consignmentRows[0]! : null;
  const mappedShifts = await Promise.all(
    openReceptionShifts.map(async (shift) => {
      const liveCash = round2(
        await computeDrawerCashBalance(tx, Number(shift.id), shift.openingBalance ?? "0"),
      );
      return {
        id: Number(shift.id),
        userId: Number(shift.userId),
        userName: shift.userName,
        expectedCash: toDbMoney(liveCash),
      };
    }),
  );
  const mappedConsignment = consignment ? {
    id: Number(consignment.id), number: consignment.number, status: consignment.status,
    parcelStatus: consignment.parcelStatus, moneyStatus: consignment.moneyStatus,
    invoiceId: Number(consignment.invoiceId),
  } : null;
  if (evidence.unsupportedMethods.length > 0 || evidence.chargeState.nonCashRefundSources.length > 0) {
    return {
      eligible: false as const,
      workOrderId,
      branchId: Number(wo.branchId),
      status: wo.status,
      version: Number(wo.version),
      invoiceId,
      ineligibleReason:
        evidence.unsupportedMethods.length > 0
          ? "يتضمن المقبوض سند صيرفة EXCHANGE لا يملك قناة رد عميل موثقة؛ سوِّ السند أولاً"
          : NON_CASH_EXTRA_CHARGE_REVERSAL_REASON,
      netPaid: evidence.netPaid.toFixed(2),
      heldDeliveryFee,
      heldCashDeliveryFee,
      priorCompletedOut: evidence.completedOut.toFixed(2),
      priorPendingOut: evidence.pendingOut.toFixed(2),
      refundSources: [] as WorkOrderRefundSourcePlan[],
      openReceptionShifts: mappedShifts,
      consignment: mappedConsignment,
    };
  }
  return {
    eligible: true as const,
    workOrderId,
    branchId: Number(wo.branchId),
    status: wo.status,
    version: Number(wo.version),
    invoiceId,
    netPaid: evidence.netPaid.toFixed(2),
    heldDeliveryFee,
    heldCashDeliveryFee,
    priorCompletedOut: evidence.completedOut.toFixed(2),
    priorPendingOut: evidence.pendingOut.toFixed(2),
    refundSources: evidence.plans,
    openReceptionShifts: mappedShifts,
    consignment: mappedConsignment,
  };
}

export async function getWorkOrderReverseDeliveryPreflight(workOrderId: number, actor: Actor & { role?: string }) {
  return withTx((tx) => getWorkOrderReverseDeliveryPreflightInTx(tx, workOrderId, actor), { gate: "NONE" });
}

export async function computeWorkOrderInvoiceNetPaidInTx(
  tx: Tx,
  workOrderId: number,
  invoiceId: number,
  deposit: string | null,
): Promise<string> {
  return (await reverseEvidence(tx, { workOrderId, invoiceId, deposit, lock: true })).netPaid.toFixed(2);
}

/**
 * مصدرُ الردّ النقديّ المقفول لعكس التسليم:
 *  · درجٌ صريح (`refundShiftId`) ⇒ يجب أن يكون وردية استقبالٍ مفتوحة؛
 *  · بلا تحديد ووردية استقبالٍ واحدة مفتوحة ⇒ هي؛ وأكثرُ من واحدة ⇒ يلزم التحديد؛
 *  · ⭐ **بلا أيّ وردية استقبال مفتوحة** (م٢ ق١٠ — المفتاحُ الناقص): كان هذا باباً مسدوداً يُسقط
 *    اعتمادَ العكس ويُبقي مالَ الزبون محتجَزاً. الآن يخرج الردُّ من **الخزينة** بصفة المعتمِد
 *    (مدير/أدمن) تحت استثناء `WORK_ORDER_REVERSE_DELIVERY_COMPENSATION` — والدرجُ الصريح يفوز دائماً.
 */
async function resolveLockedReceptionCashSource(
  tx: Tx,
  branchId: number,
  explicitShiftId: number | null,
  actor: Actor & { role?: string },
  forceTreasury = false,
): Promise<{ shiftId: number | null; cashBucket: "DRAWER" | "TREASURY" }> {
  if (forceTreasury) {
    if (!actorMayDrawFromTreasury(actor)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر الصرف من الخزينة الإدارية",
          why: "الصرف المباشر من الخزينة الإدارية يتطلب صلاحية مدير فرع أو مسؤول نظام",
          doThis: "اختر وردية استقبال مفتوحة للرد من الدرج أو اطلب اعتماد المدير للصرف من الخزينة",
        }),
      });
    }
    assertTreasuryOutException("WORK_ORDER_REVERSE_DELIVERY_COMPENSATION");
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId, shiftId: null, cashBucket: "TREASURY", paymentMethod: "CASH",
      status: "COMPLETED", approvalStatus: "APPROVED",
    });
    return { shiftId: null, cashBucket: "TREASURY" };
  }
  const open = await tx.select({ id: shifts.id }).from(shifts)
    .where(and(eq(shifts.branchId, branchId), eq(shifts.status, "OPEN"), eq(shifts.shiftType, "RECEPTION")));
  const chosen = explicitShiftId != null
    ? open.find((row) => Number(row.id) === explicitShiftId)
    : open.length === 1 ? open[0] : null;
  if (!chosen) {
    if (open.length === 0 && explicitShiftId == null && actorMayDrawFromTreasury(actor)) {
      assertTreasuryOutException("WORK_ORDER_REVERSE_DELIVERY_COMPENSATION");
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId, shiftId: null, cashBucket: "TREASURY", paymentMethod: "CASH",
        status: "COMPLETED", approvalStatus: "APPROVED",
      });
      return { shiftId: null, cashBucket: "TREASURY" };
    }
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: open.length > 1
        ? "توجد عدة ورديات RECEPTION مفتوحة؛ حدّد درج الاسترداد النقدي صراحةً"
        : "لا توجد وردية RECEPTION مفتوحة لهذا الاسترداد النقدي",
    });
  }
  const shiftId = Number(chosen.id);
  await lockMaterializedCashReceiptSourceForWrite(tx, {
    branchId, shiftId, cashBucket: "DRAWER", paymentMethod: "CASH",
    status: "COMPLETED", approvalStatus: "APPROVED",
  });
  return { shiftId, cashBucket: "DRAWER" };
}

/**
 * طورُ أقفال الاعتماد بلا أي أثر مالي: مصدر النقد/الإيصالات أولاً ثم أمر الشغل.
 * يسبق قفل workOrderControlRequests كي لا ينشأ اتجاه request → cash المقابل لمسارات النقد.
 */
export async function lockReverseDeliveryApprovalResourcesInTx(
  tx: Tx,
  input: ReverseWorkOrderDeliveryInput,
  actor: Actor & { role?: string },
): Promise<ReverseDeliveryApprovalLocks> {
  const requestedPlans = normalizedPlans(input.refundSources);
  const hint = (await tx.select({ branchId: workOrders.branchId, invoiceId: workOrders.invoiceId })
    .from(workOrders).where(eq(workOrders.id, Number(input.workOrderId))).limit(1))[0];
  if (!hint) throw new TRPCError({ code: "NOT_FOUND", message: "طلب الخدمة غير موجود" });
  let invCashFeeNet = money(0);
  if (input.reopen !== true && hint.invoiceId != null) {
    const [latestCn] = await tx
      .select({ feeSettledAt: deliveryConsignments.feeSettledAt })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.invoiceId, Number(hint.invoiceId)))
      .orderBy(desc(deliveryConsignments.id))
      .limit(1);
    if (!latestCn || latestCn.feeSettledAt == null) {
      invCashFeeNet = (await invoiceFeeHeldStatsTx(tx, Number(hint.invoiceId))).cashNet;
    }
  }
  const hasCashFeeRefund =
    input.reopen !== true &&
    ((await workOrderFeeHeldCashNet(tx, Number(input.workOrderId))).gt(0) || invCashFeeNet.gt(0));
  const hasCashExtraChargeRefund =
    hint.invoiceId != null &&
    (
      await loadWorkOrderInvoiceChargeStateTx(tx, Number(hint.invoiceId), false)
    ).hasCashRefundNeeded;
  const preserveDeposit = input.reopen === true && input.preserveDepositAsLiability === true;
  const cashSource =
    (!preserveDeposit && requestedPlans.some((plan) => plan.refundMethod === "CASH")) ||
    hasCashFeeRefund ||
    hasCashExtraChargeRefund
      ? await resolveLockedReceptionCashSource(
          tx,
          Number(hint.branchId),
          input.refundShiftId ?? null,
          actor,
          input.forceTreasury === true,
        )
      : null;
  if (hint.invoiceId != null) {
    await reverseEvidence(tx, {
      workOrderId: Number(input.workOrderId),
      invoiceId: Number(hint.invoiceId),
      deposit: null,
      lock: true,
    });
  }
  if (input.reopen !== true && input.materials && input.materials.length > 0) {
    const matRows = await tx
      .select({ variantId: workOrderMaterials.variantId })
      .from(workOrderMaterials)
      .where(eq(workOrderMaterials.workOrderId, Number(input.workOrderId)));
    const matVids = Array.from(new Set(matRows.map((m) => Number(m.variantId)))).sort(
      (a, b) => a - b,
    );
    if (matVids.length > 0) {
      await lockEconomicInventoryScope(tx, matVids);
    }
  }
  const workOrder = await loadWorkOrder(tx, Number(input.workOrderId));
  assertWorkOrderBranch(workOrder, actor);
  return { workOrder, cashShiftId: cashSource?.shiftId ?? null, cashBucket: cashSource?.cashBucket ?? null };
}

function assertSettledConsignmentOrNone(consignment: typeof deliveryConsignments.$inferSelect | undefined): void {
  if (!consignment) return;
  if (consignment.status === "CANCELLED" && consignment.parcelStatus === "CANCELLED") return;
  if (
    consignment.status === "RETURNED" &&
    consignment.parcelStatus === "RETURNED" &&
    (consignment.moneyStatus === "CANCELLED" ||
      consignment.moneyStatus === "SETTLED" ||
      consignment.moneyStatus === "NOT_APPLICABLE")
  ) {
    return;
  }
  const settled = consignment.status === "DELIVERED"
    && consignment.parcelStatus === "DELIVERED"
    && (consignment.moneyStatus === "SETTLED" || consignment.moneyStatus === "NOT_APPLICABLE");
  if (!settled) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `الإرسالية ${consignment.consignmentNumber} ما زالت حيّة (${consignment.parcelStatus}/${consignment.moneyStatus})؛ أكمل التسليم والتسوية أو الاسترجاع التشغيلي أولاً`,
    });
  }
}

/** يُستدعى حصراً من اعتماد طلب التحكم داخل المعاملة نفسها. */
export async function reverseWorkOrderDeliveryInTx(
  tx: Tx,
  input: ReverseWorkOrderDeliveryInput,
  actor: Actor & { role?: string },
  control: ApprovedReverseDeliveryControl,
  approvalLocks?: ReverseDeliveryApprovalLocks,
) {
  const workOrderId = Number(input.workOrderId);
  const expectedVersion = Number(input.expectedVersion);
  const reason = input.reason.trim();
  const clientRequestId = input.clientRequestId.trim();
  const requestedPlans = normalizedPlans(input.refundSources);
  if (!Number.isInteger(control.approvedControlRequestId) || control.approvedControlRequestId <= 0) {
    throw new TRPCError({ code: "FORBIDDEN", message: "عكس التسليم يتطلب طلب تحكم معتمداً" });
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion <= 0 || reason.length < 3 || reason.length > 500 || !clientRequestId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "نسخة الأمر وسبب العكس ومفتاحه مطلوبة" });
  }
  const preserveDeposit = input.reopen === true && input.preserveDepositAsLiability === true;
  const fingerprint = idempotencyHash({
    workOrderId, expectedVersion, reason, reopen: input.reopen === true,
    ...(preserveDeposit ? { preserveDepositAsLiability: true } : {}),
    ...(input.reopenTargetStatus ? { reopenTargetStatus: input.reopenTargetStatus } : {}),
    ...(input.postReopenEdit ? { postReopenEdit: input.postReopenEdit } : {}),
    refundShiftId: input.refundShiftId ?? null,
    ...(input.forceTreasury ? { forceTreasury: true } : {}),
    ...(input.materials && input.materials.length > 0 ? { materials: input.materials } : {}),
    refundSources: requestedPlans,
    approvedControlRequestId: control.approvedControlRequestId,
  });
  const replayInvoiceId = await checkIdempotency(
    tx, "workOrder.reverseDelivery", clientRequestId, fingerprint, { requireStoredHash: true },
  );
  if (replayInvoiceId != null) {
    const replayInvoice = (await tx.select({ total: invoices.total, paidAmount: invoices.paidAmount })
      .from(invoices).where(eq(invoices.id, replayInvoiceId)).limit(1))[0];
    const replayRefunds = await tx.select({ id: receipts.id, amount: receipts.amount, status: receipts.status })
      .from(receipts)
      .where(and(
        eq(receipts.invoiceId, replayInvoiceId),
        eq(receipts.direction, "OUT"),
        like(receipts.internalNote, `%:${control.approvedControlRequestId}`),
      ));
    return {
      workOrderId, invoiceId: replayInvoiceId, replayed: true as const,
      reversedTotal: round2(money(replayInvoice?.total ?? "0")).toFixed(2),
      refundedTotal: round2(replayRefunds.reduce((sum, row) => sum.plus(money(row.amount)), money(0))).toFixed(2),
      paidAmount: round2(money(replayInvoice?.paidAmount ?? "0")).toFixed(2),
      pendingRefundReceiptIds: replayRefunds.filter((row) => row.status === "PENDING").map((row) => Number(row.id)),
      status: input.reopen === true ? "READY" as const : "CANCELLED" as const,
    };
  }

  const locked = approvalLocks ?? await lockReverseDeliveryApprovalResourcesInTx(tx, input, actor);
  const cashShiftId = locked.cashShiftId;
  const cashBucket = locked.cashBucket;
  const wo = locked.workOrder;
  if (Number(wo.version) !== expectedVersion) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت نسخة أمر الشغل قبل اعتماد العكس" });
  }
  if ((wo.status !== "DELIVERED" && wo.status !== "READY") || wo.invoiceId == null) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "العكس لأمرٍ مفوتر (مُسلَّم أو جاهز للتسليم) فقط" });
  }
  const invoiceId = Number(wo.invoiceId);
  const inv = (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).for("update").limit(1))[0];
  if (inv) await assertNoActiveAftercareForInvoiceTx(tx, inv.id);
  if (!inv || inv.sourceType !== "WORKORDER") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "فاتورة أمر الشغل غير موجودة أو ليست من منشأ WORKORDER" });
  }
  // عكس التسليم يغيّر حالة الفاتورة وبنودها وأمر الشغل والإرسالية؛ لذلك لا يكفي أن
  // يكون قيد العكس الجديد في يوم مفتوح. يجب أن تبقى فترة الحقيقة الأصلية نفسها
  // مفتوحة، وإلا صار المستند المقفل يتغير بعد إصدار شهادة الشهر.
  await assertPeriodOpen(tx, inv.invoiceDate);
  if (wo.deliveredAt) await assertPeriodOpen(tx, wo.deliveredAt);
  if (inv.status === "RETURNED" || inv.status === "CANCELLED" || inv.status === "SUPERSEDED") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "فاتورة أمر الشغل معكوسة أو ملغاة سلفاً" });
  }
  const evidence = await reverseEvidence(tx, { workOrderId, invoiceId, deposit: wo.deposit, lock: true });
  if (evidence.unsupportedMethods.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "يتضمن المقبوض سند صيرفة EXCHANGE لا يملك قناة رد عميل موثقة؛ سوِّ السند أولاً",
    });
  }
  if (evidence.chargeState.nonCashRefundSources.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر عكس تسليم أمر الشغل",
        why: "يتضمن الأمر أجوراً إضافية مقبوضة بوسيلة غير نقدية لم تُردّ بعد",
        doThis: "افتح سجل الأجور الإضافية ونفّذ الردّ بمرجع المزود أولاً ثم أعد العكس",
      }),
    });
  }
  if (idempotencyHash(evidence.plans) !== idempotencyHash(requestedPlans)) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت مصادر الرد أو مبالغها بعد الطلب؛ افتح طلب عكس جديداً" });
  }

  let consignment = (await tx.select().from(deliveryConsignments)
    .where(eq(deliveryConsignments.workOrderId, workOrderId))
    .orderBy(desc(deliveryConsignments.id))
    .for("update").limit(1))[0];
  if (!consignment) {
    consignment = (await tx.select().from(deliveryConsignments)
      .where(eq(deliveryConsignments.invoiceId, invoiceId))
      .orderBy(desc(deliveryConsignments.id))
      .for("update").limit(1))[0];
  }
  assertSettledConsignmentOrNone(consignment);
  if (consignment && Number(consignment.invoiceId) !== invoiceId) {
    throw new TRPCError({ code: "CONFLICT", message: "الإرسالية المستقرة لا ترتبط بفاتورة أمر الشغل الحالية" });
  }
  if (
    !actor.isOwner &&
    actor.role !== "admin" &&
    (Number(wo.createdBy ?? 0) === actor.userId || Number(wo.assignedTo ?? 0) === actor.userId)
  ) {
    throw new TRPCError({ code: "FORBIDDEN", message: "منشئ الأمر أو الفنّي المسند إليه لا يعتمد عكس تسليمه" });
  }

  // ═══ قفلُ جهة التوصيل وحسابُ العجز غير النقديّ المفتوح (FIFO) قبل محرّك العكس ═══
  // يلتزم بترتيب الأقفال الكلّي: Delivery subledgers (deliveryParties -> deliveryLedgerEntries)
  // قبل كتابة receipts / accountingEntries في محرّك العكس.
  let shortfallCustody: WorkOrderShortfallCustodyPlan | null = null;
  if (consignment && consignment.partyId != null) {
    const cnId = Number(consignment.id);
    const partyId = Number(consignment.partyId);
    const cnBranchId = Number(consignment.branchId ?? wo.branchId);
    const cappedInvoicePaid = Decimal.min(
      money(inv.total),
      money(inv.paidAmount ?? "0"),
    );
    const nonCashSettledGap = round2(
      Decimal.max(
        0,
        cappedInvoicePaid.minus(round2(evidence.netPaid.plus(evidence.completedOut))),
      ),
    );
    if (nonCashSettledGap.gt(0)) {
      const [lockedParty] = await tx
        .select({ currentBalance: deliveryParties.currentBalance })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, partyId))
        .for("update")
        .limit(1);
      const partyStoredBalance = round2(
        Decimal.max(0, money(lockedParty?.currentBalance ?? "0")),
      );
      if (partyStoredBalance.gt(0)) {
        const partyShortfallRows = await tx
          .select({
            id: deliveryLedgerEntries.id,
            consignmentId: deliveryLedgerEntries.consignmentId,
            remittanceId: deliveryLedgerEntries.remittanceId,
            entryType: deliveryLedgerEntries.entryType,
            amount: deliveryLedgerEntries.amount,
          })
          .from(deliveryLedgerEntries)
          .where(
            and(
              eq(deliveryLedgerEntries.partyId, partyId),
              inArray(deliveryLedgerEntries.entryType, [
                "SHORTFALL_ASSIGNED",
                "SHORTFALL_SETTLED",
              ]),
              effectiveDeliveryLedgerEntrySql(),
            ),
          )
          .orderBy(asc(deliveryLedgerEntries.id))
          .for("update");

        interface ShortfallBucket {
          id: number;
          consignmentId: number | null;
          remittanceId: number | null;
          remaining: Decimal;
        }
        const buckets: ShortfallBucket[] = [];
        const targetedSettlements: Array<{
          consignmentId: number | null;
          remittanceId: number | null;
          amount: Decimal;
        }> = [];
        let unallocatedSettled = money(0);

        for (const row of partyShortfallRows) {
          const amt = round2(Decimal.max(0, money(row.amount ?? "0")));
          if (amt.isZero()) continue;
          const rowCnId = row.consignmentId == null ? null : Number(row.consignmentId);
          const rowRemitId = row.remittanceId == null ? null : Number(row.remittanceId);
          if (row.entryType === "SHORTFALL_ASSIGNED") {
            buckets.push({
              id: Number(row.id),
              consignmentId: rowCnId,
              remittanceId: rowRemitId,
              remaining: amt,
            });
          } else if (rowCnId != null || rowRemitId != null) {
            targetedSettlements.push({
              consignmentId: rowCnId,
              remittanceId: rowRemitId,
              amount: amt,
            });
          } else {
            unallocatedSettled = round2(unallocatedSettled.plus(amt));
          }
        }

        // ١) التسويات الموجّهة لإرساليةٍ أو توريدٍ بعينه تُستهلك من دلوها أوّلاً
        for (const s of targetedSettlements) {
          let left = s.amount;
          if (s.consignmentId != null) {
            for (const b of buckets) {
              if (left.lte(0)) break;
              if (b.consignmentId !== s.consignmentId || b.remaining.lte(0)) continue;
              const take = round2(Decimal.min(b.remaining, left));
              b.remaining = round2(b.remaining.minus(take));
              left = round2(left.minus(take));
            }
          }
          if (left.gt(0) && s.remittanceId != null) {
            for (const b of buckets) {
              if (left.lte(0)) break;
              if (b.consignmentId != null || b.remittanceId !== s.remittanceId || b.remaining.lte(0)) continue;
              const take = round2(Decimal.min(b.remaining, left));
              b.remaining = round2(b.remaining.minus(take));
              left = round2(left.minus(take));
            }
          }
          if (left.gt(0)) {
            unallocatedSettled = round2(unallocatedSettled.plus(left));
          }
        }

        // ٢) التسويات العامّة على حساب المندوب (delivery.settle / convertShortfallToAdvance) تُطبَّق FIFO (id ASC)
        for (const b of buckets) {
          if (unallocatedSettled.lte(0)) break;
          if (b.remaining.lte(0)) continue;
          const take = round2(Decimal.min(b.remaining, unallocatedSettled));
          b.remaining = round2(b.remaining.minus(take));
          unallocatedSettled = round2(unallocatedSettled.minus(take));
        }

        const cnDirectUnsettled = round2(
          buckets
            .filter((b) => b.consignmentId === cnId)
            .reduce((acc, b) => acc.plus(b.remaining), money(0)),
        );
        let remitUnsettled = money(0);
        let matchedRemittanceId: number | null = null;
        if (cnDirectUnsettled.lt(nonCashSettledGap)) {
          const remitLines = await tx
            .select({
              remittanceId: deliveryRemittanceLines.remittanceId,
              grossApplied: deliveryRemittanceLines.grossApplied,
              feeOffset: deliveryRemittanceLines.feeOffset,
              writtenOffAmount: deliveryRemittanceLines.writtenOffAmount,
              cashReceived: deliveryRemittanceLines.cashReceived,
            })
            .from(deliveryRemittanceLines)
            .where(eq(deliveryRemittanceLines.consignmentId, cnId))
            .orderBy(asc(deliveryRemittanceLines.id))
            .for("update");
          for (const rl of remitLines) {
            const lineShortfall = round2(
              Decimal.max(
                0,
                money(rl.grossApplied ?? "0")
                  .minus(money(rl.feeOffset ?? "0"))
                  .minus(money(rl.writtenOffAmount ?? "0"))
                  .minus(money(rl.cashReceived ?? "0")),
              ),
            );
            if (lineShortfall.lte(0)) continue;
            const rId = Number(rl.remittanceId);
            let lineLeft = lineShortfall;
            for (const b of buckets) {
              if (lineLeft.lte(0)) break;
              if (b.consignmentId != null || b.remittanceId !== rId || b.remaining.lte(0)) continue;
              const take = round2(Decimal.min(b.remaining, lineLeft));
              b.remaining = round2(b.remaining.minus(take));
              lineLeft = round2(lineLeft.minus(take));
              remitUnsettled = round2(remitUnsettled.plus(take));
              matchedRemittanceId ??= rId;
            }
          }
        }

        const reversedShortfall = round2(
          Decimal.min(
            nonCashSettledGap,
            round2(cnDirectUnsettled.plus(remitUnsettled)),
            partyStoredBalance,
          ),
        );
        if (reversedShortfall.gt(0)) {
          shortfallCustody = {
            consignmentId: cnId,
            remittanceId: matchedRemittanceId,
            partyId,
            branchId: cnBranchId,
            amount: reversedShortfall,
          };
        }
      }
    }
  }

  /**
   * ═══ ق٧ — الأثرُ الماليّ كلُّه عبر محرّك العكس (م٢) ═══
   * قيدُ العكس (RETURN_SALE_FLEX_WORKORDER + هدرُ الخامة عند الإقفال) · إسقاطُ غير المسدَّد من
   * الذمّة · عكسُ عجز التوصيل المفتوح (DELIVERY_CUSTODY) · ردُّ المقبوضات مصدراً مصدراً (نقدٌ
   * فوريّ / سندٌ معلَّق) — كلُّها منفّذون في `server/services/reversal/executors/workOrderDelivery.ts`،
   * والسجلُّ يُصالَح من الحقيقة أوّلاً ويُفرض عليه Σ = 0 لما عُكس كاملاً. هنا تبقى حالةُ الفاتورة والأمر والإرسالية والأحداث.
   */
  const effects = await reverseWorkOrderDeliveryEffectsInTx(tx, {
    wo, inv,
    netPaid: evidence.netPaid, completedOut: evidence.completedOut,
    sources: evidence.remaining.map((source) => ({
      receiptId: source.receiptId,
      amount: evidence.sources.find((s) => s.receiptId === source.receiptId)?.amount ?? source.amount,
      method: source.method,
      remaining: source.amount,
    })),
    plans: requestedPlans,
    shortfallCustody,
    cashShiftId,
    cashBucket,
    approvedControlRequestId: control.approvedControlRequestId,
    reopen: input.reopen === true,
    preserveDepositAsLiability: preserveDeposit,
    ...(input.materials && input.materials.length > 0 ? { materials: input.materials } : {}),
    reason,
  }, actor);
  const total = effects.total;
  const immediateCashRefund = effects.immediateCashRefund;
  const pendingRefundReceiptIds = effects.pendingRefundReceiptIds;

  const reversedShortfallAmount = round2(shortfallCustody?.amount ?? money(0));
  const unreversedCourierPaid = round2(
    Decimal.max(
      0,
      Decimal.min(money(inv.total), money(inv.paidAmount ?? "0")).minus(
        round2(
          evidence.netPaid
            .plus(evidence.completedOut)
            .plus(reversedShortfallAmount),
        ),
      ),
    ),
  );
  const paidAfterImmediate = round2(
    evidence.netPaid.minus(immediateCashRefund).plus(unreversedCourierPaid),
  );
  if (paidAfterImmediate.lt(0)) throw new TRPCError({ code: "CONFLICT", message: "الرد النقدي يتجاوز صافي المقبوض المثبت" });
  await tx.update(invoices).set({
    status: "RETURNED", returnedTotal: toDbMoney(total), paidAmount: toDbMoney(paidAfterImmediate),
    notes: `${inv.notes ? `${inv.notes} · ` : ""}عُكس التسليم: ${reason}`,
  }).where(eq(invoices.id, invoiceId));
  await tx.update(invoiceItems).set({
    returnedBaseQuantity: sql`${invoiceItems.baseQuantity}`,
    returnedRestockedBaseQuantity: 0,
  }).where(eq(invoiceItems.invoiceId, invoiceId));
  await transferCustomerReceiptAllocationsTx(tx, invoiceId, invoiceId, money(0), {
    actor,
    requestKey: clientRequestId,
    unwindInterbranchReleased: true,
  });
  await releaseHistoricalCreditOnInvoiceCancelTx(tx, {
    invoiceId,
    customerId: inv.customerId == null ? null : Number(inv.customerId),
    branchId: Number(inv.branchId),
    actor,
    requestKey: clientRequestId,
  });

  const reversedAt = new Date();
  if (consignment) {
    const wasDelivered = consignment.status === "DELIVERED";
    if (!wasDelivered) {
      await reverseAutoOffsetShopDeliveryFeeTx(tx, {
        consignmentId: Number(consignment.id),
        actor: {
          userId: actor.userId,
          branchId: Number(consignment.branchId ?? wo.branchId),
          role: actor.role ?? "admin",
        },
        operationKey: `workOrder.reverseDelivery:${clientRequestId}`,
        reason,
      });
    }
    await tx.update(deliveryConsignments).set({
      status: "RETURNED", parcelStatus: "RETURNED", moneyStatus: "CANCELLED",
      returnedAt: reversedAt, settledAt: reversedAt,
      returnDeclaredAt: null, returnDeclaredBy: null, returnDeclaredReason: null,
    }).where(eq(deliveryConsignments.id, Number(consignment.id)));
    if (
      wasDelivered &&
      consignment.partyId != null &&
      consignment.moneyStatus !== "SETTLED" &&
      money(consignment.codAmount ?? "0").gt(0)
    ) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${Number(consignment.id)}:COD_RELEASED:WO_REVERSED:${invoiceId}`,
        partyId: Number(consignment.partyId),
        consignmentId: Number(consignment.id),
        branchId: Number(consignment.branchId ?? wo.branchId),
        entryType: "COD_RELEASED",
        amount: toDbMoney(money(consignment.codAmount ?? "0")),
        notes: `عكس تسليم أمر الشغل #${workOrderId}: ${reason}`,
        actorUserId: actor.userId,
        occurredAt: reversedAt,
      });
    }
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${Number(consignment.id)}:WO_REVERSED:${invoiceId}`,
      consignmentId: Number(consignment.id), eventType: "RETURNED",
      fromParcelStatus: consignment.parcelStatus, toParcelStatus: "RETURNED",
      fromMoneyStatus: consignment.moneyStatus, toMoneyStatus: "CANCELLED",
      actorUserId: actor.userId,
      payload: {
        invoiceId,
        workOrderId,
        workOrderDisposition:
          input.reopen === true ? "RETURN_TO_READY" : "CANCEL_FINAL",
        reason,
        approvedControlRequestId: control.approvedControlRequestId,
      },
    });
  }
  await detachWorkOrderFromOpenFulfillmentRequestsTx(tx, {
    workOrderId,
    invoiceId,
    actorUserId: actor.userId,
    reason: `عكس فاتورة أمر الشغل: ${reason}`,
  });
  if (evidence.chargeState.charges.length > 0) {
    const chargesById = new Map(
      evidence.chargeState.charges.map((c) => [c.id, { ...c }]),
    );
    const chargeReason = `عكس تسليم أمر الشغل #${wo.orderNumber}: ${reason}`;
    for (const origPay of evidence.chargeState.payments) {
      if (origPay.kind !== "COLLECTION" && origPay.kind !== "COURIER_REMITTANCE")
        continue;
      if (origPay.receiptId == null) continue;
      const charge = chargesById.get(origPay.chargeId);
      if (!charge) continue;
      const origNet = round2(
        Decimal.max(
          0,
          money(origPay.amount).minus(
            evidence.chargeState.refundedByOrigPaymentId.get(origPay.id) ??
              money(0),
          ),
        ),
      );
      if (!origNet.gt(0)) continue;
      if (
        cashBucket == null ||
        (cashBucket === "DRAWER" && cashShiftId == null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `تعذّر ردّ مقبوض الأجر الإضافي لأمر الشغل ${wo.orderNumber} نقداً`,
            why: "مصدر درج الرد النقدي غير مقفل",
            doThis: "أعد اعتماد الطلب مع تحديد وردية الاستقبال المفتوحة أو الخزينة",
          }),
        });
      }
      if (cashBucket === "TREASURY") {
        assertTreasuryOutException("WORK_ORDER_REVERSE_DELIVERY_COMPENSATION");
      }
      await refundFulfillmentChargeInTx(
        tx,
        {
          id: charge.id,
          expectedVersion: charge.version,
          originalPaymentId: origPay.id,
          amount: toDbMoney(origNet),
          reason: chargeReason,
          reference: null,
          tenderOverride: {
            method: "CASH",
            cashBucket,
            shiftId: cashShiftId,
            reference: null,
          },
          skipBranchCheck: true,
          skipDrawerOwnerCheck: true,
          skipTreasuryAuthorization: cashBucket === "TREASURY",
          clientRequestId: `WO-REV-CHG:${workOrderId}:${invoiceId}:P:${origPay.id}`,
        },
        actor,
      );
      charge.version += 1;
      charge.refundedAmount = toDbMoney(
        money(charge.refundedAmount).plus(origNet),
      );
    }
    if (consignment) {
      const remittedOnChargeMap = new Map<number, Decimal>();
      for (const p of evidence.chargeState.payments) {
        if (p.kind !== "COURIER_REMITTANCE") continue;
        remittedOnChargeMap.set(
          p.chargeId,
          (remittedOnChargeMap.get(p.chargeId) ?? money(0)).plus(
            money(p.amount),
          ),
        );
      }
      const remainingRemitToAllocate = new Map(remittedOnChargeMap);
      for (const collPay of evidence.chargeState.payments) {
        if (collPay.kind !== "COURIER_COLLECTION") continue;
        const charge = chargesById.get(collPay.chargeId);
        if (!charge) continue;
        const alreadyRefunded =
          evidence.chargeState.refundedByOrigPaymentId.get(collPay.id) ??
          money(0);
        let collLeft = Decimal.max(
          0,
          money(collPay.amount).minus(alreadyRefunded),
        );
        const remitLeft =
          remainingRemitToAllocate.get(collPay.chargeId) ?? money(0);
        const absorbedByRemit = Decimal.min(collLeft, remitLeft);
        collLeft = collLeft.minus(absorbedByRemit);
        remainingRemitToAllocate.set(
          collPay.chargeId,
          remitLeft.minus(absorbedByRemit),
        );
        const netChargeRemaining = Decimal.max(
          0,
          money(charge.paidAmount).minus(money(charge.refundedAmount)),
        );
        const unremittedToRelease = round2(
          Decimal.min(collLeft, netChargeRemaining),
        );
        if (!unremittedToRelease.gt(0)) continue;
        await releaseUnremittedCourierCollectionOnCancelTx(
          tx,
          {
            id: charge.id,
            originalPaymentId: collPay.id,
            consignmentId: collPay.consignmentId ?? null,
            partyId: collPay.partyId ?? null,
            amount: toDbMoney(unremittedToRelease),
            reason: chargeReason,
            clientRequestId: `WO-REV-CHG-CR:${workOrderId}:${invoiceId}:P:${collPay.id}`,
            skipBranchCheck: true,
          },
          actor,
        );
        charge.version += 1;
        charge.refundedAmount = toDbMoney(
          money(charge.refundedAmount).plus(unremittedToRelease),
        );
      }
    }
    for (const charge of evidence.chargeState.charges) {
      await cancelUnpaidInvoiceChargeInTx(
        tx,
        {
          id: charge.id,
          reason: chargeReason,
          skipBranchCheck: true,
        },
        actor,
      );
    }
  }
  if (input.reopen !== true) {
    const heldFee = await workOrderFeeHeldNet(tx, workOrderId);
    if (heldFee.gt(0)) {
      const makerId =
        control.requestedByUserId != null &&
        Number(control.requestedByUserId) > 0 &&
        Number(control.requestedByUserId) !== actor.userId
          ? Number(control.requestedByUserId)
          : actor.userId;
      const woFeeRes = await refundWorkOrderDeliveryFeeHeld(tx, {
        workOrderId,
        invoiceId,
        branchId: Number(wo.branchId),
        actor: makerId === actor.userId ? actor : { ...actor, userId: makerId, isOwner: false },
        refundShiftId: cashShiftId,
        cashBucket,
        approvedByManagerId: actor.userId,
        reason: `رد أمانة أجرة توصيل بعد عكس وإلغاء أمر الشغل #${wo.orderNumber}`,
      });
      if (woFeeRes.pendingReceiptIds?.length) {
        pendingRefundReceiptIds.push(...woFeeRes.pendingReceiptIds);
      }
    }
    const pendingWoOut = await workOrderPendingFeeOutTotalTx(tx, workOrderId);
    const invFeeStats = await invoiceFeeHeldStatsTx(tx, invoiceId, { lock: true });
    const invHeldMapRemaining =
      (await loadInvoiceDeliveryFeeHeldTx(tx, [invoiceId])).get(invoiceId) ?? money(0);
    const invHeldRemaining = round2(
      Decimal.max(0, invHeldMapRemaining.minus(pendingWoOut).minus(invFeeStats.pendingOutNet)),
    );
    if (invFeeStats.remainingNet.gt(0) && invHeldRemaining.gt(0)) {
      if (pendingWoOut.isZero()) {
        const feeRefundRes = await refundHeldInvoiceFeeTx(
          tx,
          {
            invoiceId,
            workOrderId,
            branchId: Number(wo.branchId),
            ...(consignment
              ? {
                  consignmentId: Number(consignment.id),
                  consignmentNumber: consignment.consignmentNumber,
                  feeSettledAt: consignment.feeSettledAt,
                  consignment,
                }
              : {}),
            sourceNumber: inv.invoiceNumber,
            reason: `رد أمانة أجرة توصيل الفاتورة بعد عكس وإلغاء أمر الشغل #${wo.orderNumber}`,
            approvedByManagerId: actor.userId,
            refundAmount: invFeeStats.remainingNet,
          },
          {
            userId: actor.userId,
            branchId: Number(wo.branchId),
            role: actor.role,
          },
          cashBucket != null ? { shiftId: cashShiftId, cashBucket } : null,
        );
        if (feeRefundRes.pendingFeeRefundReceiptId != null) {
          pendingRefundReceiptIds.push(feeRefundRes.pendingFeeRefundReceiptId);
        }
      } else if (!consignment || consignment.feeSettledAt == null) {
        // أمانة DLV-FEE-WO غير النقدية أُنشئ لها إيصال PENDING؛ نصرف أمانة DLV-FEE-INV فقط بلا تكرار.
        const invRows = await tx
          .select({
            id: receipts.id,
            direction: receipts.direction,
            amount: receipts.amount,
            paymentMethod: receipts.paymentMethod,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.invoiceId, invoiceId),
              eq(receipts.referenceNumber, `DLV-FEE-INV-${invoiceId}`),
              eq(receipts.status, "COMPLETED"),
              eq(receipts.approvalStatus, "APPROVED"),
            ),
          )
          .orderBy(asc(receipts.id))
          .for("update");
        const cashToRefund = round2(Decimal.min(invFeeStats.remainingNet, invFeeStats.cashNet));
        if (cashToRefund.gt(0) && cashBucket != null) {
          if (cashBucket === "TREASURY") {
            assertTreasuryOutException("WORK_ORDER_REVERSE_DELIVERY_COMPENSATION");
          }
          await assertCashOutAvailable(tx, {
            branchId: Number(wo.branchId),
            cashBucket,
            shiftId: cashBucket === "DRAWER" ? cashShiftId : null,
            amount: cashToRefund,
            operation: "رد أمانة أجرة توصيل الفاتورة",
          });
          const feeOut = await tx.insert(receipts).values({
            branchId: Number(wo.branchId),
            shiftId: cashBucket === "DRAWER" ? cashShiftId : null,
            invoiceId,
            direction: "OUT",
            amount: toDbMoney(cashToRefund),
            paymentMethod: "CASH",
            cashBucket,
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            partyType: "OTHER",
            referenceNumber: `DLV-FEE-INV-${invoiceId}`,
            description: `رد أمانة أجرة توصيل الفاتورة بعد عكس وإلغاء أمر الشغل #${wo.orderNumber}`,
            createdBy: actor.userId,
            approvedBy: actor.userId,
            approvedAt: new Date(),
          });
          const feeOutId = extractInsertId(feeOut);
          const creditRole = cashBucket === "TREASURY" ? "TREASURY_CASH" : "CASH";
          await postEntry(tx, {
            entryType: "DELIVERY_FEE_HELD",
            dedupeKey: `DELIVERY_FEE_HELD_REFUND:INV:${invoiceId}:R:${feeOutId}`,
            branchId: Number(wo.branchId),
            invoiceId,
            receiptId: feeOutId,
            amount: cashToRefund.neg(),
            notes: `رد أمانة أجرة توصيل الفاتورة بعد عكس وإلغاء أمر الشغل #${wo.orderNumber}`,
            postingSourceComponents: {
              roleDebits: { COURIER_PAYABLE: cashToRefund },
              roleCredits: { [creditRole]: cashToRefund },
            },
            postingIntent: createPostingIntent(
              "DELIVERY_FEE_HELD_PAYOUT",
              "DELIVERY_FEE_HELD",
              [debitLine("COURIER_PAYABLE", cashToRefund), creditLine(creditRole, cashToRefund)],
              {
                roleDebits: { COURIER_PAYABLE: cashToRefund },
                roleCredits: { [creditRole]: cashToRefund },
              },
            ),
          });
        }
        const nonCashToRefund = round2(Decimal.max(0, invFeeStats.remainingNet.minus(cashToRefund)));
        if (nonCashToRefund.gt(0)) {
          const nonCashIn = invRows.filter((r) => r.direction === "IN" && r.paymentMethod !== "CASH");
          let rem = nonCashToRefund;
          for (const src of nonCashIn) {
            if (rem.lte(0)) break;
            if (!["CARD", "TRANSFER", "WALLET", "CHECK"].includes(src.paymentMethod)) continue;
            const take = round2(Decimal.min(rem, money(src.amount)));
            if (take.lte(0)) continue;
            rem = round2(rem.minus(take));
            const createdPendingId = await createPendingDeliveryRefundTx(
              tx,
              {
                ...(consignment
                  ? { cn: consignment }
                  : {
                      invoiceSource: {
                        invoiceId,
                        branchId: Number(wo.branchId),
                        sourceNumber: inv.invoiceNumber,
                      },
                    }),
                kind: "FEE",
                method: src.paymentMethod as "CARD" | "TRANSFER" | "WALLET" | "CHECK",
                amount: toDbMoney(take),
                sourceReceiptIds: [Number(src.id)],
                customerId: inv.customerId != null ? Number(inv.customerId) : null,
              },
              {
                userId: actor.userId,
                branchId: Number(wo.branchId),
                role: actor.role,
              },
            );
            pendingRefundReceiptIds.push(createdPendingId);
          }
        }
      }
    }
  }
  const preservedCreatorId =
    wo.createdBy != null
      ? Number(wo.createdBy)
      : inv.salesRepId != null
        ? Number(inv.salesRepId)
        : inv.createdBy != null
          ? Number(inv.createdBy)
          : null;
  const preservedDepositAmt = preserveDeposit ? round2(evidence.netPaid) : money(0);
  const preservedFirstSource = evidence.remaining[0] ?? evidence.sources[0] ?? null;
  const preservedPaymentMethod =
    preserveDeposit && preservedDepositAmt.gt(0)
      ? wo.paymentMethod ??
        (preservedFirstSource &&
        preservedFirstSource.method !== "EXCHANGE" &&
        preservedFirstSource.method !== "CHECK"
          ? preservedFirstSource.method
          : null)
      : null;
  const preservedDepositReceiptId =
    preserveDeposit && preservedDepositAmt.gt(0)
      ? wo.depositReceiptId ?? preservedFirstSource?.receiptId ?? null
      : null;

  await tx.update(workOrders).set(input.reopen === true ? {
    status: "READY", invoiceId: null, deliveredAt: null,
    deposit: toDbMoney(preservedDepositAmt),
    depositReceiptId: preservedDepositReceiptId,
    paymentMethod: preservedPaymentMethod,
    cancelReason: null, cancelledAt: null, cancelledBy: null,
    kanbanState: "NORMAL", blockedReason: null,
    ...(wo.createdBy == null && preservedCreatorId != null
      ? { createdBy: preservedCreatorId }
      : {}),
  } : {
    status: "CANCELLED", deliveredAt: null, cancelReason: reason,
    cancelledAt: reversedAt, cancelledBy: actor.userId,
    kanbanState: "NORMAL", blockedReason: null,
  }).where(eq(workOrders.id, workOrderId));

  let finalReopenStatus: "READY" | "IN_PROGRESS" | "RECEIVED" = "READY";
  if (input.reopen === true && input.reopenTargetStatus && input.reopenTargetStatus !== "READY") {
    const targetSteps: Array<"IN_PROGRESS" | "RECEIVED"> =
      input.reopenTargetStatus === "RECEIVED"
        ? ["IN_PROGRESS", "RECEIVED"]
        : ["IN_PROGRESS"];
    for (const stepStatus of targetSteps) {
      const [latestWo] = await tx
        .select({ version: workOrders.version })
        .from(workOrders)
        .where(eq(workOrders.id, workOrderId))
        .limit(1);
      await reopenWorkOrderStatusInTx(
        tx,
        {
          workOrderId,
          expectedVersion: Number(latestWo?.version ?? expectedVersion),
          targetStatus: stepStatus,
          reason: `إعادة فتح بعد عكس التسليم: ${reason}`.slice(0, 500),
          ...(stepStatus === "RECEIVED"
            ? {
                materials: input.materials ?? null,
                confirmAllMaterialsReturnedUsable: !input.materials || input.materials.length === 0,
              }
            : {}),
        },
        actor,
        {
          approvedControlRequestId: control.approvedControlRequestId,
          requestedByUserId: control.requestedByUserId ?? null,
        },
      );
      finalReopenStatus = stepStatus;
    }
  }

  if (input.reopen === true && input.postReopenEdit && Object.keys(input.postReopenEdit).length > 0) {
    await updateWorkOrderInTx(
      tx,
      {
        ...input.postReopenEdit,
        workOrderId,
        reason: `تعديل فوري عقب إعادة فتح الأمر المفوتر: ${reason}`.slice(0, 500),
      },
      actor,
      {
        approvedControlRequestId: control.approvedControlRequestId,
        requestedByUserId: control.requestedByUserId ?? null,
        skipVersionCheck: true,
      },
    );
  }

  await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId);

  await recordWorkOrderEvent(tx, {
    workOrderId, eventType: "REVERSED",
    payload: {
      invoiceId, reason, reopen: input.reopen === true,
      preserveDepositAsLiability: preserveDeposit,
      preservedDeposit: toDbMoney(preservedDepositAmt),
      reopenTargetStatus: input.reopen === true ? finalReopenStatus : null,
      netPaidBefore: evidence.netPaid.toFixed(2), paidAfterImmediate: paidAfterImmediate.toFixed(2),
      pendingRefundReceiptIds, controlRequestId: control.approvedControlRequestId,
    },
    actorUserId: actor.userId, branchId: Number(wo.branchId), seq: invoiceId,
  });
  await logAuditTx(tx, auditCtx(actor, Number(wo.branchId)), {
    action: "workOrder.reverseDelivery", entityType: "workOrder", entityId: workOrderId,
    oldValue: { status: wo.status, invoiceId, paidAmount: evidence.netPaid.toFixed(2) },
    newValue: {
      status: input.reopen === true ? "READY" : "CANCELLED", reason,
      reversedTotal: total.toFixed(2), refundedImmediately: immediateCashRefund.toFixed(2),
      pendingRefundReceiptIds, branchId: Number(wo.branchId),
      controlRequestId: control.approvedControlRequestId,
    },
  });
  await recordIdempotencyKey(tx, "workOrder.reverseDelivery", clientRequestId, invoiceId, fingerprint);
  return {
    workOrderId, invoiceId, replayed: false as const,
    reversedTotal: total.toFixed(2),
    refundedTotal: preserveDeposit
      ? "0.00"
      : round2(requestedPlans.reduce((sum, plan) => sum.plus(money(plan.amount)), money(0))).toFixed(2),
    preservedDeposit: toDbMoney(preservedDepositAmt),
    paidAmount: paidAfterImmediate.toFixed(2), pendingRefundReceiptIds,
    status: input.reopen === true ? finalReopenStatus : ("CANCELLED" as const),
  };
}

export async function reverseWorkOrderDelivery(
  input: ReverseWorkOrderDeliveryInput,
  actor: Actor & { role?: string },
  control: ApprovedReverseDeliveryControl,
) {
  return withTx((tx) => reverseWorkOrderDeliveryInTx(tx, input, actor, control));
}
