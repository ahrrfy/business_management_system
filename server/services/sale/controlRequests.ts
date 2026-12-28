import { scanAfter } from "../decisions/scan";
import { TRPCError } from "@trpc/server";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { resolvePermissions, type PermissionMap, type RoleKey } from "@shared/permissions";
import { resolveCustomRole, type AuthUser } from "../../context";
import {
  assertOperationAuthorityTx,
  hasServiceOperationAuthority,
  type ServiceOperationAuthority,
} from "../authorization/operationAuthority";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import Decimal from "decimal.js";
import {
  invoices,
  externalPaymentAttempts,
  idempotencyKeys,
  receipts,
  returnRequests,
  salesControlRequests,
  salesExchangeCommands,
  shifts,
  users,
} from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import { logAuditTx } from "../auditService";
import { isDeadInvoice, invoiceRemaining } from "@shared/predicates";
import { appErrorMessage } from "@shared/errors";
import type { SalesControlType } from "@shared/salesControl";
import type { Tx } from "../../db";
import { isDupEntry } from "@shared/errorMap.ar";
import { extractAffectedRows, extractInsertId } from "../../lib/insertId";
import { idempotencyHash, payloadHashMatches } from "../idempotency";
import { money, round2 } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import type { ReturnSaleInput } from "../returnService";
import { returnSaleInTx } from "../returnService";
import { requireDb, type Actor, withTx, withGovernanceTx } from "../tx";
import { autoDecideForActiveOwner } from "../approval/ownerAutoDecision";
import { cancelSaleInTx, type CancelSaleInput } from "./cancel";
import {
  correctSaleInTx,
  type CorrectSaleInput,
  type CorrectSaleResult,
} from "./correct";
import {
  loadInvoiceControlSnapshotTx,
  assertLockedInvoiceControlSnapshotTx,
  type InvoiceControlHeader,
  type InvoiceControlSnapshot,
} from "./controlSnapshot";
import {
  createConfirmedExternalPaymentAttemptTx,
  type PosExternalPaymentMethod,
} from "../posExternalPayment";
import { correctionRequestBlockReasonTx } from "./correctionLookup";
import { loadRefundCaps } from "../returns/refundCaps";
import { loadInvoiceReturnableExtraCharges } from "../returns/invoiceExtraChargesReversal";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { OperationalApprovalRequiredError } from "@shared/operationalDecision";
import { openShiftIdTx } from "../shiftService";
import { lockCashSourceForUpdate } from "../cash/cashAvailability";
import { createAppNotification } from "../appNotificationService";
import { publishRealtimeEvent } from "../../realtime";
import {
  REALTIME_EVENT_TYPES,
  type ApprovalResolvedPayload,
  type PendingApprovalCreatedPayload,
} from "@shared/realtimeEvents";

export type SalesReturnControlPayload = Omit<
  ReturnSaleInput,
  "invoiceId" | "clientRequestId" | "internalCorrectionReversal" | "controlExpectedSnapshot"
>;
export type SalesCancelControlPayload = Omit<
  CancelSaleInput,
  "invoiceId" | "clientRequestId" | "controlExpectedSnapshot"
>;
export type SalesReissueControlPayload = Omit<
  CorrectSaleInput,
  | "originalInvoiceId"
  | "clientRequestId"
  | "creditApproved"
  | "creditApprovalId"
  | "managerOverrideByUserId"
  | "priceOverrideApproved"
  | "controlExpectedSnapshot"
  | "enforceOperationalDecision"
  | "authorizedExternalPaymentOwnerUserId"
>;
export interface SalesDueDateChangeControlPayload {
  dueDate: string | null;
}
export type SalesControlPayload =
  | SalesReturnControlPayload
  | SalesCancelControlPayload
  | SalesReissueControlPayload
  | SalesDueDateChangeControlPayload;

export interface RequestSalesControlInput {
  requestKey: string;
  invoiceId: number;
  requestType: SalesControlType;
  reason: string;
  payload: SalesControlPayload;
  /** Explicit deferral after a pricing/credit guard; grants no execution authority. */
  requestReview?: boolean;
}

type RequestSalesControlActor = Actor & {
  scopedOwnerId?: number | null;
  invoiceScope?: "sales" | "reception";
};

const invoiceCreator = alias(users, "salesControlInvoiceCreator");
const controlReviewer = alias(users, "salesControlReviewer");
const resultInvoice = alias(invoices, "salesControlResultInvoice");
const CORRECTION_PAYMENT_CLAIM_OPERATION = "sales.correct.payment-claim";
const CORRECTION_PAYMENT_REVIEWER_LOCK_OPERATION = "sales.correct.payment-reviewer-lock";

function correctionPaymentAttemptRequestId(requestId: number): string {
  return `sales-control-${requestId}-additional`;
}

function resolvePayloadAdditionalLegs(payload: SalesReissueControlPayload) {
  const legs = payload.additionalPayments?.length
    ? payload.additionalPayments
    : payload.additionalPayment
      ? [payload.additionalPayment]
      : [];
  return legs.filter((leg) => round2(money(leg.amount)).gt(0));
}

async function loadInvoiceExtraChargesSummaryTx(
  tx: Tx,
  invoiceId: number,
): Promise<{ netTotal: Decimal; unpaidTotal: Decimal }> {
  const boundRows = await tx
    .select({
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );
  const unboundPayments = await tx
    .select({
      kind: fulfillmentChargePayments.kind,
      amount: fulfillmentChargePayments.amount,
    })
    .from(fulfillmentChargePayments)
    .innerJoin(receipts, eq(fulfillmentChargePayments.receiptId, receipts.id))
    .innerJoin(
      fulfillmentCharges,
      eq(fulfillmentChargePayments.chargeId, fulfillmentCharges.id),
    )
    .where(
      and(
        eq(receipts.invoiceId, invoiceId),
        isNull(fulfillmentCharges.invoiceId),
        inArray(fulfillmentChargePayments.kind, ["COLLECTION", "REFUND"]),
      ),
    );
  const unboundNet = Decimal.max(
    0,
    unboundPayments.reduce(
      (sum, row) =>
        row.kind === "COLLECTION"
          ? sum.plus(money(row.amount))
          : sum.minus(money(row.amount)),
      money(0),
    ),
  );
  const boundNet = boundRows.reduce(
    (sum, row) =>
      sum.plus(
        Decimal.max(0, money(row.amount).minus(money(row.refundedAmount))),
      ),
    money(0),
  );
  const unpaidTotal = boundRows.reduce(
    (sum, row) =>
      sum.plus(
        Decimal.max(0, money(row.amount).minus(money(row.paidAmount))),
      ),
    money(0),
  );
  return {
    netTotal: round2(boundNet.plus(unboundNet)),
    unpaidTotal: round2(unpaidTotal),
  };
}

async function loadCorrectionPaymentClaimTx(tx: Tx, requestId: number) {
  return (
    await tx.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.operation, CORRECTION_PAYMENT_CLAIM_OPERATION),
      eq(idempotencyKeys.clientRequestId, String(requestId)),
    )).for("update").limit(1)
  )[0] ?? null;
}

async function loadCorrectionPaymentReviewerLockTx(tx: Tx, reviewerId: number) {
  return (
    await tx.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.operation, CORRECTION_PAYMENT_REVIEWER_LOCK_OPERATION),
      eq(idempotencyKeys.clientRequestId, String(reviewerId)),
    )).for("update").limit(1)
  )[0] ?? null;
}

async function clearCorrectionPaymentClaimsTx(
  tx: Tx,
  requestId: number,
  reviewerId?: number | null,
) {
  const existingClaim = await loadCorrectionPaymentClaimTx(tx, requestId);
  const ownerIds = new Set<number>();
  if (existingClaim?.refId != null && Number(existingClaim.refId) > 0) {
    ownerIds.add(Number(existingClaim.refId));
  }
  if (reviewerId != null && Number(reviewerId) > 0) {
    ownerIds.add(Number(reviewerId));
  }
  await tx.delete(idempotencyKeys).where(and(
    eq(idempotencyKeys.operation, CORRECTION_PAYMENT_CLAIM_OPERATION),
    eq(idempotencyKeys.clientRequestId, String(requestId)),
  ));
  for (const ownerId of Array.from(ownerIds)) {
    await tx.delete(idempotencyKeys).where(and(
      eq(idempotencyKeys.operation, CORRECTION_PAYMENT_REVIEWER_LOCK_OPERATION),
      eq(idempotencyKeys.clientRequestId, String(ownerId)),
      eq(idempotencyKeys.refId, requestId),
    ));
  }
}

async function assertCorrectionPaymentNotClaimedTx(
  tx: Tx,
  requestId: number,
  action: string,
) {
  const claim = await loadCorrectionPaymentClaimTx(tx, requestId);
  if (!claim) return;
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: appErrorMessage({
      what: `تعذّر ${action} طلب تعديل الفاتورة`,
      why: `المراجع رقم ${Number(claim.refId)} حجز عملية دفع الفرق وقد يكون بدأ تنفيذها على الجهاز`,
      doThis: "يحرّر المراجع الحجز من شاشة الاعتماد قبل الدفع؛ وبعد ثبوت القبض لا يُرفض الطلب ولا يُسحب بل يُستكمل بالمرجع نفسه",
    }),
  });
}

async function hasDurableCorrectionPaymentTx(tx: Tx, requestId: number): Promise<boolean> {
  const row = (
    await tx.select({ id: externalPaymentAttempts.id }).from(externalPaymentAttempts).where(and(
      eq(externalPaymentAttempts.requestId, correctionPaymentAttemptRequestId(requestId)),
      eq(externalPaymentAttempts.state, "CONFIRMED"),
      sql`${externalPaymentAttempts.invoiceId} IS NULL`,
      sql`${externalPaymentAttempts.receiptId} IS NULL`,
    )).limit(1)
  )[0];
  return row != null;
}

function normalizeReason(reason: string, label = "الإجراء"): string {
  const normalized = reason.trim().replace(/\s+/g, " ");
  if (normalized.length < 3 || normalized.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `سبب ${label} مطلوب (3-500 محرف)`,
    });
  }
  return normalized;
}

function normalizeRequestKey(value: string): string {
  const key = value.trim();
  if (!key || key.length > 120) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "مفتاح الطلب مطلوب وبحد أقصى 120 محرفاً" });
  }
  return key;
}

