import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, like, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  deliveryConsignments,
  deliveryParties,
  deliveryShipmentMembers,
  invoices,
  receipts,
} from "../../../drizzle/schema";
import { logAuditTx } from "../auditService";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { assertApprover, resolveApprovalActor } from "../approval/ownerGate";
import { assertOperationAuthorityTx } from "../authorization/operationAuthority";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { adjustCustomerBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { closeDeferredSaleRefundEffectsTx } from "../reversal/deferredRefund";
import { loadRefundCaps } from "../returns/refundCaps";
import { loadExcessFeeSourceTx } from "./excessFeeRefund";
import { reserveExternalRefundConfirmationTx } from "../externalRefundConfirmation";
import { resolveBranchCashShiftTx } from "../shiftService";
import {
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import { type Actor, withTx } from "../tx";
import { allocateVoucherToInvoiceTx } from "../voucher/invoiceAllocation";
import { paymentAccountRole } from "./posting";
import { consignmentFeeDueSql } from "./fees";
import { refundHeldDeliveryFeeForReturnTx } from "./returns";
import type { DeliveryTxActor } from "./types";

type NonCashRail = "CARD" | "TRANSFER" | "WALLET" | "CHECK";
type RefundNote = {
  kind: "FEE" | "GOODS" | "EXTRA_CHARGE";
  consignmentId: number | null;
  invoiceId: number;
  purpose?: "CONSOLIDATION";
  sourceReceiptIds: number[];
  providerReference?: string;
};
export function deliveryRefundError(why: string) {
  return new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر رد مقبوضات التوصيل",
      why,
      doThis:
        "راجع إيصالات القبض والرد الأصلية وحالة الإرسالية قبل إعادة المحاولة؛ لا تنفذ استرداداً خارجياً مكرراً",
    }),
  });
}
function parseNote(raw: string | null): RefundNote | null {
  try {
    const v: unknown = JSON.parse(raw ?? "null");
    if (v && typeof v === "object" && "deliveryRefund" in v) {
      const n = v.deliveryRefund as RefundNote;
      return n &&
        (n.kind === "FEE" || n.kind === "GOODS" || n.kind === "EXTRA_CHARGE") &&
        (Number.isInteger(n.consignmentId) ||
          (n.consignmentId === null &&
            n.purpose === "CONSOLIDATION" &&
            n.kind === "FEE")) &&
        Number.isInteger(n.invoiceId) &&
        Array.isArray(n.sourceReceiptIds)
        ? n
        : null;
    }
  } catch {}
  return null;
}
function scope(actor: DeliveryTxActor, branchId: number) {
  if (
    actor.role !== "admin" &&
    actor.isOwner !== true &&
    actor.branchId !== branchId
  )
    throw deliveryRefundError("الإرسالية أو الإيصال يتبع فرعاً آخر");
}

function isReplacedOrDismissedRefundNote(
  internalNote: string | null | undefined,
): boolean {
  const raw = internalNote ?? "";
  return (
    raw.includes('"ALT-CASH-#') ||
    raw.includes(":REPLACED_BY:") ||
    raw.includes(":DISMISSED")
  );
}

function isActionableDeliveryRefundRow(row: {
  status: string;
  approvalStatus: string;
  internalNote: string | null;
}): boolean {
  if (isReplacedOrDismissedRefundNote(row.internalNote)) return false;
  if (row.status === "PENDING" && row.approvalStatus === "PENDING_APPROVAL") {
    return true;
  }
  return row.status === "FAILED" && row.approvalStatus === "REJECTED";
}

function parseRefundOutAttribution(
  internalNote: string | null | undefined,
): { sourceReceiptIds: number[]; originalMethod: string | null } | null {
  if (!internalNote) return null;
  try {
    const v = JSON.parse(internalNote) as {
      deliveryRefund?: { sourceReceiptIds?: unknown };
      deliveryRefundAltCash?: {
        sourceReceiptIds?: unknown;
        originalMethod?: unknown;
      };
    };
    const payload = v?.deliveryRefund ?? v?.deliveryRefundAltCash;
    if (!payload || !Array.isArray(payload.sourceReceiptIds)) return null;
    const sourceReceiptIds = payload.sourceReceiptIds
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id));
    const originalMethod =
      typeof v?.deliveryRefundAltCash?.originalMethod === "string"
        ? v.deliveryRefundAltCash.originalMethod
        : null;
    return { sourceReceiptIds, originalMethod };
  } catch {
    return null;
  }
}

function isOutAttributableToSourcePool(
  out: { paymentMethod: string; internalNote: string | null },
  currentSourceIds: Set<number>,
  currentMethod: string,
): boolean {
  const attr = parseRefundOutAttribution(out.internalNote);
  if (attr && attr.sourceReceiptIds.length > 0) {
    return attr.sourceReceiptIds.some((id) => currentSourceIds.has(id));
  }
  if (attr?.originalMethod) {
    return attr.originalMethod === currentMethod;
  }
  return out.paymentMethod === currentMethod;
}

