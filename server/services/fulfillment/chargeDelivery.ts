import { creditCollectionChoiceTx } from "../delivery/creditCollectionTerms";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  deliveryParties,
  deliveryShipmentMembers,
  invoices,
} from "../../../drizzle/schema";
import {
  fulfillmentCharges,
  fulfillmentChargePayments,
} from "../../../drizzle/fulfillmentSchema";
import type { getDb, Tx } from "../../db";
import type { Actor } from "../tx";
import { money, round2, toDbMoney } from "../money";
import { loadInvoiceExtraCharges } from "../invoiceExtraChargesRead";
import {
  postEntry,
  adjustCustomerBalance,
  adjustDeliveryBalance,
  computeInvoiceStatus,
} from "../ledgerService";
import {
  createPostingIntent,
  debitLine,
  creditLine,
} from "../accounting/postingEngine";
import {
  deliveryCustomerCollectionIntent,
  deliveryDispatchMemoIntent,
} from "../delivery/posting";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "../delivery/lifecycle";
import { effectiveDeliveryLedgerEntrySql } from "../delivery/legacyLedger";
import { shortfallAssignedForConsignmentTx } from "../delivery/openParcelPredicates";
import {
  assertFulfillmentBranch,
  fulfillmentError,
  fulfillmentFingerprint,
  loadFulfillmentRequestTx,
} from "./core";
import { chargeCustodyIntent } from "./chargePosting";
import { assertFloatLimitTx } from "../delivery/parties";

function chargeIds(payload: unknown): number[] {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("chargeIds" in payload) ||
    !Array.isArray(payload.chargeIds)
  )
    return [];
  return payload.chargeIds.filter(
    (id): id is number =>
      typeof id === "number" && Number.isSafeInteger(id) && id > 0,
  );
}

/** Match the saved assignment instruction; CREDIT alone never decides courier collection. */
export function assignedGoodsCodDue(
  invoice:
    | Pick<
        typeof invoices.$inferSelect,
        "paymentMode" | "total" | "returnedTotal" | "paidAmount"
      >
    | undefined,
  collectCreditOnDelivery = false,
) {
  return invoice && (invoice.paymentMode !== "CREDIT" || collectCreditOnDelivery)
    ? Decimal.max(
        0,
        money(invoice.total)
          .minus(invoice.returnedTotal)
          .minus(invoice.paidAmount),
      )
    : money(0);
}

export async function activeConsignmentAssignedChargeIdsTx(
  tx: Tx,
  chargeIdsToCheck: number[],
  excludeConsignmentId?: number,
): Promise<Set<number>> {
  const assigned = new Set<number>();
  if (!chargeIdsToCheck.length) return assigned;
  const rows = await tx
    .select({
      consignmentId: deliveryConsignments.id,
      payload: deliveryEvents.payload,
    })
    .from(deliveryEvents)
    .innerJoin(
      deliveryConsignments,
      eq(deliveryConsignments.id, deliveryEvents.consignmentId),
    )
    .where(
      and(
        eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
        sql`${deliveryConsignments.status} NOT IN ('CANCELLED','RETURNED','WRITTEN_OFF')`,
        sql`${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED','RETURNED')`,
        excludeConsignmentId != null
          ? ne(deliveryConsignments.id, excludeConsignmentId)
          : undefined,
      ),
    );
  const checkSet = new Set(chargeIdsToCheck);
  for (const row of rows) {
    for (const cid of chargeIds(row.payload)) {
      if (checkSet.has(cid)) assigned.add(cid);
    }
  }
  return assigned;
}

export async function loadAssignedChargeClaimsTx(
  tx: Tx,
  consignmentId: number,
  options: { lock?: boolean } = {},
) {
  const eventQuery = tx
    .select()
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, consignmentId),
        eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
      ),
    )
    .orderBy(asc(deliveryEvents.id));
  const events = await (options.lock === false ? eventQuery : eventQuery.for("share"));
  const event = events[0];
  const eventChargeIds = Array.from(
    new Set(events.flatMap((e) => chargeIds(e.payload))),
  );
  const eventChargeQuery = tx
    .select()
    .from(fulfillmentCharges)
    .where(inArray(fulfillmentCharges.id, eventChargeIds))
    .orderBy(asc(fulfillmentCharges.id));
  const eventRows = eventChargeIds.length
    ? await (options.lock === false ? eventChargeQuery : eventChargeQuery.for("update"))
    : [];
  if (eventRows.length !== eventChargeIds.length)
    throw fulfillmentError(
      "إحدى مطالبات أجر الإرسالية مفقودة؛ لم ينفذ التحصيل",
    );

  const cnQuery = tx
    .select({
      id: deliveryConsignments.id,
      invoiceId: deliveryConsignments.invoiceId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
    })
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, consignmentId));
  const [cn] = await (options.lock === false ? cnQuery : cnQuery.for("share")).limit(1);

  let invoiceRows: typeof eventRows = [];
  if (cn?.invoiceId != null) {
    const [inv] = await tx
      .select({ id: invoices.id, paymentMode: invoices.paymentMode })
      .from(invoices)
      .where(eq(invoices.id, cn.invoiceId))
      .limit(1);
    const canCollect =
      inv &&
      (inv.paymentMode !== "CREDIT" ||
        (await creditCollectionChoiceTx(tx, cn.id)));
    if (canCollect) {
      const invChargeQuery = tx
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            eq(fulfillmentCharges.invoiceId, cn.invoiceId),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            cn.fulfillmentRequestId != null
              ? or(
                  sql`${fulfillmentCharges.requestId} IS NULL`,
                  eq(fulfillmentCharges.requestId, cn.fulfillmentRequestId),
                )
              : sql`${fulfillmentCharges.requestId} IS NULL`,
          ),
        )
        .orderBy(asc(fulfillmentCharges.id));
      const candidates = await (options.lock === false
        ? invChargeQuery
        : invChargeQuery.for("update"));
      const eventIdSet = new Set(eventChargeIds);
      const unlinkedCandidates = candidates.filter((c) => !eventIdSet.has(c.id));
      const activeElsewhere = await activeConsignmentAssignedChargeIdsTx(
        tx,
        unlinkedCandidates.map((c) => c.id),
        cn.id,
      );
      invoiceRows = unlinkedCandidates.filter((c) => !activeElsewhere.has(c.id));
    }
  }

  const byId = new Map<number, (typeof eventRows)[number]>();
  for (const r of eventRows) byId.set(r.id, r);
  for (const r of invoiceRows) byId.set(r.id, r);
  const rows = Array.from(byId.values()).sort((a, b) => a.id - b.id);

  return {
    event,
    rows,
    remaining: rows.reduce(
      (s, r) =>
        s.plus(
          ["APPROVED", "COMPLETED"].includes(r.status)
            ? Decimal.max(0, money(r.amount).minus(r.paidAmount))
            : money(0),
        ),
      money(0),
    ),
  };
}