function normalizeDueDatePayload(payload: SalesDueDateChangeControlPayload): string | null {
  if (payload.dueDate === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.dueDate)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ الاستحقاق غير صالح (YYYY-MM-DD)" });
  }
  const parsed = new Date(`${payload.dueDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== payload.dueDate) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ الاستحقاق غير موجود في التقويم" });
  }
  return payload.dueDate;
}

type SalesControlActor = Actor & {
  operationAuthority?: ServiceOperationAuthority;
  reviewAuthority?: ServiceOperationAuthority;
  operationPolicyEnabled?: boolean;
};

function assertManager(actor: SalesControlActor, path: string): void {
  if (actor.role !== "manager" && actor.role !== "admin" && !hasServiceOperationAuthority(actor.operationAuthority, actor.userId, path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "مراجعة عمليات البيع الحرجة محصورة بمدير أو أدمن" });
  }
}

function assertBranch(branchId: number, actor: Actor): void {
  if (actor.role !== "admin" && Number(actor.branchId) !== Number(branchId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "طلب التحكم لا يخص فرعك" });
  }
}

function assertReviewerSeparation(
  request: typeof salesControlRequests.$inferSelect,
  invoiceCreatedBy: number | null,
  actor: Actor,
): void {
  if (actor.isOwner) return;
  if (Number(request.requestedBy) === Number(actor.userId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا تراجع طلبك بنفسك — يلزم مراجع مستقل" });
  }
  if (invoiceCreatedBy != null && Number(invoiceCreatedBy) === Number(actor.userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "منشئ الفاتورة لا يراجع إلغاءها أو إرجاعها أو استبدالها",
    });
  }
}

async function loadByKey(tx: Tx, requestKey: string) {
  return (
    await tx
      .select()
      .from(salesControlRequests)
      .where(eq(salesControlRequests.requestKey, requestKey))
      .for("update")
      .limit(1)
  )[0];
}

function matchesSalesControlPayloadReplay(
  row: typeof salesControlRequests.$inferSelect,
  payload: SalesControlPayload,
  payloadHash: string,
): boolean {
  if (payloadHashMatches(payloadHash, row.payloadHash)) return true;
  if (row.requestType !== "SALES_RETURN" || !payload || typeof payload !== "object") {
    return false;
  }
  const { directExecution: _ignored, ...withoutDirect } = payload as Record<string, unknown>;
  return (
    payloadHashMatches(idempotencyHash(withoutDirect), row.payloadHash)
    || payloadHashMatches(idempotencyHash({ ...withoutDirect, directExecution: false }), row.payloadHash)
    || payloadHashMatches(idempotencyHash({ ...withoutDirect, directExecution: true }), row.payloadHash)
  );
}

function exactReplay(
  row: typeof salesControlRequests.$inferSelect,
  input: RequestSalesControlInput,
  reason: string,
  payloadHash: string,
  actor: Actor,
): boolean {
  return Number(row.invoiceId) === Number(input.invoiceId)
    && row.requestType === input.requestType
    && row.reason === reason
    && matchesSalesControlPayloadReplay(row, input.payload, payloadHash)
    && Number(row.requestedBy) === Number(actor.userId);
}

/** Read-only replay probe used before a direct financial attempt. */
export async function replaySalesControlRequest(
  input: RequestSalesControlInput,
  actor: RequestSalesControlActor,
) {
  const requestKey = normalizeRequestKey(input.requestKey);
  const reason = normalizeReason(input.reason);
  const payloadHash = idempotencyHash(input.payload);
  return withTx(async (tx) => {
    const replay = await loadByKey(tx, requestKey);
    if (!replay) return null;
    assertBranch(Number(replay.branchId), actor);
    if (!exactReplay(replay, input, reason, payloadHash, actor)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذرت إعادة محاولة طلب إلغاء الفاتورة",
          why: "مفتاح الطلب مستخدم لعملية أو بيانات مختلفة",
          doThis: "حدّث الفاتورة وأعد الإلغاء بطلب جديد",
        }),
      });
    }
    if (replay.requestType !== "SALES_CANCEL" || replay.status !== "APPROVED") {
      return { ...replay, replayed: true as const, cancellation: null };
    }
    const [invoice] = await tx
      .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber })
      .from(invoices)
      .where(eq(invoices.id, Number(replay.invoiceId)))
      .limit(1);
    if (!invoice) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذرت إعادة نتيجة إلغاء الفاتورة",
          why: "الفاتورة المرتبطة بطلب الإلغاء غير موجودة",
          doThis: "حدّث الشاشة وأبلغ مسؤول النظام برقم طلب الإلغاء",
        }),
      });
    }
    const refunds = await tx
      .select({
        amount: receipts.amount,
        approvalStatus: receipts.approvalStatus,
        status: receipts.status,
        voucherNumber: receipts.voucherNumber,
      })
      .from(receipts)
      .where(and(
        eq(receipts.invoiceId, Number(replay.invoiceId)),
        eq(receipts.direction, "OUT"),
        eq(receipts.description, `استرداد إلغاء فاتورة ${invoice.invoiceNumber}`),
      ))
      .orderBy(desc(receipts.id));
    const completedSum = round2(
      refunds
        .filter((r) => r.status === "COMPLETED" && r.approvalStatus === "APPROVED")
        .reduce((acc, r) => acc.plus(money(r.amount)), money(0)),
    );
    const pendingSum = round2(
      refunds
        .filter((r) => r.status === "PENDING" && r.approvalStatus === "PENDING_APPROVAL")
        .reduce((acc, r) => acc.plus(money(r.amount)), money(0)),
    );
    return {
      ...replay,
      replayed: true as const,
      cancellation: {
        invoiceId: Number(invoice.id),
        invoiceNumber: invoice.invoiceNumber,
        refundAmount: completedSum.toFixed(2),
        refundVoucherNumber: refunds[0]?.voucherNumber ?? null,
        pendingRefundAmount: pendingSum.toFixed(2),
      },
    };
  }, { gate: "NONE" });
}

async function notifySalesControlPending(
  requestId: number,
  requestType: string,
  branchId: number,
  actorUserId: number,
  reason: string,
): Promise<void> {
  try {
    const db = requireDb();
    const rows = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.isActive, true),
          sql`(${users.accessExpiresAt} IS NULL OR ${users.accessExpiresAt} > NOW())`,
        ),
      );
    await Promise.all(rows.map((user) => resolveCustomRole(user as AuthUser)));
    const approvers = rows
      .filter((u) => {
        if (Number(u.id) === actorUserId) return false;
        if (u.isOwner) return true;
        if (hasOperationPolicy(u as AuthUser)) {
          return Number(u.branchId) === branchId && (
            operationDecision(u as AuthUser, "salesControl.approve").allowed ||
            operationDecision(u as AuthUser, "salesControl.reject").allowed
          );
        }
        if (u.role === "manager" || u.role === "admin") {
          return u.branchId == null || Number(u.branchId) === branchId;
        }
        return false;
      })
      .map((u) => Number(u.id));

    if (approvers.length === 0) return;

    const title = `طلب اعتماد مبيعات #${requestId}`;
    const body = `طلب ${requestType} يتطلب الاعتماد في فرع ${branchId} — ${reason || "بدون سبب"}`;

    await Promise.allSettled(
      approvers.map((recipientId) =>
        createAppNotification({
          userId: recipientId,
          kind: "APPROVAL_REQUIRED",
          family: "APPROVAL",
          title,
          body,
          route: "/my-work",
          eventKey: `sales_control:${requestId}:${recipientId}`,
          entityType: "sales_control_request",
          entityId: requestId,
          requiresAction: true,
          lockScreenSafe: false,
        }),
      ),
    );
  } catch {
    // fail-safe
  }
}