async function validateAndLockDeliveryRefundSourceTx(
  tx: Tx,
  params: {
    receiptId: number;
    initialRefund: typeof receipts.$inferSelect;
    note: RefundNote;
  },
  actor: Actor,
) {
  const { receiptId, initialRefund, note } = params;
  if (
    !isActionableDeliveryRefundRow(initialRefund) ||
    initialRefund.direction !== "OUT" ||
    initialRefund.cashBucket != null ||
    !["CARD", "TRANSFER", "WALLET", "CHECK"].includes(
      initialRefund.paymentMethod,
    )
  )
    throw deliveryRefundError(
      "حالة طلب الرد أو وسيلته لا تسمح بتنفيذ استرداد غير نقدي",
    );
  let cn: typeof deliveryConsignments.$inferSelect | undefined;
  if (note.purpose === "CONSOLIDATION") {
    const source = await loadExcessFeeSourceTx(
      tx,
      { sourceKind: "INVOICE", sourceId: note.invoiceId },
      { ...actor, branchId: Number(initialRefund.branchId) },
      { lock: true, allowedPendingReceiptId: receiptId },
    );
    if (
      note.sourceReceiptIds.length === 0 ||
      !note.sourceReceiptIds.every((id) => source.allSourceIds.includes(id)) ||
      !money(initialRefund.amount).lte(money(source.amount))
    )
      throw deliveryRefundError(
        "تغير مصدر الأجرة الزائدة منذ تقديم طلب الرد",
      );
  } else {
    cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, note.consignmentId!))
        .limit(1)
    )[0];
    if (
      !cn ||
      Number(cn.invoiceId) !== note.invoiceId ||
      Number(cn.branchId) !== Number(initialRefund.branchId) ||
      Number(initialRefund.invoiceId) !== note.invoiceId
    )
      throw deliveryRefundError(
        "مصدر طلب الرد لم يعد يطابق الإرسالية والفاتورة",
      );
    await tx
      .select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(cn.partyId)))
      .for("update");
    await assertReturnEligibleTx(tx, cn, note.kind === "FEE");
    cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, note.consignmentId!))
        .for("update")
        .limit(1)
    )[0];
    if (
      !cn ||
      Number(cn.invoiceId) !== note.invoiceId ||
      Number(cn.branchId) !== Number(initialRefund.branchId)
    )
      throw deliveryRefundError("تغيّر مصدر الإرسالية أثناء اعتماد الرد");
  }
  const currentRefund = (
    await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, receiptId))
      .for("update")
      .limit(1)
  )[0];
  if (
    !currentRefund ||
    !isActionableDeliveryRefundRow(currentRefund) ||
    currentRefund.direction !== "OUT" ||
    currentRefund.cashBucket != null ||
    currentRefund.internalNote !== initialRefund.internalNote ||
    currentRefund.amount !== initialRefund.amount ||
    currentRefund.paymentMethod !== initialRefund.paymentMethod ||
    currentRefund.branchId !== initialRefund.branchId ||
    currentRefund.invoiceId !== initialRefund.invoiceId
  )
    throw deliveryRefundError(
      "تغير طلب الرد بالتوازي؛ حدّث حالته قبل إعادة التنفيذ",
    );
  const inv = (
    await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, note.invoiceId))
      .for("update")
      .limit(1)
  )[0];
  if (!inv) throw deliveryRefundError("فاتورة طلب الرد غير موجودة");
  const amount = round2(money(currentRefund.amount));
  if (note.kind === "FEE") {
    if (cn?.feeSettledAt != null && cn.feeCollection !== "SHOP")
      throw deliveryRefundError(
        "أجرة الناقل سددت فعلياً؛ ردها للعميل يحتاج قرار مصروف مستقل",
      );
    const currentSourceIds = new Set(note.sourceReceiptIds.map(Number));
    const sources = await tx
      .select()
      .from(receipts)
      .where(
        and(
          inArray(receipts.id, note.sourceReceiptIds),
          eq(receipts.invoiceId, note.invoiceId),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const outs = await tx
      .select({
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, note.invoiceId),
          or(
            inArray(receipts.referenceNumber, [
              `DLV-FEE-INV-${note.invoiceId}`,
              ...(cn == null ? [] : [String(cn.consignmentNumber)]),
            ]),
            sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
          ),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const attributableOuts = outs.filter((out) =>
      isOutAttributableToSourcePool(
        out,
        currentSourceIds,
        currentRefund.paymentMethod,
      ),
    );
    const remainingHeld = sources
      .reduce((s, r) => s.plus(money(r.amount)), money(0))
      .minus(
        attributableOuts.reduce((s, r) => s.plus(money(r.amount)), money(0)),
      );
    if (
      sources.length !== new Set(note.sourceReceiptIds).size ||
      sources.some(
        (r) =>
          !(String(r.referenceNumber ?? "").startsWith("DLV-FEE-")) ||
          r.paymentMethod !== currentRefund.paymentMethod ||
          r.branchId !== currentRefund.branchId,
      ) ||
      amount.gt(remainingHeld)
    )
      throw deliveryRefundError(
        "الرد يتجاوز صافي أمانة الأجرة أو يخالف وسيلة القبض الأصلية",
      );
  } else if (note.kind === "EXTRA_CHARGE") {
    const currentSourceIds = new Set(note.sourceReceiptIds.map(Number));
    const sources = await tx
      .select()
      .from(receipts)
      .where(
        and(
          inArray(receipts.id, note.sourceReceiptIds),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const outs = await tx
      .select({
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, note.invoiceId),
          eq(
            receipts.referenceNumber,
            `DLV-EXTRA-REFUND-${note.consignmentId ?? note.invoiceId}`,
          ),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const attributableOuts = outs.filter((out) =>
      isOutAttributableToSourcePool(
        out,
        currentSourceIds,
        currentRefund.paymentMethod,
      ),
    );
    if (
      sources.length !== currentSourceIds.size ||
      sources.some(
        (r) =>
          r.paymentMethod !== currentRefund.paymentMethod ||
          r.branchId !== currentRefund.branchId,
      ) ||
      amount.gt(
        sources
          .reduce((s, r) => s.plus(money(r.amount)), money(0))
          .minus(
            attributableOuts.reduce(
              (s, r) => s.plus(money(r.amount)),
              money(0),
            ),
          ),
      )
    )
      throw deliveryRefundError(
        "الرد يتجاوز صافي مقبوضات الأجور الإضافية أو يخالف وسيلة القبض الأصلية",
      );
  } else {
    const cap = await loadRefundCaps(tx, note.invoiceId, { lock: true });
    const altGoodsOuts = await tx
      .select({
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, note.invoiceId),
          like(receipts.referenceNumber, "DLV-ALT-REFUND-%"),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const legacySourceIds = Array.from(
      new Set(
        altGoodsOuts.flatMap((out) => {
          const attr = parseRefundOutAttribution(out.internalNote);
          return attr && !attr.originalMethod ? attr.sourceReceiptIds : [];
        }),
      ),
    );
    const legacySourceRows =
      legacySourceIds.length > 0
        ? await tx
            .select({
              id: receipts.id,
              paymentMethod: receipts.paymentMethod,
            })
            .from(receipts)
            .where(inArray(receipts.id, legacySourceIds))
        : [];
    const legacyMethodById = new Map(
      legacySourceRows.map((r) => [Number(r.id), r.paymentMethod]),
    );
    const altConsumedOnMethod = altGoodsOuts
      .filter((out) => {
        const attr = parseRefundOutAttribution(out.internalNote);
        if (attr?.originalMethod) {
          return attr.originalMethod === currentRefund.paymentMethod;
        }
        if (attr && attr.sourceReceiptIds.length > 0) {
          return attr.sourceReceiptIds.some(
            (id) => legacyMethodById.get(id) === currentRefund.paymentMethod,
          );
        }
        return out.paymentMethod === currentRefund.paymentMethod;
      })
      .reduce((s, r) => s.plus(money(r.amount)), money(0));
    const effectiveMethodCap = (
      cap.netByMethod.get(currentRefund.paymentMethod as NonCashRail) ??
      money(0)
    ).minus(altConsumedOnMethod);
    if (
      amount.gt(cap.pool) ||
      amount.gt(effectiveMethodCap) ||
      amount.gt(money(inv.paidAmount))
    )
      throw deliveryRefundError(
        "الرد يتجاوز صافي مقبوضات البضاعة غير المردودة على الوسيلة الأصلية",
      );
  }
  return { refund: currentRefund, inv, cn, amount };
}
/** Pending is a reserved refund request, never evidence that money has left. */
export async function createPendingDeliveryRefundTx(
  tx: Tx,
  input: {
    cn?: typeof deliveryConsignments.$inferSelect;
    invoiceSource?: {
      invoiceId: number;
      branchId: number;
      sourceNumber: string;
    };
    kind: "FEE" | "GOODS" | "EXTRA_CHARGE";
    method: NonCashRail;
    amount: string;
    sourceReceiptIds: number[];
    customerId: number | null;
  },
  actor: DeliveryTxActor,
) {
  const invoiceId = input.cn?.invoiceId ?? input.invoiceSource?.invoiceId;
  const branchId = input.cn?.branchId ?? input.invoiceSource?.branchId;
  const consignmentId = input.cn == null ? null : Number(input.cn.id);
  if (invoiceId == null || branchId == null)
    throw deliveryRefundError(
      "مصدر الإرسالية لا يحمل فاتورة؛ استخدم مسار مصدر المعالجة المخصص",
    );
  const rows = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.invoiceId, Number(invoiceId)),
        eq(receipts.direction, "OUT"),
        inArray(receipts.status, ["PENDING", "COMPLETED"]),
      ),
    )
    .for("update");
  const sourceIdsKey = (ids: number[]) =>
    Array.from(new Set(ids.map(Number))).sort((a, b) => a - b).join(",");
  const targetSourceKey = sourceIdsKey(input.sourceReceiptIds);
  const matchingPending = rows.find((r) => {
    if (r.status !== "PENDING" || r.approvalStatus !== "PENDING_APPROVAL")
      return false;
    const n = parseNote(r.internalNote);
    return (
      n?.consignmentId === consignmentId &&
      n.kind === input.kind &&
      r.paymentMethod === input.method
    );
  });
  if (matchingPending) {
    if (!money(matchingPending.amount).eq(money(input.amount)))
      throw deliveryRefundError(
        "مبلغ طلب الاسترداد السابق يختلف عن تخصيص القبض الحالي",
      );
    return Number(matchingPending.id);
  }
  if (consignmentId != null) {
    const matchingCompleted = rows.find((r) => {
      if (r.status !== "COMPLETED") return false;
      const n = parseNote(r.internalNote);
      return (
        n?.consignmentId === consignmentId &&
        n.kind === input.kind &&
        r.paymentMethod === input.method &&
        sourceIdsKey(n.sourceReceiptIds) === targetSourceKey &&
        money(r.amount).eq(money(input.amount))
      );
    });
    if (matchingCompleted) return Number(matchingCompleted.id);
  }
  const note: RefundNote = {
    kind: input.kind,
    consignmentId,
    ...(consignmentId == null ? { purpose: "CONSOLIDATION" as const } : {}),
    invoiceId: Number(invoiceId),
    sourceReceiptIds: input.sourceReceiptIds,
  };
  assertNonPhysicalOutReceipt({
    classification: "NON_CASH_METHOD",
    paymentMethod: input.method,
    cashBucket: null,
    approvalStatus: "PENDING_APPROVAL",
    operation: "طلب رد مقبوضات توصيل غير نقدي",
  });
  const inserted = await tx.insert(receipts).values({
    branchId: Number(branchId),
    invoiceId: Number(invoiceId),
    shiftId: null,
    direction: "OUT",
    amount: input.amount,
    paymentMethod: input.method,
    cashBucket: null,
    status: "PENDING",
    approvalStatus: "PENDING_APPROVAL",
    partyType: input.kind === "FEE" || input.customerId == null ? "OTHER" : "CUSTOMER",
    partyId: input.kind === "FEE" ? null : input.customerId,
    referenceNumber:
      input.kind === "FEE"
        ? `DLV-FEE-INV-${Number(invoiceId)}`
        : input.kind === "EXTRA_CHARGE"
          ? `DLV-EXTRA-REFUND-${consignmentId}`
          : `DLV-GOODS-REFUND-${consignmentId}`,
    internalNote: JSON.stringify({ deliveryRefund: note }),
    description: `طلب استرداد ${input.kind === "FEE" ? "أمانة الأجرة" : input.kind === "EXTRA_CHARGE" ? "الأجور الإضافية" : "البضاعة"} — ${input.cn?.consignmentNumber ?? input.invoiceSource?.sourceNumber} — بانتظار اعتماد التنفيذ الخارجي`,
    createdBy: actor.userId,
  });
  return extractInsertId(inserted);
}

/** Lock all historical members: the original fee owner may no longer be the active leader. */
async function assertReturnEligibleTx(
  tx: Tx,
  cn: typeof deliveryConsignments.$inferSelect,
  wholeShipment = true,
) {
  if (cn.invoiceId == null)
    throw deliveryRefundError("الإرسالية تحتاج مسار رد مصدر المعالجة المخصص");
  const membership = wholeShipment
    ? (
        await tx
          .select()
          .from(deliveryShipmentMembers)
          .where(eq(deliveryShipmentMembers.consignmentId, Number(cn.id)))
          .limit(1)
      )[0]
    : null;
  const leader = membership?.leaderConsignmentId ?? Number(cn.id);
  const members = wholeShipment
    ? await tx
        .select({ id: deliveryShipmentMembers.consignmentId })
        .from(deliveryShipmentMembers)
        .where(eq(deliveryShipmentMembers.leaderConsignmentId, leader))
    : [];
  const ids = Array.from(
    new Set([leader, Number(cn.id), ...members.map((m) => Number(m.id))]),
  ).sort((a, b) => a - b);
  const rows = await tx
    .select()
    .from(deliveryConsignments)
    .where(inArray(deliveryConsignments.id, ids))
    .orderBy(deliveryConsignments.id)
    .for("update");
  const invoiceIds = rows
    .flatMap((r) => (r.invoiceId == null ? [] : [Number(r.invoiceId)]))
    .sort((a, b) => a - b);
  const invoiceRows = invoiceIds.length
    ? await tx
        .select()
        .from(invoices)
        .where(inArray(invoices.id, invoiceIds))
        .orderBy(invoices.id)
        .for("update")
    : [];
  const byInvoice = new Map(invoiceRows.map((r) => [Number(r.id), r]));
  if (
    rows.length !== ids.length ||
    rows.some((r) => {
      const invoice = byInvoice.get(Number(r.invoiceId));
      return (
        r.branchId !== cn.branchId ||
        r.partyId !== cn.partyId ||
        !invoice ||
        (!["RETURNED", "CANCELLED"].includes(r.status) &&
          !["RETURNED", "CANCELLED"].includes(invoice.status))
      );
    })
  )
    throw deliveryRefundError(
      "ما زال عضو من الإرسالية أو بضاعته نشطاً؛ لا ترد أجرة الإرسالية كاملة قبل اكتمال الرجوع",
    );
}

export async function requestReturnedInvoiceFeeRefund(
  input: {
    consignmentId: number;
    reason: string;
    clientRequestId: string;
    refundShiftId?: number | null;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "delivery.returnConsignment",
      true,
    );
    const preview = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .limit(1)
    )[0];
    if (!preview) throw deliveryRefundError("الإرسالية غير موجودة");
    scope(actor, Number(preview.branchId));
    if (input.reason.trim().length < 3)
      throw deliveryRefundError("اكتب سبب رد أجرة التوصيل بعد المرتجع");
    const fingerprint = idempotencyHash(input),
      replay = await checkIdempotency(
        tx,
        "delivery.feeRefund.request",
        input.clientRequestId,
        fingerprint,
      );
    if (replay != null) {
      const refunds = await tx
        .select({ id: receipts.id, note: receipts.internalNote })
        .from(receipts)
        .where(
          and(
            eq(receipts.invoiceId, Number(preview.invoiceId)),
            eq(receipts.direction, "OUT"),
          ),
        );
      return {
        consignmentId: input.consignmentId,
        pendingFeeRefundReceiptId:
          refunds.find((r) => {
            const n = parseNote(r.note);
            return n?.kind === "FEE" && n.consignmentId === input.consignmentId;
          })?.id ?? null,
        feeAlreadyPaidToCourier: preview.feeSettledAt != null,
        replayed: true,
      };
    }
    const original =
      preview.invoiceId == null && preview.workOrderId == null
        ? []
        : await tx
            .select({ method: receipts.paymentMethod })
            .from(receipts)
            .where(
              and(
                preview.workOrderId == null
                  ? eq(receipts.invoiceId, Number(preview.invoiceId))
                  : preview.invoiceId == null
                    ? eq(receipts.workOrderId, Number(preview.workOrderId))
                    : or(
                        eq(receipts.invoiceId, Number(preview.invoiceId)),
                        eq(receipts.workOrderId, Number(preview.workOrderId)),
                      ),
                or(
                  ...(preview.invoiceId == null
                    ? []
                    : [eq(receipts.referenceNumber, `DLV-FEE-INV-${Number(preview.invoiceId)}`)]),
                  ...(preview.workOrderId == null
                    ? []
                    : [eq(receipts.referenceNumber, `DLV-FEE-WO-${Number(preview.workOrderId)}`)]),
                  sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
                ),
                eq(receipts.direction, "IN"),
                eq(receipts.status, "COMPLETED"),
              ),
            );
    let cashSource: { shiftId: number } | null = null;
    if (original.some((r) => r.method === "CASH")) {
      cashSource = await resolveBranchCashShiftTx(
        tx,
        Number(preview.branchId),
        input.refundShiftId ?? null,
      );
      await lockCashSourceForUpdate(tx, {
        branchId: Number(preview.branchId),
        cashBucket: "DRAWER",
        shiftId: cashSource.shiftId,
      });
    }
    await tx
      .select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(preview.partyId)))
      .for("update");
    await assertReturnEligibleTx(tx, preview);
    const cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .for("update")
        .limit(1)
    )[0]!;
    if (
      cn.invoiceId !== preview.invoiceId ||
      cn.partyId !== preview.partyId ||
      cn.branchId !== preview.branchId
    )
      throw deliveryRefundError(
        "تغيّر مصدر الإرسالية أثناء طلب الرد؛ حدّث المستند وأعد المحاولة",
      );
    const result = await refundHeldDeliveryFeeForReturnTx(
      tx,
      cn,
      actor,
      cashSource,
    );
    await recordIdempotencyKey(
      tx,
      "delivery.feeRefund.request",
      input.clientRequestId,
      input.consignmentId,
      fingerprint,
    );
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(cn.branchId) },
      {
        action: "delivery.feeRefund.request",
        entityType: "deliveryConsignment",
        entityId: String(cn.id),
        newValue: { reason: input.reason, ...result },
      },
    );
    return { consignmentId: input.consignmentId, ...result, replayed: false };
  });
}