export interface ConsignmentExtraChargesReadSummary {
  extraTotalNet: Decimal;
  extraPaidNet: Decimal;
  extraUnpaid: Decimal;
  unattachedExtraUnpaid: Decimal;
  attachedChargeIds: number[];
  unattachedChargeIds: number[];
}

/**
 * Batch-reads invoice-linked and consignment-assigned extra charges across
 * open/in-transit consignments (including fallback to legacy receipts.internalNote).
 */
export async function loadConsignmentExtraChargesSummaryMap(
  dbOrTx: NonNullable<ReturnType<typeof getDb>> | Tx,
  consignments: Array<{
    id: number;
    invoiceId: number | null;
    fulfillmentRequestId?: number | null;
    status: string;
    parcelStatus: string;
    returnDeclaredAt?: Date | string | null;
  }>,
): Promise<Map<number, ConsignmentExtraChargesReadSummary>> {
  const out = new Map<number, ConsignmentExtraChargesReadSummary>();
  if (!consignments.length) return out;

  const cnIds = Array.from(new Set(consignments.map((c) => Number(c.id))));
  const invoiceIds = Array.from(
    new Set(
      consignments
        .map((c) => (c.invoiceId != null ? Number(c.invoiceId) : 0))
        .filter((id) => id > 0),
    ),
  );
  const requestIds = Array.from(
    new Set(
      consignments
        .map((c) =>
          c.fulfillmentRequestId != null ? Number(c.fulfillmentRequestId) : 0,
        )
        .filter((id) => id > 0),
    ),
  );

  const [eventRows, invoiceRows, creditChoiceRows] = await Promise.all([
    dbOrTx
      .select({
        consignmentId: deliveryEvents.consignmentId,
        payload: deliveryEvents.payload,
      })
      .from(deliveryEvents)
      .where(
        and(
          inArray(deliveryEvents.consignmentId, cnIds),
          eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
        ),
      ),
    invoiceIds.length
      ? dbOrTx
          .select({
            id: invoices.id,
            branchId: invoices.branchId,
            sourceId: invoices.sourceId,
            correctionOfInvoiceId: invoices.correctionOfInvoiceId,
            paymentMode: invoices.paymentMode,
          })
          .from(invoices)
          .where(inArray(invoices.id, invoiceIds))
      : [],
    cnIds.length
      ? dbOrTx
          .select({
            consignmentId: deliveryEvents.consignmentId,
            payload: deliveryEvents.payload,
          })
          .from(deliveryEvents)
          .where(
            and(
              inArray(deliveryEvents.consignmentId, cnIds),
              eq(deliveryEvents.eventType, "CREDIT_COLLECTION_CHOICE"),
            ),
          )
      : [],
  ]);

  const attachedByCn = new Map<number, Set<number>>();
  const allEventChargeIds = new Set<number>();
  for (const ev of eventRows) {
    const cid = Number(ev.consignmentId);
    const set = attachedByCn.get(cid) ?? new Set<number>();
    for (const chId of chargeIds(ev.payload)) {
      set.add(chId);
      allEventChargeIds.add(chId);
    }
    attachedByCn.set(cid, set);
  }

  const creditCollectByCn = new Map<number, boolean>();
  for (const row of creditChoiceRows) {
    const p = row.payload as { collectCreditOnDelivery?: unknown } | null;
    if (p && typeof p.collectCreditOnDelivery === "boolean") {
      creditCollectByCn.set(Number(row.consignmentId), p.collectCreditOnDelivery);
    }
  }

  const invById = new Map(invoiceRows.map((i) => [Number(i.id), i]));

  const chargeConds = [];
  if (invoiceIds.length) {
    chargeConds.push(inArray(fulfillmentCharges.invoiceId, invoiceIds));
  }
  if (requestIds.length) {
    chargeConds.push(inArray(fulfillmentCharges.requestId, requestIds));
  }
  if (allEventChargeIds.size) {
    chargeConds.push(inArray(fulfillmentCharges.id, Array.from(allEventChargeIds)));
  }

  const chargeRows = chargeConds.length
    ? await dbOrTx
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            or(...chargeConds),
          ),
        )
        .orderBy(asc(fulfillmentCharges.id))
    : [];

  const chargesById = new Map(chargeRows.map((c) => [Number(c.id), c]));
  const chargesByInvoice = new Map<number, typeof chargeRows>();
  const chargesByRequest = new Map<number, typeof chargeRows>();
  for (const c of chargeRows) {
    if (c.invoiceId != null) {
      const list = chargesByInvoice.get(Number(c.invoiceId)) ?? [];
      list.push(c);
      chargesByInvoice.set(Number(c.invoiceId), list);
    }
    if (c.requestId != null) {
      const list = chargesByRequest.get(Number(c.requestId)) ?? [];
      list.push(c);
      chargesByRequest.set(Number(c.requestId), list);
    }
  }

  // Fallback for legacy pre-0443 invoices whose fulfillmentCharges have invoiceId = NULL
  const legacyByInvoice = new Map<
    number,
    { extraTotalNet: Decimal; extraPaidNet: Decimal; extraUnpaid: Decimal }
  >();
  for (const inv of invoiceRows) {
    if ((chargesByInvoice.get(Number(inv.id)) ?? []).length > 0) continue;
    const summary = await loadInvoiceExtraCharges(
      dbOrTx as NonNullable<ReturnType<typeof getDb>>,
      {
        id: Number(inv.id),
        branchId: Number(inv.branchId),
        sourceId: inv.sourceId ?? null,
        correctionOfInvoiceId: inv.correctionOfInvoiceId ?? null,
      },
    );
    if (summary) {
      const totalNet = Decimal.max(
        0,
        money(summary.total).minus(money(summary.refundedTotal ?? "0")),
      );
      let paidNet = totalNet;
      if (summary.paidAmount != null) {
        paidNet = Decimal.min(totalNet, Decimal.max(0, money(summary.paidAmount)));
      } else if (summary.payments !== undefined) {
        const paySum = (summary.payments ?? []).reduce(
          (s, p) => s.plus(Decimal.max(0, money(p.amount))),
          money(0),
        );
        paidNet = Decimal.min(totalNet, paySum);
      }
      legacyByInvoice.set(Number(inv.id), {
        extraTotalNet: round2(totalNet),
        extraPaidNet: round2(paidNet),
        extraUnpaid: round2(Decimal.max(0, totalNet.minus(paidNet))),
      });
    }
  }

  // Also check if any unlinked invoice charges are already assigned to *another* active consignment
  const allUnattachedCheckIds = chargeRows
    .filter((c) => c.invoiceId != null)
    .map((c) => Number(c.id));
  const activeAssignedByOther = new Map<number, Set<number>>();
  if (allUnattachedCheckIds.length) {
    const activeEventRows = await dbOrTx
      .select({
        consignmentId: deliveryConsignments.id,
        payload: deliveryEvents.payload,
      })
      .from(deliveryEvents)
      .innerJoin(
        deliveryConsignments,
        eq(deliveryConsignments.id, deliveryEvents.consignmentId),
      )
      .where(
        and(
          eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
          sql`${deliveryConsignments.status} NOT IN ('CANCELLED','RETURNED','WRITTEN_OFF')`,
          sql`${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED','RETURNED')`,
        ),
      );
    for (const row of activeEventRows) {
      const cid = Number(row.consignmentId);
      for (const chId of chargeIds(row.payload)) {
        const set = activeAssignedByOther.get(chId) ?? new Set<number>();
        set.add(cid);
        activeAssignedByOther.set(chId, set);
      }
    }
  }

  for (const cn of consignments) {
    const cnId = Number(cn.id);
    const invId = cn.invoiceId != null ? Number(cn.invoiceId) : null;
    const reqId =
      cn.fulfillmentRequestId != null ? Number(cn.fulfillmentRequestId) : null;
    const inv = invId != null ? invById.get(invId) : undefined;
    const attachedSet = attachedByCn.get(cnId) ?? new Set<number>();
    const combined = new Map<number, (typeof chargeRows)[number]>();
    for (const chId of Array.from(attachedSet)) {
      const c = chargesById.get(chId);
      if (c) combined.set(c.id, c);
    }
    if (reqId != null) {
      for (const c of chargesByRequest.get(reqId) ?? []) {
        combined.set(c.id, c);
      }
    }
    if (invId != null) {
      for (const c of chargesByInvoice.get(invId) ?? []) {
        if (c.requestId == null || c.requestId === reqId) {
          combined.set(c.id, c);
        }
      }
    }

    const rows = Array.from(combined.values());
    if (rows.length > 0) {
      let extraTotalNet = money(0);
      let extraPaidNet = money(0);
      let extraUnpaid = money(0);
      let unattachedExtraUnpaid = money(0);
      const attachedChargeIds: number[] = [];
      const unattachedChargeIds: number[] = [];

      const isOpenActive =
        ["DISPATCHED", "PARTIAL"].includes(cn.status) &&
        !["CANCELLED", "RETURNED"].includes(cn.parcelStatus) &&
        cn.returnDeclaredAt == null;
      const canCollect =
        !inv ||
        inv.paymentMode !== "CREDIT" ||
        creditCollectByCn.get(cnId) === true;

      for (const r of rows) {
        const net = Decimal.max(
          0,
          money(r.amount).minus(r.refundedAmount ?? "0"),
        );
        const paidNet = Decimal.max(
          0,
          money(r.paidAmount).minus(r.refundedAmount ?? "0"),
        );
        const unpaid = Decimal.max(0, money(r.amount).minus(r.paidAmount));
        extraTotalNet = extraTotalNet.plus(net);
        extraPaidNet = extraPaidNet.plus(paidNet);
        extraUnpaid = extraUnpaid.plus(unpaid);

        const isAttachedHere = attachedSet.has(r.id);
        const owners = activeAssignedByOther.get(r.id);
        const attachedElsewhere =
          !isAttachedHere &&
          owners != null &&
          Array.from(owners).some((ownerId) => ownerId !== cnId);

        if (isAttachedHere) {
          attachedChargeIds.push(r.id);
        } else if (
          isOpenActive &&
          canCollect &&
          unpaid.gt(0) &&
          !attachedElsewhere &&
          r.invoiceId === invId
        ) {
          unattachedExtraUnpaid = unattachedExtraUnpaid.plus(unpaid);
          unattachedChargeIds.push(r.id);
        }
      }

      out.set(cnId, {
        extraTotalNet: round2(extraTotalNet),
        extraPaidNet: round2(extraPaidNet),
        extraUnpaid: round2(extraUnpaid),
        unattachedExtraUnpaid: round2(unattachedExtraUnpaid),
        attachedChargeIds,
        unattachedChargeIds,
      });
    } else if (invId != null && legacyByInvoice.has(invId)) {
      const leg = legacyByInvoice.get(invId)!;
      const isOpenActive =
        ["DISPATCHED", "PARTIAL"].includes(cn.status) &&
        !["CANCELLED", "RETURNED"].includes(cn.parcelStatus) &&
        cn.returnDeclaredAt == null;
      const canCollect =
        !inv ||
        inv.paymentMode !== "CREDIT" ||
        creditCollectByCn.get(cnId) === true;
      out.set(cnId, {
        extraTotalNet: leg.extraTotalNet,
        extraPaidNet: leg.extraPaidNet,
        extraUnpaid: leg.extraUnpaid,
        unattachedExtraUnpaid:
          isOpenActive && canCollect ? leg.extraUnpaid : money(0),
        attachedChargeIds: [],
        unattachedChargeIds: [],
      });
    } else {
      out.set(cnId, {
        extraTotalNet: money(0),
        extraPaidNet: money(0),
        extraUnpaid: money(0),
        unattachedExtraUnpaid: money(0),
        attachedChargeIds: [],
        unattachedChargeIds: [],
      });
    }
  }

  return out;
}