/** المقابضات تستلزم المراجعة؛ التصحيح الخالي من أي قبض ينفّذ مع مستنده في المعاملة نفسها. */
export async function requestSalesControl(
  input: RequestSalesControlInput,
  actor: RequestSalesControlActor,
) {
  const requestKey = normalizeRequestKey(input.requestKey);
  const reason = normalizeReason(input.reason);
  const payloadHash = idempotencyHash(input.payload);
  let requestReview = input.requestReview === true;
  const writeRequest = () => withGovernanceTx(async (tx) => {
    const replay = await loadByKey(tx, requestKey);
    if (replay) {
      assertBranch(Number(replay.branchId), actor);
      if (!exactReplay(replay, input, reason, payloadHash, actor)) {
        throw new TRPCError({ code: "CONFLICT", message: "مفتاح الطلب مستخدم لعملية أو حمولة مختلفة" });
      }
      return { ...replay, replayed: true as const };
    }

    // A direct paid correction can refund from the actor's drawer. Acquire that
    // source before snapshot materialization and the engine's invoice locks.
    const correctionCandidate = !requestReview &&
      (input.requestType === "SALES_REISSUE" || input.requestType === "SALES_EXCHANGE") &&
      !(input.payload as SalesReissueControlPayload).additionalPayment;
    if (correctionCandidate && (input.payload as SalesReissueControlPayload).overpayHandling === "CASH_REFUND" && actor.branchId != null) {
      const [sourceChannel] = await tx.select({ shiftType: shifts.shiftType }).from(invoices)
        .leftJoin(shifts, eq(shifts.id, invoices.shiftId)).where(eq(invoices.id, input.invoiceId)).limit(1);
      const shiftId = await openShiftIdTx(tx, actor.userId, Number(actor.branchId), sourceChannel?.shiftType ?? "RETAIL");
      if (shiftId != null) await lockCashSourceForUpdate(tx, {
        branchId: Number(actor.branchId), cashBucket: "DRAWER", shiftId,
      });
    }
    const { invoice, snapshot, hash: snapshotHash } = await loadInvoiceControlSnapshotTx(
      tx,
      input.invoiceId,
    );
    assertBranch(Number(invoice.branchId), actor);
    const isReturn = input.requestType === "SALES_RETURN";
    if (
      !isReturn &&
      actor.scopedOwnerId != null &&
      Number(invoice.createdBy ?? -1) !== Number(actor.scopedOwnerId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر إنشاء طلب تعديل الفاتورة",
          why: "الفاتورة أنشأها موظف آخر ولا تسمح صلاحيتك بتعديلها",
          doThis: "امسح فاتورة أنشأتها أنت أو اطلب من المدير إنشاء التعديل",
        }),
      });
    }
    if (actor.invoiceScope === "reception" && !isReturn) {
      const invoiceShift = invoice.shiftId == null ? null : (
        await tx
          .select({ shiftType: shifts.shiftType })
          .from(shifts)
          .where(eq(shifts.id, Number(invoice.shiftId)))
          .limit(1)
      )[0];
      if (invoiceShift?.shiftType !== "RECEPTION") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إنشاء طلب تعديل الفاتورة",
            why: "موظف الاستقبال يعدّل فواتير وردية الاستقبال فقط",
            doThis: "امسح فاتورة صادرة من الاستقبال أو أحلها إلى مدير المبيعات",
          }),
        });
      }
    }
    if (invoice.sourceType === "WORKORDER") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "فاتورة أمر الشغل تُعالج من مسار عكس التسليم الخاص بأمر الشغل",
      });
    }
    const extraSummaryForControl =
      (input.requestType === "SALES_CANCEL" || input.requestType === "SALES_RETURN") &&
      invoice.status !== "CANCELLED" &&
      invoice.status !== "SUPERSEDED"
        ? await loadInvoiceReturnableExtraCharges(tx, Number(invoice.id))
        : null;
    const hasUnreversedExtra = extraSummaryForControl?.hasRemaining === true;
    if (
      invoice.status === "CANCELLED" ||
      invoice.status === "SUPERSEDED" ||
      (isDeadInvoice(invoice) && !hasUnreversedExtra)
    ) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "الفاتورة نهائية ولا تقبل طلب تحكم جديداً" });
    }
    if (input.requestType === "SALES_CANCEL") {
      const returnedTotalDec = money(invoice.returnedTotal ?? "0");
      const totalDec = money(invoice.total);
      if (totalDec.gt(0) && returnedTotalDec.gte(totalDec) && !hasUnreversedExtra) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر إلغاء الفاتورة ${invoice.invoiceNumber}`,
            why: "الفاتورة مُرتجَعة بالكامل — لا حاجة للإلغاء (المخزون والذمة مُصفَّران)",
            doThis: "راجع سجلّ المرتجعات للتأكّد ممّا استُرِدّ للزبون وتصفير بنود الفاتورة",
            action: { label: "سجل المرتجعات", href: "/sales-returns" },
          }),
        });
      }
    }
    if (input.requestType === "SALES_RETURN") {
      const returnedTotalDec = money(invoice.returnedTotal ?? "0");
      const totalDec = money(invoice.total);
      if (
        (invoice.status === "RETURNED" || (totalDec.gt(0) && returnedTotalDec.gte(totalDec))) &&
        !hasUnreversedExtra
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر إنشاء طلب إرجاع للفاتورة ${invoice.invoiceNumber}`,
            why: "الفاتورة مُرتجَعة بالكامل مسبقاً — لا يوجد رصيد متبقٍ للإرجاع",
            doThis: "تحقق من سجل المرتجعات السابقة لهذه الفاتورة",
            action: { label: "سجل المرتجعات", href: "/sales-returns" },
          }),
        });
      }
    }
    if (["SALES_REISSUE", "SALES_EXCHANGE"].includes(input.requestType)) {
      const correctionPayload = input.payload as SalesReissueControlPayload;
      // قرار المالك (٣/١٠/٢٦): تغيير العميل على فاتورةٍ مقبوضة مسموح؛ المقبوض يُسوّى عند التنفيذ
      // (عكسٌ تعويضيّ + إعادة قيد المستلَم فعلاً) في correctionReceiptSettlement.ts. هنا نتحقّق
      // فقط من أنّ «المستلَم فعلاً» المُعلَن لا يتجاوز المسجَّل.
      const received = correctionPayload.priorPaymentReceivedAmount;
      if (received != null) {
        const paid = round2(money(invoice.paidAmount ?? "0"));
        const declared = round2(money(received));
        if (declared.lt(0) || declared.gt(paid)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر إنشاء طلب تعديل الفاتورة",
              why: `المبلغ المستلَم فعلاً (${declared.toFixed(2)}) أكبر من المقبوض المسجَّل على الفاتورة (${paid.toFixed(2)})`,
              doThis: "حدّث شاشة التعديل ليُعاد احتساب المقبوض ثم أعد الإرسال",
            }),
          });
        }
      }
      const blockReason = await correctionRequestBlockReasonTx(tx, invoice);
      if (blockReason) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر إنشاء طلب تعديل الفاتورة",
            why: blockReason,
            doThis: "نفّذ الإجراء المذكور ثم امسح الفاتورة من جديد قبل إرسال الطلب",
          }),
        });
      }
      const allAdditionalLegs = resolvePayloadAdditionalLegs(correctionPayload);
      const unconfirmedNonCashLegs = allAdditionalLegs.filter(
        (leg) =>
          leg.method !== "CASH" &&
          (!leg.externalPaymentAttemptId ||
            !leg.externalPaymentDeviceId?.trim()),
      );
      if (unconfirmedNonCashLegs.length > 1) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إنشاء طلب تعديل الفاتورة",
            why: "لا يمكن إرسال أكثر من دفعة غير نقدية غير مؤكدة مسبقاً في طلب تعديل واحد لأن حجز الاعتماد يرتبط بمرجع عملية واحدة",
            doThis: "أكّد دفعات البطاقة أو التحويل على الجهاز قبل إرسال الطلب، أو اجمع الفرق غير النقدي في دفعة واحدة",
          }),
        });
      }
      const preconfirmedCorrectionLegs = allAdditionalLegs.filter(
        (leg) =>
          leg.method !== "CASH" &&
          (leg.externalPaymentAttemptId != null ||
            Boolean(leg.externalPaymentDeviceId?.trim())),
      );
      for (const leg of preconfirmedCorrectionLegs) {
        if (
          !leg.externalPaymentAttemptId ||
          !leg.externalPaymentDeviceId?.trim()
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر إنشاء طلب تعديل الفاتورة",
              why: "إثبات الدفع بالبطاقة غير مكتمل (ينقص معرّف المحاولة أو الجهاز)",
              doThis: "أكّد عملية البطاقة على الجهاز أولاً ثم أعد إرسال الطلب",
            }),
          });
        }
        const [attemptRow] = await tx
          .select()
          .from(externalPaymentAttempts)
          .where(
            eq(
              externalPaymentAttempts.id,
              Number(leg.externalPaymentAttemptId),
            ),
          )
          .for("share")
          .limit(1);
        if (
          !attemptRow ||
          Number(attemptRow.createdBy) !== Number(actor.userId) ||
          Number(attemptRow.branchId) !== Number(invoice.branchId) ||
          attemptRow.channel !== "SALES_COLLECTION" ||
          attemptRow.paymentMethod !== leg.method ||
          !money(attemptRow.amount).eq(round2(money(leg.amount))) ||
          (attemptRow.deviceId ?? null) !== leg.externalPaymentDeviceId.trim() ||
          attemptRow.state !== "CONFIRMED" ||
          attemptRow.confirmedAt == null ||
          attemptRow.invoiceId != null ||
          attemptRow.receiptId != null ||
          attemptRow.consumedAt != null
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر إرفاق إثبات البطاقة بطلب التعديل",
              why: "إثبات البطاقة غير مؤكّد لحسابك على نفس الفرع والمبلغ والجهاز أو استُهلك سلفاً",
              doThis: "أكّد الدفع من حسابك وجهازك بالمبلغ المطلوب ثم أعد إرسال طلب التعديل",
            }),
          });
        }
      }
    }
    if (input.requestType === "SALES_DUE_DATE_CHANGE") {
      const dueDate = normalizeDueDatePayload(input.payload as SalesDueDateChangeControlPayload);
      if (dueDate === snapshot.header.dueDate) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ الاستحقاق المطلوب مطابق للتاريخ الحالي" });
      }
    }
    const legacyPending = (
      await tx
        .select({ id: returnRequests.id })
        .from(returnRequests)
        .where(and(
          eq(returnRequests.invoiceId, input.invoiceId),
          eq(returnRequests.status, "PENDING_APPROVAL"),
        ))
        .limit(1)
    )[0];
    if (legacyPending) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `للفاتورة طلب إرجاع قديم معلّق (#${legacyPending.id})؛ احسمه قبل طلب جديد`,
      });
    }

    let id: number;
    try {
      const inserted = await tx.insert(salesControlRequests).values({
        requestKey,
        invoiceId: input.invoiceId,
        branchId: Number(invoice.branchId),
        requestType: input.requestType,
        status: "PENDING",
        payload: input.payload as never,
        payloadHash,
        invoiceSnapshot: snapshot as never,
        snapshotHash,
        reason,
        requestedBy: actor.userId,
      });
      id = extractInsertId(inserted);
    } catch (error) {
      if (!isDupEntry(error)) throw error;
      const raced = await loadByKey(tx, requestKey);
      if (raced && exactReplay(raced, input, reason, payloadHash, actor)) {
        assertBranch(Number(raced.branchId), actor);
        return { ...raced, replayed: true as const };
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: "يوجد طلب معلّق لهذه الفاتورة أو استُهلك المفتاح بحمولة أخرى",
      });
    }
    if (correctionCandidate) {
      const payload = input.payload as SalesReissueControlPayload;
      const addLegs = resolvePayloadAdditionalLegs(payload);
      const hasUnconfirmedNonCash = addLegs.some(
        (leg) =>
          leg.method !== "CASH" &&
          (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId?.trim()),
      );
      const caps = await loadRefundCaps(tx, input.invoiceId);
      const unpaid = money(invoice.paidAmount ?? "0").isZero() &&
        caps.pool.isZero() && caps.unremittedDeliveryCustody.isZero() &&
        addLegs.length === 0 &&
        (payload.priorPaymentReceivedAmount == null || money(payload.priorPaymentReceivedAmount).isZero());
      const current = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
      const paidCashier = input.requestReview === false && !hasUnconfirmedNonCash && !current.isOwner && current.role !== "admin" && current.role !== "manager" &&
        (payload.customerId === undefined || Number(payload.customerId ?? 0) === Number(invoice.customerId ?? 0)) &&
        (payload.priorPaymentReceivedAmount == null || money(payload.priorPaymentReceivedAmount).eq(money(invoice.paidAmount)));
      if (unpaid || paidCashier) {
        const operationPath = input.requestType === "SALES_EXCHANGE" ? "salesControl.requestExchange" : "sales.reissue";
        await assertOperationAuthorityTx(tx, actor, operationPath, (current) => {
          const permissions = resolvePermissions(current.role as RoleKey, current.permissionsOverride as PermissionMap | null);
          return current.isOwner === true || current.role === "admin" || (
            (permissions.products === "READ" || permissions.products === "FULL") &&
            (permissions.sales === "FULL" || permissions.workorders === "FULL")
          );
        });
        const originalExtraSummary =
          input.requestType === "SALES_EXCHANGE"
            ? await loadInvoiceExtraChargesSummaryTx(tx, input.invoiceId)
            : null;
        // The engine locks the invoice and verifies this snapshot again. A concurrent
        // collection invalidates it before any reversal or replacement can commit.
        const corrected = await correctSaleInTx(tx, {
          ...payload,
          originalInvoiceId: input.invoiceId,
          clientRequestId: `sales-control-${id}`,
          controlExpectedSnapshot: snapshot,
          enforceOperationalDecision: !unpaid,
        }, { ...actor, branchId: Number(invoice.branchId) });
        const now = new Date();
        await tx.update(salesControlRequests).set({
          status: "APPROVED", reviewedBy: actor.userId, reviewedAt: now, appliedAt: now,
          reviewNote: unpaid ? "تنفيذ فوري: لا مقبوضات ولا استرداد" : "تنفيذ مباشر ضمن تفويض الكاشير وسقف الاسترداد", resultInvoiceId: corrected.correctedInvoiceId,
        }).where(eq(salesControlRequests.id, id));
        if (input.requestType === "SALES_EXCHANGE") {
          const [request] = await tx.select().from(salesControlRequests).where(eq(salesControlRequests.id, id));
          await recordExchangeTx(
            tx,
            request,
            snapshot,
            corrected,
            payload,
            actor,
            originalExtraSummary?.netTotal,
          );
        }
        await logAuditTx(
          tx,
          { userId: actor.userId, branchId: Number(invoice.branchId) },
          {
            action: "sale.reissue",
            entityType: "invoice",
            entityId: String(input.invoiceId),
            oldValue: { invoiceId: input.invoiceId, snapshotHash },
            newValue: { ...corrected, requestId: id, reason, execution: unpaid ? "UNPAID_DIRECT" : "PAID_DIRECT", paidAmount: invoice.paidAmount },
          },
        );
        return { id, requestKey, invoiceId: input.invoiceId, branchId: Number(invoice.branchId),
          requestType: input.requestType, status: "APPROVED" as const, payloadHash, snapshotHash,
          reason, requestedBy: actor.userId, resultInvoiceId: corrected.correctedInvoiceId,
          replayed: false as const };
      }
    }
    return {
      id,
      requestKey,
      invoiceId: input.invoiceId,
      branchId: Number(invoice.branchId),
      requestType: input.requestType,
      status: "PENDING" as const,
      payloadHash,
      snapshotHash,
      reason,
      requestedBy: actor.userId,
      replayed: false as const,
    };
  });
  let result: Awaited<ReturnType<typeof writeRequest>>;
  try {
    result = await writeRequest();
  } catch (error) {
    if (!(error instanceof OperationalApprovalRequiredError) || requestReview) throw error;
    // The entire direct attempt rolled back before a zero-effect review request
    // is created. Never catch a payout failure inside a partially written tx.
    requestReview = true;
    result = await writeRequest();
  }
  // التصحيح والاستبدال قد يحتاجان شاشة «كان/أصبح»: قد يلزم اختيار درج مفتوح أو
  // تنفيذ بطاقة وإدخال مرجعها وقت الاعتماد، فلا يصح حسمهما تلقائياً بلا تلك المدخلات.
  // استثناء المالك (قرار ٣/١٠/٢٦): المالك صاحب التصحيح ينفّذه فوراً بمحرّك الاعتماد نفسه —
  // ما لم يحمل فرقاً غير نقديّ يلزمه تمرير جهاز الدفع من شاشة الاعتماد.
  const needsCorrectionReview = input.requestType === "SALES_REISSUE"
    || input.requestType === "SALES_EXCHANGE";
  if (needsCorrectionReview) {
    if (result.replayed || result.status !== "PENDING") return result;
    const executed = requestReview ? null : await executeCorrectionAsActiveOwner(Number(result.id), actor, reason);
    if (executed) return { ...result, status: "APPROVED" as const, resultInvoiceId: executed.resultInvoiceId, ownerExecuted: true as const };
  }
  const cancelPayload = input.requestType === "SALES_CANCEL"
    ? (input.payload as SalesCancelControlPayload)
    : null;
  const returnPayload = input.requestType === "SALES_RETURN"
    ? (input.payload as SalesReturnControlPayload)
    : null;
  const returnMoney = returnPayload?.resolution ?? returnPayload?.refund;
  const needsCardReferenceAtApproval = Boolean(
    (cancelPayload &&
      !cancelPayload.reference?.trim() &&
      (cancelPayload.refundPaymentMethod === "CARD" ||
        cancelPayload.refundPaymentMethod === "MIXED" ||
        cancelPayload.refunds?.some((r) => r.method === "CARD" && !r.reference?.trim()))) ||
      (returnMoney?.method === "CARD" && !returnMoney.reference?.trim()),
  );
  const approved = !needsCorrectionReview && !needsCardReferenceAtApproval && await autoDecideForActiveOwner(actor, {
    kind: "sales.control.approve",
    id: Number(result.id),
    reason,
  });
  if (!approved && result.status === "PENDING" && !result.replayed) {
    try {
      publishRealtimeEvent<PendingApprovalCreatedPayload>(
        REALTIME_EVENT_TYPES.PENDING_APPROVAL_CREATED,
        {
          entityType: "sales_control_request",
          entityId: Number(result.id),
          requestType: input.requestType,
          invoiceId: input.invoiceId,
          branchId: Number(result.branchId),
          reason,
        },
        {
          branchId: Number(result.branchId),
        },
      );
    } catch {
      // fail-safe
    }
    void notifySalesControlPending(
      Number(result.id),
      input.requestType,
      Number(result.branchId),
      actor.userId,
      reason,
    );
  }
  return approved ? { ...result, status: "APPROVED" as const } : result;
}