export async function approveDeliveryPaymentRefund(
  input: {
    receiptId: number;
    providerReference: string;
    clientRequestId: string;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: "MONEY_OUT",
      subject: `رد مقبوضات توصيل #${input.receiptId}`,
      legacy: () => {
        throw deliveryRefundError(
          "اعتماد التنفيذ الخارجي محصور بحساب مالك نشط",
        );
      },
    });
    let refund = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.receiptId))
        .limit(1)
    )[0];
    const note = refund ? parseNote(refund.internalNote) : null;
    if (!refund || !note)
      throw deliveryRefundError("الإيصال ليس طلب رد مقبوضات توصيل موثق المصدر");
    scope(actor, Number(refund.branchId));
    const reference = input.providerReference.trim();
    if (reference.length < 3 || reference.length > 100)
      throw deliveryRefundError(
        "مرجع نجاح الاسترداد لدى المزوّد مطلوب (3–100 محرف)",
      );
    const requestHash = idempotencyHash({
      ...input,
      providerReference: reference,
    });
    const requestReplay = await checkIdempotency(
      tx,
      "delivery.refund.execute",
      input.clientRequestId,
      requestHash,
    );
    if (requestReplay != null)
      return { receiptId: input.receiptId, replayed: true };
    if (refund.status === "COMPLETED" && refund.approvalStatus === "APPROVED") {
      if (note.providerReference !== reference)
        throw deliveryRefundError("طلب الرد منفذ سابقاً بمرجع خارجي مختلف");
      return { receiptId: input.receiptId, replayed: true };
    }
    const validated = await validateAndLockDeliveryRefundSourceTx(
      tx,
      { receiptId: input.receiptId, initialRefund: refund, note },
      actor,
    );
    refund = validated.refund;
    const { inv, cn, amount } = validated;
    assertNonPhysicalOutReceipt({
      classification: "NON_CASH_METHOD",
      paymentMethod: refund.paymentMethod,
      cashBucket: refund.cashBucket,
      approvalStatus: "APPROVED",
      operation: "اعتماد رد توصيل غير نقدي",
    });
    await reserveExternalRefundConfirmationTx(tx, {
      receiptId: input.receiptId,
      method: refund.paymentMethod,
      reference,
    });
    await tx
      .update(receipts)
      .set({
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        executedBy: actor.userId,
        executedAt: new Date(),
        ...(note.kind === "FEE" ? { partyType: "OTHER" as const, partyId: null } : {}),
        internalNote: JSON.stringify({
          deliveryRefund: { ...note, providerReference: reference },
        }),
      })
      .where(eq(receipts.id, input.receiptId));
    const asset = paymentAccountRole(refund.paymentMethod, null, "OUT"),
      counter = note.kind === "FEE" ? "COURIER_PAYABLE" : "AR",
      type = note.kind === "FEE" ? "DELIVERY_FEE_HELD" : "PAYMENT_OUT";
    const components = {
      roleDebits: { [counter]: amount },
      roleCredits: { [asset]: amount },
    };
    await postEntry(tx, {
      entryType: type,
      branchId: Number(refund.branchId),
      invoiceId: note.invoiceId,
      receiptId: input.receiptId,
      customerId: inv.customerId,
      amount: note.kind === "FEE" ? amount.neg() : amount,
      paymentMethod: refund.paymentMethod,
      dedupeKey: `DELIVERY_PAYMENT_REFUND:${input.receiptId}`,
      notes: `استرداد ${note.kind} ${cn?.consignmentNumber ?? `INV-${note.invoiceId}`} — مرجع المزوّد ${reference}`,
      postingIntent: createPostingIntent(
        note.kind === "FEE"
          ? "DELIVERY_FEE_HELD_PAYOUT"
          : "PAYMENT_OUT_CUSTOMER_REFUND",
        type,
        [debitLine(counter, amount), creditLine(asset, amount)],
        components,
      ),
      postingSourceComponents: components,
    });
    if (note.kind === "GOODS") {
      await allocateVoucherToInvoiceTx(tx, {
        invoiceId: note.invoiceId,
        amount,
        direction: "OUT",
        paymentMethod: refund.paymentMethod,
        voucherBranchId: Number(refund.branchId),
      });
      if (inv.customerId != null)
        await adjustCustomerBalance(tx, Number(inv.customerId), amount);
      await closeDeferredSaleRefundEffectsTx(
        tx,
        {
          invoiceId: note.invoiceId,
          receiptId: input.receiptId,
          amount,
          reason: `تنفيذ رد توصيل بمرجع ${reference}`,
        },
        actor,
      );
    } else if (note.kind === "EXTRA_CHARGE" && inv.customerId != null) {
      await adjustCustomerBalance(tx, Number(inv.customerId), amount);
    }
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(refund.branchId) },
      {
        action: "delivery.refund.execute",
        entityType: "receipt",
        entityId: String(input.receiptId),
        newValue: {
          kind: note.kind,
          providerReference: reference,
          amount: toDbMoney(amount),
          makerUserId: refund.createdBy,
          approverUserId: actor.userId,
        },
      },
    );
    await recordIdempotencyKey(
      tx,
      "delivery.refund.execute",
      input.clientRequestId,
      input.receiptId,
      requestHash,
    );
    return { receiptId: input.receiptId, replayed: false };
  });
}

