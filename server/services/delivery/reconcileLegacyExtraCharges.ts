import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  accountingEntries,
  customers,
  deliveryConsignments,
  deliveryEvents,
  deliveryParties,
  idempotencyKeys,
  invoices,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import {
  assertCashOutAvailable,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import { assertFulfillmentBranch } from "../fulfillment/core";
import { idempotencyHash } from "../idempotency";
import { adjustCustomerBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { withTx, type Actor } from "../tx";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";

export type LegacyCodReclassMode =
  | "OPEN_SHIFT_OUT_RECEIPT"
  | "CLOSED_SHIFT_ADJUST";

export interface LegacyCodChargeCandidateDto {
  consignmentId: number;
  consignmentNumber: string;
  invoiceId: number;
  invoiceNumber: string;
  partyId: number;
  partyName: string;
  branchId: number;
  customerId: number | null;
  customerName: string | null;
  shiftId: number;
  shiftStatus: string;
  receiptIds: number[];
  chargeIds: number[];
  chargeAmount: string;
  goodsCodAmount: string;
  projectedCodAmount: string;
  mode: LegacyCodReclassMode;
}

export interface ReconcileLegacyCodChargesResult {
  consignmentId: number;
  consignmentNumber: string;
  invoiceId: number;
  invoiceNumber: string;
  applied: boolean;
  alreadyReconciled: boolean;
  mode: LegacyCodReclassMode;
  shiftId: number;
  shiftStatus: string;
  reclassifiedAmount: string;
  previousCodAmount: string;
  newCodAmount: string;
  chargeIds: number[];
  compensatingReceiptIds: number[];
  accountingEntryIds: number[];
}

type DbLike = NonNullable<ReturnType<typeof getDb>> | Tx;

const LEGACY_RECLASS_EVENT_TYPE = "LEGACY_PRE_FIX_COD_RECLASSIFIED";

function parseCheckoutResult(
  internalNote: string | null | undefined,
): Record<string, unknown> | null {
  if (!internalNote || typeof internalNote !== "string") return null;
  try {
    const parsed = JSON.parse(internalNote) as { checkoutResult?: unknown } | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !parsed.checkoutResult ||
      typeof parsed.checkoutResult !== "object" ||
      Array.isArray(parsed.checkoutResult)
    ) {
      return null;
    }
    return parsed.checkoutResult as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveCarrierInvoiceId(
  checkoutResult: Record<string, unknown>,
): number | null {
  const res =
    checkoutResult.result &&
    typeof checkoutResult.result === "object" &&
    !Array.isArray(checkoutResult.result)
      ? (checkoutResult.result as Record<string, unknown>)
      : checkoutResult;
  if (typeof res.invoiceId === "number" && Number.isFinite(res.invoiceId)) {
    return res.invoiceId;
  }
  if ("regularSale" in res || "printSale" in res) {
    const reg = res.regularSale as { invoiceId?: unknown } | null | undefined;
    const prt = res.printSale as { invoiceId?: unknown } | null | undefined;
    const regId =
      typeof reg?.invoiceId === "number" && Number.isFinite(reg.invoiceId)
        ? reg.invoiceId
        : null;
    const prtId =
      typeof prt?.invoiceId === "number" && Number.isFinite(prt.invoiceId)
        ? prt.invoiceId
        : null;
    return regId ?? prtId ?? null;
  }
  return null;
}

function candidateClientRequestIds(sourceId: string): string[] {
  const trimmed = sourceId.trim();
  if (!trimmed) return [];
  const stripped = trimmed.endsWith("-sale")
    ? trimmed.slice(0, -5)
    : trimmed.endsWith("-print")
      ? trimmed.slice(0, -6)
      : "";
  return Array.from(new Set([trimmed, ...(stripped ? [stripped] : [])]));
}

type CandidateDetails = {
  dto: LegacyCodChargeCandidateDto;
  chargeAllocations: Map<number, Decimal>;
  primaryCustomerId: number | null;
  receiptRows: Array<{
    id: number;
    shiftId: number | null;
    amount: string;
    partyType: "CUSTOMER" | "SUPPLIER" | "OTHER" | null;
    partyId: number | null;
  }>;
};

async function inspectConsignmentCandidate(
  db: DbLike,
  row: {
    consignmentId: number;
    consignmentNumber: string;
    branchId: number;
    partyId: number;
    partyName: string;
    codAmount: string;
    invoiceId: number;
    invoiceNumber: string;
    invoiceBranchId: number;
    invoiceCustomerId: number | null;
    customerName: string | null;
    sourceId: string | null;
    correctionOfInvoiceId: number | null;
  },
): Promise<CandidateDetails | null> {
  const branchId = Number(row.branchId);
  const visited = new Set<number>([Number(row.invoiceId)]);
  const invoiceChain: Array<{ invoiceId: number; sourceId: string | null }> = [
    { invoiceId: Number(row.invoiceId), sourceId: row.sourceId ?? null },
  ];
  let nextParentId =
    row.correctionOfInvoiceId != null ? Number(row.correctionOfInvoiceId) : null;
  let hops = 0;
  while (
    nextParentId != null &&
    Number.isInteger(nextParentId) &&
    nextParentId > 0 &&
    !visited.has(nextParentId) &&
    hops < 5
  ) {
    visited.add(nextParentId);
    hops += 1;
    const [parent] = await db
      .select({
        id: invoices.id,
        sourceId: invoices.sourceId,
        correctionOfInvoiceId: invoices.correctionOfInvoiceId,
      })
      .from(invoices)
      .where(and(eq(invoices.id, nextParentId), eq(invoices.branchId, branchId)))
      .limit(1);
    if (!parent) break;
    invoiceChain.push({
      invoiceId: Number(parent.id),
      sourceId: parent.sourceId ?? null,
    });
    nextParentId =
      parent.correctionOfInvoiceId != null
        ? Number(parent.correctionOfInvoiceId)
        : null;
  }

  const operations = [
    `fulfillment.checkout.POS.${branchId}`,
    `fulfillment.checkout.PRINT_POS.${branchId}`,
  ];

  const chargeAllocations = new Map<number, Decimal>();
  const paymentIds: number[] = [];
  const fallbackReceiptIds: number[] = [];

  for (const chainItem of invoiceChain) {
    if (!chainItem.sourceId) continue;
    const reqIds = candidateClientRequestIds(chainItem.sourceId);
    if (!reqIds.length) continue;
    const idemRows = await db
      .select({ refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(
        and(
          inArray(idempotencyKeys.operation, operations),
          inArray(idempotencyKeys.clientRequestId, reqIds),
        ),
      );
    const refIds = Array.from(
      new Set(
        idemRows
          .map((r) => Number(r.refId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    if (!refIds.length) continue;

    const noteReceipts = await db
      .select({
        id: receipts.id,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(and(inArray(receipts.id, refIds), eq(receipts.branchId, branchId)));

    for (const noteRec of noteReceipts) {
      const checkoutResult = parseCheckoutResult(noteRec.internalNote);
      if (!checkoutResult) continue;
      if (resolveCarrierInvoiceId(checkoutResult) !== chainItem.invoiceId) continue;

      const rawReceipts = Array.isArray(checkoutResult.checkoutReceipts)
        ? checkoutResult.checkoutReceipts
        : [];
      const hasGoodsReceipt = rawReceipts.some(
        (r) => r && typeof r === "object" && (r as { kind?: unknown }).kind === "GOODS",
      );
      const goodsTenderVal = Number(checkoutResult.goodsTender ?? 0);
      if (hasGoodsReceipt || (Number.isFinite(goodsTenderVal) && goodsTenderVal > 0)) {
        continue;
      }

      const rawAllocs = Array.isArray(checkoutResult.chargeAllocations)
        ? checkoutResult.chargeAllocations
        : [];
      if (!rawAllocs.length) continue;

      fallbackReceiptIds.push(Number(noteRec.id));
      for (const alloc of rawAllocs) {
        if (!alloc || typeof alloc !== "object") continue;
        const chargeId = Number((alloc as { chargeId?: unknown }).chargeId);
        const amtNum = (alloc as { amount?: unknown }).amount;
        if (!Number.isInteger(chargeId) || chargeId <= 0) continue;
        let amtD = money(0);
        try {
          amtD = money(typeof amtNum === "string" || typeof amtNum === "number" ? amtNum : 0);
        } catch {
          amtD = money(0);
        }
        if (!amtD.isFinite() || !amtD.gt(0)) continue;
        chargeAllocations.set(
          chargeId,
          (chargeAllocations.get(chargeId) ?? money(0)).plus(amtD),
        );
        const paymentId = Number((alloc as { paymentId?: unknown }).paymentId);
        if (Number.isInteger(paymentId) && paymentId > 0) {
          paymentIds.push(paymentId);
        }
      }
    }
  }

  const candidateChargeIds = Array.from(chargeAllocations.keys());
  if (!candidateChargeIds.length) return null;

  const charges = await db
    .select({
      id: fulfillmentCharges.id,
      branchId: fulfillmentCharges.branchId,
      customerId: fulfillmentCharges.customerId,
      status: fulfillmentCharges.status,
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        inArray(fulfillmentCharges.id, candidateChargeIds),
        eq(fulfillmentCharges.branchId, branchId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id));

  const eligibleCharges = charges.filter(
    (ch) =>
      money(ch.paidAmount).gt(0) &&
      money(ch.refundedAmount).isZero() &&
      money(ch.amount).gte(ch.paidAmount),
  );
  if (!eligibleCharges.length) return null;

  const eligibleChargeIds = eligibleCharges.map((c) => Number(c.id));
  const fcpRows = await db
    .select({
      id: fulfillmentChargePayments.id,
      chargeId: fulfillmentChargePayments.chargeId,
      receiptId: fulfillmentChargePayments.receiptId,
      amount: fulfillmentChargePayments.amount,
    })
    .from(fulfillmentChargePayments)
    .where(
      and(
        inArray(fulfillmentChargePayments.chargeId, eligibleChargeIds),
        eq(fulfillmentChargePayments.kind, "COLLECTION"),
        paymentIds.length
          ? inArray(fulfillmentChargePayments.id, paymentIds)
          : undefined,
      ),
    );

  const cashReceiptIds = Array.from(
    new Set(
      (fcpRows.length
        ? fcpRows.map((p) => Number(p.receiptId ?? 0))
        : fallbackReceiptIds
      ).filter((id) => Number.isInteger(id) && id > 0),
    ),
  );
  if (!cashReceiptIds.length) return null;

  const receiptRows = await db
    .select({
      id: receipts.id,
      shiftId: receipts.shiftId,
      amount: receipts.amount,
      partyType: receipts.partyType,
      partyId: receipts.partyId,
      direction: receipts.direction,
      paymentMethod: receipts.paymentMethod,
      cashBucket: receipts.cashBucket,
      status: receipts.status,
      branchId: receipts.branchId,
    })
    .from(receipts)
    .where(
      and(
        inArray(receipts.id, cashReceiptIds),
        eq(receipts.branchId, branchId),
        eq(receipts.direction, "IN"),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.cashBucket, "DRAWER"),
        eq(receipts.status, "COMPLETED"),
      ),
    )
    .orderBy(asc(receipts.id));

  if (!receiptRows.length) return null;
  const shiftIds = Array.from(
    new Set(
      receiptRows
        .map((r) => (r.shiftId != null ? Number(r.shiftId) : 0))
        .filter((id) => id > 0),
    ),
  );
  if (shiftIds.length !== 1) return null;
  const shiftId = shiftIds[0]!;

  const [shiftRow] = await db
    .select({ id: shifts.id, status: shifts.status })
    .from(shifts)
    .where(eq(shifts.id, shiftId))
    .limit(1);
  if (!shiftRow) return null;

  const chargeTotal = round2(
    eligibleCharges.reduce((sum, ch) => sum.plus(ch.paidAmount), money(0)),
  );
  if (!chargeTotal.gt(0)) return null;

  const receiptSum = round2(
    receiptRows.reduce((sum, r) => sum.plus(r.amount), money(0)),
  );
  if (!receiptSum.eq(chargeTotal)) return null;

  const existingAssignEvents = await db
    .select({ payload: deliveryEvents.payload })
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, Number(row.consignmentId)),
        eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
      ),
    );
  const alreadyAssignedChargeIds = new Set<number>();
  for (const ev of existingAssignEvents) {
    const ids = (ev.payload as { chargeIds?: unknown } | null)?.chargeIds;
    if (Array.isArray(ids)) {
      for (const id of ids) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) alreadyAssignedChargeIds.add(n);
      }
    }
  }
  const unattachedUnpaidTotal = round2(
    eligibleCharges.reduce((sum, ch) => {
      if (alreadyAssignedChargeIds.has(Number(ch.id))) return sum;
      return sum.plus(
        Decimal.max(0, money(ch.amount).minus(ch.paidAmount)),
      );
    }, money(0)),
  );
  const mode: LegacyCodReclassMode =
    shiftRow.status === "OPEN" ? "OPEN_SHIFT_OUT_RECEIPT" : "CLOSED_SHIFT_ADJUST";

  const goodsCod = round2(money(row.codAmount));
  const totalCodDelta = round2(chargeTotal.plus(unattachedUnpaidTotal));
  const projectedCod = round2(goodsCod.plus(totalCodDelta));

  return {
    dto: {
      consignmentId: Number(row.consignmentId),
      consignmentNumber: row.consignmentNumber,
      invoiceId: Number(row.invoiceId),
      invoiceNumber: row.invoiceNumber,
      partyId: Number(row.partyId),
      partyName: row.partyName,
      branchId,
      customerId:
        row.invoiceCustomerId != null ? Number(row.invoiceCustomerId) : null,
      customerName: row.customerName ?? null,
      shiftId,
      shiftStatus: shiftRow.status,
      receiptIds: receiptRows.map((r) => Number(r.id)),
      chargeIds: eligibleChargeIds,
      chargeAmount: toDbMoney(totalCodDelta),
      goodsCodAmount: toDbMoney(goodsCod),
      projectedCodAmount: toDbMoney(projectedCod),
      mode,
    },
    chargeAllocations: new Map(
      eligibleCharges.map((ch) => [Number(ch.id), round2(money(ch.paidAmount))]),
    ),
    primaryCustomerId:
      eligibleCharges.find((c) => c.customerId != null)?.customerId ??
      (row.invoiceCustomerId != null ? Number(row.invoiceCustomerId) : null),
    receiptRows: receiptRows.map((r) => ({
      id: Number(r.id),
      shiftId: r.shiftId != null ? Number(r.shiftId) : null,
      amount: String(r.amount),
      partyType: r.partyType ?? null,
      partyId: r.partyId != null ? Number(r.partyId) : null,
    })),
  };
}

export async function listLegacyCodChargeCandidates(
  input: { partyId?: number; branchId?: number | null } = {},
): Promise<LegacyCodChargeCandidateDto[]> {
  const db = getDb();
  if (!db) return [];

  const rows = await db
    .select({
      consignmentId: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      branchId: deliveryConsignments.branchId,
      partyId: deliveryConsignments.partyId,
      partyName: deliveryParties.name,
      codAmount: deliveryConsignments.codAmount,
      invoiceId: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceBranchId: invoices.branchId,
      invoiceCustomerId: invoices.customerId,
      customerName: customers.name,
      sourceId: invoices.sourceId,
      correctionOfInvoiceId: invoices.correctionOfInvoiceId,
    })
    .from(deliveryConsignments)
    .innerJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .innerJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
    .leftJoin(customers, eq(invoices.customerId, customers.id))
    .where(
      and(
        input.partyId == null
          ? undefined
          : eq(deliveryConsignments.partyId, input.partyId),
        input.branchId == null
          ? undefined
          : eq(deliveryConsignments.branchId, input.branchId),
        inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
        notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
        isNull(deliveryConsignments.returnDeclaredAt),
        isNotNull(deliveryConsignments.invoiceId),
        eq(invoices.paymentMode, "COD"),
        sql`CAST(${invoices.paidAmount} AS DECIMAL(15,2)) = 0`,
        notInArray(invoices.status, ["CANCELLED", "RETURNED", "SUPERSEDED"]),
        sql`NOT EXISTS (
          SELECT 1 FROM deliveryEvents de
          WHERE de.consignmentId = ${deliveryConsignments.id}
            AND de.eventType = ${LEGACY_RECLASS_EVENT_TYPE}
        )`,
      ),
    )
    .orderBy(desc(deliveryConsignments.id));

  const out: LegacyCodChargeCandidateDto[] = [];
  for (const r of rows) {
    const inspected = await inspectConsignmentCandidate(db, {
      ...r,
      consignmentId: Number(r.consignmentId),
      invoiceId: Number(r.invoiceId),
      partyId: Number(r.partyId),
    });
    if (inspected) out.push(inspected.dto);
  }
  return out;
}

export async function reconcileLegacyCodCharges(
  input: {
    consignmentId: number;
    dryRun?: boolean;
    scopedBranchId?: number | null;
  },
  actorInput: {
    userId: number;
    branchId?: number | null;
    role?: string;
    isOwner?: boolean;
  },
): Promise<ReconcileLegacyCodChargesResult> {
  const db = getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير متاحة",
    });
  }

  const [preRow] = await db
    .select({
      consignmentId: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      branchId: deliveryConsignments.branchId,
      partyId: deliveryConsignments.partyId,
      partyName: deliveryParties.name,
      status: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
      codAmount: deliveryConsignments.codAmount,
      invoiceId: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceBranchId: invoices.branchId,
      invoiceCustomerId: invoices.customerId,
      invoicePaymentMode: invoices.paymentMode,
      invoicePaidAmount: invoices.paidAmount,
      invoiceStatus: invoices.status,
      customerName: customers.name,
      sourceId: invoices.sourceId,
      correctionOfInvoiceId: invoices.correctionOfInvoiceId,
    })
    .from(deliveryConsignments)
    .innerJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .innerJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
    .leftJoin(customers, eq(invoices.customerId, customers.id))
    .where(eq(deliveryConsignments.id, input.consignmentId))
    .limit(1);

  if (!preRow) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `تعذر العثور على الإرسالية #${input.consignmentId}`,
        why: "الإرسالية غير موجودة أو غير مرتبطة بفاتورة",
        doThis: "حدّث القائمة واختر إرسالية صالحة",
      }),
    });
  }

  if (
    input.scopedBranchId != null &&
    Number(preRow.branchId) !== Number(input.scopedBranchId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `تعذر تعديل الإرسالية ${preRow.consignmentNumber}`,
        why: `الإرسالية تخص الفرع #${preRow.branchId} وليس فرع المستخدم المصرح له`,
        doThis: "انتقل إلى حساب الفرع المختص أو اطلب من مدير عام تنفيذ التسوية",
      }),
    });
  }
  const actor: Actor = {
    userId: actorInput.userId,
    branchId:
      actorInput.branchId != null
        ? Number(actorInput.branchId)
        : Number(preRow.branchId),
    role: actorInput.role,
  };
  if (input.scopedBranchId !== null) {
    assertFulfillmentBranch(actor, Number(preRow.branchId));
  }

  const [existingReclass] = await db
    .select({ payload: deliveryEvents.payload })
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, Number(preRow.consignmentId)),
        eq(deliveryEvents.eventType, LEGACY_RECLASS_EVENT_TYPE),
      ),
    )
    .limit(1);

  if (existingReclass) {
    const p = (existingReclass.payload ?? {}) as Partial<{
      mode: LegacyCodReclassMode;
      shiftId: number;
      shiftStatus: string;
      reclassifiedAmount: string;
      previousCodAmount: string;
      newCodAmount: string;
      chargeIds: number[];
      compensatingReceiptIds: number[];
      accountingEntryIds: number[];
    }>;
    return {
      consignmentId: Number(preRow.consignmentId),
      consignmentNumber: preRow.consignmentNumber,
      invoiceId: Number(preRow.invoiceId),
      invoiceNumber: preRow.invoiceNumber,
      applied: false,
      alreadyReconciled: true,
      mode: p.mode ?? "CLOSED_SHIFT_ADJUST",
      shiftId: Number(p.shiftId ?? 0),
      shiftStatus: String(p.shiftStatus ?? "CLOSED"),
      reclassifiedAmount: String(p.reclassifiedAmount ?? "0.00"),
      previousCodAmount: String(p.previousCodAmount ?? preRow.codAmount),
      newCodAmount: String(p.newCodAmount ?? preRow.codAmount),
      chargeIds: Array.isArray(p.chargeIds) ? p.chargeIds : [],
      compensatingReceiptIds: Array.isArray(p.compensatingReceiptIds)
        ? p.compensatingReceiptIds
        : [],
      accountingEntryIds: Array.isArray(p.accountingEntryIds)
        ? p.accountingEntryIds
        : [],
    };
  }

  if (
    !["DISPATCHED", "PARTIAL"].includes(preRow.status) ||
    ["CANCELLED", "RETURNED"].includes(preRow.parcelStatus) ||
    preRow.returnDeclaredAt != null
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذر إعادة تصنيف رسوم الإرسالية ${preRow.consignmentNumber}`,
        why: `الإرسالية مغلقة أو ملغاة أو مرتجعة (${preRow.status}/${preRow.parcelStatus})`,
        doThis: "لا يُسمح بإعادة التصنيف إلا للإرساليات المفتوحة قبل الإغلاق أو التسوية",
      }),
    });
  }

  if (
    preRow.invoicePaymentMode !== "COD" ||
    !money(preRow.invoicePaidAmount).isZero() ||
    ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(preRow.invoiceStatus)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذر إعادة تصنيف رسوم الفاتورة ${preRow.invoiceNumber}`,
        why: "الفاتورة ليست COD مفتوحة بصفر مقبوض بضاعة",
        doThis: "راجع وضع الدفع والمقبوض على الفاتورة قبل التسوية",
      }),
    });
  }

  const preInspected = await inspectConsignmentCandidate(db, {
    consignmentId: Number(preRow.consignmentId),
    consignmentNumber: preRow.consignmentNumber,
    branchId: Number(preRow.branchId),
    partyId: Number(preRow.partyId),
    partyName: preRow.partyName,
    codAmount: preRow.codAmount,
    invoiceId: Number(preRow.invoiceId),
    invoiceNumber: preRow.invoiceNumber,
    invoiceBranchId: Number(preRow.invoiceBranchId),
    invoiceCustomerId:
      preRow.invoiceCustomerId != null ? Number(preRow.invoiceCustomerId) : null,
    customerName: preRow.customerName ?? null,
    sourceId: preRow.sourceId ?? null,
    correctionOfInvoiceId:
      preRow.correctionOfInvoiceId != null
        ? Number(preRow.correctionOfInvoiceId)
        : null,
  });

  if (!preInspected) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `الإرسالية ${preRow.consignmentNumber} لا تطابق معايير إعادة التصنيف القديمة`,
        why: "لا توجد رسوم خدمة مقبوضة نقداً بمفردها (goodsTender=0) غير معاد تصنيفها",
        doThis: "تحقق من إيصالات الرسوم وحالة الدفع قبل المحاولة مجدداً",
      }),
    });
  }

  if (input.dryRun) {
    return {
      consignmentId: preInspected.dto.consignmentId,
      consignmentNumber: preInspected.dto.consignmentNumber,
      invoiceId: preInspected.dto.invoiceId,
      invoiceNumber: preInspected.dto.invoiceNumber,
      applied: false,
      alreadyReconciled: false,
      mode: preInspected.dto.mode,
      shiftId: preInspected.dto.shiftId,
      shiftStatus: preInspected.dto.shiftStatus,
      reclassifiedAmount: preInspected.dto.chargeAmount,
      previousCodAmount: preInspected.dto.goodsCodAmount,
      newCodAmount: preInspected.dto.projectedCodAmount,
      chargeIds: preInspected.dto.chargeIds,
      compensatingReceiptIds: [],
      accountingEntryIds: [],
    };
  }

  return withTx(async (tx) => {
    const branchId = Number(preRow.branchId);
    let prelockedSource:
      | Awaited<ReturnType<typeof lockCashSourceForUpdate>>
      | undefined;
    if (preInspected.dto.shiftStatus === "OPEN") {
      prelockedSource = await lockCashSourceForUpdate(tx, {
        branchId,
        cashBucket: "DRAWER",
        shiftId: preInspected.dto.shiftId,
      });
    }

    await tx
      .select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(preRow.partyId)))
      .for("update")
      .limit(1);

    const [cn] = await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, input.consignmentId))
      .for("update")
      .limit(1);

    if (!cn) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `تعذر العثور على الإرسالية #${input.consignmentId}`,
          why: "الإرسالية لم تعد موجودة في سجل التوصيل",
          doThis: "حدّث قائمة الإرساليات وتحقق من الرقم",
        }),
      });
    }

    const [replayEvt] = await tx
      .select({ payload: deliveryEvents.payload })
      .from(deliveryEvents)
      .where(
        and(
          eq(deliveryEvents.consignmentId, Number(cn.id)),
          eq(deliveryEvents.eventType, LEGACY_RECLASS_EVENT_TYPE),
        ),
      )
      .for("update")
      .limit(1);

    if (replayEvt) {
      const p = (replayEvt.payload ?? {}) as Partial<{
        mode: LegacyCodReclassMode;
        shiftId: number;
        shiftStatus: string;
        reclassifiedAmount: string;
        previousCodAmount: string;
        newCodAmount: string;
        chargeIds: number[];
        compensatingReceiptIds: number[];
        accountingEntryIds: number[];
      }>;
      return {
        consignmentId: Number(cn.id),
        consignmentNumber: cn.consignmentNumber,
        invoiceId: Number(preRow.invoiceId),
        invoiceNumber: preRow.invoiceNumber,
        applied: false,
        alreadyReconciled: true,
        mode: p.mode ?? preInspected.dto.mode,
        shiftId: Number(p.shiftId ?? preInspected.dto.shiftId),
        shiftStatus: String(p.shiftStatus ?? preInspected.dto.shiftStatus),
        reclassifiedAmount: String(
          p.reclassifiedAmount ?? preInspected.dto.chargeAmount,
        ),
        previousCodAmount: String(p.previousCodAmount ?? cn.codAmount),
        newCodAmount: String(p.newCodAmount ?? cn.codAmount),
        chargeIds: Array.isArray(p.chargeIds)
          ? p.chargeIds
          : preInspected.dto.chargeIds,
        compensatingReceiptIds: Array.isArray(p.compensatingReceiptIds)
          ? p.compensatingReceiptIds
          : [],
        accountingEntryIds: Array.isArray(p.accountingEntryIds)
          ? p.accountingEntryIds
          : [],
      };
    }

    if (
      !["DISPATCHED", "PARTIAL"].includes(cn.status) ||
      ["CANCELLED", "RETURNED"].includes(cn.parcelStatus) ||
      cn.returnDeclaredAt != null ||
      cn.invoiceId == null
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذر إعادة تصنيف رسوم الإرسالية ${cn.consignmentNumber}`,
          why: "تغيرت حالة الإرسالية وأصبحت غير مفتوحة",
          doThis: "حدّث القائمة وتحقق من الحالة الحالية للإرسالية",
        }),
      });
    }

    const [inv] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, Number(cn.invoiceId)))
      .for("update")
      .limit(1);

    if (
      !inv ||
      inv.paymentMode !== "COD" ||
      !money(inv.paidAmount).isZero() ||
      ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(inv.status)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذر إعادة تصنيف رسوم الفاتورة #${cn.invoiceId}`,
          why: "الفاتورة تغيرت ولم تعد COD بصفر مقبوض",
          doThis: "حدّث القائمة وراجع وضع الفاتورة",
        }),
      });
    }

    const lockedCharges = await tx
      .select()
      .from(fulfillmentCharges)
      .where(
        and(
          inArray(fulfillmentCharges.id, preInspected.dto.chargeIds),
          eq(fulfillmentCharges.branchId, branchId),
          inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
        ),
      )
      .orderBy(asc(fulfillmentCharges.id))
      .for("update");

    if (
      lockedCharges.length !== preInspected.dto.chargeIds.length ||
      lockedCharges.some(
        (ch) =>
          !money(ch.paidAmount).gt(0) ||
          !money(ch.refundedAmount).isZero() ||
          !money(ch.amount).gte(ch.paidAmount),
      )
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تغيرت حالة رسوم الإرسالية ${cn.consignmentNumber}`,
          why: "تم تعديل أو تسوية أحد الرسوم قبل إتمام العملية",
          doThis: "أعد تحميل قائمة الحالات المرشحة قبل المحاولة مجدداً",
        }),
      });
    }

    const lockedReceipts = await tx
      .select()
      .from(receipts)
      .where(
        and(
          inArray(receipts.id, preInspected.dto.receiptIds),
          eq(receipts.branchId, branchId),
          eq(receipts.direction, "IN"),
          eq(receipts.paymentMethod, "CASH"),
          eq(receipts.cashBucket, "DRAWER"),
          eq(receipts.status, "COMPLETED"),
        ),
      )
      .orderBy(asc(receipts.id))
      .for("update");

    if (lockedReceipts.length !== preInspected.dto.receiptIds.length) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تغيرت إيصالات الدفع للإرسالية ${cn.consignmentNumber}`,
          why: "الإيصال النقدي الأصلي لم يعد مكتملاً",
          doThis: "أعد فحص قيود الرسوم قبل إعادة المحاولة",
        }),
      });
    }

    const [origShift] = await tx
      .select()
      .from(shifts)
      .where(eq(shifts.id, preInspected.dto.shiftId))
      .for("update")
      .limit(1);

    if (!origShift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `تعذر مطابقة وردية الإيصال #${preInspected.dto.shiftId}`,
          why: "الوردية الأصلية غير موجودة في قاعدة البيانات",
          doThis: "راجع مسؤول النظام لفحص سجل الورديات",
        }),
      });
    }

    if (origShift.status === "OPEN" && !prelockedSource) {
      prelockedSource = await lockCashSourceForUpdate(tx, {
        branchId,
        cashBucket: "DRAWER",
        shiftId: origShift.id,
      });
    }

    const mode: LegacyCodReclassMode =
      origShift.status === "OPEN"
        ? "OPEN_SHIFT_OUT_RECEIPT"
        : "CLOSED_SHIFT_ADJUST";

    const lockedChargeIds = lockedCharges.map((c) => Number(c.id));
    const lockedChargePayments = await tx
      .select()
      .from(fulfillmentChargePayments)
      .where(
        and(
          inArray(fulfillmentChargePayments.chargeId, lockedChargeIds),
          inArray(fulfillmentChargePayments.kind, ["COLLECTION", "REFUND"]),
        ),
      )
      .orderBy(asc(fulfillmentChargePayments.id))
      .for("update");

    const lockedAssignEvents = await tx
      .select({ payload: deliveryEvents.payload })
      .from(deliveryEvents)
      .where(
        and(
          eq(deliveryEvents.consignmentId, Number(cn.id)),
          eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
        ),
      )
      .for("update");
    const lockedAssignedChargeIds = new Set<number>();
    for (const ev of lockedAssignEvents) {
      const ids = (ev.payload as { chargeIds?: unknown } | null)?.chargeIds;
      if (Array.isArray(ids)) {
        for (const id of ids) {
          const n = Number(id);
          if (Number.isInteger(n) && n > 0) lockedAssignedChargeIds.add(n);
        }
      }
    }

    const totalReclassified = round2(
      lockedCharges.reduce((sum, ch) => sum.plus(ch.paidAmount), money(0)),
    );
    const totalUnattachedUnpaid = round2(
      lockedCharges.reduce((sum, ch) => {
        if (lockedAssignedChargeIds.has(Number(ch.id))) return sum;
        return sum.plus(Decimal.max(0, money(ch.amount).minus(ch.paidAmount)));
      }, money(0)),
    );
    const totalCodDelta = round2(totalReclassified.plus(totalUnattachedUnpaid));
    const compensatingReceiptIds: number[] = [];
    const outReceiptByOrigReceiptId = new Map<number, number>();
    const accountingEntryIds: number[] = [];

    if (mode === "OPEN_SHIFT_OUT_RECEIPT") {
      await assertCashOutAvailable(
        tx,
        {
          branchId,
          cashBucket: "DRAWER",
          shiftId: origShift.id,
          amount: totalReclassified,
          operation: "إعادة تصنيف مقبوض رسوم طلب COD قديم",
        },
        { prelockedSource },
      );

      for (const origRec of lockedReceipts) {
        const recAmt = round2(money(origRec.amount));
        const customerIdForEntry =
          origRec.partyType === "CUSTOMER" && origRec.partyId != null
            ? Number(origRec.partyId)
            : preInspected.primaryCustomerId;
        const rOut = await tx.insert(receipts).values({
          branchId,
          shiftId: origShift.id,
          direction: "OUT",
          amount: toDbMoney(recAmt),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          status: "COMPLETED",
          invoiceId: null,
          partyType:
            origRec.partyType ??
            (customerIdForEntry != null ? "CUSTOMER" : null),
          partyId:
            origRec.partyId != null
              ? Number(origRec.partyId)
              : customerIdForEntry,
          referenceNumber: `LEG-RECLASS-${cn.consignmentNumber}`,
          description: `عكس مقبوض رسوم خدمة طلب COD قديم #${inv.invoiceNumber}`,
          createdBy: actor.userId,
        });
        const outReceiptId = extractInsertId(rOut);
        compensatingReceiptIds.push(outReceiptId);
        outReceiptByOrigReceiptId.set(Number(origRec.id), outReceiptId);

        const entryId = await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          dedupeKey: `PAYMENT_OUT:LEGACY_COD_RECLASS:${cn.id}:${origRec.id}`,
          postingIntent: createPostingIntent(
            "PAYMENT_OUT_CUSTOMER_REFUND",
            "PAYMENT_OUT",
            [debitLine("AR", recAmt), creditLine("CASH", recAmt)],
          ),
          postingSourceComponents: {
            roleDebits: { AR: recAmt },
            roleCredits: { CASH: recAmt },
          },
          branchId,
          invoiceId: null,
          receiptId: outReceiptId,
          customerId: customerIdForEntry,
          amount: recAmt,
          createdBy: actor.userId,
          notes: `عكس نقد رسوم خدمة طلب COD قديم ${inv.invoiceNumber}`,
        });
        accountingEntryIds.push(entryId);
      }
    } else {
      for (const ch of lockedCharges) {
        const chAmt = round2(money(ch.paidAmount));
        const entryId = await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `FULFILLMENT_CHARGE_ACCRUAL:LEGACY_RECLASS:${cn.id}:${ch.id}`,
          postingIntent: createPostingIntent(
            "ADJUST_LEGACY_COD_CHARGE_RECLASS",
            "ADJUST",
            [debitLine("AR", chAmt), creditLine("OTHER_LIABILITY", chAmt)],
          ),
          postingSourceComponents: {
            roleDebits: { AR: chAmt },
            roleCredits: { OTHER_LIABILITY: chAmt },
          },
          branchId,
          invoiceId: null,
          receiptId: null,
          customerId: ch.customerId != null ? Number(ch.customerId) : null,
          amount: chAmt,
          createdBy: actor.userId,
          notes: `إعادة تصنيف رسوم خدمة طلب COD قديم ${inv.invoiceNumber} (وردية مغلقة #${origShift.id})`,
        });
        accountingEntryIds.push(entryId);
      }
    }

    for (const ch of lockedCharges) {
      const chAmt = round2(money(ch.paidAmount));
      await tx
        .update(fulfillmentCharges)
        .set({
          paidAmount: "0.00",
          invoiceId: inv.id,
          version: ch.version + 1,
        })
        .where(eq(fulfillmentCharges.id, ch.id));

      if (ch.customerId != null) {
        await adjustCustomerBalance(tx, Number(ch.customerId), chAmt);
      }
    }

    const priorRefundedByOrigPaymentId = new Map<number, Decimal>();
    for (const p of lockedChargePayments) {
      if (p.kind !== "REFUND" || p.originalPaymentId == null) continue;
      const origId = Number(p.originalPaymentId);
      priorRefundedByOrigPaymentId.set(
        origId,
        (priorRefundedByOrigPaymentId.get(origId) ?? money(0)).plus(p.amount),
      );
    }
    for (const origPay of lockedChargePayments) {
      if (origPay.kind !== "COLLECTION") continue;
      const origNet = round2(
        Decimal.max(
          0,
          money(origPay.amount).minus(
            priorRefundedByOrigPaymentId.get(Number(origPay.id)) ?? 0,
          ),
        ),
      );
      if (!origNet.gt(0)) continue;
      const refundReceiptId =
        mode === "OPEN_SHIFT_OUT_RECEIPT"
          ? (outReceiptByOrigReceiptId.get(Number(origPay.receiptId ?? 0)) ??
            compensatingReceiptIds[0] ??
            0)
          : Number(origPay.receiptId ?? 0);
      if (!(refundReceiptId > 0)) continue;
      await tx.insert(fulfillmentChargePayments).values({
        chargeId: Number(origPay.chargeId),
        branchId,
        receiptId: refundReceiptId,
        kind: "REFUND",
        amount: toDbMoney(origNet),
        originalPaymentId: Number(origPay.id),
        consignmentId: Number(cn.id),
        partyId: Number(cn.partyId),
        createdBy: actor.userId,
        clientRequestId: `LEGACY-RECLASS:${origPay.id}`,
        sourceHash: idempotencyHash({
          kind: "REFUND",
          chargeId: Number(origPay.chargeId),
          originalPaymentId: Number(origPay.id),
          receiptId: refundReceiptId,
          amount: toDbMoney(origNet),
          consignmentId: Number(cn.id),
        }),
      });
    }

    const previousCodAmount = round2(money(cn.codAmount));
    const newCodAmount = round2(previousCodAmount.plus(totalCodDelta));

    await tx
      .update(deliveryConsignments)
      .set({
        codAmount: toDbMoney(newCodAmount),
        codClaimVersion: cn.codClaimVersion + 1,
        moneyStatus: "UNSETTLED",
        settledAt: null,
      })
      .where(eq(deliveryConsignments.id, Number(cn.id)));

    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${cn.id}:LEGACY_RECLASS_COD`,
      consignmentId: Number(cn.id),
      partyId: Number(cn.partyId),
      branchId,
      entryType: "COD_ASSIGNED",
      amount: toDbMoney(totalCodDelta),
      actorUserId: actor.userId,
      notes: `إعادة تصنيف رسوم خدمة غير محصلة من طلب قديم #${inv.invoiceNumber}`,
    });

    const chargeIds = lockedCharges.map((c) => Number(c.id));
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:CHARGES_ASSIGNED:LEGACY_RECLASS`,
      consignmentId: Number(cn.id),
      eventType: "FULFILLMENT_CHARGES_ASSIGNED",
      actorUserId: actor.userId,
      payload: {
        invoiceIds: [inv.id],
        chargeIds,
        source: LEGACY_RECLASS_EVENT_TYPE,
      },
    });

    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:${LEGACY_RECLASS_EVENT_TYPE}`,
      consignmentId: Number(cn.id),
      eventType: LEGACY_RECLASS_EVENT_TYPE,
      actorUserId: actor.userId,
      payload: {
        consignmentId: Number(cn.id),
        invoiceId: inv.id,
        shiftId: origShift.id,
        shiftStatus: origShift.status,
        mode,
        reclassifiedAmount: toDbMoney(totalReclassified),
        previousCodAmount: toDbMoney(previousCodAmount),
        newCodAmount: toDbMoney(newCodAmount),
        chargeIds,
        originalReceiptIds: lockedReceipts.map((r) => Number(r.id)),
        compensatingReceiptIds,
        accountingEntryIds,
      },
    });

    await logAuditTx(tx, actor, {
      action: "delivery.reconcileLegacyCodCharges",
      entityType: "deliveryConsignment",
      entityId: Number(cn.id),
      oldValue: {
        codAmount: toDbMoney(previousCodAmount),
        paidChargeIds: chargeIds,
      },
      newValue: {
        codAmount: toDbMoney(newCodAmount),
        mode,
        shiftId: origShift.id,
        compensatingReceiptIds,
        accountingEntryIds,
      },
    });

    return {
      consignmentId: Number(cn.id),
      consignmentNumber: cn.consignmentNumber,
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      applied: true,
      alreadyReconciled: false,
      mode,
      shiftId: origShift.id,
      shiftStatus: origShift.status,
      reclassifiedAmount: toDbMoney(totalReclassified),
      previousCodAmount: toDbMoney(previousCodAmount),
      newCodAmount: toDbMoney(newCodAmount),
      chargeIds,
      compensatingReceiptIds,
      accountingEntryIds,
    };
  });
}