/**
 * تنفيذ المالك المباشر لتعديل الفاتورة. هوية المالك من القاعدة لا من حمولة API (نمط
 * ownerAutoDecision). يمرّ بـapproveSalesControlRequest حرفياً (اللقطة/الأقفال/التسوية/الحراس)،
 * فلا مسار ماليّ ثانٍ. فشل التنفيذ يسحب الطلب الذي أنشأه المالك للتوّ ثم يعيد الخطأ كما هو،
 * كي لا يبقى طلبٌ معلّق يحجز الفاتورة ولا أثر جزئيّ (معاملة الاعتماد تراجعت كاملةً).
 */
async function executeCorrectionAsActiveOwner(
  requestId: number,
  actor: Actor,
  reason: string,
): Promise<{ resultInvoiceId: number | null } | null> {
  const db = requireDb();
  const [owner] = await db
    .select({ id: users.id, isOwner: users.isOwner, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  if (!owner?.isActive || !owner.isOwner) return null;
  const [request] = await db
    .select({ branchId: salesControlRequests.branchId, payload: salesControlRequests.payload })
    .from(salesControlRequests)
    .where(eq(salesControlRequests.id, requestId))
    .limit(1);
  if (!request) return null;
  const payload = request.payload as unknown as SalesReissueControlPayload;
  const addLegs = resolvePayloadAdditionalLegs(payload);
  if (
    addLegs.some(
      (leg) =>
        leg.method !== "CASH" &&
        (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId?.trim()),
    )
  ) {
    return null;
  }
  const ownerActor = {
    userId: Number(owner.id),
    branchId: Number(request.branchId),
    role: "admin",
    isOwner: true,
  };
  try {
    const res = await approveSalesControlRequest(
      requestId,
      ownerActor,
      `تنفيذ مباشر من المالك: ${reason}`.slice(0, 500),
      null,
    );
    return { resultInvoiceId: res.request.resultInvoiceId == null ? null : Number(res.request.resultInvoiceId) };
  } catch (error) {
    await withdrawSalesControlRequest(
      requestId,
      "سحب تلقائي: تعذّر تنفيذ تعديل المالك المباشر ولم يتغيّر شيء",
      ownerActor,
    ).catch(() => undefined);
    throw error;
  }
}

async function markStaleTx(
  tx: Tx,
  requestId: number,
  actorUserId: number,
  note: string,
): Promise<void> {
  await tx.update(salesControlRequests).set({
    status: "STALE",
    reviewedBy: actorUserId,
    reviewedAt: new Date(),
    reviewNote: note,
  }).where(eq(salesControlRequests.id, requestId));
  await clearCorrectionPaymentClaimsTx(tx, requestId, actorUserId);
}

export async function recordExchangeTx(
  tx: Tx,
  request: typeof salesControlRequests.$inferSelect,
  snapshot: InvoiceControlSnapshot,
  result: CorrectSaleResult,
  payload: SalesReissueControlPayload,
  actor: Actor,
  preCapturedOriginalExtraNet?: Decimal,
) {
  const replacement = (
    await tx.select({ total: invoices.total, paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal })
      .from(invoices).where(eq(invoices.id, result.correctedInvoiceId)).limit(1)
  )[0];
  if (!replacement) throw new TRPCError({ code: "CONFLICT", message: "فاتورة الاستبدال لم تُحفظ" });
  const replacementExtra = await loadInvoiceExtraChargesSummaryTx(
    tx,
    result.correctedInvoiceId,
  );
  const originalExtraNet = round2(preCapturedOriginalExtraNet ?? money(0));
  const payloadExtraDeclared = round2(
    (payload.extraCharges ?? []).reduce(
      (sum, c) => sum.plus(money(c.amount)),
      money(0),
    ),
  );
  const replacementExtraNet = Decimal.max(
    replacementExtra.netTotal,
    round2(originalExtraNet.plus(payloadExtraDeclared)),
  );
  const overpay = round2(money(result.overpay ?? "0"));
  const outstanding = round2(
    invoiceRemaining(replacement).plus(replacementExtra.unpaidTotal),
  );
  const addLegs = resolvePayloadAdditionalLegs(payload);
  const distinctMethods = Array.from(new Set(addLegs.map((l) => l.method)));
  const settlementKind = addLegs.length > 0
    ? "COLLECT"
    : overpay.gt(0)
      ? result.overpayHandled === "CASH_REFUND" ? "CASH_REFUND" : "CUSTOMER_CREDIT"
      : outstanding.gt(0) ? "OUTSTANDING" : "NONE";
  const allowedExchangeSettlementMethods = new Set([
    "CASH",
    "CARD",
    "CHECK",
    "TRANSFER",
    "WALLET",
  ]);
  const singleMethod =
    distinctMethods.length === 1 &&
    allowedExchangeSettlementMethods.has(distinctMethods[0]!)
      ? (distinctMethods[0] as "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET")
      : null;
  const settlementMethod = singleMethod;
  // فرق الاستبدال حقيقة سعرية ثابتة بين المستندين شاملة الأجور الإضافية (BS-04)، لا مبلغ القبض فقط؛
  // حالة التسوية تشرح هل جُمع/رُد/رُصّد أو بقي مستحقاً، والفاتورة البديلة تحمل تفاصيل القبض.
  const originalEffectiveTotal = round2(
    money(snapshot.header.total).plus(originalExtraNet),
  );
  const replacementEffectiveTotal = round2(
    money(replacement.total).plus(replacementExtraNet),
  );
  const deltaAmount = round2(
    replacementEffectiveTotal.minus(originalEffectiveTotal).abs(),
  );
  const inserted = await tx.insert(salesExchangeCommands).values({
    controlRequestId: Number(request.id),
    commandKey: request.requestKey,
    branchId: Number(request.branchId),
    originalInvoiceId: Number(request.invoiceId),
    replacementInvoiceId: result.correctedInvoiceId,
    payloadHash: request.payloadHash,
    snapshotHash: request.snapshotHash,
    originalTotal:
      originalExtraNet.gt(0) || replacementExtraNet.gt(0)
        ? originalEffectiveTotal.toFixed(2)
        : snapshot.header.total,
    replacementTotal:
      originalExtraNet.gt(0) || replacementExtraNet.gt(0)
        ? replacementEffectiveTotal.toFixed(2)
        : result.total,
    deltaAmount: deltaAmount.toFixed(2),
    settlementKind,
    settlementMethod,
    requestedBy: Number(request.requestedBy),
    approvedBy: actor.userId,
  });
  return extractInsertId(inserted);
}

/** الاعتماد هو نقطة الأثر الوحيدة، وكل الأثر وختم الطلب في معاملة واحدة. */
/**
 * ⭐ توجيهُ النقد قرارُ **لحظة الاعتماد** لا لحظة الطلب (تدقيق ١/٩/٢٦).
 *
 * كان `refund.shiftId` يُجمَّد داخل حمولة الطلب ويُمرَّر حرفياً إلى `returnSaleInTx` عند
 * الاعتماد، بينما `resolveBranchCashShiftTx` يشترط أن تكون الوردية **مفتوحةً الآن**. فكلّ
 * مرتجعٍ يُطلَب في نهاية الدوام ويُعتمَد في اليوم التالي كان يفشل حتماً بـ«الوردية المحدَّدة
 * غير مفتوحة»، **ولا حقلَ في شاشة الاعتماد لتبديل الدرج** — ومع حجب الرفض (فصل المهام) تصير
 * الفاتورة مقفلةً بلا مخرج. المسار القديم `returns.approveRequest` كان محقّاً: يستقبل الرافد
 * والدرج والمرجع من المُعتمِد لحظة الاعتماد.
 *
 * ⛔ **المبلغ والطريقة لا يُمَسّان**: هما جوهر ما أقرّه المراجع، وتغييرُهما هنا يجعل الاعتماد
 * موافقةً على غير ما عُرِض. المسموح توجيهُ **مسار** الخروج فقط: أيّ درجٍ مفتوح، وأيّ مرجع جهاز.
 */
export interface SalesControlCashRouting {
  /** الدرج الذي سيخرج منه النقد فعلاً وقت التنفيذ — يُصحّح درجاً أُقفل بعد الطلب. */
  shiftId?: number | null;
  /**
   * **مسحُ الدرج المُجمَّد صراحةً** ليُعاد اشتقاق المصدر لحظة التنفيذ (درجٌ مفتوح، وإلّا
   * خزينةُ الفرع للإداريّ). كان `shiftId: null` يُقرأ «بلا توجيه» فيبقى الرقمُ القديم
   * المُقفَل نافذاً ويفشل الاعتماد خارج ساعات الوردية بلا مخرج (Codex، P2). الحذفُ والمسح
   * نيّتان مختلفتان، فلا تُمثَّلان بقيمةٍ واحدة.
   */
  clearShift?: boolean;
  /** Explicit approved source for cancellation refunds. Treasury bypasses an underfunded reviewer drawer. */
  cashBucket?: "DRAWER" | "TREASURY";
  /** مرجع عملية الاسترداد على جهاز الدفع — يُنفَّذ لحظة الاعتماد لا لحظة الطلب. */
  reference?: string | null;
  /** جهاز تنفيذ قبض الفرق غير النقدي وقت الاعتماد. */
  deviceId?: string | null;
}

/** يدمج توجيه النقد فوق حمولة المرتجع المخزَّنة بلا مساسٍ بالمبلغ أو الطريقة أو الأسطر. */
function applyCashRouting(
  payload: SalesReturnControlPayload,
  routing: SalesControlCashRouting | null | undefined,
): SalesReturnControlPayload {
  if (
    !routing ||
    (routing.shiftId == null &&
      routing.reference === undefined &&
      !routing.clearShift &&
      !routing.cashBucket)
  ) {
    return payload;
  }
  // المسحُ يغلب: `clearShift` أو `cashBucket === "TREASURY"` يعني الصرف من الخزينة أو إعادة الاشتقاق.
  const useTreasury = routing.cashBucket === "TREASURY";
  const nextShiftId =
    useTreasury || routing.clearShift ? null : routing.shiftId ?? undefined;
  const nextBucket =
    routing.cashBucket ?? (routing.shiftId != null ? "DRAWER" : undefined);
  const next: SalesReturnControlPayload = { ...payload };
  if (next.refund) {
    next.refund = {
      ...next.refund,
      ...(nextShiftId !== undefined ? { shiftId: nextShiftId } : {}),
      ...(nextBucket !== undefined ? { cashBucket: nextBucket } : {}),
      ...(routing.reference !== undefined ? { reference: routing.reference } : {}),
    };
  }
  if (
    next.resolution &&
    (nextShiftId !== undefined ||
      nextBucket !== undefined ||
      routing.reference !== undefined)
  ) {
    next.resolution = {
      ...next.resolution,
      ...(nextShiftId !== undefined ? { shiftId: nextShiftId } : {}),
      ...(nextBucket !== undefined ? { cashBucket: nextBucket } : {}),
      ...(routing.reference !== undefined ? { reference: routing.reference } : {}),
    };
  }
  return next;
}

/** يحدّث درج فرق التصحيح لحظة الاعتماد، مع إبقاء المبلغ والطريقة والحمولة المُبصّمة بلا تغيير. */
function applyCorrectionCashRouting(
  payload: SalesReissueControlPayload,
  routing: SalesControlCashRouting | null | undefined,
): SalesReissueControlPayload {
  if (!routing || (routing.shiftId == null && !routing.clearShift)) return payload;
  const nextShiftId = routing.clearShift ? null : routing.shiftId;
  return {
    ...payload,
    ...(payload.additionalPayment?.method === "CASH"
      ? { additionalPayment: { ...payload.additionalPayment, shiftId: nextShiftId } }
      : {}),
    ...(payload.additionalPayments?.length
      ? {
          additionalPayments: payload.additionalPayments.map((leg) =>
            leg.method === "CASH" ? { ...leg, shiftId: nextShiftId } : leg,
          ),
        }
      : {}),
    ...(payload.overpayHandling === "CASH_REFUND"
      ? { overpayRefundShiftId: nextShiftId }
      : {}),
  };
}

/**
 * ⭐ مرجع استرداد البطاقة **قرار المُعتمِد لحظة الاعتماد**، لا التزامٌ يُقفَل عند الطالب
 * (مراجعة Codex على PR #988). `cancelSaleInTx` يفرض المرجع إلزامياً لـCARD وحدها؛ دون هذا
 * الدمج يبقى الطالبُ مضطراً لتنفيذ الاسترداد الفعليّ على الجهاز **قبل** أن يبتّ أيّ مراجعٍ في
 * طلب الإلغاء أصلاً — فإن رُفض الطلب أو تعارضت اللقطة، يكون المال قد خرج من حساب المكتبة
 * البنكيّ بلا أثرٍ في الفاتورة أو الدفتر. نظير `applyCashRouting` تماماً؛ لا مساسٍ بطريقة
 * الاسترداد ولا المبلغ — المتغيّر مرجع الجهاز وحده.
 */
function applyCancelCashRouting(
  payload: SalesCancelControlPayload,
  routing: SalesControlCashRouting | null | undefined,
): SalesCancelControlPayload {
  // ⛔ `undefined` (المفتاح غائب) = لم يمسّه المُعتمِد، يبقى مرجع الطلب كما أُرسل. `null` صراحةً
  // = مسحه المُعتمِد عمداً (لا يطابق قسيمة الجهاز) — يُفرَض غيابه فعلياً فيرفضه cancelSaleInTx
  // حتماً لـCARD، لا رجوعٌ صامتٌ لِما أرسله الطالب (مراجعة Codex P1 على PR #997).
  if (!routing) return payload;
  const hasCashRail =
    payload.refundPaymentMethod === "CASH" ||
    payload.refundPaymentMethod === "MIXED" ||
    Boolean(payload.refunds?.some((r) => r.method === "CASH"));
  const routesCash = hasCashRail && (
    routing.cashBucket != null || routing.shiftId != null || routing.clearShift === true
  );
  return {
    ...payload,
    ...(routing.reference !== undefined
      ? {
          reference: routing.reference,
          ...(payload.refunds
            ? {
                refunds: payload.refunds.map((leg) =>
                  leg.method === "CARD" ? { ...leg, reference: routing.reference } : leg,
                ),
              }
            : {}),
        }
      : {}),
    ...(routesCash ? {
      refundCashBucket: routing.cashBucket ?? (routing.shiftId != null ? "DRAWER" : null),
      refundShiftId: routing.clearShift || routing.cashBucket === "TREASURY"
        ? null
        : routing.shiftId ?? null,
    } : {}),
  };
}

/**
 * يحجز قبض فرق التصحيح لمراجعٍ واحد قبل أن يطلب منه النظام تمرير البطاقة. لا قبض هنا ولا
 * إيصال؛ الغرض أن يفشل stale/الصلاحيات أولاً وألا ينفذ مديران العملية الخارجية نفسها.
 */
export async function claimSalesCorrectionPayment(
  requestId: number,
  actor: SalesControlActor,
) {
  assertManager(actor, "salesControl.claimCorrectionPayment");
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "salesControl.claimCorrectionPayment", actor.role === "admin" || actor.role === "manager", actor.operationAuthority);
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر حجز دفع فرق التعديل", why: "طلب التحكم غير موجود", doThis: "حدّث شاشة الاعتماد واختر طلباً ما زال ظاهراً" }) });
    assertBranch(Number(request.branchId), actor);
    const invoice = (
      await tx.select({ createdBy: invoices.createdBy, invoiceDate: invoices.invoiceDate })
        .from(invoices).where(eq(invoices.id, Number(request.invoiceId))).limit(1)
    )[0];
    if (!invoice) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر حجز دفع فرق التعديل", why: "الفاتورة المرتبطة بالطلب غير موجودة", doThis: "حدّث الشاشة وأبلغ مسؤول النظام برقم الطلب" }) });
    assertReviewerSeparation(
      request,
      invoice.createdBy == null ? null : Number(invoice.createdBy),
      actor,
    );
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر حجز دفع فرق التعديل", why: `الطلب محسوم بالحالة ${request.status}`, doThis: "حدّث شاشة الاعتماد ولا تنفّذ أي عملية على جهاز الدفع" }) });
    }
    if (!["SALES_REISSUE", "SALES_EXCHANGE"].includes(request.requestType)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر حجز عملية الدفع", why: "الطلب ليس تعديل فاتورة أو استبدالاً", doThis: "استخدم زر الاعتماد العادي لهذا النوع من الطلبات" }) });
    }
    if (idempotencyHash(request.payload) !== request.payloadHash) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر حجز دفع فرق التعديل", why: "بيانات الطلب تغيّرت عن النسخة المحفوظة", doThis: "لا تنفّذ الدفع؛ أعد تحميل الشاشة وأنشئ طلباً جديداً" }) });
    }
    const payload = request.payload as unknown as SalesReissueControlPayload;
    const unconfirmedNonCashLegs = resolvePayloadAdditionalLegs(payload).filter(
      (leg) =>
        leg.method !== "CASH" &&
        (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId?.trim()),
    );
    if (unconfirmedNonCashLegs.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حجز عملية الدفع",
          why: "طلب التعديل لا يحمل فرقاً غير نقدي غير مؤكد مسبقاً",
          doThis: "اعتمد الطلب مباشرةً، أو صحّح طريقة دفع الفرق في طلب التعديل",
        }),
      });
    }
    if (unconfirmedNonCashLegs.length > 1) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حجز عملية الدفع",
          why: "الطلب يحتوي أكثر من دفعة غير نقدية غير مؤكدة مسبقاً ولا يمكن ربطها بمرجع واحد",
          doThis: "ارفض هذا الطلب وأنشئ طلباً جديداً بدفعات غير نقدية مؤكدة مسبقاً أو بدفعة غير نقدية واحدة",
        }),
      });
    }
    const live = await loadInvoiceControlSnapshotTx(tx, Number(request.invoiceId));
    if (live.hash !== request.snapshotHash) {
      await markStaleTx(tx, requestId, actor.userId, "تغيّرت الفاتورة قبل حجز عملية الدفع");
      return { claimed: false as const, stale: true as const };
    }
    await assertPeriodOpen(tx, invoice.invoiceDate);
    let reviewerLock: Awaited<ReturnType<typeof loadCorrectionPaymentReviewerLockTx>> | null =
      await loadCorrectionPaymentReviewerLockTx(tx, actor.userId);
    if (
      reviewerLock &&
      (Number(reviewerLock.refId) !== requestId ||
        reviewerLock.payloadHash !== request.payloadHash)
    ) {
      const lockedTargetId = Number(reviewerLock.refId ?? 0);
      const [lockedTarget] =
        lockedTargetId > 0
          ? await tx
              .select({ status: salesControlRequests.status })
              .from(salesControlRequests)
              .where(eq(salesControlRequests.id, lockedTargetId))
              .limit(1)
          : [];
      if (!lockedTarget || lockedTarget.status !== "PENDING") {
        await clearCorrectionPaymentClaimsTx(tx, lockedTargetId, actor.userId);
        await tx.delete(idempotencyKeys).where(and(
          eq(idempotencyKeys.operation, CORRECTION_PAYMENT_REVIEWER_LOCK_OPERATION),
          eq(idempotencyKeys.clientRequestId, String(actor.userId)),
        ));
        reviewerLock = null;
      }
    }
    if (!reviewerLock) {
      await tx.insert(idempotencyKeys).values({
        operation: CORRECTION_PAYMENT_REVIEWER_LOCK_OPERATION,
        clientRequestId: String(actor.userId),
        refId: requestId,
        payloadHash: request.payloadHash,
      }).onDuplicateKeyUpdate({ set: { id: sql`${idempotencyKeys.id}` } });
      reviewerLock = await loadCorrectionPaymentReviewerLockTx(tx, actor.userId);
    }
    if (
      !reviewerLock
      || Number(reviewerLock.refId) !== requestId
      || reviewerLock.payloadHash !== request.payloadHash
    ) {
      return {
        claimed: false as const,
        stale: false as const,
        blockedByRequestId: Number(reviewerLock?.refId ?? 0),
      };
    }
    const existing = await loadCorrectionPaymentClaimTx(tx, requestId);
    if (existing) {
      if (Number(existing.refId) !== Number(actor.userId) || existing.payloadHash !== request.payloadHash) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر حجز عملية دفع فرق التعديل",
            why: `الطلب محجوز لمراجع آخر (رقم ${Number(existing.refId)}) كي لا تُمرّر البطاقة مرتين`,
            doThis: "اترك الطلب للمراجع الذي حجزه، أو اطلب منه تحرير الحجز قبل تنفيذ أي عملية على الجهاز",
          }),
        });
      }
      return { claimed: true as const, replayed: true as const };
    }
    await tx.insert(idempotencyKeys).values({
      operation: CORRECTION_PAYMENT_CLAIM_OPERATION,
      clientRequestId: String(requestId),
      refId: actor.userId,
      payloadHash: request.payloadHash,
    });
    return { claimed: true as const, replayed: false as const };
  }, { gate: "NONE" });
}