export async function rejectDeliveryPaymentRefund(
  input: {
    branchId: number;
    receiptId: number;
    reason: string;
    dismiss?: boolean;
    clientRequestId: string;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      throw deliveryRefundError("سبب رفض طلب الرد مطلوب (3–500 محرف)");
    }
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: "MONEY_OUT",
      subject: `رفض طلب رد توصيل غير نقدي #${input.receiptId}`,
      legacy: () => {
        throw deliveryRefundError("رفض طلب رد التوصيل غير النقدي محصور بحساب مالك نشط");
      },
    });
    let refund = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.receiptId))
        .for("update")
        .limit(1)
    )[0];
    if (!refund) throw deliveryRefundError("طلب الرد غير موجود");
    scope(actor, Number(refund.branchId));
    if (Number(refund.branchId) !== input.branchId) {
      throw deliveryRefundError("طلب الرد يتبع فرعاً آخر");
    }
    const note = parseNote(refund.internalNote);
    if (!note) {
      throw deliveryRefundError("الإيصال ليس طلب رد مقبوضات توصيل غير نقدي");
    }
    const requestHash = idempotencyHash({ ...input, reason, op: "reject" });
    const replay = await checkIdempotency(
      tx,
      "delivery.refund.reject",
      input.clientRequestId,
      requestHash,
      { forUpdate: true },
    );
    if (replay != null) {
      return {
        receiptId: input.receiptId,
        status: "FAILED" as const,
        approvalStatus: "REJECTED" as const,
        replayed: true,
      };
    }
    const rawNote = refund.internalNote ?? "";
    const alreadyDismissed = rawNote.includes(":DISMISSED");
    const alreadyAltCashReplaced =
      rawNote.includes('"ALT-CASH-#') || rawNote.includes(":REPLACED_BY:");
    if (alreadyDismissed) {
      return {
        receiptId: input.receiptId,
        status: "FAILED" as const,
        approvalStatus: "REJECTED" as const,
        replayed: true,
      };
    }
    if (alreadyAltCashReplaced || refund.direction !== "OUT") {
      throw deliveryRefundError("حالة طلب الرد لا تسمح برفضه أو إغلاقه");
    }
    const isPending =
      refund.status === "PENDING" &&
      refund.approvalStatus === "PENDING_APPROVAL";
    const isFailedUnsettled =
      refund.status === "FAILED" && refund.approvalStatus === "REJECTED";
    if (!isPending && !isFailedUnsettled) {
      throw deliveryRefundError("حالة طلب الرد لا تسمح برفضه");
    }
    const shouldDismiss = input.dismiss === true || isFailedUnsettled;
    await tx
      .update(receipts)
      .set({
        status: "FAILED",
        approvalStatus: "REJECTED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        ...(shouldDismiss
          ? {
              internalNote: JSON.stringify({
                deliveryRefund: { ...note, providerReference: ":DISMISSED" },
              }),
            }
          : {}),
        description: `${refund.description ?? "طلب رد توصيل غير نقدي"} — ${shouldDismiss ? "أُغلق نهائياً بلا صرف" : "مرفوض"}: ${reason}`.slice(0, 500),
      })
      .where(eq(receipts.id, input.receiptId));
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(refund.branchId) },
      {
        action: shouldDismiss
          ? "delivery.refund.dismiss"
          : "delivery.refund.reject",
        entityType: "receipt",
        entityId: String(input.receiptId),
        oldValue: { status: refund.status, approvalStatus: refund.approvalStatus },
        newValue: {
          status: "FAILED",
          approvalStatus: "REJECTED",
          ...(shouldDismiss ? { dismissed: true } : {}),
          kind: note.kind,
          invoiceId: note.invoiceId,
          amount: refund.amount,
          reason,
        },
      },
    );
    await recordIdempotencyKey(
      tx,
      "delivery.refund.reject",
      input.clientRequestId,
      input.receiptId,
      requestHash,
    );
    return {
      receiptId: input.receiptId,
      status: "FAILED" as const,
      approvalStatus: "REJECTED" as const,
      replayed: false,
    };
  });
}