/**
 * Idempotently attaches any unattached unpaid invoice-linked fulfillmentCharges
 * to an open/in-transit consignment before collection, confirmation, or remittance.
 * Never touches closed/cancelled/returned consignments or already-paid charges.
 */
export async function attachUnattachedInvoiceChargesTx(
  tx: Tx,
  consignmentId: number,
  actor: { userId: number; branchId?: number | null; role?: string | null },
): Promise<typeof deliveryConsignments.$inferSelect> {
  const [cn] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, consignmentId))
    .for("update")
    .limit(1);
  if (!cn) throw fulfillmentError("الإرسالية غير موجودة", "NOT_FOUND");
  if (
    cn.invoiceId == null ||
    !["DISPATCHED", "PARTIAL"].includes(cn.status) ||
    ["CANCELLED", "RETURNED"].includes(cn.parcelStatus) ||
    cn.returnDeclaredAt != null
  ) {
    return cn;
  }

  const [invoice] = await tx
    .select()
    .from(invoices)
    .where(eq(invoices.id, cn.invoiceId))
    .for("update")
    .limit(1);
  if (
    !invoice ||
    ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(invoice.status) ||
    invoice.branchId !== cn.branchId
  ) {
    return cn;
  }
  const creditChoice =
    invoice.paymentMode === "CREDIT"
      ? await creditCollectionChoiceTx(tx, cn.id)
      : false;
  if (invoice.paymentMode === "CREDIT" && !creditChoice) {
    return cn;
  }

  const existingEvents = await tx
    .select()
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, cn.id),
        eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
      ),
    )
    .for("update");
  const alreadyEventIds = new Set(
    existingEvents.flatMap((ev) => chargeIds(ev.payload)),
  );

  const invoiceCharges = await tx
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, invoice.id),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
        cn.fulfillmentRequestId != null
          ? or(
              sql`${fulfillmentCharges.requestId} IS NULL`,
              eq(fulfillmentCharges.requestId, cn.fulfillmentRequestId),
            )
          : sql`${fulfillmentCharges.requestId} IS NULL`,
      ),
    )
    .orderBy(asc(fulfillmentCharges.id))
    .for("update");

  const candidates = invoiceCharges.filter(
    (c) =>
      !alreadyEventIds.has(c.id) &&
      money(c.amount).minus(c.paidAmount).gt(0),
  );
  if (!candidates.length) return cn;

  const activeElsewhere = await activeConsignmentAssignedChargeIdsTx(
    tx,
    candidates.map((c) => c.id),
    cn.id,
  );
  const unattached = candidates.filter((c) => !activeElsewhere.has(c.id));
  if (!unattached.length) return cn;

  const unattachedTotal = round2(
    unattached.reduce(
      (s, c) => s.plus(Decimal.max(0, money(c.amount).minus(c.paidAmount))),
      money(0),
    ),
  );
  if (unattachedTotal.lte(0)) return cn;

  let alreadyAttachedRemaining = money(0);
  if (alreadyEventIds.size > 0) {
    const attachedRows = await tx
      .select()
      .from(fulfillmentCharges)
      .where(inArray(fulfillmentCharges.id, Array.from(alreadyEventIds)));
    alreadyAttachedRemaining = attachedRows.reduce(
      (s, r) =>
        s.plus(
          ["APPROVED", "COMPLETED"].includes(r.status)
            ? Decimal.max(0, money(r.amount).minus(r.paidAmount))
            : money(0),
        ),
      money(0),
    );
  }

  let deltaToAdd = unattachedTotal;
  if (cn.parcelStatus !== "DELIVERED") {
    const goodsDue = assignedGoodsCodDue(invoice, creditChoice);
    const shortfall = await shortfallAssignedForConsignmentTx(tx, cn.id);
    const codLive = round2(
      money(cn.codAmount)
        .minus(cn.collectedAmount ?? "0")
        .minus(cn.counterSettledAmount ?? "0")
        .minus(shortfall),
    );
    const expectedLive = round2(
      goodsDue.plus(alreadyAttachedRemaining).plus(unattachedTotal),
    );
    deltaToAdd = Decimal.max(0, round2(expectedLive.minus(codLive)));
  }

  const eventKey = `CN:${cn.id}:INVOICE_CHARGES_ATTACHED:${unattached
    .map((c) => c.id)
    .join(",")}`;
  const [dupEvent] = await tx
    .select({ id: deliveryEvents.id })
    .from(deliveryEvents)
    .where(eq(deliveryEvents.eventKey, eventKey))
    .limit(1);
  if (dupEvent) return cn;

  if (deltaToAdd.gt(0)) {
    await tx
      .update(deliveryConsignments)
      .set({
        codAmount: toDbMoney(round2(money(cn.codAmount).plus(deltaToAdd))),
        codClaimVersion: cn.codClaimVersion + 1,
        moneyStatus: "UNSETTLED",
        settledAt: null,
      })
      .where(eq(deliveryConsignments.id, cn.id));
    await appendDeliveryLedgerEntry(tx, {
      eventKey,
      consignmentId: cn.id,
      partyId: cn.partyId,
      branchId: cn.branchId,
      entryType: "COD_ASSIGNED",
      amount: toDbMoney(deltaToAdd),
      actorUserId: actor.userId,
      notes: `إلحاق أجور إضافية غير محصلة على الفاتورة ${invoice.invoiceNumber}`,
    });
  }

  await appendDeliveryEvent(tx, {
    eventKey,
    consignmentId: cn.id,
    eventType: "FULFILLMENT_CHARGES_ASSIGNED",
    actorUserId: actor.userId,
    payload: {
      invoiceIds: [invoice.id],
      chargeIds: unattached.map((c) => c.id),
      legacyAttach: true,
    },
  });

  const [updated] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, cn.id))
    .limit(1);
  return updated ?? cn;
}
/** Assignment contains source IDs only; the financial amount remains in CN/ledger columns. */
export async function attachFulfillmentRequestClaimsTx(
  tx: Tx,
  input: {
    requestId: number;
    consignmentId: number;
    partyId: number;
    branchId: number;
    clientRequestId: string;
  },
  actor: Actor,
): Promise<{ chargeCodAmount: string }> {
  const request = await loadFulfillmentRequestTx(tx, input.requestId, actor, {
    lock: true,
  });
  if (request.branchId !== input.branchId)
    throw fulfillmentError("فرع طلب التوصيل لا يطابق إسناد الأجور");
  const eventKey = `FULFILLMENT_CHARGES_ASSIGNED:${request.id}`;
  const [prior] = await tx
    .select()
    .from(deliveryEvents)
    .where(eq(deliveryEvents.eventKey, eventKey))
    .for("update")
    .limit(1);
  if (prior) {
    const [ledger] = await tx
      .select({ amount: deliveryLedgerEntries.amount })
      .from(deliveryLedgerEntries)
      .where(eq(deliveryLedgerEntries.eventKey, eventKey))
      .limit(1);
    return {
      chargeCodAmount:
        prior.consignmentId === input.consignmentId
          ? (ledger?.amount ?? "0.00")
          : "0.00",
    };
  }
  const [cn] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, input.consignmentId))
    .for("update")
    .limit(1);
  if (
    !cn ||
    cn.branchId !== input.branchId ||
    cn.partyId !== input.partyId ||
    !["DISPATCHED", "PARTIAL"].includes(cn.status)
  )
    throw fulfillmentError(
      "إرسالية إسناد الأجور غير صالحة أو تتبع فرعاً أو جهة أخرى",
    );
  const rows = await tx
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.requestId, input.requestId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id))
    .for("update");
  if (
    rows.some(
      (r) =>
        r.branchId !== input.branchId || r.customerId !== request.customerId,
    )
  )
    throw fulfillmentError("مطالبات الأجور لا تطابق عميل وفرع الطلب");
  const open = rows.filter((r) => money(r.amount).gt(money(r.paidAmount))),
    total = open.reduce(
      (s, r) => s.plus(money(r.amount).minus(r.paidAmount)),
      money(0),
    );
  const [party] = await tx
    .select()
    .from(deliveryParties)
    .where(eq(deliveryParties.id, cn.partyId))
    .for("update")
    .limit(1);
  if (!party?.isActive) throw fulfillmentError("جهة التوصيل غير نشطة");
  await assertFloatLimitTx(tx, party, total);
  await tx
    .update(deliveryConsignments)
    .set({
      codAmount: toDbMoney(money(cn.codAmount).plus(total)),
      fulfillmentRequestId: request.id,
      codClaimVersion: cn.codClaimVersion + (total.gt(0) ? 1 : 0),
      ...(total.gt(0)
        ? { moneyStatus: "UNSETTLED" as const, settledAt: null }
        : {}),
    })
    .where(eq(deliveryConsignments.id, cn.id));
  const members = await tx
    .select({ invoiceId: deliveryConsignments.invoiceId })
    .from(deliveryShipmentMembers)
    .innerJoin(
      deliveryConsignments,
      eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId),
    )
    .where(eq(deliveryShipmentMembers.leaderConsignmentId, cn.id))
    .for("share");
  const invoiceIds = Array.from(
    new Set(
      [cn.invoiceId, ...members.map((m) => m.invoiceId)].filter(
        (id): id is number => id != null,
      ),
    ),
  );
  await appendDeliveryEvent(tx, {
    eventKey,
    consignmentId: cn.id,
    eventType: "FULFILLMENT_CHARGES_ASSIGNED",
    actorUserId: actor.userId,
    payload: {
      requestId: request.id,
      customerId: request.customerId,
      invoiceIds,
      chargeIds: open.map((r) => r.id),
    },
  });
  if (total.gt(0))
    await appendDeliveryLedgerEntry(tx, {
      eventKey,
      consignmentId: cn.id,
      partyId: input.partyId,
      branchId: input.branchId,
      entryType: "COD_ASSIGNED",
      amount: toDbMoney(total),
      actorUserId: actor.userId,
    });
  return { chargeCodAmount: toDbMoney(total) };
}