/** يحرر حجزاً لم يبدأ قبضه بعد؛ وجود دليل CONFIRMED يجعل التحرير محظوراً منعاً لضياع المال. */
export async function releaseSalesCorrectionPaymentClaim(
  requestId: number,
  actor: SalesControlActor,
  confirmation: "NO_EXTERNAL_PAYMENT_EXECUTED",
  options?: { forceRelease?: boolean; reason?: string | null },
) {
  assertManager(actor, "salesControl.releaseCorrectionPaymentClaim");
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "salesControl.releaseCorrectionPaymentClaim", actor.role === "admin" || actor.role === "manager", actor.operationAuthority);
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر تحرير حجز الدفع", why: "طلب التحكم غير موجود", doThis: "حدّث شاشة الاعتماد" }) });
    assertBranch(Number(request.branchId), actor);
    const claim = await loadCorrectionPaymentClaimTx(tx, requestId);
    if (!claim) return { released: true as const, replayed: true as const };
    const isForceRelease = Number(claim.refId) !== Number(actor.userId);
    let forceReason: string | null = null;
    if (isForceRelease) {
      if (options?.forceRelease !== true) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تحرير حجز الدفع",
            why: "الحجز باسم مراجع آخر",
            doThis: "اطلب من المراجع الظاهر في الطلب تحريره من حسابه، أو استخدم فك الحجز الإداري بصلاحية المالك/الأدمن بعد التأكد من عدم الدفع",
          }),
        });
      }
      const [callerRow] = await tx
        .select({
          isActive: users.isActive,
          isOwner: users.isOwner,
          role: users.role,
        })
        .from(users)
        .where(eq(users.id, actor.userId))
        .limit(1);
      if (
        !callerRow?.isActive ||
        !(callerRow.isOwner === true || callerRow.role === "admin")
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر فك حجز الدفع إدارياً",
            why: "فك حجز مراجع آخر محصور بحساب مالك أو أدمن نشط",
            doThis: "اطلب من المالك أو مدير النظام فك الحجز بعد التحقق من جهاز الدفع",
          }),
        });
      }
      const trimmedReason = (options.reason ?? "").trim().replace(/\s+/g, " ");
      if (trimmedReason.length < 3 || trimmedReason.length > 500) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر فك حجز الدفع إدارياً",
            why: "سبب فك الحجز الإداري مطلوب (3 إلى 500 محرف)",
            doThis: "اكتب سبب فك الحجز (مثل غياب أو تعطيل المراجع بعد التحقق من الجهاز) ثم أعد المحاولة",
          }),
        });
      }
      forceReason = trimmedReason;
    }
    if (confirmation !== "NO_EXTERNAL_PAYMENT_EXECUTED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحرير حجز دفع فرق التعديل",
          why: "لم يصل إقرار صريح بأن العملية لم تُنفذ على جهاز الدفع",
          doThis: "تحقق من الجهاز أولاً؛ إن لم تُنفذ العملية فأعد التحرير مع الإقرار الظاهر",
        }),
      });
    }
    if (await hasDurableCorrectionPaymentTx(tx, requestId)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحرير حجز دفع فرق التعديل",
          why: "للعملية دليل قبض مؤكد لم يُربط بعد بفاتورة وإيصال",
          doThis: "لا تمرّر البطاقة ثانيةً؛ أعد اعتماد الطلب بالمرجع نفسه أو عالج الإثبات مع المدير المالي",
        }),
      });
    }
    await clearCorrectionPaymentClaimsTx(tx, requestId, Number(claim.refId));
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(request.branchId) },
      {
        action: isForceRelease
          ? "sales.correctionPaymentClaim.forceReleased"
          : "sales.correctionPaymentClaim.released",
        entityType: "salesControlRequest",
        entityId: String(requestId),
        oldValue: { reviewerId: Number(claim.refId), state: "CLAIMED" },
        newValue: {
          state: "RELEASED",
          confirmation,
          ...(isForceRelease
            ? {
                forceRelease: true,
                forceReleasedBy: actor.userId,
                reason: forceReason,
              }
            : {}),
        },
      },
    );
    return { released: true as const, replayed: false as const, forceReleased: isForceRelease };
  }, { gate: "NONE" });
}