export async function settleDeliveryPaymentRefundAlternativeCash(
  input: {
    branchId: number;
    receiptId: number;
    reason: string;
    alternativeBucket: "DRAWER" | "TREASURY";
    refundShiftId?: number | null;
    clientRequestId: string;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      throw deliveryRefundError("سبب التسوية النقدية البديلة مطلوب (3–500 محرف)");
    }
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: "MONEY_OUT",
      subject: `تسوية نقدية بديلة لرد توصيل غير نقدي #${input.receiptId}`,
      legacy: () => {
        throw deliveryRefundError("التسوية النقدية البديلة لرد التوصيل محصورة بحساب مالك نشط");
      },
    });
    const initial = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.receiptId))
        .limit(1)
    )[0];
    if (!initial) throw deliveryRefundError("طلب الرد غير موجود");
    scope(actor, Number(initial.branchId));
    if (Number(initial.branchId) !== input.branchId) {
      throw deliveryRefundError("طلب الرد يتبع فرعاً آخر");
    }
    const note = parseNote(initial.internalNote);
    if (!note) {
      throw deliveryRefundError("الإيصال ليس طلب رد مقبوضات توصيل غير نقدي");
    }
    const requestHash = idempotencyHash({ ...input, reason, op: "alt-cash" });
    const replay = await checkIdempotency(
      tx,
      "delivery.refund.altCash",
      input.clientRequestId,
      requestHash,
      { forUpdate: true },
    );
    if (replay != null) {
      return {
        receiptId: input.receiptId,
        replacementReceiptId: replay,
        replayed: true,
      };
    }

    const altBucket = input.alternativeBucket;
    let altShiftId: number | null = null;
    if (altBucket === "TREASURY") {
      assertTreasuryOutException("SALE_RETURN_COMPENSATION");
      await lockCashSourceForUpdate(tx, {
        branchId: Number(initial.branchId),
        cashBucket: "TREASURY",
        shiftId: null,
      });
    } else {
      const resolved = await resolveBranchCashShiftTx(
        tx,
        Number(initial.branchId),
        input.refundShiftId ?? null,
      );
      altShiftId = resolved.shiftId;
      await lockCashSourceForUpdate(tx, {
        branchId: Number(initial.branchId),
        cashBucket: "DRAWER",
        shiftId: altShiftId,
      });
    }

    const { refund, inv, amount } = await validateAndLockDeliveryRefundSourceTx(
      tx,
      { receiptId: input.receiptId, initialRefund: initial, note },
      actor,
    );
    await assertCashOutAvailable(tx, {
      branchId: Number(refund.branchId),
      cashBucket: altBucket,
      shiftId: altShiftId,
      amount,
      operation: "تسوية نقدية بديلة لرد توصيل غير نقدي",
    });

    const altRef =
      note.kind === "FEE"
        ? `DLV-FEE-INV-${note.invoiceId}`
        : note.kind === "EXTRA_CHARGE"
          ? `DLV-EXTRA-REFUND-${note.consignmentId ?? note.invoiceId}`
          : `DLV-ALT-REFUND-${input.receiptId}`;
    const altInsert = await tx.insert(receipts).values({
      branchId: Number(refund.branchId),
      shiftId: altShiftId,
      invoiceId: note.invoiceId,
      direction: "OUT",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: altBucket,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: new Date(),
      executedBy: actor.userId,
      executedAt: new Date(),
      referenceNumber: altRef,
      partyType: note.kind === "FEE" ? "OTHER" : (refund.partyType ?? "CUSTOMER"),
      partyId: note.kind === "FEE" ? null : (refund.partyId ?? inv.customerId ?? null),
      description: `تسوية نقدية بديلة (${altBucket === "TREASURY" ? "خزينة" : "درج"}) لطلب الرد #${input.receiptId} — ${reason}`.slice(0, 500),
      internalNote: JSON.stringify({
        deliveryRefundAltCash: {
          ...note,
          originalMethod: refund.paymentMethod,
          replacedReceiptId: input.receiptId,
          reason,
        },
      }),
      createdBy: actor.userId,
    });
    const replacementReceiptId = extractInsertId(altInsert);

    await tx
      .update(receipts)
      .set({
        status: "FAILED",
        approvalStatus: "REJECTED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        internalNote: JSON.stringify({
          deliveryRefund: {
            ...note,
            providerReference: `ALT-CASH-#${replacementReceiptId}`,
          },
        }),
        description: `${refund.description ?? "طلب رد غير نقدي"} — استُبدل بتسوية نقدية #${replacementReceiptId}: ${reason}`.slice(0, 500),
      })
      .where(eq(receipts.id, input.receiptId));

    const asset = paymentAccountRole("CASH", altBucket, "OUT");
    const counter = note.kind === "FEE" ? "COURIER_PAYABLE" : "AR";
    const entryType = note.kind === "FEE" ? "DELIVERY_FEE_HELD" : "PAYMENT_OUT";
    const components = {
      roleDebits: { [counter]: amount },
      roleCredits: { [asset]: amount },
    };
    await postEntry(tx, {
      entryType,
      branchId: Number(refund.branchId),
      invoiceId: note.invoiceId,
      receiptId: replacementReceiptId,
      customerId: inv.customerId,
      amount: note.kind === "FEE" ? amount.neg() : amount,
      paymentMethod: "CASH",
      dedupeKey: `DELIVERY_PAYMENT_REFUND_ALT:${input.receiptId}`,
      notes: `تسوية نقدية بديلة لرد ${note.kind} (إيصال #${input.receiptId}) — ${reason}`,
      postingIntent: createPostingIntent(
        note.kind === "FEE"
          ? "DELIVERY_FEE_HELD_PAYOUT"
          : "PAYMENT_OUT_CUSTOMER_REFUND",
        entryType,
        [debitLine(counter, amount), creditLine(asset, amount)],
        components,
      ),
      postingSourceComponents: components,
    });

    if (note.kind === "GOODS") {
      await allocateVoucherToInvoiceTx(tx, {
        invoiceId: note.invoiceId,
        amount,
        direction: "OUT",
        paymentMethod: "CASH",
        voucherBranchId: Number(refund.branchId),
      });
      if (inv.customerId != null) {
        await adjustCustomerBalance(tx, Number(inv.customerId), amount);
      }
      await closeDeferredSaleRefundEffectsTx(
        tx,
        {
          invoiceId: note.invoiceId,
          receiptId: replacementReceiptId,
          amount,
          reason: `تسوية نقدية بديلة لطلب رد #${input.receiptId}`,
        },
        {
          userId: actor.userId,
          branchId: Number(refund.branchId),
          role: actor.role ?? "user",
        },
      );
    } else if (note.kind === "EXTRA_CHARGE" && inv.customerId != null) {
      await adjustCustomerBalance(tx, Number(inv.customerId), amount);
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(refund.branchId) },
      {
        action: "delivery.refund.alternativeCash",
        entityType: "receipt",
        entityId: String(input.receiptId),
        newValue: {
          replacementReceiptId,
          alternativeBucket: altBucket,
          shiftId: altShiftId,
          kind: note.kind,
          amount: toDbMoney(amount),
          reason,
        },
      },
    );
    await recordIdempotencyKey(
      tx,
      "delivery.refund.altCash",
      input.clientRequestId,
      replacementReceiptId,
      requestHash,
    );
    return {
      receiptId: input.receiptId,
      replacementReceiptId,
      replayed: false,
    };
  });
}

