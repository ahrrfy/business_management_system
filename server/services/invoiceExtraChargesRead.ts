import Decimal from "decimal.js";
import { and, eq, inArray } from "drizzle-orm";
import type {
  InvoiceExtraChargePaymentLeg,
  InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../drizzle/fulfillmentSchema";
import { idempotencyKeys, invoices, receipts } from "../../drizzle/schema";
import type { getDb } from "../db";
import { toDbMoney } from "./money";

function safeMoney(raw: unknown): Decimal {
  if (raw == null || raw === "") return new Decimal(0);
  if (typeof raw !== "string" && typeof raw !== "number") return new Decimal(0);
  try {
    const text = typeof raw === "string" ? raw.trim() : String(raw);
    if (!text) return new Decimal(0);
    const parsed = new Decimal(text);
    return parsed.isFinite() ? parsed : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function parseSavedCheckoutResult(
  internalNote: string | null | undefined,
): Record<string, unknown> | null {
  if (!internalNote || typeof internalNote !== "string") return null;
  let saved: unknown;
  try {
    saved = JSON.parse(internalNote);
  } catch {
    return null;
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return null;
  const checkoutResult = (saved as { checkoutResult?: unknown }).checkoutResult;
  if (
    !checkoutResult ||
    typeof checkoutResult !== "object" ||
    Array.isArray(checkoutResult)
  ) {
    return null;
  }
  return checkoutResult as Record<string, unknown>;
}

function resolveCarrierInvoiceId(
  checkoutResult: Record<string, unknown>,
): number | null {
  const res = checkoutResult.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return null;
  const record = res as Record<string, unknown>;
  if (typeof record.invoiceId === "number" && Number.isFinite(record.invoiceId)) {
    return record.invoiceId;
  }
  if ("regularSale" in record || "printSale" in record) {
    const regSale = record.regularSale as
      | { invoiceId?: unknown }
      | null
      | undefined;
    const prtSale = record.printSale as
      | { invoiceId?: unknown }
      | null
      | undefined;
    const regId =
      typeof regSale?.invoiceId === "number" &&
      Number.isFinite(regSale.invoiceId)
        ? regSale.invoiceId
        : null;
    const prtId =
      typeof prtSale?.invoiceId === "number" &&
      Number.isFinite(prtSale.invoiceId)
        ? prtSale.invoiceId
        : null;
    return regId ?? prtId ?? null;
  }
  return null;
}

function extractIdsFromCheckoutNote(
  internalNote: string | null | undefined,
  targetInvoiceId: number,
): { chargeIds: number[]; paymentIds: number[] } {
  const checkoutResult = parseSavedCheckoutResult(internalNote);
  if (!checkoutResult) return { chargeIds: [], paymentIds: [] };
  const carrier = resolveCarrierInvoiceId(checkoutResult);
  if (carrier !== targetInvoiceId) return { chargeIds: [], paymentIds: [] };
  const rawAllocations = checkoutResult.chargeAllocations;
  if (!Array.isArray(rawAllocations)) return { chargeIds: [], paymentIds: [] };
  const chargeIds: number[] = [];
  const seenCharges = new Set<number>();
  const paymentIds: number[] = [];
  const seenPayments = new Set<number>();
  for (const item of rawAllocations) {
    if (!item || typeof item !== "object") continue;
    const chargeId = Number((item as { chargeId?: unknown }).chargeId);
    if (
      Number.isInteger(chargeId) &&
      chargeId > 0 &&
      !seenCharges.has(chargeId)
    ) {
      seenCharges.add(chargeId);
      chargeIds.push(chargeId);
    }
    const paymentId = Number((item as { paymentId?: unknown }).paymentId);
    if (
      Number.isInteger(paymentId) &&
      paymentId > 0 &&
      !seenPayments.has(paymentId)
    ) {
      seenPayments.add(paymentId);
      paymentIds.push(paymentId);
    }
  }
  return { chargeIds, paymentIds };
}

/**
 * Pure parser helper: extracts checkout extra-charges summary for `targetInvoiceId`
 * from a receipt's `internalNote` JSON payload (`saved.checkoutResult`).
 * Enforces single-carrier attribution on dual-invoice Reception checkouts
 * (`regularSale` carries extra charges when both `regularSale` and `printSale` exist)
 * and attributes refunds via `refundedByPaymentId` (`fulfillmentChargePayments.originalPaymentId`)
 * when provided so partial collections across separate checkouts never cross-contaminate refunds.
 */
export function extractExtraChargesFromCheckoutNote(params: {
  internalNote: string | null | undefined;
  targetInvoiceId: number;
  chargesById: ReadonlyMap<
    number,
    { description: string; refundedAmount?: string | number | null }
  >;
  refundedByPaymentId?: ReadonlyMap<number, string | number>;
  excludeChargeIds?: ReadonlySet<number>;
}): InvoiceExtraChargesSummary | null {
  const checkoutResult = parseSavedCheckoutResult(params.internalNote);
  if (!checkoutResult) return null;

  const carrier = resolveCarrierInvoiceId(checkoutResult);
  if (carrier !== params.targetInvoiceId) return null;

  const rawAllocations = checkoutResult.chargeAllocations;
  if (!Array.isArray(rawAllocations) || rawAllocations.length === 0) return null;

  const allocatedByChargeId = new Map<number, Decimal>();
  const refundedAttributedByChargeId = new Map<number, Decimal>();
  const consumedRefundByPaymentId = new Map<number, Decimal>();
  const includedAllocs: Array<{
    chargeId: number;
    amountD: Decimal;
    refundedD: Decimal;
    receiptId: number | null;
    paymentIndex: number | null;
  }> = [];
  for (const item of rawAllocations) {
    if (!item || typeof item !== "object") continue;
    const chargeId = Number((item as { chargeId?: unknown }).chargeId);
    if (!Number.isInteger(chargeId) || chargeId <= 0) continue;
    if (params.excludeChargeIds?.has(chargeId)) continue;
    const amountD = safeMoney((item as { amount?: unknown }).amount);
    if (!amountD.gt(0)) continue;
    allocatedByChargeId.set(
      chargeId,
      (allocatedByChargeId.get(chargeId) ?? new Decimal(0)).plus(amountD),
    );
    let allocRefundedD = new Decimal(0);
    if (params.refundedByPaymentId) {
      const paymentId = Number((item as { paymentId?: unknown }).paymentId);
      if (Number.isInteger(paymentId) && paymentId > 0) {
        const totalPaymentRefundD = Decimal.max(
          0,
          safeMoney(params.refundedByPaymentId.get(paymentId) ?? 0),
        );
        const alreadyConsumedD =
          consumedRefundByPaymentId.get(paymentId) ?? new Decimal(0);
        const remainingPaymentRefundD = Decimal.max(
          0,
          totalPaymentRefundD.minus(alreadyConsumedD),
        );
        const attributedD = Decimal.min(amountD, remainingPaymentRefundD);
        if (attributedD.gt(0)) {
          allocRefundedD = attributedD;
          consumedRefundByPaymentId.set(
            paymentId,
            alreadyConsumedD.plus(attributedD),
          );
          refundedAttributedByChargeId.set(
            chargeId,
            (
              refundedAttributedByChargeId.get(chargeId) ?? new Decimal(0)
            ).plus(attributedD),
          );
        }
      }
    }
    const rawReceiptId = Number((item as { receiptId?: unknown }).receiptId);
    const rawPaymentIdx = (item as { paymentIndex?: unknown }).paymentIndex;
    includedAllocs.push({
      chargeId,
      amountD,
      refundedD: allocRefundedD,
      receiptId:
        Number.isInteger(rawReceiptId) && rawReceiptId > 0 ? rawReceiptId : null,
      paymentIndex:
        typeof rawPaymentIdx === "number" && Number.isInteger(rawPaymentIdx)
          ? rawPaymentIdx
          : null,
    });
  }

  let totalD = new Decimal(0);
  let refundedTotalD = new Decimal(0);
  const lines: Array<{ description: string; amount: string }> = [];

  for (const [chargeId, allocatedD] of Array.from(allocatedByChargeId.entries())) {
    if (!allocatedD.gt(0)) continue;
    const charge = params.chargesById.get(chargeId);
    const description = charge?.description?.trim() || `أجر إضافي #${chargeId}`;
    lines.push({
      description,
      amount: toDbMoney(allocatedD),
    });
    totalD = totalD.plus(allocatedD);
    const chargeRefundedD = params.refundedByPaymentId
      ? Decimal.max(
          0,
          refundedAttributedByChargeId.get(chargeId) ?? new Decimal(0),
        )
      : Decimal.max(0, safeMoney(charge?.refundedAmount ?? 0));
    refundedTotalD = refundedTotalD.plus(
      Decimal.min(allocatedD, chargeRefundedD),
    );
  }

  if (!totalD.gt(0)) return null;

  const total = toDbMoney(totalD);
  const refundedTotal = toDbMoney(refundedTotalD);

  const rawReceipts = checkoutResult.checkoutReceipts;
  const payments: InvoiceExtraChargePaymentLeg[] = [];
  if (params.excludeChargeIds) {
    const receiptMetaRows: Array<{
      receiptId: number | null;
      method: string;
      reference: string | null;
      paymentIndex: number | null;
    }> = [];
    if (Array.isArray(rawReceipts)) {
      for (const r of rawReceipts) {
        if (!r || typeof r !== "object") continue;
        const rec = r as {
          receiptId?: unknown;
          kind?: unknown;
          method?: unknown;
          amount?: unknown;
          reference?: unknown;
          paymentIndex?: unknown;
        };
        if (rec.kind !== "SERVICE" && rec.kind !== "CHARGE") continue;
        const amtD = safeMoney(rec.amount);
        if (!amtD.gt(0)) continue;
        if (typeof rec.method !== "string" || !rec.method.trim()) continue;
        const recId = Number(rec.receiptId);
        receiptMetaRows.push({
          receiptId: Number.isInteger(recId) && recId > 0 ? recId : null,
          method: rec.method.trim(),
          reference: typeof rec.reference === "string" ? rec.reference : null,
          paymentIndex:
            typeof rec.paymentIndex === "number" &&
            Number.isInteger(rec.paymentIndex)
              ? rec.paymentIndex
              : null,
        });
      }
    }
    const remainingUnattributedRefundByCharge = new Map<number, Decimal>();
    if (!params.refundedByPaymentId) {
      for (const [chargeId, allocatedD] of Array.from(
        allocatedByChargeId.entries(),
      )) {
        const charge = params.chargesById.get(chargeId);
        const capRefund = Decimal.min(
          allocatedD,
          Decimal.max(0, safeMoney(charge?.refundedAmount ?? 0)),
        );
        if (capRefund.gt(0)) {
          remainingUnattributedRefundByCharge.set(chargeId, capRefund);
        }
      }
    }
    const legMap = new Map<
      string,
      {
        method: string;
        amountD: Decimal;
        reference: string | null;
        paymentIndex: number | null;
      }
    >();
    for (const alloc of includedAllocs) {
      let refundForAlloc = alloc.refundedD;
      if (!params.refundedByPaymentId) {
        const remRef =
          remainingUnattributedRefundByCharge.get(alloc.chargeId) ??
          new Decimal(0);
        const takeRef = Decimal.min(alloc.amountD, remRef);
        refundForAlloc = takeRef;
        remainingUnattributedRefundByCharge.set(
          alloc.chargeId,
          remRef.minus(takeRef),
        );
      }
      const netAllocD = Decimal.max(0, alloc.amountD.minus(refundForAlloc));
      if (!netAllocD.gt(0)) continue;
      const meta =
        (alloc.receiptId != null
          ? receiptMetaRows.find((m) => m.receiptId === alloc.receiptId)
          : undefined) ??
        (alloc.paymentIndex != null
          ? receiptMetaRows.find((m) => m.paymentIndex === alloc.paymentIndex)
          : undefined) ??
        (receiptMetaRows.length === 1 ? receiptMetaRows[0] : undefined);
      if (!meta) continue;
      const resolvedPaymentIndex = alloc.paymentIndex ?? meta.paymentIndex;
      const key = `${resolvedPaymentIndex ?? "null"}|${meta.method}|${meta.reference ?? ""}`;
      const prev = legMap.get(key);
      if (prev) {
        prev.amountD = prev.amountD.plus(netAllocD);
      } else {
        legMap.set(key, {
          method: meta.method,
          amountD: netAllocD,
          reference: meta.reference,
          paymentIndex: resolvedPaymentIndex,
        });
      }
    }
    for (const entry of Array.from(legMap.values())) {
      if (!entry.amountD.gt(0)) continue;
      payments.push({
        method: entry.method,
        amount: toDbMoney(entry.amountD),
        reference: entry.reference,
        paymentIndex: entry.paymentIndex,
      });
    }
  } else if (Array.isArray(rawReceipts)) {
    for (const r of rawReceipts) {
      if (!r || typeof r !== "object") continue;
      const rec = r as {
        kind?: unknown;
        method?: unknown;
        amount?: unknown;
        reference?: unknown;
        paymentIndex?: unknown;
      };
      if (rec.kind !== "SERVICE" && rec.kind !== "CHARGE") continue;
      const amtD = safeMoney(rec.amount);
      if (!amtD.gt(0)) continue;
      if (typeof rec.method !== "string" || !rec.method.trim()) continue;
      payments.push({
        method: rec.method.trim(),
        amount: toDbMoney(amtD),
        reference: typeof rec.reference === "string" ? rec.reference : null,
        paymentIndex:
          typeof rec.paymentIndex === "number" &&
          Number.isInteger(rec.paymentIndex)
            ? rec.paymentIndex
            : null,
      });
    }
  }

  return {
    total,
    ...(refundedTotalD.gt(0) ? { refundedTotal } : {}),
    lines,
    ...(payments.length > 0 ? { payments } : {}),
  };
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

/**
 * Hydrates checkout extra charges for an invoice (walking `correctionOfInvoiceId`
 * up to 5 hops within the same `branchId` so replacement invoices also resolve
 * the original checkout's extra charges).
 */
export async function loadInvoiceExtraCharges(
  db: NonNullable<ReturnType<typeof getDb>>,
  inv: {
    id: number;
    branchId: number;
    sourceId: string | null;
    correctionOfInvoiceId?: number | null;
  },
): Promise<InvoiceExtraChargesSummary | null> {
  const startId = Number(inv.id);
  const branchId = Number(inv.branchId);
  if (
    !Number.isInteger(startId) ||
    startId <= 0 ||
    !Number.isInteger(branchId) ||
    branchId <= 0
  ) {
    return null;
  }

  const visited = new Set<number>([startId]);
  const candidates: Array<{ invoiceId: number; sourceId: string | null }> = [
    { invoiceId: startId, sourceId: inv.sourceId ?? null },
  ];

  let nextParentId =
    inv.correctionOfInvoiceId != null
      ? Number(inv.correctionOfInvoiceId)
      : null;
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
    const [parentRow] = await db
      .select({
        id: invoices.id,
        sourceId: invoices.sourceId,
        correctionOfInvoiceId: invoices.correctionOfInvoiceId,
      })
      .from(invoices)
      .where(and(eq(invoices.id, nextParentId), eq(invoices.branchId, branchId)))
      .limit(1);
    if (!parentRow) break;
    candidates.push({
      invoiceId: Number(parentRow.id),
      sourceId: parentRow.sourceId ?? null,
    });
    nextParentId =
      parentRow.correctionOfInvoiceId != null
        ? Number(parentRow.correctionOfInvoiceId)
        : null;
  }

  const operations = [
    `fulfillment.checkout.POS.${branchId}`,
    `fulfillment.checkout.PRINT_POS.${branchId}`,
  ];

  let legacySummary: InvoiceExtraChargesSummary | null = null;
  let legacyNoteContext: {
    internalNote: string;
    targetInvoiceId: number;
    chargesById: Map<
      number,
      { description: string; refundedAmount?: string | number | null }
    >;
    refundedByPaymentId?: Map<number, string>;
  } | null = null;

  for (const candidate of candidates) {
    if (legacySummary) break;
    if (!candidate.sourceId) continue;
    const requestIds = candidateClientRequestIds(candidate.sourceId);
    if (requestIds.length === 0) continue;

    const idemRows = await db
      .select({
        id: idempotencyKeys.id,
        refId: idempotencyKeys.refId,
      })
      .from(idempotencyKeys)
      .where(
        and(
          inArray(idempotencyKeys.operation, operations),
          inArray(idempotencyKeys.clientRequestId, requestIds),
        ),
      );

    const refIds = Array.from(
      new Set(
        idemRows
          .map((row) => Number(row.refId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );

    for (const refId of refIds) {
      const [receiptRow] = await db
        .select({
          id: receipts.id,
          internalNote: receipts.internalNote,
        })
        .from(receipts)
        .where(and(eq(receipts.id, refId), eq(receipts.branchId, branchId)))
        .limit(1);

      if (!receiptRow?.internalNote) continue;
      const { chargeIds, paymentIds } = extractIdsFromCheckoutNote(
        receiptRow.internalNote,
        candidate.invoiceId,
      );
      if (chargeIds.length === 0) continue;

      const chargeRows = await db
        .select({
          id: fulfillmentCharges.id,
          description: fulfillmentCharges.description,
          amount: fulfillmentCharges.amount,
          paidAmount: fulfillmentCharges.paidAmount,
          refundedAmount: fulfillmentCharges.refundedAmount,
          status: fulfillmentCharges.status,
        })
        .from(fulfillmentCharges)
        .where(
          and(
            inArray(fulfillmentCharges.id, chargeIds),
            eq(fulfillmentCharges.branchId, branchId),
          ),
        );

      const hasRealSchemaFields = chargeRows.some((c) => c.amount !== undefined);
      const refundRows =
        paymentIds.length > 0
          ? await db
              .select({
                originalPaymentId: fulfillmentChargePayments.originalPaymentId,
                amount: fulfillmentChargePayments.amount,
              })
              .from(fulfillmentChargePayments)
              .where(
                and(
                  eq(fulfillmentChargePayments.branchId, branchId),
                  eq(fulfillmentChargePayments.kind, "REFUND"),
                  inArray(
                    fulfillmentChargePayments.originalPaymentId,
                    paymentIds,
                  ),
                ),
              )
          : [];

      const refundedByPaymentId = new Map<number, string>();
      for (const r of refundRows) {
        const origId = Number(r.originalPaymentId);
        if (!Number.isInteger(origId) || origId <= 0) continue;
        const prev = safeMoney(refundedByPaymentId.get(origId) ?? 0);
        refundedByPaymentId.set(
          origId,
          toDbMoney(prev.plus(safeMoney(r.amount))),
        );
      }

      const chargesById = new Map(
        chargeRows.map((c) => [
          Number(c.id),
          {
            description: c.description,
            refundedAmount: c.refundedAmount,
          },
        ]),
      );

      const summary = extractExtraChargesFromCheckoutNote({
        internalNote: receiptRow.internalNote,
        targetInvoiceId: candidate.invoiceId,
        chargesById,
        ...(paymentIds.length > 0 ? { refundedByPaymentId } : {}),
      });
      if (summary) {
        if (!hasRealSchemaFields) {
          return summary;
        }
        legacyNoteContext = {
          internalNote: receiptRow.internalNote,
          targetInvoiceId: candidate.invoiceId,
          chargesById,
          ...(paymentIds.length > 0 ? { refundedByPaymentId } : {}),
        };
        const totalD = safeMoney(summary.total);
        const refundedD = safeMoney(summary.refundedTotal ?? 0);
        const paidD = Decimal.max(0, totalD.minus(refundedD));
        legacySummary = {
          ...summary,
          paidAmount: toDbMoney(paidD),
          unpaidAmount: "0.00",
          payments: summary.payments ?? [],
        };
        break;
      }
    }
  }

  const candidateInvoiceIds = candidates.map((c) => c.invoiceId);
  const relationalRows = await db
    .select({
      id: fulfillmentCharges.id,
      description: fulfillmentCharges.description,
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
      status: fulfillmentCharges.status,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.branchId, branchId),
        inArray(fulfillmentCharges.invoiceId, candidateInvoiceIds),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );

  if (relationalRows.length === 0) return legacySummary;

  const relChargeIds = relationalRows.map((r) => Number(r.id));
  const paymentRows = await db
    .select({
      id: fulfillmentChargePayments.id,
      kind: fulfillmentChargePayments.kind,
      originalPaymentId: fulfillmentChargePayments.originalPaymentId,
      amount: fulfillmentChargePayments.amount,
      receiptId: fulfillmentChargePayments.receiptId,
      paymentMethod: receipts.paymentMethod,
      referenceNumber: receipts.referenceNumber,
    })
    .from(fulfillmentChargePayments)
    .leftJoin(receipts, eq(fulfillmentChargePayments.receiptId, receipts.id))
    .where(
      and(
        eq(fulfillmentChargePayments.branchId, branchId),
        inArray(fulfillmentChargePayments.chargeId, relChargeIds),
      ),
    );

  const refundedByOrigPaymentId = new Map<number, Decimal>();
  for (const p of paymentRows) {
    if (p.kind !== "REFUND" || p.originalPaymentId == null) continue;
    const origId = Number(p.originalPaymentId);
    refundedByOrigPaymentId.set(
      origId,
      (refundedByOrigPaymentId.get(origId) ?? new Decimal(0)).plus(
        safeMoney(p.amount),
      ),
    );
  }

  const payments: InvoiceExtraChargePaymentLeg[] = [];
  for (const p of paymentRows) {
    if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") continue;
    const netAmt = Decimal.max(
      0,
      safeMoney(p.amount).minus(refundedByOrigPaymentId.get(Number(p.id)) ?? 0),
    );
    if (!netAmt.gt(0) || !p.paymentMethod) continue;
    payments.push({
      method: p.paymentMethod,
      amount: toDbMoney(netAmt),
      reference: p.referenceNumber ?? null,
      paymentIndex: null,
    });
  }

  let totalD = new Decimal(0);
  let refundedTotalD = new Decimal(0);
  let paidD = new Decimal(0);
  let unpaidD = new Decimal(0);
  const lines: Array<{ description: string; amount: string }> = [];
  for (const row of relationalRows) {
    const amtD = Decimal.max(0, safeMoney(row.amount));
    if (!amtD.gt(0)) continue;
    const rowRefundedD = Decimal.min(
      amtD,
      Decimal.max(0, safeMoney(row.refundedAmount)),
    );
    const rowPaidD = Decimal.max(
      0,
      Decimal.min(amtD, safeMoney(row.paidAmount)).minus(rowRefundedD),
    );
    const rowUnpaidD = Decimal.max(0, amtD.minus(safeMoney(row.paidAmount)));
    totalD = totalD.plus(amtD);
    refundedTotalD = refundedTotalD.plus(rowRefundedD);
    paidD = paidD.plus(rowPaidD);
    unpaidD = unpaidD.plus(rowUnpaidD);
    lines.push({
      description: row.description?.trim() || `أجر إضافي #${row.id}`,
      amount: toDbMoney(amtD),
    });
  }

  const relChargeIdSet = new Set(relChargeIds);
  const unboundLegacySummary = legacyNoteContext
    ? extractExtraChargesFromCheckoutNote({
        ...legacyNoteContext,
        excludeChargeIds: relChargeIdSet,
      })
    : null;
  if (unboundLegacySummary) {
    const uTotalD = safeMoney(unboundLegacySummary.total);
    const uRefundedD = safeMoney(unboundLegacySummary.refundedTotal ?? 0);
    const uPaidD = Decimal.max(0, uTotalD.minus(uRefundedD));
    totalD = totalD.plus(uTotalD);
    refundedTotalD = refundedTotalD.plus(uRefundedD);
    paidD = paidD.plus(uPaidD);
    lines.push(
      ...unboundLegacySummary.lines.map((l) => ({
        description: l.description,
        amount: toDbMoney(safeMoney(l.amount)),
      })),
    );
    payments.push(...(unboundLegacySummary.payments ?? []));
  }

  if (!totalD.gt(0)) return null;

  return {
    total: toDbMoney(totalD),
    ...(refundedTotalD.gt(0)
      ? { refundedTotal: toDbMoney(refundedTotalD) }
      : {}),
    paidAmount: toDbMoney(paidD),
    unpaidAmount: toDbMoney(unpaidD),
    lines,
    payments,
  };
}