/**
 * يثبت دليل قبض فرق البطاقة في التزام مستقل قبل معاملة التصحيح. هذا ليس أثراً دفترياً:
 * الإيصال والقيد والفاتورة لا تُنشأ إلا في المعاملة التالية، لكن الدليل يبقى CONFIRMED عند
 * فشلها لأن العملية على جهاز الدفع الخارجي لا يستطيع ROLLBACK إلغاءها. requestId الحتمي
 * يعيد الدليل نفسه في المحاولة التالية بدلاً من تمرير البطاقة مرتين.
 */
async function prepareCorrectionExternalPaymentAttempt(
  requestId: number,
  actor: SalesControlActor,
  cashRouting?: SalesControlCashRouting | null,
) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "salesControl.approve", actor.role === "admin" || actor.role === "manager", actor.operationAuthority);
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر حفظ إثبات دفع فرق التعديل", why: "طلب التحكم غير موجود", doThis: "لا تمرّر البطاقة؛ حدّث شاشة الاعتماد" }) });
    assertBranch(Number(request.branchId), actor);
    const currentInvoice = (
      await tx.select({ createdBy: invoices.createdBy })
        .from(invoices).where(eq(invoices.id, Number(request.invoiceId))).limit(1)
    )[0];
    if (!currentInvoice) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر حفظ إثبات دفع فرق التعديل", why: "الفاتورة المرتبطة بالطلب غير موجودة", doThis: "لا تمرّر البطاقة وأبلغ مسؤول النظام برقم الطلب" }) });
    assertReviewerSeparation(
      request,
      currentInvoice.createdBy == null ? null : Number(currentInvoice.createdBy),
      actor,
    );
    if (request.status === "APPROVED") return null;
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر حفظ إثبات دفع فرق التعديل", why: `الطلب محسوم بالحالة ${request.status}`, doThis: "لا تمرّر البطاقة وحدّث شاشة الاعتماد" }) });
    }
    if (!["SALES_REISSUE", "SALES_EXCHANGE"].includes(request.requestType)) return null;
    if (idempotencyHash(request.payload) !== request.payloadHash) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر حفظ إثبات دفع فرق التعديل", why: "بيانات الطلب لا تطابق بصمتها المحفوظة", doThis: "لا تمرّر البطاقة؛ حدّث الشاشة وأنشئ طلباً جديداً" }) });
    }
    const payload = request.payload as unknown as SalesReissueControlPayload;
    const unconfirmedNonCash = resolvePayloadAdditionalLegs(payload).filter(
      (leg) =>
        leg.method !== "CASH" &&
        (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId?.trim()),
    );
    if (unconfirmedNonCash.length === 0) return null;
    if (unconfirmedNonCash.length > 1) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حفظ إثبات دفع فرق التعديل",
          why: "الطلب يحتوي أكثر من دفعة غير نقدية غير مؤكدة مسبقاً ولا يمكن ربطها بمحاولة دفع واحدة",
          doThis: "ارفض الطلب وأنشئ طلباً جديداً بدفعات غير نقدية مؤكدة مسبقاً أو بدفعة غير نقدية واحدة",
        }),
      });
    }
    const additional = unconfirmedNonCash[0]!;
    const claim = await loadCorrectionPaymentClaimTx(tx, requestId);
    if (!claim || Number(claim.refId) !== Number(actor.userId) || claim.payloadHash !== request.payloadHash) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر اعتماد دفع فرق التعديل",
          why: "عملية الدفع لم تُحجز لهذا المراجع قبل تنفيذها على الجهاز",
          doThis: "لا تمرّر البطاقة الآن؛ اضغط حقل مرجع الدفع لحجز الطلب أولاً ثم اتبع التعليمات",
        }),
      });
    }
    const reference = cashRouting?.reference?.trim() ?? "";
    const deviceId = cashRouting?.deviceId?.trim() ?? "";
    if (!reference || !deviceId) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر اعتماد تعديل الفاتورة",
          why: "فرق التعديل غير نقدي ولم يُرفق بمرجع العملية وهوية جهاز المراجع",
          doThis: "نفّذ المبلغ الظاهر على جهاز الدفع، ثم أدخل مرجع القسيمة واضغط اعتماد مرة واحدة",
        }),
      });
    }
    return createConfirmedExternalPaymentAttemptTx(tx, {
      branchId: Number(request.branchId),
      channel: "SALES_COLLECTION",
      method: additional.method as PosExternalPaymentMethod,
      amount: additional.amount,
      reference,
      requestId: correctionPaymentAttemptRequestId(requestId),
      deviceId,
    }, { ...actor, branchId: Number(request.branchId) });
  });
}