export async function listDeliveryPaymentRefunds(
  input: { branchId?: number | null },
  actor: Actor,
) {
  return withTx(async (tx) => {
    const branch =
      actor.role === "admin" || actor.isOwner === true
        ? (input.branchId ?? null)
        : actor.branchId;
    if (actor.role !== "admin" && actor.isOwner !== true && branch == null)
      throw deliveryRefundError("لا فرع مسند للمستخدم");
    const baseNoteFilter = or(
      like(receipts.internalNote, '{"deliveryRefund":%'),
      like(receipts.internalNote, "WORK_ORDER_CUSTOMER_REFUND:FEE:%"),
    );
    const branchCond = branch == null ? [] : [eq(receipts.branchId, branch)];
    const receiptSelect = {
      id: receipts.id,
      invoiceId: receipts.invoiceId,
      workOrderId: receipts.workOrderId,
      amount: receipts.amount,
      method: receipts.paymentMethod,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
      description: receipts.description,
      note: receipts.internalNote,
      createdBy: receipts.createdBy,
    };
    const actionableFilter = or(
      and(
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "PENDING_APPROVAL"),
      ),
      and(
        eq(receipts.status, "FAILED"),
        eq(receipts.approvalStatus, "REJECTED"),
        sql`COALESCE(${receipts.internalNote}, '') NOT LIKE '%"ALT-CASH-#%'`,
        sql`COALESCE(${receipts.internalNote}, '') NOT LIKE '%:REPLACED_BY:%'`,
        sql`COALESCE(${receipts.internalNote}, '') NOT LIKE '%:DISMISSED%'`,
      ),
    );
    // فصل الطلبات المعلّقة أو المتعذرة خارجياً قبل التسوية عن السجل التاريخي حتى لا تُحجب خلف 100 صف منتهٍ.
    const [activePending, recentHistory] = await Promise.all([
      tx
        .select(receiptSelect)
        .from(receipts)
        .where(
          and(
            baseNoteFilter,
            actionableFilter,
            ...branchCond,
          ),
        )
        .orderBy(desc(receipts.id)),
      tx
        .select(receiptSelect)
        .from(receipts)
        .where(
          and(
            baseNoteFilter,
            sql`NOT (${actionableFilter})`,
            ...branchCond,
          ),
        )
        .orderBy(desc(receipts.id))
        .limit(100),
    ]);
    const pending = [...activePending, ...recentHistory];
    const candidates = await tx
      .select({
        consignmentId: deliveryConsignments.id,
        consignmentNumber: deliveryConsignments.consignmentNumber,
        invoiceId: deliveryConsignments.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        fee: deliveryConsignments.deliveryFee,
        feeSettledAt: deliveryConsignments.feeSettledAt,
        ledgerFeeDue: consignmentFeeDueSql(),
      })
      .from(deliveryConsignments)
      .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
      .where(
        and(
          eq(deliveryConsignments.feeCollection, "COUNTER"),
          sql`${deliveryConsignments.deliveryFee} > 0`,
          sql`${deliveryConsignments.feeSettledAt} IS NULL`,
          or(
            inArray(deliveryConsignments.status, ["RETURNED", "CANCELLED"]),
            inArray(invoices.status, ["RETURNED", "CANCELLED"]),
          ),
          sql`NOT EXISTS (
            SELECT 1 FROM receipts r_out
            WHERE r_out.invoiceId = ${deliveryConsignments.invoiceId}
              AND r_out.direction = 'OUT'
              AND r_out.receiptStatus IN ('PENDING', 'COMPLETED')
              AND (
                r_out.referenceNumber = CONCAT('DLV-FEE-INV-', ${deliveryConsignments.invoiceId})
                OR r_out.internalNote LIKE CONCAT('%"consignmentId":', ${deliveryConsignments.id}, ',%')
              )
          )`,
          ...(branch == null
            ? []
            : [eq(deliveryConsignments.branchId, branch)]),
        ),
      )
      .orderBy(desc(deliveryConsignments.id))
      .limit(100);
    return {
      pending: pending.map((r) => ({
        ...r,
        consignmentId: parseNote(r.note)?.consignmentId ?? null,
        kind:
          parseNote(r.note)?.kind ??
          (r.note?.startsWith("WORK_ORDER_CUSTOMER_REFUND:FEE:")
            ? "FEE"
            : null),
        providerReference:
          parseNote(r.note)?.providerReference ??
          (r.note?.startsWith("WORK_ORDER_CUSTOMER_REFUND:FEE:")
            ? decodeURIComponent(r.note.split(":")[4] ?? "")
            : null),
      })),
      candidates: candidates.filter(
        (r) =>
          money(r.fee).gt(0) &&
          r.feeSettledAt == null &&
          !money(r.ledgerFeeDue ?? "0").gt(0),
      ),
    };
  });
}
