import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
  type FulfillmentCharge,
  type FulfillmentChargePayment,
} from "../../../drizzle/fulfillmentSchema";
import { receipts, shifts, users } from "../../../drizzle/schema";
import type { getDb, Tx } from "../../db";
import {
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
} from "../cash/cashAvailability";
import { adjustCustomerBalance, postEntry } from "../ledgerService";
import { chargeCreditIntent } from "../fulfillment/chargePosting";
import {
  cancelUnpaidInvoiceChargeInTx,
  refundFulfillmentChargeInTx,
  releaseCourierShortfallOnChargeTx,
  releaseUnremittedCourierCollectionOnCancelTx,
  retireChargePaymentToStoreCreditInTx,
} from "../fulfillment/charges";
import { money, round2, toDbMoney } from "../money";
import type { Actor } from "../tx";

type DbOrTx = NonNullable<ReturnType<typeof getDb>> | Tx;

export interface ReturnableExtraChargeLine {
  chargeId: number;
  description: string;
  category: string;
  status: string;
  isUnbound: boolean;
  amount: string;
  paidAmount: string;
  refundedAmount: string;
  storePaidRemaining: string;
  unremittedCourierRemaining: string;
  netPaidRemaining: string;
  unpaidRemaining: string;
  remainingAmount: string;
}

export interface InvoiceReturnableExtraChargesSummary {
  total: string;
  paidAmount: string;
  refundedTotal: string;
  storePaidRemaining: string;
  unremittedCourierRemaining: string;
  netPaidRemaining: string;
  unpaidRemaining: string;
  remainingTotal: string;
  hasRemaining: boolean;
  lines: ReturnableExtraChargeLine[];
}

export interface ExtraChargeReturnSelection {
  chargeId: number;
  amount?: string;
}

export interface ExtraChargePayoutLeg {
  method: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  amount: Decimal;
  reference?: string | null;
}

export function allocateSplitRefundLegsAcrossGoodsAndExtra<
  TLeg extends {
    method: string;
    amount: string;
    reference?: string | null;
  },
>(
  legs: readonly TLeg[],
  goodsPayout: Decimal,
  extraPayout: Decimal,
): {
  goodsLegs: TLeg[];
  extraLegs: ExtraChargePayoutLeg[];
} {
  let goodsLeft = round2(Decimal.max(0, goodsPayout));
  let extraLeft = round2(Decimal.max(0, extraPayout));
  const goodsLegs: TLeg[] = [];
  const extraLegs: ExtraChargePayoutLeg[] = [];
  for (const leg of legs) {
    const legAmt = round2(money(leg.amount));
    if (!legAmt.gt(0)) continue;
    const forGoods = round2(Decimal.min(legAmt, goodsLeft));
    if (forGoods.gt(0)) {
      goodsLegs.push({ ...leg, amount: forGoods.toFixed(2) });
      goodsLeft = round2(Decimal.max(0, goodsLeft.minus(forGoods)));
    }
    const rem = round2(Decimal.max(0, legAmt.minus(forGoods)));
    const forExtra = round2(Decimal.min(rem, extraLeft));
    if (
      forExtra.gt(0) &&
      (leg.method === "CASH" ||
        leg.method === "CARD" ||
        leg.method === "TRANSFER" ||
        leg.method === "WALLET")
    ) {
      extraLegs.push({
        method: leg.method,
        amount: forExtra,
        reference: leg.reference ?? null,
      });
      extraLeft = round2(Decimal.max(0, extraLeft.minus(forExtra)));
    }
  }
  return { goodsLegs, extraLegs };
}

export interface LockedInvoiceExtraChargesState {
  boundCharges: FulfillmentCharge[];
  unboundCharges: FulfillmentCharge[];
  allCharges: FulfillmentCharge[];
  unboundPaymentIdSet: Set<number>;
  chargePayments: FulfillmentChargePayment[];
  receiptMethodById: Map<number, string>;
  receiptRefById: Map<number, string | null>;
  summary: InvoiceReturnableExtraChargesSummary;
}