/** تسوية محاسبية غير نقدية (محصورة بالمالك فقط) لتصفية التزام LEGACY_RECLASS العالق دون لمس أي نقد أو خزينة. */
export async function settleLegacyReclassLiability(
  input: {
    consignmentId: number;
    chargeId: number;
    reason: string;
    dryRun?: boolean;
  },
  actor: Actor & { isOwner?: boolean },
) {
  if (!actor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تسوية التزام LEGACY_RECLASS محصورة بالمالك فقط",
        why: "تصفية التزامات إعادة التصنيف التاريخية تعدّل أرصدة الذمم والالتزامات مباشرة دون حركة نقدية.",
        doThis: "اطلب من المالك مراجعة المعاينة وتنفيذ التسوية من حسابه.",
      }),
    });
  }
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "يجب كتابة سبب واضح للتسوية",
        why: "التسويات المحاسبية غير النقدية تتطلب توثيقاً رقابياً.",
        doThis: "أدخل سبباً لا يقل عن 5 أحرف ثم أعد المحاولة.",
      }),
    });
  }
  const accrualKey = `FULFILLMENT_CHARGE_ACCRUAL:LEGACY_RECLASS:${input.consignmentId}:${input.chargeId}`;
  const settleKey = `LEGACY_RECLASS_SETTLE:${input.consignmentId}:${input.chargeId}`;

  return withTx(async (tx) => {
    const [accrual] = await tx
      .select()
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, accrualKey))
      .for("update")
      .limit(1);
    if (!accrual || !money(accrual.amount).gt(0)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "لا يوجد التزام LEGACY_RECLASS مفتوح لهذا الطرد والأجر",
          why: `لم يُعثر على قيد إعادة تصنيف موجب بالمفتاح ${accrualKey}.`,
          doThis: "تحقق من رقم الإرسالية ومعرّف الأجر الإضافي.",
        }),
      });
    }
    const [existingSettle] = await tx
      .select({ id: accountingEntries.id, amount: accountingEntries.amount })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, settleKey))
      .limit(1);
    if (existingSettle) {
      return {
        consignmentId: input.consignmentId,
        chargeId: input.chargeId,
        settled: true,
        alreadySettled: true,
        dryRun: input.dryRun === true,
        amount: toDbMoney(money(existingSettle.amount).abs()),
        accountingEntryId: Number(existingSettle.id),
      };
    }
    const [chargeRow] = await tx
      .select({
        id: fulfillmentCharges.id,
        status: fulfillmentCharges.status,
        amount: fulfillmentCharges.amount,
        paidAmount: fulfillmentCharges.paidAmount,
      })
      .from(fulfillmentCharges)
      .where(eq(fulfillmentCharges.id, input.chargeId))
      .for("update")
      .limit(1);
    const collectibleLeft = chargeRow
      ? money(chargeRow.amount).minus(money(chargeRow.paidAmount ?? 0))
      : money(0);
    if (
      chargeRow &&
      chargeRow.status !== "CANCELLED" &&
      collectibleLeft.gt(0)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن تسوية التزام إعادة التصنيف قبل إغلاق مطالبة الأجر القابلة للتحصيل",
          why: `الأجر الإضافي #${input.chargeId} ما زال يحمل مبلغاً قابلاً للتحصيل (${toDbMoney(collectibleLeft)} د.ع)، وتسوية الالتزام الآن قد تُحدث دائن عميل مكرراً عند التحصيل.`,
          doThis: "أنهِ تحصيل أو إلغاء مطالبة الأجر أولاً ثم نفّذ التسوية غير النقدية.",
        }),
      });
    }
    const amt = round2(money(accrual.amount));
    if (input.dryRun) {
      return {
        consignmentId: input.consignmentId,
        chargeId: input.chargeId,
        settled: false,
        alreadySettled: false,
        dryRun: true,
        amount: toDbMoney(amt),
        accountingEntryId: null,
      };
    }
    const entryId = await postEntry(tx, {
      entryType: "ADJUST",
      dedupeKey: settleKey,
      postingIntent: createPostingIntent(
        "ADJUST_LEGACY_COD_CHARGE_RECLASS",
        "ADJUST",
        signedPostingLines("AR", "OTHER_LIABILITY", amt.neg()),
      ),
      postingSourceComponents: {
        roleDebits: { OTHER_LIABILITY: toDbMoney(amt) },
        roleCredits: { AR: toDbMoney(amt) },
      },
      branchId: Number(accrual.branchId),
      invoiceId: accrual.invoiceId != null ? Number(accrual.invoiceId) : null,
      receiptId: null,
      customerId: accrual.customerId != null ? Number(accrual.customerId) : null,
      amount: amt.neg(),
      createdBy: actor.userId,
      notes: `تسوية غير نقدية لالتزام LEGACY_RECLASS (إرسالية #${input.consignmentId} / أجر #${input.chargeId}) — ${reason}`,
    });
    if (accrual.customerId != null) {
      await adjustCustomerBalance(tx, Number(accrual.customerId), amt.neg());
    }
    await logAuditTx(tx, actor, {
      action: "delivery.settleLegacyReclassLiability",
      entityType: "deliveryConsignment",
      entityId: input.consignmentId,
      oldValue: { accrualDedupeKey: accrualKey, amount: toDbMoney(amt) },
      newValue: {
        settleDedupeKey: settleKey,
        accountingEntryId: entryId,
        reason,
      },
    });
    return {
      consignmentId: input.consignmentId,
      chargeId: input.chargeId,
      settled: true,
      alreadySettled: false,
      dryRun: false,
      amount: toDbMoney(amt),
      accountingEntryId: entryId,
    };
  });
}
