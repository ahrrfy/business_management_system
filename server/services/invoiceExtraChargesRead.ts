import Decimal from "decimal.js";
import { and, eq, inArray } from "drizzle-orm";
import type {
  InvoiceExtraChargePaymentLeg,
  InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { fulfillmentCharges } from "../../drizzle/fulfillmentSchema";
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

function extractChargeIdsFromCheckoutNote(
  internalNote: string | null | undefined,
  targetInvoiceId: number,
): number[] {
  const checkoutResult = parseSavedCheckoutResult(internalNote);
  if (!checkoutResult) return [];
  const carrier = resolveCarrierInvoiceId(checkoutResult);
  if (carrier !== targetInvoiceId) return [];
  const rawAllocations = checkoutResult.chargeAllocations;
  if (!Array.isArray(rawAllocations)) return [];
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const item of rawAllocations) {
    if (!item || typeof item !== "object") continue;
    const chargeId = Number((item as { chargeId?: unknown }).chargeId);
    if (Number.isInteger(chargeId) && chargeId > 0 && !seen.has(chargeId)) {
      seen.add(chargeId);
      ids.push(chargeId);
    }
  }
  return ids;
}

/**
 * Pure parser helper: extracts checkout extra-charges summary for `targetInvoiceId`
 * from a receipt's `internalNote` JSON payload (`saved.checkoutResult`).
 * Enforces single-carrier attribution on dual-invoice Reception checkouts
 * (`regularSale` carries extra charges when both `regularSale` and `printSale` exist).
 */
export function extractExtraChargesFromCheckoutNote(params: {
  internalNote: string | null | undefined;
  targetInvoiceId: number;
  chargesById: ReadonlyMap<
    number,
    { description: string; refundedAmount: string | number | null }
  >;
}): InvoiceExtraChargesSummary | null {
  const checkoutResult = parseSavedCheckoutResult(params.internalNote);
  if (!checkoutResult) return null;

  const carrier = resolveCarrierInvoiceId(checkoutResult);
  if (carrier !== params.targetInvoiceId) return null;

  const rawAllocations = checkoutResult.chargeAllocations;
  if (!Array.isArray(rawAllocations) || rawAllocations.length === 0) return null;

  const allocatedByChargeId = new Map<number, Decimal>();
  for (const item of rawAllocations) {
    if (!item || typeof item !== "object") continue;
    const chargeId = Number((item as { chargeId?: unknown }).chargeId);
    if (!Number.isInteger(chargeId) || chargeId <= 0) continue;
    const amountD = safeMoney((item as { amount?: unknown }).amount);
    if (!amountD.gt(0)) continue;
    allocatedByChargeId.set(
      chargeId,
      (allocatedByChargeId.get(chargeId) ?? new Decimal(0)).plus(amountD),
    );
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
    const chargeRefundedD = Decimal.max(
      0,
      safeMoney(charge?.refundedAmount ?? 0),
    );
    refundedTotalD = refundedTotalD.plus(
      Decimal.min(allocatedD, chargeRefundedD),
    );
  }

  if (!totalD.gt(0)) return null;

  const total = toDbMoney(totalD);
  const refundedTotal = toDbMoney(refundedTotalD);

  const rawReceipts = checkoutResult.checkoutReceipts;
  const payments: InvoiceExtraChargePaymentLeg[] = [];
  if (Array.isArray(rawReceipts)) {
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

  for (const candidate of candidates) {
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
      const chargeIds = extractChargeIdsFromCheckoutNote(
        receiptRow.internalNote,
        candidate.invoiceId,
      );
      if (chargeIds.length === 0) continue;

      const chargeRows = await db
        .select({
          id: fulfillmentCharges.id,
          description: fulfillmentCharges.description,
          refundedAmount: fulfillmentCharges.refundedAmount,
        })
        .from(fulfillmentCharges)
        .where(
          and(
            inArray(fulfillmentCharges.id, chargeIds),
            eq(fulfillmentCharges.branchId, branchId),
          ),
        );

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
      });
      if (summary) return summary;
    }
  }

  return null;
}