function summarizeExtraCharges(
  boundCharges: FulfillmentCharge[],
  unboundCharges: FulfillmentCharge[],
  unboundPaymentIdSet: ReadonlySet<number>,
  chargePayments: FulfillmentChargePayment[],
): InvoiceReturnableExtraChargesSummary {
  const paymentsByCharge = new Map<number, FulfillmentChargePayment[]>();
  const refundedByOrigPaymentId = new Map<number, Decimal>();
  for (const p of chargePayments) {
    const list = paymentsByCharge.get(Number(p.chargeId)) ?? [];
    list.push(p);
    paymentsByCharge.set(Number(p.chargeId), list);
    if (p.kind === "REFUND" && p.originalPaymentId != null) {
      const origId = Number(p.originalPaymentId);
      refundedByOrigPaymentId.set(
        origId,
        (refundedByOrigPaymentId.get(origId) ?? money(0)).plus(money(p.amount)),
      );
    }
  }

  let totalD = money(0);
  let paidD = money(0);
  let refundedD = money(0);
  let storePaidRemD = money(0);
  let courierRemD = money(0);
  let unpaidRemD = money(0);
  const lines: ReturnableExtraChargeLine[] = [];

  for (const charge of boundCharges) {
    const cPayments = paymentsByCharge.get(Number(charge.id)) ?? [];
    const gross = round2(money(charge.amount));
    const paid = round2(money(charge.paidAmount));
    const refunded = round2(money(charge.refundedAmount));
    const netPaid = round2(Decimal.max(0, paid.minus(refunded)));
    const unpaid = round2(Decimal.max(0, gross.minus(paid)));

    let storeNet = money(0);
    for (const p of cPayments) {
      if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") continue;
      const pRef = refundedByOrigPaymentId.get(Number(p.id)) ?? money(0);
      storeNet = storeNet.plus(Decimal.max(0, money(p.amount).minus(pRef)));
    }
    storeNet = round2(Decimal.min(netPaid, storeNet));

    // Include courier-assigned shortfalls (which increment charge.paidAmount without creating a COURIER_COLLECTION row)
    const courierNet = round2(Decimal.max(0, netPaid.minus(storeNet)));
    const remaining = round2(netPaid.plus(unpaid));

    totalD = totalD.plus(gross);
    paidD = paidD.plus(paid);
    refundedD = refundedD.plus(refunded);
    storePaidRemD = storePaidRemD.plus(storeNet);
    courierRemD = courierRemD.plus(courierNet);
    unpaidRemD = unpaidRemD.plus(unpaid);

    lines.push({
      chargeId: Number(charge.id),
      description: charge.description,
      category: charge.category,
      status: charge.status,
      isUnbound: false,
      amount: toDbMoney(gross),
      paidAmount: toDbMoney(paid),
      refundedAmount: toDbMoney(refunded),
      storePaidRemaining: toDbMoney(storeNet),
      unremittedCourierRemaining: toDbMoney(courierNet),
      netPaidRemaining: toDbMoney(netPaid),
      unpaidRemaining: toDbMoney(unpaid),
      remainingAmount: toDbMoney(remaining),
    });
  }

  for (const charge of unboundCharges) {
    const cPayments = (paymentsByCharge.get(Number(charge.id)) ?? []).filter((p) =>
      unboundPaymentIdSet.has(Number(p.id)),
    );
    let attributedPaid = money(0);
    let attributedRefunded = money(0);
    for (const p of cPayments) {
      const amt = money(p.amount);
      const ref = Decimal.min(
        amt,
        refundedByOrigPaymentId.get(Number(p.id)) ?? money(0),
      );
      attributedPaid = attributedPaid.plus(amt);
      attributedRefunded = attributedRefunded.plus(ref);
    }
    attributedPaid = round2(attributedPaid);
    attributedRefunded = round2(attributedRefunded);
    const netPaid = round2(Decimal.max(0, attributedPaid.minus(attributedRefunded)));
    if (!attributedPaid.gt(0)) continue;

    totalD = totalD.plus(attributedPaid);
    paidD = paidD.plus(attributedPaid);
    refundedD = refundedD.plus(attributedRefunded);
    storePaidRemD = storePaidRemD.plus(netPaid);

    lines.push({
      chargeId: Number(charge.id),
      description: charge.description,
      category: charge.category,
      status: charge.status,
      isUnbound: true,
      amount: toDbMoney(attributedPaid),
      paidAmount: toDbMoney(attributedPaid),
      refundedAmount: toDbMoney(attributedRefunded),
      storePaidRemaining: toDbMoney(netPaid),
      unremittedCourierRemaining: "0.00",
      netPaidRemaining: toDbMoney(netPaid),
      unpaidRemaining: "0.00",
      remainingAmount: toDbMoney(netPaid),
    });
  }

  const netPaidRemTotal = round2(storePaidRemD.plus(courierRemD));
  const remainingTotal = round2(netPaidRemTotal.plus(unpaidRemD));

  return {
    total: toDbMoney(round2(totalD)),
    paidAmount: toDbMoney(round2(paidD)),
    refundedTotal: toDbMoney(round2(refundedD)),
    storePaidRemaining: toDbMoney(round2(storePaidRemD)),
    unremittedCourierRemaining: toDbMoney(round2(courierRemD)),
    netPaidRemaining: toDbMoney(netPaidRemTotal),
    unpaidRemaining: toDbMoney(round2(unpaidRemD)),
    remainingTotal: toDbMoney(remainingTotal),
    hasRemaining: remainingTotal.gt(0),
    lines,
  };
}

/** Read-only summary of all active extra charges linked (bound or via checkout receipt) to an invoice. */
export async function loadInvoiceReturnableExtraCharges(
  db: DbOrTx,
  invoiceId: number,
): Promise<InvoiceReturnableExtraChargesSummary> {
  const boundCharges = await db
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id));

  const unboundReceiptCollections = await db
    .select({
      paymentId: fulfillmentChargePayments.id,
      chargeId: fulfillmentChargePayments.chargeId,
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
        eq(receipts.direction, "IN"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        eq(fulfillmentChargePayments.kind, "COLLECTION"),
        isNull(fulfillmentCharges.invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );

  const boundIdSet = new Set(boundCharges.map((c) => Number(c.id)));
  const unboundIds = Array.from(
    new Set(
      unboundReceiptCollections
        .map((r) => Number(r.chargeId))
        .filter((id) => !boundIdSet.has(id)),
    ),
  ).sort((a, b) => a - b);

  const unboundCharges = unboundIds.length
    ? await db
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            inArray(fulfillmentCharges.id, unboundIds),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
          ),
        )
        .orderBy(asc(fulfillmentCharges.id))
    : [];

  const allChargeIds = [
    ...boundCharges.map((c) => Number(c.id)),
    ...unboundCharges.map((c) => Number(c.id)),
  ];
  const chargePayments = allChargeIds.length
    ? await db
        .select()
        .from(fulfillmentChargePayments)
        .where(inArray(fulfillmentChargePayments.chargeId, allChargeIds))
        .orderBy(asc(fulfillmentChargePayments.id))
    : [];

  const unboundPaymentIdSet = new Set(
    unboundReceiptCollections
      .filter((r) => !boundIdSet.has(Number(r.chargeId)))
      .map((r) => Number(r.paymentId)),
  );

  return summarizeExtraCharges(
    boundCharges,
    unboundCharges,
    unboundPaymentIdSet,
    chargePayments,
  );
}