export async function approveSalesControlRequest(
  requestId: number,
  actor: SalesControlActor,
  reviewNote?: string | null,
  cashRouting?: SalesControlCashRouting | null,
) {
  assertManager(actor, "salesControl.approve");
  const note = reviewNote?.trim() || null;
  if (note && note.length > 500) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر اعتماد الطلب", why: "ملاحظة الاعتماد أطول من 500 محرف", doThis: "اختصر الملاحظة ثم أعد الاعتماد" }) });
  }
  const preparedExternalAttempt = await prepareCorrectionExternalPaymentAttempt(
    requestId,
    actor,
    cashRouting,
  );
  const executeApproval = () => withGovernanceTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "salesControl.approve", actor.role === "admin" || actor.role === "manager", actor.operationAuthority);
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
    assertBranch(Number(request.branchId), actor);
    const currentInvoice = (
      await tx.select({ createdBy: invoices.createdBy })
        .from(invoices).where(eq(invoices.id, Number(request.invoiceId))).limit(1)
    )[0];
    if (!currentInvoice) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة" });
    assertReviewerSeparation(
      request,
      currentInvoice.createdBy == null ? null : Number(currentInvoice.createdBy),
      actor,
    );
    if (request.status === "APPROVED") {
      return { request, replayed: true as const };
    }
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: `الطلب محسوم بالحالة ${request.status}` });
    }

    const legacyPending = (
      await tx.select({ id: returnRequests.id }).from(returnRequests).where(and(
        eq(returnRequests.invoiceId, Number(request.invoiceId)),
        eq(returnRequests.status, "PENDING_APPROVAL"),
      )).limit(1)
    )[0];
    if (legacyPending) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `يوجد طلب إرجاع قديم معلّق (#${legacyPending.id}) — احسمه قبل اعتماد هذا الطلب`,
      });
    }

    const live = await loadInvoiceControlSnapshotTx(tx, Number(request.invoiceId));
    if (live.hash !== request.snapshotHash) {
      await markStaleTx(tx, requestId, actor.userId, "تغيّرت الفاتورة بعد فتح الطلب");
      await clearCorrectionPaymentClaimsTx(tx, requestId, actor.userId);
      return { stale: true as const };
    }
    const storedSnapshot = request.invoiceSnapshot as unknown as InvoiceControlSnapshot;
    if (idempotencyHash(storedSnapshot) !== request.snapshotHash) {
      throw new TRPCError({ code: "CONFLICT", message: "لقطة الطلب لا تطابق بصمتها المحفوظة" });
    }
    if (idempotencyHash(request.payload) !== request.payloadHash) {
      throw new TRPCError({ code: "CONFLICT", message: "حمولة الطلب لا تطابق بصمتها المحفوظة" });
    }

    const effectiveActor = { ...actor, branchId: Number(request.branchId) };
    let effect: unknown;
    let resultInvoiceId: number | null = null;
    let exchangeCommandId: number | null = null;
    if (request.requestType === "SALES_DUE_DATE_CHANGE") {
      const payload = request.payload as unknown as SalesDueDateChangeControlPayload;
      const dueDate = normalizeDueDatePayload(payload);
      const lockedInvoice = (
        await tx.select().from(invoices)
          .where(eq(invoices.id, Number(request.invoiceId)))
          .for("update")
          .limit(1)
      )[0];
      if (!lockedInvoice) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة" });
      await assertLockedInvoiceControlSnapshotTx(tx, lockedInvoice, storedSnapshot);
      // تغيير تاريخ الاستحقاق (dueDate) لا ينشئ أي قيد محاسبي أو حركة دفترية، فلا يخضع لقفل الفترة.
      await tx.update(invoices).set({
        dueDate: dueDate ? new Date(`${dueDate}T00:00:00.000Z`) : null,
      }).where(eq(invoices.id, Number(request.invoiceId)));
      effect = {
        invoiceId: Number(request.invoiceId),
        oldDueDate: storedSnapshot.header.dueDate,
        dueDate,
      };
      resultInvoiceId = Number(request.invoiceId);
    } else if (request.requestType === "SALES_RETURN") {
      effect = await returnSaleInTx(tx, {
        // توجيه النقد يُدمَج هنا — بعد التحقّق من `payloadHash` أعلاه (فهو يُطابق الحمولة
        // **المخزَّنة** لا المُنفَّذة) وقبل أوّل أثر. المبلغ والطريقة والأسطر كما أُقرّت.
        ...applyCashRouting(request.payload as unknown as SalesReturnControlPayload, cashRouting),
        invoiceId: Number(request.invoiceId),
        operatorReason: request.reason,
        clientRequestId: `sales-control-${requestId}`,
        controlExpectedSnapshot: storedSnapshot,
      }, effectiveActor);
      resultInvoiceId = Number(request.invoiceId);
    } else if (request.requestType === "SALES_CANCEL") {
      effect = await cancelSaleInTx(tx, {
        // توجيه المرجع يُدمَج هنا — بعد التحقّق من `payloadHash` أعلاه وقبل أوّل أثر، تماماً
        // كما يُدمَج توجيه النقد للمرتجع. طريقة الاسترداد والمبلغ كما أُقرّا في الطلب.
        ...applyCancelCashRouting(request.payload as unknown as SalesCancelControlPayload, cashRouting),
        invoiceId: Number(request.invoiceId),
        reason: request.reason,
        clientRequestId: `sales-control-${requestId}`,
        controlExpectedSnapshot: storedSnapshot,
      }, effectiveActor);
      resultInvoiceId = Number(request.invoiceId);
    } else {
      const payload = request.payload as unknown as SalesReissueControlPayload;
      let routedPayload = applyCorrectionCashRouting(payload, cashRouting);
      const unconfirmedNonCash = resolvePayloadAdditionalLegs(routedPayload).filter(
        (leg) =>
          leg.method !== "CASH" &&
          (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId?.trim()),
      );
      if (unconfirmedNonCash.length > 1) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر اعتماد تعديل الفاتورة",
            why: "الطلب يحتوي أكثر من دفعة غير نقدية غير مؤكدة مسبقاً ولا يمكن ربطها بمرجع عملية واحدة",
            doThis: "ارفض الطلب وأنشئ طلباً جديداً بدفعات غير نقدية مؤكدة مسبقاً أو بدفعة غير نقدية واحدة",
          }),
        });
      }
      if (unconfirmedNonCash.length > 0) {
        if (!preparedExternalAttempt) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر اعتماد تعديل الفاتورة",
              why: "لم يُعثر على دليل قبض فرق التعديل المؤكد",
              doThis: "لا تمرّر البطاقة ثانيةً؛ حدّث الطلب وأدخل مرجع القسيمة نفسها ثم أعد الاعتماد",
            }),
          });
        }
        routedPayload = {
          ...routedPayload,
          ...(routedPayload.additionalPayment &&
          routedPayload.additionalPayment.method !== "CASH"
            ? {
                additionalPayment: {
                  ...routedPayload.additionalPayment,
                  reference: preparedExternalAttempt.externalReference,
                  externalPaymentAttemptId: Number(preparedExternalAttempt.id),
                  externalPaymentDeviceId: preparedExternalAttempt.deviceId,
                },
              }
            : {}),
          ...(routedPayload.additionalPayments?.length
            ? {
                additionalPayments: routedPayload.additionalPayments.map((leg) =>
                  leg.method !== "CASH" &&
                  (!leg.externalPaymentAttemptId ||
                    !leg.externalPaymentDeviceId?.trim())
                    ? {
                        ...leg,
                        reference: preparedExternalAttempt.externalReference,
                        externalPaymentAttemptId: Number(
                          preparedExternalAttempt.id,
                        ),
                        externalPaymentDeviceId: preparedExternalAttempt.deviceId,
                      }
                    : leg,
                ),
              }
            : {}),
        };
      }
      const originalExtraSummary =
        request.requestType === "SALES_EXCHANGE"
          ? await loadInvoiceExtraChargesSummaryTx(tx, Number(request.invoiceId))
          : null;
      // المالك ينفّذ طلبه هو: لا يصحّ أن يكون مُصدر قرار الائتمان ومستهلكه معاً
      // (validateApproval يرفضه) ⇒ يُطبَّق سقف ائتمان العميل العاديّ بدل التجاوز الموثّق.
      const selfExecuted = Number(request.requestedBy) === Number(actor.userId);
      const corrected = await correctSaleInTx(tx, {
        ...routedPayload,
        originalInvoiceId: Number(request.invoiceId),
        clientRequestId: `sales-control-${requestId}`,
        authorizedExternalPaymentOwnerUserId: Number(request.requestedBy),
        // مُصدر قرار الائتمان = طالب الطلب (request.requestedBy)؛ المستهلك = المعتمِد (actor.userId).
        // `assertReviewerSeparation` فوق تضمن actor ≠ requestedBy لغير المالك — الفصل حقيقيّ لا شكلي.
        ...(selfExecuted
          ? {}
          : { creditApproved: true, managerOverrideByUserId: Number(request.requestedBy) }),
        priceOverrideApproved: true,
        controlExpectedSnapshot: storedSnapshot,
      }, effectiveActor);
      effect = corrected;
      resultInvoiceId = corrected.correctedInvoiceId;
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(request.branchId) },
        {
          action: "sale.reissue",
          entityType: "invoice",
          entityId: String(request.invoiceId),
          oldValue: { invoiceId: Number(request.invoiceId), snapshotHash: request.snapshotHash },
          newValue: { ...corrected, requestId, reason: request.reason, execution: "GOVERNED_APPROVAL" },
        },
      );
      if (request.requestType === "SALES_EXCHANGE") {
        exchangeCommandId = await recordExchangeTx(
          tx,
          request,
          storedSnapshot,
          corrected,
          routedPayload,
          actor,
          originalExtraSummary?.netTotal,
        );
      }
    }

    const reviewedAt = new Date();
    const updated = await tx.update(salesControlRequests).set({
      status: "APPROVED",
      reviewedBy: actor.userId,
      reviewedAt,
      reviewNote: note,
      resultInvoiceId,
      appliedAt: reviewedAt,
    }).where(and(
      eq(salesControlRequests.id, requestId),
      eq(salesControlRequests.status, "PENDING"),
    ));
    if (extractAffectedRows(updated) !== 1) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة الطلب أثناء الاعتماد" });
    }
    await clearCorrectionPaymentClaimsTx(tx, requestId, actor.userId);
    return {
      request: { ...request, status: "APPROVED" as const, resultInvoiceId },
      effect,
      exchangeCommandId,
      replayed: false as const,
    };
  });
  let result: Awaited<ReturnType<typeof executeApproval>>;
  try {
    result = await executeApproval();
  } catch (cause) {
    if (!preparedExternalAttempt) throw cause;
    await withTx(async (tx) => {
      const request = (
        await tx.select().from(salesControlRequests)
          .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
      )[0];
      if (!request || request.status !== "PENDING") return;
      await markStaleTx(
        tx,
        requestId,
        actor.userId,
        "حُفظ دليل قبض فرق التعديل لكن تعذّر ترحيل التصحيح؛ يلزم طلب بديل بالمرجع نفسه",
      );
      await clearCorrectionPaymentClaimsTx(tx, requestId, actor.userId);
    }, { gate: "NONE" });
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "حُفظ قبض فرق التعديل ولم تُعدّل الفاتورة",
        why: cause instanceof Error ? cause.message : "فشل أحد حرّاس الترحيل بعد إثبات عملية جهاز الدفع",
        doThis: `لا تمرّر البطاقة ثانيةً؛ افتح طلب تعديل جديداً صالحاً وأدخل المرجع «${preparedExternalAttempt.externalReference}» ليُستهلك الإثبات المحفوظ، وإن تغيّر المبلغ فأحِل المرجع للمدير المالي لمعالجة الاسترداد`,
      }),
      cause,
    });
  }
  if ("stale" in result) {
    throw new TRPCError({
      code: "CONFLICT",
      message: preparedExternalAttempt
        ? appErrorMessage({
            what: "حُفظ قبض فرق التعديل ولم تُعدّل الفاتورة",
            why: "تغيّرت الفاتورة بعد حجز الدفع، فحُفظ إثبات الجهاز وأُغلق الطلب القديم من دون أي ترحيل جزئي",
            doThis: `لا تمرّر البطاقة ثانيةً؛ افتح طلب تعديل جديداً وأدخل المرجع «${preparedExternalAttempt.externalReference}» ليُعاد استعمال الإثبات المحفوظ`,
          })
        : "تغيّرت الفاتورة منذ الطلب؛ وُسم الطلب قديماً وافتح طلباً جديداً",
    });
  }
  try {
    publishRealtimeEvent<ApprovalResolvedPayload>(
        REALTIME_EVENT_TYPES.APPROVAL_RESOLVED,
        {
          entityType: "sales_control_request",
          entityId: requestId,
          decision: "APPROVED",
          outcome: "APPROVED",
          action: "APPROVE",
          actorUserId: actor.userId,
          managerId: actor.userId,
          branchId: Number(result.request.branchId),
          reason: note ?? null,
        },
        {
          branchId: Number(result.request.branchId),
        },
      );
  } catch {
    // fail-safe
  }
  return result;
}

export async function rejectSalesControlRequest(
  requestId: number,
  reason: string,
  actor: SalesControlActor,
) {
  assertManager(actor, "salesControl.reject");
  const note = normalizeReason(reason, "الرفض");
  const res = await withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "salesControl.reject", actor.role === "admin" || actor.role === "manager", actor.operationAuthority);
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
    assertBranch(Number(request.branchId), actor);
    const invoice = (
      await tx.select({ createdBy: invoices.createdBy }).from(invoices)
        .where(eq(invoices.id, Number(request.invoiceId))).limit(1)
    )[0];
    if (!invoice) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة" });
    assertReviewerSeparation(
      request,
      invoice.createdBy == null ? null : Number(invoice.createdBy),
      actor,
    );
    if (request.status === "REJECTED" && request.reviewNote === note) {
      return { request, replayed: true as const };
    }
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: `الطلب محسوم بالحالة ${request.status}` });
    }
    await assertCorrectionPaymentNotClaimedTx(tx, requestId, "رفض");
    const reviewedAt = new Date();
    await tx.update(salesControlRequests).set({
      status: "REJECTED",
      reviewedBy: actor.userId,
      reviewedAt,
      reviewNote: note,
    }).where(eq(salesControlRequests.id, requestId));
    return {
      request: { ...request, status: "REJECTED" as const, reviewedBy: actor.userId, reviewedAt, reviewNote: note },
      replayed: false as const,
    };
  }, { gate: "NONE" });

  try {
    publishRealtimeEvent<ApprovalResolvedPayload>(
      REALTIME_EVENT_TYPES.APPROVAL_RESOLVED,
      {
        entityType: "sales_control_request",
        entityId: requestId,
        decision: "REJECTED",
        outcome: "REJECTED",
        action: "REJECT",
        actorUserId: actor.userId,
        managerId: actor.userId,
        branchId: Number(res.request.branchId),
        reason: note ?? null,
      },
      {
        branchId: Number(res.request.branchId),
      },
    );
  } catch {
    // fail-safe
  }

  return res;
}