/** Parent owns membership, CN lock and idempotency. One actual collection, allocated to live claims. */
export async function collectAssignedConsignmentClaimsTx(
  tx: Tx,
  input: {
    consignmentId: number;
    actualAmount: string;
    eventKey: string;
    shortfallReason?: string | null;
    leaveRemainderOnCustomer?: boolean;
    supplementary?: boolean;
  },
  actor: Actor,
) {
  const [cn] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, input.consignmentId))
    .for("update")
    .limit(1);
  if (!cn) throw fulfillmentError("إرسالية التحصيل غير موجودة");
  assertFulfillmentBranch(actor, cn.branchId);
  const assigned = await loadAssignedChargeClaimsTx(tx, cn.id);
  if (!cn.fulfillmentRequestId && assigned.rows.length === 0) return null;
  const request =
    cn.fulfillmentRequestId != null
      ? await loadFulfillmentRequestTx(
          tx,
          cn.fulfillmentRequestId,
          actor,
          { lock: true },
        )
      : null;
  if (request) {
    if (
      (assigned.rows.length > 0 &&
        request.customerId == null &&
        cn.invoiceId == null) ||
      request.branchId !== cn.branchId ||
      (cn.endCustomerId != null && cn.endCustomerId !== request.customerId)
    )
      throw fulfillmentError("عميل وفرع الطلب لا يطابقان إرسالية التحصيل");
  }
  if (
    assigned.rows.some(
      (r) =>
        r.branchId !== cn.branchId ||
        (r.requestId != null
          ? r.requestId !== cn.fulfillmentRequestId
          : r.invoiceId !== cn.invoiceId),
    )
  )
    throw fulfillmentError("مصدر مطالبة الأجر لا يطابق إرسالية التحصيل");
  const [invoice] = cn.invoiceId
    ? await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, cn.invoiceId))
        .for("update")
        .limit(1)
    : [];
  if (!request && !invoice)
    throw fulfillmentError("مصدر فاتورة إرسالية التحصيل غير موجود");
  if (
    invoice &&
    (["CANCELLED", "RETURNED", "SUPERSEDED"].includes(invoice.status) ||
      invoice.branchId !== cn.branchId)
  )
    throw fulfillmentError("الفاتورة الأصلية غير قابلة للتحصيل");
  const goods = assignedGoodsCodDue(invoice, await creditCollectionChoiceTx(tx, cn.id));
  const actual = money(input.actualAmount),
    due = goods.plus(assigned.remaining);
  if (!actual.isFinite() || actual.lt(0))
    throw fulfillmentError("المقبوض الفعلي يجب أن يكون مبلغاً غير سالب");
  const shortfall = Decimal.max(0, due.minus(actual));
  if (
    shortfall.gt(0) &&
    !input.leaveRemainderOnCustomer &&
    !input.shortfallReason
  )
    throw fulfillmentError(
      "القبض الفعلي أقل من المطالبات؛ حدد سبب العجز على الجهة أو أثبته بكشف يترك المتبقي على العميل",
    );
  const settled = Decimal.min(
    due,
    actual.plus(input.shortfallReason ? shortfall : 0),
  );
  const goodsPaid = Decimal.min(goods, settled),
    chargePaid = Decimal.max(0, settled.minus(goodsPaid)),
    excess = Decimal.max(0, actual.minus(due));
  const hash = fulfillmentFingerprint({
    eventKey: input.eventKey,
    consignmentId: cn.id,
    actualAmount: input.actualAmount,
  });
  const paymentKey = `cn:${cn.id}:${hash.slice(0, 40)}`;
  const customerId = request
    ? request.customerId
    : (invoice?.customerId ?? cn.endCustomerId ?? null);
  if (
    assigned.rows.some(
      (r) => (r.customerId ?? null) !== (customerId ?? null),
    ) ||
    (invoice && (invoice.customerId ?? null) !== (customerId ?? null))
  )
    throw fulfillmentError("مطالبات الإرسالية لا تخص عميل الطلب الحقيقي");
  const [undoCycleAgg] = await tx
    .select({ cnt: sql<number>`COUNT(*)` })
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, cn.id),
        eq(deliveryEvents.eventType, "DELIVERY_CONFIRMATION_UNDONE"),
      ),
    );
  const prevUndoCount = Number(undoCycleAgg?.cnt ?? 0);
  const activeCycleSuffix = prevUndoCount > 0 ? `:R${prevUndoCount}` : "";
  if (goodsPaid.gt(0) && invoice) {
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: cn.branchId,
      invoiceId: invoice.id,
      customerId: invoice.customerId,
      deliveryPartyId: cn.partyId,
      amount: goodsPaid,
      createdBy: actor.userId,
      dedupeKey: input.supplementary
        ? `PAYMENT_IN:COURIER_DELIVERY_SUPP:${cn.id}:${hash.slice(0, 32)}`
        : `PAYMENT_IN:COURIER_DELIVERY:${cn.id}${activeCycleSuffix}`,
      postingIntent: deliveryCustomerCollectionIntent(goodsPaid),
      postingSourceComponents: {
        roleDebits: { DELIVERY_FLOAT: toDbMoney(goodsPaid) },
        roleCredits: { AR: toDbMoney(goodsPaid) },
      },
      notes: `تحصيل بضاعة ضمن ${cn.consignmentNumber}`,
    });
    const paid = money(invoice.paidAmount).plus(goodsPaid);
    await tx
      .update(invoices)
      .set({
        paidAmount: toDbMoney(paid),
        status: computeInvoiceStatus(
          invoice.total,
          toDbMoney(paid),
          invoice.returnedTotal,
        ),
        paymentDate: new Date(),
      })
      .where(eq(invoices.id, invoice.id));
    if (invoice.customerId)
      await adjustCustomerBalance(tx, invoice.customerId, goodsPaid.negated());
  }
  let remainingChargePaid = chargePaid;
  let actualChargePaid = Decimal.max(0, actual.minus(goodsPaid).minus(excess));
  for (const charge of assigned.rows) {
    const amount = Decimal.min(
      remainingChargePaid,
      Decimal.max(0, money(charge.amount).minus(charge.paidAmount)),
    );
    if (amount.lte(0)) continue;
    remainingChargePaid = remainingChargePaid.minus(amount);
    const actualAllocation = Decimal.min(actualChargePaid, amount);
    actualChargePaid = actualChargePaid.minus(actualAllocation);
    if (actualAllocation.gt(0))
      await tx.insert(fulfillmentChargePayments).values({
        chargeId: charge.id,
        branchId: charge.branchId,
        kind: "COURIER_COLLECTION",
        consignmentId: cn.id,
        partyId: cn.partyId,
        amount: toDbMoney(actualAllocation),
        createdBy: actor.userId,
        clientRequestId: paymentKey,
        sourceHash: hash,
      });
    await tx
      .update(fulfillmentCharges)
      .set({
        paidAmount: toDbMoney(money(charge.paidAmount).plus(amount)),
        version: charge.version + 1,
      })
      .where(eq(fulfillmentCharges.id, charge.id));
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: cn.branchId,
      customerId: charge.customerId,
      deliveryPartyId: cn.partyId,
      amount,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_CHARGE_CUSTODY:${cn.id}:${charge.id}:${hash.slice(0, 32)}`,
      postingIntent: chargeCustodyIntent(amount),
      postingSourceComponents: {
        roleDebits: { DELIVERY_FLOAT: toDbMoney(amount) },
        roleCredits: { AR: toDbMoney(amount) },
      },
      notes: `تحصيل أجر ${charge.id} ضمن ${cn.consignmentNumber}`,
    });
    if (charge.customerId != null) {
      await adjustCustomerBalance(tx, charge.customerId, amount.negated());
    }
  }
  if (excess.gt(0)) {
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: cn.branchId,
      customerId,
      deliveryPartyId: cn.partyId,
      amount: excess,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_COURIER_EXCESS:${cn.id}:${hash.slice(0, 32)}`,
      notes: `أمانة قبض زائد ضمن ${cn.consignmentNumber}`,
      postingIntent: createPostingIntent(
        "FULFILLMENT_COURIER_EXCESS",
        "PAYMENT_IN",
        [
          debitLine("DELIVERY_FLOAT", excess),
          creditLine("OTHER_LIABILITY", excess),
        ],
        {
          roleDebits: { DELIVERY_FLOAT: excess },
          roleCredits: { OTHER_LIABILITY: excess },
        },
      ),
      postingSourceComponents: {
        roleDebits: { DELIVERY_FLOAT: toDbMoney(excess) },
        roleCredits: { OTHER_LIABILITY: toDbMoney(excess) },
      },
    });
    // Keep the original claim snapshot; the extra real cash has its own remit-able exposure.
    await tx
      .update(deliveryConsignments)
      .set({
        codAmount: toDbMoney(money(cn.codAmount).plus(excess)),
        codClaimVersion: cn.codClaimVersion + 1,
      })
      .where(eq(deliveryConsignments.id, cn.id));
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${cn.id}:EXCESS_ASSIGNED:${hash.slice(0, 24)}`,
      partyId: cn.partyId,
      consignmentId: cn.id,
      branchId: cn.branchId,
      entryType: "COD_ASSIGNED",
      amount: toDbMoney(excess),
      actorUserId: actor.userId,
    });
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:EXCESS:${hash.slice(0, 24)}`,
      consignmentId: cn.id,
      eventType: "CUSTOMER_EXCESS_HELD",
      actorUserId: actor.userId,
      payload: {
        requestId: cn.fulfillmentRequestId,
        chargeIds: assigned.rows.map((r) => r.id),
      },
    });
  }
  const partyRise = actual.plus(input.shortfallReason ? shortfall : 0);
  if (partyRise.gt(0)) {
    await adjustDeliveryBalance(tx, cn.partyId, partyRise);
    if (actual.gt(0))
      await appendDeliveryLedgerEntry(tx, {
        eventKey: input.supplementary
          ? `CN:${cn.id}:COD_COLLECTED_SUPP:${hash.slice(0, 32)}`
          : `CN:${cn.id}:COD_COLLECTED${activeCycleSuffix}`,
        partyId: cn.partyId,
        consignmentId: cn.id,
        branchId: cn.branchId,
        entryType: "COD_COLLECTED",
        amount: toDbMoney(actual),
        actorUserId: actor.userId,
      });
    if (input.shortfallReason && shortfall.gt(0))
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:SHORTFALL_ASSIGNED${activeCycleSuffix}`,
        partyId: cn.partyId,
        consignmentId: cn.id,
        branchId: cn.branchId,
        entryType: "SHORTFALL_ASSIGNED",
        amount: toDbMoney(shortfall),
        shortfallReason: input.shortfallReason,
        actorUserId: actor.userId,
      });
    await postEntry(tx, {
      entryType: "DELIVERY_DISPATCH",
      branchId: cn.branchId,
      invoiceId: cn.invoiceId,
      deliveryPartyId: cn.partyId,
      amount: partyRise,
      createdBy: actor.userId,
      dedupeKey: input.supplementary
        ? `DELIVERY_CUSTODY_SUPP:${cn.id}:${hash.slice(0, 32)}`
        : `DELIVERY_CUSTODY:${cn.id}${activeCycleSuffix}`,
      postingIntent: deliveryDispatchMemoIntent(),
      notes: `عهدة مطالبات مصنفة ${cn.consignmentNumber}`,
    });
  }
  return {
    chargeAmount: toDbMoney(chargePaid),
    invoiceAmount: toDbMoney(goodsPaid),
    excessAmount: toDbMoney(excess),
    shortfallAmount: input.shortfallReason ? toDbMoney(shortfall) : "0.00",
  };
}

/** Reassignment restores only the original, still-open charge claims, never a new sale. */
export async function restoreFulfillmentRequestClaimsTx(
  tx: Tx,
  input: {
    requestId: number;
    consignmentId: number;
    partyId: number;
    branchId: number;
    clientRequestId: string;
  },
  actor: Actor,
): Promise<{ chargeCodAmount: string }> {
  const request = await loadFulfillmentRequestTx(tx, input.requestId, actor, {
    lock: true,
  });
  const assigned = await loadAssignedChargeClaimsTx(tx, input.consignmentId);
  if (!assigned.event)
    return attachFulfillmentRequestClaimsTx(tx, input, actor);
  const eventKey = `FULFILLMENT_CHARGES_RESTORED:${request.id}:${fulfillmentFingerprint(input.clientRequestId).slice(0, 40)}`;
  const [prior] = await tx
    .select({ amount: deliveryLedgerEntries.amount })
    .from(deliveryLedgerEntries)
    .where(eq(deliveryLedgerEntries.eventKey, eventKey))
    .limit(1);
  if (prior) return { chargeCodAmount: prior.amount };
  const [cn] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, input.consignmentId))
    .for("update")
    .limit(1);
  if (
    !cn ||
    cn.partyId !== input.partyId ||
    cn.branchId !== input.branchId ||
    request.branchId !== cn.branchId ||
    assigned.rows.some((r) => r.requestId !== request.id)
  )
    throw fulfillmentError("إعادة إسناد مطالبات الأجر لا تطابق مصدرها الأصلي");
  if (assigned.remaining.lte(0)) return { chargeCodAmount: "0.00" };
  const [party] = await tx
    .select()
    .from(deliveryParties)
    .where(eq(deliveryParties.id, cn.partyId))
    .for("update")
    .limit(1);
  if (!party?.isActive) throw fulfillmentError("جهة التوصيل غير نشطة");
  await assertFloatLimitTx(tx, party, assigned.remaining);
  await tx
    .update(deliveryConsignments)
    .set({
      codAmount: toDbMoney(money(cn.codAmount).plus(assigned.remaining)),
      codClaimVersion: cn.codClaimVersion + 1,
      moneyStatus: "UNSETTLED",
      settledAt: null,
    })
    .where(eq(deliveryConsignments.id, cn.id));
  await appendDeliveryLedgerEntry(tx, {
    eventKey,
    consignmentId: cn.id,
    partyId: cn.partyId,
    branchId: cn.branchId,
    entryType: "COD_ASSIGNED",
    amount: toDbMoney(assigned.remaining),
    actorUserId: actor.userId,
  });
  await appendDeliveryEvent(tx, {
    eventKey,
    consignmentId: cn.id,
    eventType: "COD_CLAIM_CHANGED",
    actorUserId: actor.userId,
    payload: {
      requestId: request.id,
      chargeIds: assigned.rows.map((r) => r.id),
      claimVersion: cn.codClaimVersion + 1,
      ackRequired: true,
    },
  });
  return { chargeCodAmount: toDbMoney(assigned.remaining) };
}

/** Allocate actual remitted cash to its original custody rows. No AR or party mutation here. */
export async function recordAssignedChargeRemittanceTx(
  tx: Tx,
  input: {
    consignmentId: number;
    receiptId: number;
    amount: string;
    eventKey: string;
  },
  actor: Actor,
) {
  const collections = await tx
    .select()
    .from(fulfillmentChargePayments)
    .where(
      and(
        eq(fulfillmentChargePayments.consignmentId, input.consignmentId),
        eq(fulfillmentChargePayments.kind, "COURIER_COLLECTION"),
      ),
    )
    .orderBy(asc(fulfillmentChargePayments.id))
    .for("update");
  if (!collections.length) return { allocatedAmount: "0.00" };
  const sourceHash = fulfillmentFingerprint(input),
    key = `rm:${sourceHash.slice(0, 48)}`;
  const previous = await tx
    .select()
    .from(fulfillmentChargePayments)
    .where(
      and(
        eq(fulfillmentChargePayments.consignmentId, input.consignmentId),
        eq(fulfillmentChargePayments.kind, "COURIER_REMITTANCE"),
      ),
    );
  let left = money(input.amount),
    allocated = money(0);
  for (const chargeId of Array.from(
    new Set(collections.map((p) => p.chargeId)),
  )) {
    const originals = collections.filter((p) => p.chargeId === chargeId),
      original = originals[0];
    const used = previous
      .filter((p) => p.chargeId === chargeId)
      .reduce((s, p) => s.plus(money(p.amount)), money(0));
    const amount = Decimal.min(
      left,
      Decimal.max(
        0,
        originals
          .reduce((s, p) => s.plus(money(p.amount)), money(0))
          .minus(used),
      ),
    );
    if (amount.lte(0)) continue;
    left = left.minus(amount);
    allocated = allocated.plus(amount);
    await tx.insert(fulfillmentChargePayments).values({
      chargeId: original.chargeId,
      branchId: original.branchId,
      kind: "COURIER_REMITTANCE",
      originalPaymentId: originals.length === 1 ? original.id : null,
      partyId: original.partyId,
      consignmentId: original.consignmentId,
      receiptId: input.receiptId,
      amount: toDbMoney(amount),
      createdBy: actor.userId,
      clientRequestId: key,
      sourceHash,
    });
  }
  return { allocatedAmount: toDbMoney(allocated) };
}

/**
 * Fallback for legacy open/delivered consignments that never went through
 * collectAssignedConsignmentClaimsTx (no COURIER_COLLECTION rows) and are
 * settled directly at courier remittance.
 */
export async function settleLegacyRemittedChargesTx(
  tx: Tx,
  input: {
    consignmentId: number;
    partyId: number;
    branchId: number;
    receiptId: number | null;
    amount: string;
    remittanceId: number;
  },
  actor: Actor,
): Promise<{ allocatedAmount: string }> {
  const assigned = await loadAssignedChargeClaimsTx(tx, input.consignmentId);
  if (!assigned.rows.length) return { allocatedAmount: "0.00" };
  let left = round2(money(input.amount));
  if (left.lte(0)) return { allocatedAmount: "0.00" };
  const sourceHash = fulfillmentFingerprint(input);
  const key = `lrm:${input.remittanceId}:${input.consignmentId}:${sourceHash.slice(0, 24)}`;
  const paymentKind = input.receiptId != null ? "COURIER_REMITTANCE" : "COURIER_COLLECTION";
  let allocated = money(0);
  for (const charge of assigned.rows) {
    if (!["APPROVED", "COMPLETED"].includes(charge.status)) continue;
    const unpaid = Decimal.max(0, money(charge.amount).minus(charge.paidAmount));
    const amount = Decimal.min(left, unpaid);
    if (amount.lte(0)) continue;
    left = round2(left.minus(amount));
    allocated = round2(allocated.plus(amount));
    await tx.insert(fulfillmentChargePayments).values({
      chargeId: charge.id,
      branchId: charge.branchId,
      kind: paymentKind,
      partyId: input.partyId,
      consignmentId: input.consignmentId,
      receiptId: input.receiptId,
      amount: toDbMoney(amount),
      createdBy: actor.userId,
      clientRequestId: key,
      sourceHash,
    });
    await tx
      .update(fulfillmentCharges)
      .set({
        paidAmount: toDbMoney(money(charge.paidAmount).plus(amount)),
        version: charge.version + 1,
      })
      .where(eq(fulfillmentCharges.id, charge.id));
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: input.branchId,
      customerId: charge.customerId,
      deliveryPartyId: input.partyId,
      amount,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_CHARGE_CUSTODY:REMIT:${input.remittanceId}:${input.consignmentId}:${charge.id}`,
      postingIntent: chargeCustodyIntent(amount),
      postingSourceComponents: {
        roleDebits: { DELIVERY_FLOAT: toDbMoney(amount) },
        roleCredits: { AR: toDbMoney(amount) },
      },
      notes: `تحصيل أجر ${charge.id} عند التوريد`,
    });
    if (charge.customerId != null) {
      await adjustCustomerBalance(tx, charge.customerId, amount.negated());
    }
  }
  return { allocatedAmount: toDbMoney(allocated) };
}