/** Batch check returning invoiceIds that still have active unreturned/uncancelled extra charges (> 0). */
export async function loadInvoiceIdsWithRemainingExtraCharges(
  db: DbOrTx,
  invoiceIds: readonly number[],
): Promise<Set<number>> {
  const cleanIds = Array.from(
    new Set(invoiceIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  const result = new Set<number>();
  if (!cleanIds.length) return result;

  const boundRows = await db
    .select({
      invoiceId: fulfillmentCharges.invoiceId,
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        inArray(fulfillmentCharges.invoiceId, cleanIds),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );
  for (const r of boundRows) {
    if (r.invoiceId == null) continue;
    const rem = money(r.amount).minus(money(r.refundedAmount));
    if (rem.gt(0)) result.add(Number(r.invoiceId));
  }

  const unboundRows = await db
    .select({
      invoiceId: receipts.invoiceId,
      paymentId: fulfillmentChargePayments.id,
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
        inArray(receipts.invoiceId, cleanIds),
        eq(receipts.direction, "IN"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        eq(fulfillmentChargePayments.kind, "COLLECTION"),
        isNull(fulfillmentCharges.invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );

  if (unboundRows.length > 0) {
    const paymentIds = unboundRows.map((r) => Number(r.paymentId));
    const refundRows = await db
      .select({
        originalPaymentId: fulfillmentChargePayments.originalPaymentId,
        amount: fulfillmentChargePayments.amount,
      })
      .from(fulfillmentChargePayments)
      .where(
        and(
          inArray(fulfillmentChargePayments.originalPaymentId, paymentIds),
          eq(fulfillmentChargePayments.kind, "REFUND"),
        ),
      );
    const refByOrig = new Map<number, Decimal>();
    for (const rf of refundRows) {
      if (rf.originalPaymentId == null) continue;
      const oid = Number(rf.originalPaymentId);
      refByOrig.set(oid, (refByOrig.get(oid) ?? money(0)).plus(money(rf.amount)));
    }
    for (const r of unboundRows) {
      if (r.invoiceId == null) continue;
      const net = money(r.amount).minus(refByOrig.get(Number(r.paymentId)) ?? money(0));
      if (net.gt(0)) result.add(Number(r.invoiceId));
    }
  }

  return result;
}

/** Locks an invoice's bound & unbound fulfillmentCharges + payments in canonical id ASC order. */
export async function lockInvoiceExtraChargesForReversalTx(
  tx: Tx,
  invoiceId: number,
): Promise<LockedInvoiceExtraChargesState> {
  const boundCharges = await tx
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id))
    .for("update");

  const unboundReceiptCollections = await tx
    .select({
      paymentId: fulfillmentChargePayments.id,
      chargeId: fulfillmentChargePayments.chargeId,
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
        eq(receipts.direction, "IN"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        eq(fulfillmentChargePayments.kind, "COLLECTION"),
        isNull(fulfillmentCharges.invoiceId),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );

  const boundIdSet = new Set(boundCharges.map((c) => Number(c.id)));
  const unboundIds = Array.from(
    new Set(
      unboundReceiptCollections
        .map((r) => Number(r.chargeId))
        .filter((id) => !boundIdSet.has(id)),
    ),
  ).sort((a, b) => a - b);

  const unboundCharges = unboundIds.length
    ? await tx
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            inArray(fulfillmentCharges.id, unboundIds),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
          ),
        )
        .orderBy(asc(fulfillmentCharges.id))
        .for("update")
    : [];

  const allCharges = [...boundCharges, ...unboundCharges];
  const allChargeIds = allCharges.map((c) => Number(c.id));
  const unboundPaymentIdSet = new Set(
    unboundReceiptCollections
      .filter((r) => !boundIdSet.has(Number(r.chargeId)))
      .map((r) => Number(r.paymentId)),
  );

  const chargePayments = allChargeIds.length
    ? await tx
        .select()
        .from(fulfillmentChargePayments)
        .where(inArray(fulfillmentChargePayments.chargeId, allChargeIds))
        .orderBy(asc(fulfillmentChargePayments.id))
        .for("update")
    : [];

  const receiptIds = Array.from(
    new Set(
      chargePayments
        .map((p) => (p.receiptId != null ? Number(p.receiptId) : null))
        .filter((id): id is number => id != null),
    ),
  );
  const receiptRows = receiptIds.length
    ? await tx
        .select({
          id: receipts.id,
          paymentMethod: receipts.paymentMethod,
          referenceNumber: receipts.referenceNumber,
        })
        .from(receipts)
        .where(inArray(receipts.id, receiptIds))
    : [];
  const receiptMethodById = new Map<number, string>(
    receiptRows.map((r) => [Number(r.id), r.paymentMethod]),
  );
  const receiptRefById = new Map<number, string | null>(
    receiptRows.map((r) => [Number(r.id), r.referenceNumber ?? null]),
  );

  return {
    boundCharges,
    unboundCharges,
    allCharges,
    unboundPaymentIdSet,
    chargePayments,
    receiptMethodById,
    receiptRefById,
    summary: summarizeExtraCharges(
      boundCharges,
      unboundCharges,
      unboundPaymentIdSet,
      chargePayments,
    ),
  };
}

/**
 * Smart cash-source selection for authorized Managers/Admins/Owners when no explicit
 * `refundCashBucket` or `refundShiftId` was passed (e.g. 1-click decision approval or legacy call):
 *  1) Actor's own open shift in branch if its cash covers `neededAmount`.
 *  2) Invoice's original cash collection shift(s) if currently OPEN in branch and sufficient.
 *  3) The single open shift in branch if sufficient.
 *  4) Branch Treasury if sufficient.
 *  5) Any open shift in branch that covers `neededAmount` (preferring matching `preferredShiftType`).
 *  6) Fallback to Branch Treasury (so `assertCashOutAvailable` reports a clear actionable shortfall).
 */
export async function resolveSmartManagerCashSourceTx(
  tx: Tx,
  params: {
    branchId: number;
    actorUserId: number;
    neededAmount: Decimal;
    preferredShiftIds?: readonly number[];
    preferredShiftType?: string | null;
  },
): Promise<{ shiftId: number | null; cashBucket: "DRAWER" | "TREASURY"; shiftUserName?: string | null }> {
  const openRows = await tx
    .select({
      id: shifts.id,
      userId: shifts.userId,
      userName: users.name,
      shiftType: shifts.shiftType,
      openingBalance: shifts.openingBalance,
    })
    .from(shifts)
    .leftJoin(users, eq(users.id, shifts.userId))
    .where(
      and(
        eq(shifts.branchId, params.branchId),
        eq(shifts.status, "OPEN"),
      ),
    )
    .orderBy(asc(shifts.id));

  const evaluated: Array<{
    id: number;
    userId: number;
    userName: string | null;
    shiftType: string | null;
    balance: Decimal;
    sufficient: boolean;
  }> = [];

  for (const row of openRows) {
    const bal = await computeDrawerCashBalance(
      tx,
      Number(row.id),
      row.openingBalance ?? "0",
    );
    evaluated.push({
      id: Number(row.id),
      userId: Number(row.userId),
      userName: row.userName ?? null,
      shiftType: row.shiftType ?? null,
      balance: bal,
      sufficient: bal.gte(params.neededAmount),
    });
  }

  const ownSufficient = evaluated.find(
    (s) => s.userId === params.actorUserId && s.sufficient,
  );
  if (ownSufficient) {
    return {
      shiftId: ownSufficient.id,
      cashBucket: "DRAWER",
      shiftUserName: ownSufficient.userName,
    };
  }

  const preferredSet = new Set((params.preferredShiftIds ?? []).map(Number));
  const sourceSufficient = evaluated.find(
    (s) => preferredSet.has(s.id) && s.sufficient,
  );
  if (sourceSufficient) {
    return {
      shiftId: sourceSufficient.id,
      cashBucket: "DRAWER",
      shiftUserName: sourceSufficient.userName,
    };
  }

  if (evaluated.length === 1 && evaluated[0]!.sufficient) {
    return {
      shiftId: evaluated[0]!.id,
      cashBucket: "DRAWER",
      shiftUserName: evaluated[0]!.userName,
    };
  }

  const treasuryBal = await computeTreasuryCashBalance(tx, params.branchId);
  if (treasuryBal.gte(params.neededAmount)) {
    return { shiftId: null, cashBucket: "TREASURY", shiftUserName: null };
  }

  const sufficientShifts = evaluated.filter((s) => s.sufficient);
  if (sufficientShifts.length > 0) {
    const typed = params.preferredShiftType
      ? sufficientShifts.find((s) => s.shiftType === params.preferredShiftType)
      : undefined;
    const chosen = typed ?? sufficientShifts[0]!;
    return {
      shiftId: chosen.id,
      cashBucket: "DRAWER",
      shiftUserName: chosen.userName,
    };
  }

  // If actor personally owns an open shift (even if short), return it so shortfall error names their drawer;
  // otherwise fall back to TREASURY.
  const ownAny = evaluated.find((s) => s.userId === params.actorUserId);
  if (ownAny) {
    return {
      shiftId: ownAny.id,
      cashBucket: "DRAWER",
      shiftUserName: ownAny.userName,
    };
  }

  return { shiftId: null, cashBucket: "TREASURY", shiftUserName: null };
}

/**
 * Atomically reverses/refunds selected (or all remaining) extra charges on an invoice
 * during sales return or parcel return:
 *  - Cancels/reduces unpaid charge accruals (`ADJUST` + `adjustCustomerBalance`)
 *  - Releases unremitted courier collections (`releaseUnremittedCourierCollectionOnCancelTx`)
 *  - Refunds store-collected / remitted charge payments (`refundFulfillmentChargeInTx`) up to `maxCashOrCardPayout`
 */
export async function reverseInvoiceExtraChargesInTx(
  tx: Tx,
  params: {
    invoiceId: number;
    invoiceNumber: string;
    locked: LockedInvoiceExtraChargesState;
    selections?: readonly ExtraChargeReturnSelection[];
    refundMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "STORE_CREDIT" | "NONE";
    cashSource: { shiftId: number | null; cashBucket: "DRAWER" | "TREASURY" } | null;
    storeCreditCustomerId?: number | null;
    creditRemainderToCustomerId?: number | null;
    onlyOriginalMethodsForImmediatePayout?: ReadonlySet<string>;
    deferNonCashRefund?: (leg: {
      method: "CARD" | "TRANSFER" | "WALLET" | "CHECK";
      amount: string;
      sourceReceiptIds: number[];
    }) => Promise<number>;
    deferredCustomerId?: number | null;
    reference?: string | null;
    maxPayout?: Decimal;
    payoutLegs?: readonly ExtraChargePayoutLeg[];
    allowCourierCustodyRelease?: boolean;
    reason: string;
    requestKeyPrefix: string;
    actor: Actor;
  },
): Promise<{
  totalReversedValue: Decimal;
  refundedPayoutAmount: Decimal;
  storeCreditedAmount: Decimal;
  releasedCourierAmount: Decimal;
  cancelledUnpaidAmount: Decimal;
  receiptIds: number[];
  entryIds: number[];
}> {
  const { locked, actor } = params;
  if (!locked.summary.hasRemaining) {
    return {
      totalReversedValue: money(0),
      refundedPayoutAmount: money(0),
      storeCreditedAmount: money(0),
      releasedCourierAmount: money(0),
      cancelledUnpaidAmount: money(0),
      receiptIds: [],
      entryIds: [],
    };
  }

  const lineById = new Map(locked.summary.lines.map((l) => [l.chargeId, l]));
  const chargeById = new Map(locked.allCharges.map((c) => [Number(c.id), c]));

  const targetByChargeId = new Map<number, Decimal>();
  if (params.selections && params.selections.length > 0) {
    for (const sel of params.selections) {
      const line = lineById.get(Number(sel.chargeId));
      if (!line) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بند الأجر الإضافي غير صالح للإرجاع",
            why: `الأجر الإضافي رقم #${sel.chargeId} غير مرتبط بهذه الفاتورة أو سبق إرجاعه بالكامل`,
            doThis: "حدّث بيانات الفاتورة وأعد المحاولة",
          }),
        });
      }
      const maxRem = money(line.remainingAmount);
      const reqAmt = sel.amount != null ? round2(money(sel.amount)) : maxRem;
      if (reqAmt.lte(0) || reqAmt.gt(maxRem)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مبلغ إرجاع الأجر الإضافي غير صالح",
            why: `المبلغ المطلوب إرجاعه (${reqAmt.toFixed(2)} د.ع) للبند «${line.description}» يتجاوز المتبقي القابل للإرجاع (${maxRem.toFixed(2)} د.ع)`,
            doThis: `أدخل مبلغاً لا يتجاوز ${maxRem.toFixed(2)} د.ع`,
          }),
        });
      }
      targetByChargeId.set(
        line.chargeId,
        round2((targetByChargeId.get(line.chargeId) ?? money(0)).plus(reqAmt)),
      );
    }
  } else {
    for (const line of locked.summary.lines) {
      const rem = round2(money(line.remainingAmount));
      if (rem.gt(0)) targetByChargeId.set(line.chargeId, rem);
    }
  }

  const refundedByOrigPaymentId = new Map<number, Decimal>();
  const remittedOnChargeMap = new Map<number, Decimal>();
  for (const p of locked.chargePayments) {
    if (p.kind === "REFUND" && p.originalPaymentId != null) {
      const origId = Number(p.originalPaymentId);
      refundedByOrigPaymentId.set(
        origId,
        (refundedByOrigPaymentId.get(origId) ?? money(0)).plus(money(p.amount)),
      );
    }
    if (p.kind === "COURIER_REMITTANCE") {
      const cid = Number(p.chargeId);
      remittedOnChargeMap.set(
        cid,
        (remittedOnChargeMap.get(cid) ?? money(0)).plus(money(p.amount)),
      );
    }
  }
  const remainingRemitToAllocate = new Map(remittedOnChargeMap);

  const activePayoutLegs =
    params.payoutLegs && params.payoutLegs.length > 0
      ? params.payoutLegs
          .map((leg) => ({
            method: leg.method,
            remaining: round2(Decimal.max(0, leg.amount)),
            reference: leg.reference ?? null,
          }))
          .filter((leg) => leg.remaining.gt(0))
      : null;
  let payoutBudget = activePayoutLegs
    ? round2(
        activePayoutLegs.reduce((sum, leg) => sum.plus(leg.remaining), money(0)),
      )
    : params.maxPayout != null
      ? round2(Decimal.max(0, params.maxPayout))
      : new Decimal("999999999999.99");
  let refundedPayoutAmount = money(0);
  let storeCreditedAmount = money(0);
  let releasedCourierAmount = money(0);
  let cancelledUnpaidAmount = money(0);
  const receiptIds: number[] = [];
  const entryIds: number[] = [];
  const reservedRefsInThisTx = new Set<string>();
  const deferredNonCashByMethod = new Map<
    "CARD" | "TRANSFER" | "WALLET" | "CHECK",
    { amount: Decimal; sourceReceiptIds: Set<number> }
  >();

  for (const [chargeId, requestedTotal] of Array.from(targetByChargeId.entries())) {
    const charge = chargeById.get(chargeId);
    const line = lineById.get(chargeId);
    if (!charge || !line || !requestedTotal.gt(0)) continue;

    let needLeft = requestedTotal;

    // 1) Reduce / cancel unpaid portion first (no cash drawer payout needed)
    if (!line.isUnbound) {
      const unpaidAvail = Decimal.max(
        0,
        money(charge.amount).minus(money(charge.paidAmount)),
      );
      const hasNetPaid = money(charge.paidAmount)
        .minus(money(charge.refundedAmount))
        .gt(0);
      const unpaidTake = round2(Decimal.min(needLeft, unpaidAvail));
      if (unpaidTake.gt(0)) {
        if (unpaidTake.lt(unpaidAvail) || hasNetPaid) {
          // Persist unpaid accrual reduction immediately whenever partial OR when a paid portion exists
          // (so returning only the unpaid portion of a partially-paid charge is never skipped).
          const recognized = charge.status === "COMPLETED" || !!charge.legacyPostedAt;
          const debit =
            charge.category === "PASS_THROUGH"
              ? "OTHER_LIABILITY"
              : !recognized &&
                  (charge.category === "SERVICE" || charge.category === "OUTSOURCED")
                ? "DEFERRED_REVENUE"
                : "OTHER_REVENUE";
          const revenue =
            charge.category === "PASS_THROUGH" || !recognized
              ? money(0)
              : unpaidTake.negated();
          const unpaidEntryId = await postEntry(tx, {
            entryType: "ADJUST",
            branchId: charge.branchId,
            customerId: charge.customerId,
            invoiceId: charge.invoiceId,
            amount: unpaidTake.negated(),
            revenue,
            profit: revenue,
            createdBy: actor.userId,
            dedupeKey: `FULFILLMENT_CHARGE_PARTIAL_RETURN:${charge.id}:${createHash("sha256").update(params.requestKeyPrefix).digest("hex").slice(0, 16)}`,
            notes: params.reason,
            postingIntent: chargeCreditIntent(charge.category, unpaidTake, recognized),
            postingSourceComponents: {
              roleDebits: { [debit]: toDbMoney(unpaidTake) },
              roleCredits: { AR: toDbMoney(unpaidTake) },
            },
          });
          entryIds.push(unpaidEntryId);
          if (charge.customerId != null) {
            await adjustCustomerBalance(tx, Number(charge.customerId), unpaidTake.negated());
          }
          const nextAmount = toDbMoney(money(charge.amount).minus(unpaidTake));
          await tx
            .update(fulfillmentCharges)
            .set({
              amount: nextAmount,
              version: charge.version + 1,
            })
            .where(eq(fulfillmentCharges.id, charge.id));
          charge.amount = nextAmount;
          charge.version += 1;
          cancelledUnpaidAmount = cancelledUnpaidAmount.plus(unpaidTake);
        }
        // Note: when !hasNetPaid && unpaidTake === unpaidAvail, `cancelUnpaidInvoiceChargeInTx` at step 4 below
        // retires the full unpaid balance and transitions status to CANCELLED.
        needLeft = round2(needLeft.minus(unpaidTake));
      }
    }

    // 2) Release unremitted courier collections (when parcel/custody is being reversed)
    if (needLeft.gt(0) && params.allowCourierCustodyRelease && !line.isUnbound) {
      const cPayments = locked.chargePayments.filter(
        (p) => Number(p.chargeId) === chargeId && p.kind === "COURIER_COLLECTION",
      );
      for (const collPay of cPayments) {
        if (!needLeft.gt(0)) break;
        const alreadyRefunded = refundedByOrigPaymentId.get(Number(collPay.id)) ?? money(0);
        let collLeft = Decimal.max(0, money(collPay.amount).minus(alreadyRefunded));
        const remitLeft = remainingRemitToAllocate.get(chargeId) ?? money(0);
        const absorbed = Decimal.min(collLeft, remitLeft);
        collLeft = collLeft.minus(absorbed);
        remainingRemitToAllocate.set(chargeId, remitLeft.minus(absorbed));
        const netChargeRem = Decimal.max(
          0,
          money(charge.paidAmount).minus(money(charge.refundedAmount)),
        );
        const take = round2(Decimal.min(needLeft, Decimal.min(collLeft, netChargeRem)));
        if (!take.gt(0)) continue;
        await releaseUnremittedCourierCollectionOnCancelTx(
          tx,
          {
            id: charge.id,
            originalPaymentId: collPay.id,
            consignmentId: collPay.consignmentId ?? null,
            partyId: collPay.partyId ?? null,
            amount: toDbMoney(take),
            reason: params.reason,
            clientRequestId: `${params.requestKeyPrefix}:COURIER:${collPay.id}`,
            skipBranchCheck: true,
          },
          actor,
        );
        charge.version += 1;
        charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
        refundedByOrigPaymentId.set(
          Number(collPay.id),
          alreadyRefunded.plus(take),
        );
        releasedCourierAmount = releasedCourierAmount.plus(take);
        needLeft = round2(needLeft.minus(take));
      }
      // 2b) Release any remaining courier-assigned shortfall on this charge (settled without a COURIER_COLLECTION row)
      if (needLeft.gt(0)) {
        let storeLeftOnCharge = money(0);
        for (const p of locked.chargePayments) {
          if (Number(p.chargeId) !== chargeId) continue;
          if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") continue;
          const pRef = refundedByOrigPaymentId.get(Number(p.id)) ?? money(0);
          storeLeftOnCharge = storeLeftOnCharge.plus(
            Decimal.max(0, money(p.amount).minus(pRef)),
          );
        }
        const netChargeRemAfterColl = Decimal.max(
          0,
          money(charge.paidAmount).minus(money(charge.refundedAmount)),
        );
        const shortfallCourierLeft = round2(
          Decimal.max(0, netChargeRemAfterColl.minus(storeLeftOnCharge)),
        );
        const shortfallTake = round2(Decimal.min(needLeft, shortfallCourierLeft));
        if (shortfallTake.gt(0)) {
          const sfRes = await releaseCourierShortfallOnChargeTx(
            tx,
            {
              id: charge.id,
              amount: toDbMoney(shortfallTake),
              reason: params.reason,
              clientRequestId: `${params.requestKeyPrefix}:SHORTFALL:${charge.id}`,
              skipBranchCheck: true,
            },
            actor,
          );
          if (sfRes.entryId > 0) entryIds.push(sfRes.entryId);
          charge.version += 1;
          charge.refundedAmount = toDbMoney(
            money(charge.refundedAmount).plus(shortfallTake),
          );
          releasedCourierAmount = releasedCourierAmount.plus(shortfallTake);
          needLeft = round2(needLeft.minus(shortfallTake));
        }
      }
    }

    // 3) Refund store-collected / remitted payments
    if (
      needLeft.gt(0) &&
      (activePayoutLegs
        ? payoutBudget.gt(0)
        : params.refundMethod !== "NONE" && payoutBudget.gt(0))
    ) {
      const storePayments = locked.chargePayments.filter((p) => {
        if (Number(p.chargeId) !== chargeId) return false;
        if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") return false;
        if (p.receiptId == null) return false;
        if (line.isUnbound && !locked.unboundPaymentIdSet.has(Number(p.id))) return false;
        if (params.onlyOriginalMethodsForImmediatePayout) {
          const origMethod = locked.receiptMethodById.get(Number(p.receiptId)) ?? "CASH";
          if (!params.onlyOriginalMethodsForImmediatePayout.has(origMethod)) return false;
        }
        return true;
      });

      for (const origPay of storePayments) {
        if (!needLeft.gt(0) || !payoutBudget.gt(0)) break;
        const candidateSlots: Array<{
          method: "CASH" | "CARD" | "TRANSFER" | "WALLET" | "STORE_CREDIT";
          reference: string | null | undefined;
          maxLegTake: Decimal | null;
          consumeLeg: ((taken: Decimal) => void) | null;
          keySuffix: string;
        }> = activePayoutLegs
          ? activePayoutLegs.map((leg, idx) => ({
              method: leg.method,
              reference: leg.reference,
              maxLegTake: leg.remaining,
              consumeLeg: (taken: Decimal) => {
                leg.remaining = round2(Decimal.max(0, leg.remaining.minus(taken)));
              },
              keySuffix: `:L${idx}`,
            }))
          : [
              {
                method: params.refundMethod as
                  | "CASH"
                  | "CARD"
                  | "TRANSFER"
                  | "WALLET"
                  | "STORE_CREDIT",
                reference: params.reference,
                maxLegTake: null,
                consumeLeg: null,
                keySuffix: "",
              },
            ];

        for (const slot of candidateSlots) {
          if (!needLeft.gt(0) || !payoutBudget.gt(0)) break;
          if (slot.maxLegTake != null && !slot.maxLegTake.gt(0)) continue;
          const alreadyRefunded = refundedByOrigPaymentId.get(Number(origPay.id)) ?? money(0);
          const origNet = round2(Decimal.max(0, money(origPay.amount).minus(alreadyRefunded)));
          const chargeNetLeft = round2(
            Decimal.max(0, money(charge.paidAmount).minus(money(charge.refundedAmount))),
          );
          if (!origNet.gt(0) || !chargeNetLeft.gt(0)) break;
          const baseTake = round2(
            Decimal.min(needLeft, Decimal.min(payoutBudget, Decimal.min(origNet, chargeNetLeft))),
          );
          const take =
            slot.maxLegTake != null
              ? round2(Decimal.min(baseTake, slot.maxLegTake))
              : baseTake;
          if (!take.gt(0)) continue;

          const method = slot.method;
          if (method === "STORE_CREDIT") {
            const targetCustomerId =
              params.storeCreditCustomerId ??
              (charge.customerId != null ? Number(charge.customerId) : null);
            if (!targetCustomerId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذّر إيداع الأجر الإضافي كرصيد متجر",
                  why: "طريقة رصيد المتجر تتطلب تحديد عميل مسجل لإيداع الرصيد في حسابه",
                  doThis: "اختر العميل من CRM أو حدد طريقة استرداد نقدي/بطاقة",
                }),
              });
            }
            const scRes = await retireChargePaymentToStoreCreditInTx(
              tx,
              {
                id: charge.id,
                originalPaymentId: origPay.id,
                customerId: targetCustomerId,
                amount: toDbMoney(take),
                reason: params.reason,
                clientRequestId: `${params.requestKeyPrefix}:SC:${origPay.id}${slot.keySuffix}`,
                skipBranchCheck: true,
              },
              actor,
            );
            if (scRes.entryId > 0) entryIds.push(scRes.entryId);
            charge.version += 1;
            charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
            refundedByOrigPaymentId.set(Number(origPay.id), alreadyRefunded.plus(take));
            storeCreditedAmount = storeCreditedAmount.plus(take);
            slot.consumeLeg?.(take);
            payoutBudget = round2(Decimal.max(0, payoutBudget.minus(take)));
            needLeft = round2(needLeft.minus(take));
            continue;
          }
          if (method === "CASH" && !params.cashSource) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر صرف استرداد الأجور الإضافية نقداً",
                why: "لم يُحدَّد مصدر النقد (درج الوردية أو الخزينة) لصرف الاسترداد",
                doThis: "اختر درج وردية مفتوحة أو خزينة الفرع ثم أعد المحاولة",
              }),
            });
          }
          const explicitRef = slot.reference?.trim() || null;
          const fallbackNonCardRef =
            method === "TRANSFER" || method === "WALLET"
              ? locked.receiptRefById.get(Number(origPay.receiptId)) ||
                `RET-${params.invoiceNumber}-P${origPay.id}`
              : null;
          const effectiveRef =
            method === "CASH" ? null : explicitRef ?? fallbackNonCardRef;
          const refKey =
            method !== "CASH" && effectiveRef
              ? `${method}:${effectiveRef.toUpperCase()}`
              : null;
          const skipExtConfirm =
            (method !== "CARD" && !explicitRef) ||
            (refKey ? reservedRefsInThisTx.has(refKey) : false);

          const refunded = await refundFulfillmentChargeInTx(
            tx,
            {
              id: charge.id,
              expectedVersion: charge.version,
              originalPaymentId: origPay.id,
              amount: toDbMoney(take),
              reason: params.reason,
              reference: effectiveRef,
              tenderOverride: {
                method,
                cashBucket: method === "CASH" ? params.cashSource!.cashBucket : null,
                shiftId: method === "CASH" ? params.cashSource!.shiftId : null,
                reference: effectiveRef,
              },
              skipExternalRefundConfirmation: skipExtConfirm,
              skipBranchCheck: true,
              skipDrawerOwnerCheck: true,
              skipTreasuryAuthorization: true,
              clientRequestId: `${params.requestKeyPrefix}:P:${origPay.id}${slot.keySuffix}`,
            },
            actor,
          );
          if (refKey && explicitRef) reservedRefsInThisTx.add(refKey);
          receiptIds.push(refunded.receiptId);
          charge.version += 1;
          charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
          refundedByOrigPaymentId.set(Number(origPay.id), alreadyRefunded.plus(take));
          refundedPayoutAmount = refundedPayoutAmount.plus(take);
          slot.consumeLeg?.(take);
          payoutBudget = round2(Decimal.max(0, payoutBudget.minus(take)));
          needLeft = round2(needLeft.minus(take));
        }
      }
    }

    // 3b) When a registered customer chooses a partial/zero cash refund on a store-paid extra charge,
    // retire the unrefunded remainder to customer AR credit (matching goods balanceRelief semantics).
    if (needLeft.gt(0) && params.creditRemainderToCustomerId != null) {
      const storePaymentsForCredit = locked.chargePayments.filter((p) => {
        if (Number(p.chargeId) !== chargeId) return false;
        if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") return false;
        if (p.receiptId == null) return false;
        if (line.isUnbound && !locked.unboundPaymentIdSet.has(Number(p.id))) return false;
        return true;
      });
      for (const origPay of storePaymentsForCredit) {
        if (!needLeft.gt(0)) break;
        const alreadyRefunded = refundedByOrigPaymentId.get(Number(origPay.id)) ?? money(0);
        const origNet = round2(Decimal.max(0, money(origPay.amount).minus(alreadyRefunded)));
        const chargeNetLeft = round2(
          Decimal.max(0, money(charge.paidAmount).minus(money(charge.refundedAmount))),
        );
        const take = round2(Decimal.min(needLeft, Decimal.min(origNet, chargeNetLeft)));
        if (!take.gt(0)) continue;
        const scRes = await retireChargePaymentToStoreCreditInTx(
          tx,
          {
            id: charge.id,
            originalPaymentId: origPay.id,
            customerId: Number(params.creditRemainderToCustomerId),
            amount: toDbMoney(take),
            reason: params.reason,
            clientRequestId: `${params.requestKeyPrefix}:CR:${origPay.id}`,
            skipBranchCheck: true,
          },
          actor,
        );
        if (scRes.entryId > 0) entryIds.push(scRes.entryId);
        charge.version += 1;
        charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
        refundedByOrigPaymentId.set(Number(origPay.id), alreadyRefunded.plus(take));
        storeCreditedAmount = storeCreditedAmount.plus(take);
        needLeft = round2(needLeft.minus(take));
      }
    }

    // 3c) When returning a delivery parcel, retire non-cash paid extra charges and queue pending external refunds per rail
    if (needLeft.gt(0) && params.deferNonCashRefund) {
      const nonCashPayments = locked.chargePayments.filter((p) => {
        if (Number(p.chargeId) !== chargeId) return false;
        if (p.kind !== "COLLECTION" && p.kind !== "COURIER_REMITTANCE") return false;
        if (p.receiptId == null) return false;
        if (line.isUnbound && !locked.unboundPaymentIdSet.has(Number(p.id))) return false;
        const origMethod = locked.receiptMethodById.get(Number(p.receiptId)) ?? "";
        return (
          origMethod === "CARD" ||
          origMethod === "TRANSFER" ||
          origMethod === "WALLET" ||
          origMethod === "CHECK"
        );
      });
      for (const origPay of nonCashPayments) {
        if (!needLeft.gt(0)) break;
        const alreadyRefunded = refundedByOrigPaymentId.get(Number(origPay.id)) ?? money(0);
        const origNet = round2(Decimal.max(0, money(origPay.amount).minus(alreadyRefunded)));
        const chargeNetLeft = round2(
          Decimal.max(0, money(charge.paidAmount).minus(money(charge.refundedAmount))),
        );
        const take = round2(Decimal.min(needLeft, Decimal.min(origNet, chargeNetLeft)));
        if (!take.gt(0)) continue;
        const origMethod = locked.receiptMethodById.get(Number(origPay.receiptId)) as
          | "CARD"
          | "TRANSFER"
          | "WALLET"
          | "CHECK";
        const defRes = await retireChargePaymentToStoreCreditInTx(
          tx,
          {
            id: charge.id,
            originalPaymentId: origPay.id,
            customerId:
              params.deferredCustomerId !== undefined
                ? params.deferredCustomerId
                : charge.customerId != null
                  ? Number(charge.customerId)
                  : null,
            amount: toDbMoney(take),
            reason: params.reason,
            clientRequestId: `${params.requestKeyPrefix}:DEF:${origPay.id}`,
            skipBranchCheck: true,
          },
          actor,
        );
        if (defRes.entryId > 0) entryIds.push(defRes.entryId);
        charge.version += 1;
        charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
        refundedByOrigPaymentId.set(Number(origPay.id), alreadyRefunded.plus(take));
        storeCreditedAmount = storeCreditedAmount.plus(take);
        needLeft = round2(needLeft.minus(take));
        const bucket = deferredNonCashByMethod.get(origMethod) ?? {
          amount: money(0),
          sourceReceiptIds: new Set<number>(),
        };
        bucket.amount = round2(bucket.amount.plus(take));
        bucket.sourceReceiptIds.add(Number(origPay.receiptId));
        deferredNonCashByMethod.set(origMethod, bucket);
      }
    }

    // 4) Finalize full unpaid cancellation / status transition to CANCELLED when fully reversed
    if (!line.isUnbound) {
      const stillUnpaid = Decimal.max(
        0,
        money(charge.amount).minus(money(charge.paidAmount)),
      );
      const targetCoveredAllRemaining = requestedTotal.gte(money(line.remainingAmount));
      if (
        (needLeft.isZero() && targetCoveredAllRemaining) ||
        (stillUnpaid.isZero() && money(charge.paidAmount).eq(money(charge.refundedAmount)))
      ) {
        const cancelled = await cancelUnpaidInvoiceChargeInTx(
          tx,
          {
            id: charge.id,
            reason: params.reason,
            skipBranchCheck: true,
          },
          actor,
        );
        cancelledUnpaidAmount = cancelledUnpaidAmount.plus(money(cancelled.reversedUnpaid));
      }
    }
  }

  if (params.deferNonCashRefund && deferredNonCashByMethod.size > 0) {
    for (const [method, bucket] of Array.from(deferredNonCashByMethod.entries())) {
      if (!bucket.amount.gt(0)) continue;
      const pendingId = await params.deferNonCashRefund({
        method,
        amount: toDbMoney(bucket.amount),
        sourceReceiptIds: Array.from(bucket.sourceReceiptIds),
      });
      receiptIds.push(pendingId);
    }
  }

  return {
    totalReversedValue: round2(
      refundedPayoutAmount
        .plus(storeCreditedAmount)
        .plus(releasedCourierAmount)
        .plus(cancelledUnpaidAmount),
    ),
    refundedPayoutAmount: round2(refundedPayoutAmount),
    storeCreditedAmount: round2(storeCreditedAmount),
    releasedCourierAmount: round2(releasedCourierAmount),
    cancelledUnpaidAmount: round2(cancelledUnpaidAmount),
    receiptIds,
    entryIds,
  };
}