/**
 * ⭐ **سحبُ الطالب لطلبه** — مخرجُ الطريق المسدود (تدقيق ١/٩/٢٦، هجرة 0326).
 *
 * `assertReviewerSeparation` يحجب الطالبَ ومنشئَ الفاتورة عن **الاعتماد والرفض معاً**.
 * فحين يكون الطالبُ هو المديرَ الوحيد (و`returns.create` محصورٌ بمديرٍ فأعلى ⇒ الطالبُ مديرٌ
 * دائماً)، أو حين يبيع المالكُ بحسابه فيصير منشئَ الفاتورة، **لا يبقى في النظام أحدٌ يستطيع
 * حسم الطلب**. ومع الفهرس الفريد على `activeInvoiceId` تُقفَل الفاتورة ضدّ كلّ عمليات التحكّم
 * (مرتجع · إلغاء · تصحيح · استبدال · استحقاق) إلى الأبد — يلزمها تدخّلٌ مباشرٌ في القاعدة.
 *
 * **ولماذا لا يخرق هذا فصل المهام:** Maker-Checker يحرس **حركة المال**. والسحبُ لا يُحرّك
 * ديناراً ولا قطعةً — أثرُه الوحيد إخراجُ `status` من PENDING فيصير `activeInvoiceId` بـNULL
 * وتتحرّر الفاتورة. وهو **تراجعُ صاحب الاقتراح عن اقتراحه**، لا مراجعةٌ له. الاعتماد يبقى
 * محكوماً بمراجعٍ مستقلٍّ كما هو — لم يُمَسّ حرفٌ منه.
 *
 * ⛔ الطالبُ وحده يسحب. مديرٌ آخر يريد الإغلاق مسارُه `reject` بسببٍ موثَّق.
 */
export async function withdrawSalesControlRequest(
  requestId: number,
  reason: string,
  actor: Actor & { role?: string },
) {
  const note = normalizeReason(reason, "السحب");
  return withTx(async (tx) => {
    const request = (
      await tx.select().from(salesControlRequests)
        .where(eq(salesControlRequests.id, requestId)).for("update").limit(1)
    )[0];
    if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
    if (Number(request.requestedBy) !== Number(actor.userId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "السحب لصاحب الطلب وحده — إغلاقُ طلب غيرك يكون بالرفض من مراجعٍ مؤهَّل",
      });
    }
    // تكرارُ السحب بنفس السبب يُعاد تشغيله بلا خطأ (نمط `reject`).
    if (request.status === "WITHDRAWN" && request.reviewNote === note) {
      return { request, replayed: true as const };
    }
    if (request.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: `الطلب محسوم بالحالة ${request.status}` });
    }
    await assertCorrectionPaymentNotClaimedTx(tx, requestId, "سحب");
    const reviewedAt = new Date();
    await tx.update(salesControlRequests).set({
      status: "WITHDRAWN",
      // `reviewedBy` = الساحب = الطالب. يستثنيه `chk_sales_control_maker_checker` للحالة
      // WITHDRAWN وحدها (هجرة 0326)، ويبقى مُلزِماً على APPROVED/REJECTED.
      reviewedBy: actor.userId,
      reviewedAt,
      reviewNote: note,
    }).where(and(
      eq(salesControlRequests.id, requestId),
      eq(salesControlRequests.status, "PENDING"),
    ));
    return {
      request: { ...request, status: "WITHDRAWN" as const, reviewedBy: actor.userId, reviewedAt, reviewNote: note },
      replayed: false as const,
    };
  }, { gate: "NONE" });
}

export interface InvoiceExchangeAuditEntry {
  id: number;
  controlRequestId: number;
  originalInvoiceId: number;
  originalInvoiceNumber: string;
  replacementInvoiceId: number;
  replacementInvoiceNumber: string;
  originalTotal: string;
  replacementTotal: string;
  deltaAmount: string;
  settlementKind: "NONE" | "COLLECT" | "CASH_REFUND" | "CUSTOMER_CREDIT" | "OUTSTANDING";
  settlementMethod: "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET" | null;
  requestedBy: number;
  requestedByName: string | null;
  approvedBy: number;
  approvedByName: string | null;
  executedAt: Date;
}

export async function loadInvoiceExchangeAudit(
  invoiceId: number,
): Promise<InvoiceExchangeAuditEntry[]> {
  const db = requireDb();
  const origInv = alias(invoices, "exchOrigInvoice");
  const replInv = alias(invoices, "exchReplInvoice");
  const reqUser = alias(users, "exchReqUser");
  const appUser = alias(users, "exchAppUser");
  const rows = await db
    .select({
      id: salesExchangeCommands.id,
      controlRequestId: salesExchangeCommands.controlRequestId,
      originalInvoiceId: salesExchangeCommands.originalInvoiceId,
      originalInvoiceNumber: origInv.invoiceNumber,
      replacementInvoiceId: salesExchangeCommands.replacementInvoiceId,
      replacementInvoiceNumber: replInv.invoiceNumber,
      originalTotal: salesExchangeCommands.originalTotal,
      replacementTotal: salesExchangeCommands.replacementTotal,
      deltaAmount: salesExchangeCommands.deltaAmount,
      settlementKind: salesExchangeCommands.settlementKind,
      settlementMethod: salesExchangeCommands.settlementMethod,
      requestedBy: salesExchangeCommands.requestedBy,
      requestedByName: reqUser.name,
      approvedBy: salesExchangeCommands.approvedBy,
      approvedByName: appUser.name,
      executedAt: salesExchangeCommands.executedAt,
    })
    .from(salesExchangeCommands)
    .innerJoin(origInv, eq(origInv.id, salesExchangeCommands.originalInvoiceId))
    .innerJoin(replInv, eq(replInv.id, salesExchangeCommands.replacementInvoiceId))
    .leftJoin(reqUser, eq(reqUser.id, salesExchangeCommands.requestedBy))
    .leftJoin(appUser, eq(appUser.id, salesExchangeCommands.approvedBy))
    .where(
      or(
        eq(salesExchangeCommands.originalInvoiceId, invoiceId),
        eq(salesExchangeCommands.replacementInvoiceId, invoiceId),
      ),
    )
    .orderBy(desc(salesExchangeCommands.id));
  return rows.map((r) => ({
    id: Number(r.id),
    controlRequestId: Number(r.controlRequestId),
    originalInvoiceId: Number(r.originalInvoiceId),
    originalInvoiceNumber: r.originalInvoiceNumber,
    replacementInvoiceId: Number(r.replacementInvoiceId),
    replacementInvoiceNumber: r.replacementInvoiceNumber,
    originalTotal: String(r.originalTotal),
    replacementTotal: String(r.replacementTotal),
    deltaAmount: String(r.deltaAmount),
    settlementKind: r.settlementKind,
    settlementMethod: r.settlementMethod ?? null,
    requestedBy: Number(r.requestedBy),
    requestedByName: r.requestedByName ?? null,
    approvedBy: Number(r.approvedBy),
    approvedByName: r.approvedByName ?? null,
    executedAt: r.executedAt,
  }));
}

export async function listSalesControlRequests(
  actor: SalesControlActor,
  options?: {
    scan?: import("../decisions/scan").ScanPosition | null;
    status?: "PENDING" | "APPROVED" | "REJECTED" | "STALE" | "WITHDRAWN";
    mine?: boolean;
    /**
     * ترتيبُ الإرجاع قبل القصّ (300). الافتراضُ الأحدث أوّلاً (الشاشة)؛ وصندوق القرارات يطلب
     * `ASC` — الأقدم أوّلاً — لأنّ القصّ بالأحدث يُسقط أكثرَ الطلبات تأخّراً بالضبط حين يكثر
     * المعلَّق (Codex على #1004).
     */
    order?: "ASC" | "DESC";
  },
) {
  const db = requireDb();
  const delegatedReviewer = hasServiceOperationAuthority(actor.reviewAuthority, actor.userId, "salesControl.approve") || hasServiceOperationAuthority(actor.reviewAuthority, actor.userId, "salesControl.reject");
  const canReview = actor.operationPolicyEnabled ? delegatedReviewer : actor.role === "admin" || actor.role === "manager";
  const mineOnly = options?.mine === true || !canReview;
  const where = and(
    scanAfter(salesControlRequests.id, options?.scan),
    options?.status ? eq(salesControlRequests.status, options.status) : undefined,
    actor.role === "admin" ? undefined : eq(salesControlRequests.branchId, actor.branchId),
    mineOnly ? eq(salesControlRequests.requestedBy, actor.userId) : undefined,
  );
  const rows = await db.select({
    ...getTableColumns(salesControlRequests),
    invoiceNumber: invoices.invoiceNumber,
    invoiceStatus: invoices.status,
    invoiceTotal: invoices.total,
    invoiceCreatedBy: invoices.createdBy,
    invoiceCreatedByName: invoiceCreator.name,
    requestedByName: users.name,
    reviewedByName: controlReviewer.name,
    resultInvoiceNumber: resultInvoice.invoiceNumber,
    resultInvoiceDate: resultInvoice.invoiceDate,
    exchangeCommandId: salesExchangeCommands.id,
    exchangeOriginalTotal: salesExchangeCommands.originalTotal,
    exchangeReplacementTotal: salesExchangeCommands.replacementTotal,
    exchangeDeltaAmount: salesExchangeCommands.deltaAmount,
    exchangeSettlementKind: salesExchangeCommands.settlementKind,
    exchangeSettlementMethod: salesExchangeCommands.settlementMethod,
    exchangeExecutedAt: salesExchangeCommands.executedAt,
  }).from(salesControlRequests)
    .innerJoin(invoices, eq(invoices.id, salesControlRequests.invoiceId))
    .innerJoin(users, eq(users.id, salesControlRequests.requestedBy))
    .leftJoin(invoiceCreator, eq(invoiceCreator.id, invoices.createdBy))
    .leftJoin(controlReviewer, eq(controlReviewer.id, salesControlRequests.reviewedBy))
    .leftJoin(resultInvoice, eq(resultInvoice.id, salesControlRequests.resultInvoiceId))
    .leftJoin(salesExchangeCommands, eq(salesExchangeCommands.controlRequestId, salesControlRequests.id))
    .where(where)
    .orderBy(options?.order === "ASC" ? asc(salesControlRequests.id) : desc(salesControlRequests.id))
    .limit(300);

  const pendingIds = rows
    .filter((r) => r.status === "PENDING")
    .map((r) => String(r.id));
  const claimByRequestId = new Map<number, { reviewerId: number; reviewerName: string | null }>();
  if (pendingIds.length > 0) {
    const claimRows = await db
      .select({
        requestIdText: idempotencyKeys.clientRequestId,
        reviewerId: idempotencyKeys.refId,
        reviewerName: users.name,
      })
      .from(idempotencyKeys)
      .leftJoin(users, eq(users.id, idempotencyKeys.refId))
      .where(and(
        eq(idempotencyKeys.operation, CORRECTION_PAYMENT_CLAIM_OPERATION),
        inArray(idempotencyKeys.clientRequestId, pendingIds),
      ));
    for (const c of claimRows) {
      const rid = Number(c.requestIdText);
      const revId = Number(c.reviewerId ?? 0);
      if (rid > 0 && revId > 0) {
        claimByRequestId.set(rid, {
          reviewerId: revId,
          reviewerName: c.reviewerName ?? null,
        });
      }
    }
  }
  return rows.map((row) => {
    const claim = claimByRequestId.get(Number(row.id));
    return {
      ...row,
      paymentClaimedBy: claim?.reviewerId ?? null,
      paymentClaimedByName: claim?.reviewerName ?? null,
    };
  });
}

export async function getSalesControlRequest(
  requestId: number,
  actor: SalesControlActor,
) {
  const db = requireDb();
  const request = (
    await db.select().from(salesControlRequests)
      .where(eq(salesControlRequests.id, requestId)).limit(1)
  )[0];
  if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
  assertBranch(Number(request.branchId), actor);
  const delegatedReviewer = hasServiceOperationAuthority(actor.reviewAuthority, actor.userId, "salesControl.approve") || hasServiceOperationAuthority(actor.reviewAuthority, actor.userId, "salesControl.reject");
  const canReview = actor.operationPolicyEnabled ? delegatedReviewer : actor.role === "admin" || actor.role === "manager";
  if (!canReview && Number(request.requestedBy) !== actor.userId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا تملك صلاحية عرض هذا الطلب" });
  }
  return request;
}