/** Called after the real counter receipt and allocation. Update the original live claim, request an ACK. */
export async function settleAssignedChargeAtCounterTx(
  tx: Tx,
  input: { chargeId: number; amount: string; receiptId: number },
  actor: Actor,
) {
  const [charge] = await tx
    .select({
      requestId: fulfillmentCharges.requestId,
      invoiceId: fulfillmentCharges.invoiceId,
    })
    .from(fulfillmentCharges)
    .where(eq(fulfillmentCharges.id, input.chargeId))
    .limit(1);
  if (!charge?.requestId && !charge?.invoiceId) return;
  let assignment: typeof deliveryEvents.$inferSelect | undefined;
  if (charge.requestId != null) {
    assignment = (
      await tx
        .select()
        .from(deliveryEvents)
        .where(
          eq(
            deliveryEvents.eventKey,
            `FULFILLMENT_CHARGES_ASSIGNED:${charge.requestId}`,
          ),
        )
        .for("share")
        .limit(1)
    )[0];
  } else if (charge.invoiceId != null) {
    const [activeCn] = await tx
      .select({ id: deliveryConsignments.id })
      .from(deliveryConsignments)
      .where(
        and(
          eq(deliveryConsignments.invoiceId, charge.invoiceId),
          inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
        ),
      )
      .limit(1);
    if (activeCn) {
      const events = await tx
        .select()
        .from(deliveryEvents)
        .where(
          and(
            eq(deliveryEvents.consignmentId, activeCn.id),
            eq(deliveryEvents.eventType, "FULFILLMENT_CHARGES_ASSIGNED"),
          ),
        )
        .for("share");
      assignment = events.find((ev) =>
        chargeIds(ev.payload).includes(input.chargeId),
      );
    }
  }
  if (!assignment || !chargeIds(assignment.payload).includes(input.chargeId))
    return;
  const [cn] = await tx
    .select()
    .from(deliveryConsignments)
    .where(eq(deliveryConsignments.id, assignment.consignmentId))
    .for("update")
    .limit(1);
  if (!cn || !["DISPATCHED", "PARTIAL"].includes(cn.status)) return;
  assertFulfillmentBranch(actor, cn.branchId);
  const newCounterSettled = money(cn.counterSettledAmount).plus(input.amount);
  const liveRemaining = money(cn.codAmount)
    .minus(cn.collectedAmount)
    .minus(newCounterSettled)
    .minus(await shortfallAssignedForConsignmentTx(tx, cn.id));
  const [custody] = await tx
    .select({
      pending: sql<string>`COALESCE(SUM(CASE
    WHEN ${deliveryLedgerEntries.entryType}='COD_COLLECTED' THEN ${deliveryLedgerEntries.amount}
    WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -${deliveryLedgerEntries.amount}
    ELSE 0 END),0)`,
    })
    .from(deliveryLedgerEntries)
    .where(
      and(
        eq(deliveryLedgerEntries.consignmentId, cn.id),
        effectiveDeliveryLedgerEntrySql(),
      ),
    );
  const close =
    cn.parcelStatus === "DELIVERED" &&
    liveRemaining.lte(0) &&
    money(custody?.pending ?? "0").lte(0);
  if (close) assertConsignmentStatusTransition(cn.status, "DELIVERED");
  await tx
    .update(deliveryConsignments)
    .set({
      counterSettledAmount: toDbMoney(newCounterSettled),
      codClaimVersion: cn.codClaimVersion + 1,
      ...(close
        ? {
            status: "DELIVERED" as const,
            moneyStatus: "SETTLED" as const,
            settledAt: new Date(),
          }
        : {}),
    })
    .where(eq(deliveryConsignments.id, cn.id));
  await appendDeliveryLedgerEntry(tx, {
    eventKey: `CN:${cn.id}:CHARGE_COUNTER:${input.receiptId}:${input.chargeId}`,
    partyId: cn.partyId,
    consignmentId: cn.id,
    branchId: cn.branchId,
    entryType: "COD_RELEASED",
    amount: input.amount,
    actorUserId: actor.userId,
  });
  let acknowledgementCnId = cn.id;
  let acknowledgementVersion = cn.codClaimVersion + 1;
  const [membership] = await tx
    .select({ leaderId: deliveryShipmentMembers.leaderConsignmentId })
    .from(deliveryShipmentMembers)
    .where(eq(deliveryShipmentMembers.consignmentId, cn.id))
    .limit(1);
  if (membership && membership.leaderId !== cn.id) {
    const [leader] = await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, membership.leaderId))
      .for("update")
      .limit(1);
    if (
      !leader ||
      leader.partyId !== cn.partyId ||
      leader.branchId !== cn.branchId ||
      (cn.fulfillmentRequestId != null &&
        leader.fulfillmentRequestId != null &&
        leader.fulfillmentRequestId !== cn.fulfillmentRequestId)
    ) {
      throw fulfillmentError(
        "قائد الشحنة المجمّعة لا يطابق الجهة أو الفرع عند تحديث مطالبة الأجر",
        "CONFLICT",
      );
    }
    acknowledgementCnId = leader.id;
    acknowledgementVersion = leader.codClaimVersion + 1;
    await tx
      .update(deliveryConsignments)
      .set({ codClaimVersion: acknowledgementVersion })
      .where(eq(deliveryConsignments.id, leader.id));
  }
  await appendDeliveryEvent(tx, {
    eventKey: `CN:${cn.id}:CHARGE_COUNTER:${input.receiptId}:${input.chargeId}`,
    consignmentId: acknowledgementCnId,
    eventType: "COD_CLAIM_CHANGED",
    fromParcelStatus: cn.parcelStatus,
    toParcelStatus: cn.parcelStatus,
    fromMoneyStatus: cn.moneyStatus,
    toMoneyStatus: close ? "SETTLED" : cn.moneyStatus,
    actorUserId: actor.userId,
    payload: {
      chargeId: input.chargeId,
      receiptId: input.receiptId,
      memberConsignmentId: acknowledgementCnId !== cn.id ? cn.id : undefined,
      claimVersion: acknowledgementVersion,
      ackRequired: true,
    },
  });
}
