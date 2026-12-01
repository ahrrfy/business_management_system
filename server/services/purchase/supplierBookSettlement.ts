import { assertPurchaseBranch } from "./internal";
import {
  readReversalValuation,
  readValuation,
  validExecutionEvidence,
} from "./returnEvidence";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, exists, inArray, notExists, or, sql } from "drizzle-orm";
import {
  accountingEntries,
  auditLogs,
  exchangeTransactions,
  goodsReceiptItems,
  inventoryMovements,
  journalEntries,
  journalLines,
  legacySupplierInvoiceSettlements,
  purchaseOrderControlRequests,
  purchaseOrderItems,
  purchaseOrderRevisionItems,
  purchaseOrderRevisions,
  purchaseOrders,
  purchaseIntegrityCases,
  purchaseReturnRequests,
  purchaseReturnItems,
  purchaseReturnReversalItems,
  purchaseReturnReversalRequests,
  purchaseReturnReversals,
  purchaseReturns,
  receipts,
  supplierBookSettlementAllocations as allocations,
  supplierBookSettlementSources as sources,
  supplierInvoiceLines,
  supplierInvoiceMatchAllocations,
  supplierInvoiceMatchRuns,
  supplierInvoices,
  supplierPaymentAllocations,
  supplierPaymentRefundRequests,
  supplierPaymentRequests,
  supplierPayments,
  suppliers,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { enqueueFinancialRefresh } from "../../realtime/financialRefresh";
import { appErrorMessage } from "@shared/errors";
import type { SupplierVoucherAllocation } from "@shared/supplierVoucherSettlement";
import { logAuditTx } from "../auditService";
import { baghdadToday } from "../businessDay";
import { supplierApEffectSql } from "../ledger/supplierApEffect";
import { adjustSupplierBalanceUsd } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import {
  assertGovernanceGateHeld,
  withGovernanceTx,
  withTx,
  type Actor,
} from "../tx";
import { ADVANCE_REFUND_ACTION } from "./advanceRefundEvidence";
import {
  assertNativePurchaseSettlementEvidence,
  assertSupplierInvoicePayable,
} from "./supplierPayments";
import {
  boundedSupplierUsdDelta,
  cumulativeCurrencyDelta,
} from "./supplierVoucherCurrency";
import { sha256, stableCanonical } from "./grniAccounting";
import { loadPurchaseSettlements } from "./settlementProjection";
import {
  isPurchaseAdvanceSnapshot,
  isExceptionReturnCreditSnapshot,
  loadSupplierBookInvoiceTotals,
  purchaseAdvanceAvailableAmount,
} from "./supplierBookProjection";
import {
  loadSupplierFormalCreditTotals,
  refreshPoCreditSiblingGates,
} from "./supplierFormalCreditProjection";
import {
  requestPurchaseIntegrityResolutionInTx,
  decidePurchaseIntegrityResolutionInTx,
} from "./integrityCases";

const ACTION = "supplier.bookSettlement.adopt";
const LIMIT = 100_000;
const PREVIEW_SOURCE_ID = Number.MAX_SAFE_INTEGER;
const canonical = (value: unknown) =>
  stableCanonical(JSON.parse(JSON.stringify(value)));
const hash = (value: unknown) => sha256(canonical(value));
const auditEntity = (value: string) =>
  value.length <= 50 ? value : `BSA:${hash(value).slice(0, 40)}`;
const day = (value: Date | string) =>
  (value instanceof Date ? value.toISOString() : value).slice(0, 10);
function fail(why: string): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذرت التسوية الدفترية للمورد",
      why,
      doThis:
        "راجع الفواتير والدفعات في كشف المورد قبل إعادة المحاولة. لم تُسجّل حركة مالية جديدة",
    }),
  });
}
function checkedScope(input: { supplierId: number; branchId: number }) {
  if (
    ![input.supplierId, input.branchId].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    fail("نطاق المورد أو الفرع غير صالح");
}
function bounded<T>(rows: T[]): T[] {
  if (rows.length >= LIMIT) fail("تجاوز نطاق الدليل حد المعالجة الآمنة");
  return rows;
}
type Invoice = typeof supplierInvoices.$inferSelect;
export type BookTarget = {
  supplierInvoiceId: number | null;
  openingEntryId: number | null;
  date: string;
  order: number;
  amount: string;
  currencyTotal: string;
  currencyUsed: string;
  total: string;
  snapshot: unknown;
};
export function isOnAccountRetainedSnapshot(snapshot: string): boolean {
  try {
    const value = JSON.parse(snapshot);
    return value?.onAccountRetained === true;
  } catch {
    return false;
  }
}

export type BookSource = {
  retainedSourceId?: number;
  entryId: number;
  receiptId: number | null;
  exchangeId: number | null;
  kind: "PAYMENT" | "CREDIT";
  date: string;
  /** A verified account credit can be applied now without backdating its allocations. */
  eligibleThrough?: string;
  /** السماح بترك فائض غير مخصص على المصدر عند السداد على الحساب / الدفع الزائد. */
  allowUnallocated?: boolean;
  /** إسقاط قيد target.date <= source.date عند التسوية التلقائية على الحساب. */
  ignoreTargetDate?: boolean;
  amount: string;
  snapshot: unknown;
};
export type BookAllocation = {
  supplierInvoiceId: number | null;
  openingEntryId: number | null;
  amount: string;
  currencyAmount: string;
  targetSnapshot: string;
  targetHash: string;
};
type PlannedSource = BookSource & {
  allocations: BookAllocation[];
  unallocatedAmount: string;
};
type ContextOptions = {
  exchangeAccount?: boolean;
  strictUsdMatch?: boolean;
  onAccountVoucher?: boolean;
  allowSupplierOverpay?: boolean;
  retainedExcessOnly?: boolean;
  verifiedAccountCreditsAt?: string;
  futurePayment?: {
    amount: string;
    date: string;
    allocations?: SupplierVoucherAllocation[];
    allowSupplierOverpay?: boolean;
  };
  manualSource?: { entryId: number; allocations: SupplierVoucherAllocation[] };
};

function parsePurchaseUsdSystemRequest(note: string | null | undefined): {
  purchaseOrderId: number;
  carryingIqd: string;
  settledUsd: string;
  expectedAmount: string;
} | null {
  if (!note?.startsWith("@SYSTEM_PAYMENT_REQUEST:")) return null;
  try {
    const parsed = JSON.parse(note.slice("@SYSTEM_PAYMENT_REQUEST:".length)) as {
      kind?: unknown;
      purchaseOrderId?: unknown;
      carryingIqd?: unknown;
      settledUsd?: unknown;
      expectedAmount?: unknown;
    } | null;
    if (
      parsed?.kind !== "PURCHASE_SUPPLIER_USD" ||
      typeof parsed.purchaseOrderId !== "number" ||
      !Number.isSafeInteger(parsed.purchaseOrderId) ||
      parsed.purchaseOrderId <= 0 ||
      typeof parsed.carryingIqd !== "string" ||
      typeof parsed.settledUsd !== "string" ||
      typeof parsed.expectedAmount !== "string"
    ) {
      return null;
    }
    return {
      purchaseOrderId: parsed.purchaseOrderId,
      carryingIqd: parsed.carryingIqd,
      settledUsd: parsed.settledUsd,
      expectedAmount: parsed.expectedAmount,
    };
  } catch {
    return null;
  }
}

function readSystemRequestKind(note: string | null | undefined): string | null {
  if (!note?.startsWith("@SYSTEM_PAYMENT_REQUEST:")) return null;
  try {
    const parsed = JSON.parse(note.slice("@SYSTEM_PAYMENT_REQUEST:".length)) as {
      kind?: unknown;
    } | null;
    return typeof parsed?.kind === "string" ? parsed.kind : null;
  } catch {
    return null;
  }
}

function isExcludedNonTradeApEntry(
  entry: {
    entryType: string;
    purchaseOrderId: number | null;
    amount: string;
    dedupeKey: string | null;
    postingProfile: string | null;
  },
  receipt?: {
    referenceNumber: string | null;
    internalNote: string | null;
  },
): boolean {
  if (
    entry.entryType === "PURCHASE" &&
    entry.purchaseOrderId == null &&
    money(entry.amount).gt(0) &&
    (entry.dedupeKey?.startsWith("ASSET_ACQ:") ||
      entry.postingProfile === "ASSET_ACQUISITION")
  ) {
    return true;
  }
  if (
    entry.entryType === "ADJUST" &&
    entry.dedupeKey?.startsWith("FULFILLMENT_CHARGE_COST:")
  ) {
    return true;
  }
  if (
    entry.postingProfile === "FULFILLMENT_CHARGE_PAYEE" ||
    entry.dedupeKey?.startsWith("FULFILLMENT_CHARGE_PAYEE:") ||
    entry.postingProfile?.includes("SHIPPING") ||
    entry.dedupeKey?.startsWith("PURCHASE_CHARGE_")
  ) {
    return true;
  }
  if (receipt) {
    const sysKind = readSystemRequestKind(receipt.internalNote);
    if (
      sysKind === "ASSET_SUPPLIER_SETTLEMENT" ||
      sysKind === "FULFILLMENT_CHARGE_PAYEE" ||
      receipt.referenceNumber?.startsWith("ASSET-SUP-SETTLE-")
    ) {
      return true;
    }
  }
  return false;
}

/** Present-day FIFO of carrying value; never a claim about historical tender or returned goods. */
export function buildSupplierBookFifo(
  targets: BookTarget[],
  sourceRows: BookSource[],
  manualSources: ReadonlyMap<
    number,
    readonly SupplierVoucherAllocation[]
  > = new Map(),
) {
  const state = targets
    .map((t) => ({
      ...t,
      remaining: money(t.amount),
      used: money(t.currencyUsed),
    }))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        Number(a.openingEntryId == null) - Number(b.openingEntryId == null) ||
        a.order - b.order,
    );
  const planned: PlannedSource[] = [];
  for (const source of [...sourceRows].sort(
    (a, b) => a.date.localeCompare(b.date) || a.entryId - b.entryId,
  )) {
    let left = money(source.amount);
    const assigned: BookAllocation[] = [];
    if (!left.gt(0)) fail("مبلغ مصدر التسوية غير موجب");
    const assign = (target: (typeof state)[number], amount: Decimal) => {
      // Cumulative original-book proportion assigns the exact final rounded residual.
      const usedBefore = money(target.total).minus(target.remaining);
      const after = usedBefore.plus(amount).eq(target.total)
        ? money(target.currencyTotal)
        : round2(
            money(target.currencyTotal)
              .mul(usedBefore.plus(amount))
              .div(target.total),
          );
      const currencyAmount = after.minus(target.used);
      if (currencyAmount.lt(0))
        fail("تعارض كمية عملة الفاتورة الدفترية مع تخصيص قائم");
      const snapshot = canonical(target.snapshot);
      assigned.push({
        supplierInvoiceId: target.supplierInvoiceId,
        openingEntryId: target.openingEntryId,
        amount: toDbMoney(amount),
        currencyAmount: toDbMoney(currencyAmount),
        targetSnapshot: snapshot,
        targetHash: sha256(snapshot),
      });
      target.remaining = target.remaining.minus(amount);
      target.used = after;
      left = left.minus(amount);
    };
    const manual = manualSources.get(source.entryId);
    if (manual) {
      if (!manual.length || manual.length > 500 || source.kind !== "PAYMENT")
        fail("توزيع سند الصرف اليدوي غير صالح");
      const seen = new Set<number>();
      for (const row of manual) {
        const target = state.find(
          (t) => t.supplierInvoiceId === row.supplierInvoiceId,
        );
        const invoice = (
          target?.snapshot as { invoice?: { version?: number } } | undefined
        )?.invoice;
        if (
          !target ||
          seen.has(row.supplierInvoiceId) ||
          invoice?.version !== row.invoiceVersion ||
          target.date > source.date ||
          !/^\d+(?:\.\d{1,2})?$/.test(row.amount)
        )
          fail("تغيرت الفاتورة أو تكرر تخصيصها؛ حدّث التوزيع قبل الحفظ");
        const amount = money(row.amount);
        if (!amount.gt(0) || amount.gt(target.remaining) || amount.gt(left))
          fail("تخصيص الفاتورة يتجاوز المتبقي المتاح");
        seen.add(row.supplierInvoiceId);
        assign(target, amount);
      }
    } else
      for (const target of state) {
        if (left.isZero()) break;
        const skipByDate =
          !source.ignoreTargetDate &&
          !isExceptionReturnCreditSnapshot(canonical(source.snapshot)) &&
          target.date > (source.eligibleThrough ?? source.date);
        if (skipByDate || !target.remaining.gt(0)) continue;
        assign(target, Decimal.min(left, target.remaining));
      }
    if (
      !left.isZero() &&
      !source.allowUnallocated &&
      !(
        source.kind === "CREDIT" &&
        isExceptionReturnCreditSnapshot(canonical(source.snapshot))
      )
    ) {
      const receipt = (
        source.snapshot as { receipt?: { voucherNumber?: string | null } }
      ).receipt;
      const document = receipt?.voucherNumber
        ? `السند ${receipt.voucherNumber}`
        : `القيد رقم ${source.entryId}`;
      fail(
        source.entryId === PREVIEW_SOURCE_ID
          ? `تعذر توزيع الدفعة بالكامل؛ يبقى ${toDbMoney(left)} د.ع بلا مستحق مثبت في تاريخ السند`
          : `تعذر توزيع ${document} بالكامل؛ يبقى ${toDbMoney(left)} د.ع بلا مستحق مثبت في تاريخه`,
      );
    }
    planned.push({
      ...source,
      allocations: assigned,
      unallocatedAmount: toDbMoney(left),
    });
  }
  return {
    sources: planned,
    remaining: toDbMoney(
      state.reduce((sum, t) => sum.plus(t.remaining), money(0)),
    ),
  };
}

async function invoiceOrders(tx: Tx, invoices: Invoice[]) {
  const ids = invoices.map((i) => i.id);
  const map = new Map<number, Set<number>>(
    invoices.map((i) => [
      i.id,
      new Set(i.legacyPurchaseOrderId ? [i.legacyPurchaseOrderId] : []),
    ]),
  );
  if (!ids.length) return map;
  const lineLinks = await tx
    .select({
      invoiceId: supplierInvoiceLines.supplierInvoiceId,
      poId: purchaseOrderRevisions.purchaseOrderId,
    })
    .from(supplierInvoiceLines)
    .innerJoin(
      purchaseOrderRevisionItems,
      eq(
        purchaseOrderRevisionItems.id,
        supplierInvoiceLines.purchaseOrderRevisionItemId,
      ),
    )
    .innerJoin(
      purchaseOrderRevisions,
      eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
    )
    .where(inArray(supplierInvoiceLines.supplierInvoiceId, ids));
  const matchLinks = await tx
    .select({
      invoiceId: supplierInvoiceMatchRuns.supplierInvoiceId,
      poId: purchaseOrderItems.purchaseOrderId,
    })
    .from(supplierInvoiceMatchAllocations)
    .innerJoin(
      supplierInvoiceMatchRuns,
      eq(
        supplierInvoiceMatchRuns.id,
        supplierInvoiceMatchAllocations.matchRunId,
      ),
    )
    .innerJoin(
      goodsReceiptItems,
      eq(
        goodsReceiptItems.id,
        supplierInvoiceMatchAllocations.goodsReceiptItemId,
      ),
    )
    .innerJoin(
      purchaseOrderItems,
      eq(purchaseOrderItems.id, goodsReceiptItems.purchaseOrderItemId),
    )
    .where(inArray(supplierInvoiceMatchRuns.supplierInvoiceId, ids));
  for (const row of [...lineLinks, ...matchLinks])
    map.get(row.invoiceId)!.add(row.poId);
  return map;
}

async function loadContext(
  tx: Tx,
  input: { supplierId: number; branchId: number },
  options: ContextOptions = {},
) {
  checkedScope(input);
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, input.supplierId));
  if (!supplier || supplier.supplierKind !== "REGULAR")
    fail("المورد غير مؤهل لذمة تجارية عادية");
  const entries = bounded(
    await tx
      .select()
      .from(accountingEntries)
      .where(eq(accountingEntries.supplierId, input.supplierId))
      .orderBy(asc(accountingEntries.id))
      .limit(LIMIT),
  );
  const invoices = bounded(
    await tx
      .select()
      .from(supplierInvoices)
      .where(eq(supplierInvoices.supplierId, input.supplierId))
      .orderBy(asc(supplierInvoices.id))
      .limit(LIMIT),
  );
  const orders = bounded(
    await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.supplierId, input.supplierId))
      .orderBy(asc(purchaseOrders.id))
      .limit(LIMIT),
  );
  const originalReceipts = bounded(
    await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.partyType, "SUPPLIER"),
          eq(receipts.partyId, input.supplierId),
        ),
      )
      .orderBy(asc(receipts.id))
      .limit(LIMIT),
  );
  const pendingCancellations = originalReceipts.length
    ? await tx
        .select({ reference: receipts.referenceNumber })
        .from(receipts)
        .where(
          and(
            inArray(
              receipts.referenceNumber,
              originalReceipts.map((r) => `CANCEL-VCH-${r.id}`),
            ),
            eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          ),
        )
    : [];
  const exchanges = bounded(
    await tx
      .select()
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.supplierId, input.supplierId))
      .orderBy(asc(exchangeTransactions.id))
      .limit(LIMIT),
  );
  const payments = await tx
    .select()
    .from(supplierPayments)
    .where(eq(supplierPayments.supplierId, input.supplierId));
  const ids = invoices.map((i) => i.id);
  const native = ids.length
    ? await tx
        .select()
        .from(supplierPaymentAllocations)
        .where(inArray(supplierPaymentAllocations.supplierInvoiceId, ids))
    : [];
  const legacy = ids.length
    ? await tx
        .select()
        .from(legacySupplierInvoiceSettlements)
        .where(inArray(legacySupplierInvoiceSettlements.supplierInvoiceId, ids))
    : [];
  const bookSources = await tx
    .select()
    .from(sources)
    .where(eq(sources.supplierId, input.supplierId));
  const book = await loadSupplierBookInvoiceTotals(tx, ids);
  const manualApLines = await tx
    .select({
      id: journalLines.id,
      journalId: journalLines.journalId,
      entryDate: journalEntries.entryDate,
      branchId: sql<number | null>`COALESCE(${journalLines.branchId}, ${journalEntries.branchId})`,
      debit: journalLines.debit,
      credit: journalLines.credit,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .where(
      and(
        eq(journalLines.supplierId, input.supplierId),
        inArray(journalLines.role, ["AP", "ACCOUNTS_PAYABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
      ),
    )
    .orderBy(asc(journalLines.id));
  const manualJournalApNet = manualApLines.reduce(
    (sum, line) => sum.plus(line.credit).minus(line.debit),
    money(0),
  );
  const inReceiptIds = originalReceipts
    .filter((r) => r.direction === "IN")
    .map((r) => String(r.id));
  const advanceRefundEvidenceRows = inReceiptIds.length
    ? await tx
        .select({ entityId: auditLogs.entityId })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, ADVANCE_REFUND_ACTION),
            eq(auditLogs.entityType, "receipt"),
            inArray(auditLogs.entityId, inReceiptIds),
          ),
        )
    : [];
  const advanceRefundReceiptIds = new Set(
    advanceRefundEvidenceRows.map((row) => Number(row.entityId)),
  );
  const formal = await tx
    .select()
    .from(purchaseReturns)
    .where(eq(purchaseReturns.supplierId, input.supplierId));
  const returnIds = formal.map((r) => r.id);
  const reversed = returnIds.length
    ? await tx
        .select()
        .from(purchaseReturnReversals)
        .where(inArray(purchaseReturnReversals.purchaseReturnId, returnIds))
    : [];
  const poIds = orders.map((p) => p.id);
  const pending = [
    ...(await tx
      .select({ id: supplierPaymentRequests.id })
      .from(supplierPaymentRequests)
      .where(
        and(
          eq(supplierPaymentRequests.supplierId, input.supplierId),
          eq(supplierPaymentRequests.status, "PENDING"),
        ),
      )),
    ...(await tx
      .select({ id: supplierPaymentRefundRequests.id })
      .from(supplierPaymentRefundRequests)
      .innerJoin(
        supplierPayments,
        eq(
          supplierPayments.id,
          supplierPaymentRefundRequests.supplierPaymentId,
        ),
      )
      .where(
        and(
          eq(supplierPayments.supplierId, input.supplierId),
          eq(supplierPaymentRefundRequests.status, "PENDING"),
        ),
      )),
    ...(poIds.length
      ? await tx
          .select({ id: purchaseOrderControlRequests.id })
          .from(purchaseOrderControlRequests)
          .where(
            and(
              inArray(purchaseOrderControlRequests.purchaseOrderId, poIds),
              eq(purchaseOrderControlRequests.status, "PENDING"),
            ),
          )
      : []),
    ...(await tx
      .select({ id: purchaseReturnRequests.id })
      .from(purchaseReturnRequests)
      .where(
        and(
          eq(purchaseReturnRequests.supplierId, input.supplierId),
          eq(purchaseReturnRequests.status, "PENDING"),
        ),
      )),
  ];
  if (
    pending.length ||
    (options.exchangeAccount &&
      originalReceipts.some(
        (receipt) => receipt.approvalStatus === "PENDING_APPROVAL",
      ))
  )
    fail(
      "يوجد طلب مالي للمورد ينتظر الاعتماد أو الرفض؛ احسمه أولاً حتى لا تُدفع الذمة مرتين",
    );
  const [ledger] = await tx
    .select({
      amount: sql<string>`COALESCE(SUM(${supplierApEffectSql({ entryType: accountingEntries.entryType, amount: accountingEntries.amount, liabilityAccount: accountingEntries.purchaseLiabilityAccount, dedupeKey: accountingEntries.dedupeKey })}),0)`,
    })
    .from(accountingEntries)
    .where(eq(accountingEntries.supplierId, input.supplierId));
  if (!money(ledger.amount).plus(manualJournalApNet).eq(supplier.currentBalance))
    fail("رصيد AP لا يطابق الدفتر الحاكم");
  const branchIds = new Set([
    ...invoices.map((i) => i.branchId),
    ...entries.filter((e) => e.branchId != null).map((e) => e.branchId!),
    ...manualApLines
      .filter((l) => l.branchId != null)
      .map((l) => Number(l.branchId!)),
  ]);
  const emptyBranchScope = !branchIds.size && !invoices.length;
  if (
    !emptyBranchScope &&
    (branchIds.size !== 1 || !branchIds.has(input.branchId))
  )
    fail(
      "سجلات هذا الحساب لا تتبع فرع السداد وحده؛ راجع كشف المورد وحدّد الذمة لكل فرع قبل الصرف",
    );
  const links = await invoiceOrders(tx, invoices);
  const formalCredits = await loadSupplierFormalCreditTotals(tx, ids);
  const reversedByReturnId = new Map<number, Decimal>();
  for (const rev of reversed) {
    reversedByReturnId.set(
      rev.purchaseReturnId,
      (reversedByReturnId.get(rev.purchaseReturnId) ?? money(0)).plus(
        rev.totalAmount,
      ),
    );
  }
  const targets: BookTarget[] = [];
  const classify: Invoice[] = [];
  const classifyPoUsdPayments = new Map<
    number,
    Array<{
      entry: (typeof entries)[number];
      receipt: (typeof originalReceipts)[number];
      usdReq: NonNullable<ReturnType<typeof parsePurchaseUsdSystemRequest>>;
      orderId: number;
    }>
  >();
  const retainedReturns: {
    invoiceId: number;
    returnIds: number[];
    iqd: string;
    usd: string;
  }[] = [];
  for (const invoice of invoices) {
    if (
      invoice.status !== "POSTED" ||
      invoice.liabilityClass === "LEGACY_CASH_CLEARING"
    )
      continue;
    const linked = Array.from(links.get(invoice.id) ?? []);
    if (linked.length !== 1)
      fail(`الفاتورة ${invoice.id} لا تملك أمر شراء واحداً مثبتاً`);
    const order = orders.find((p) => p.id === linked[0]);
    if (
      !order ||
      order.branchId !== input.branchId ||
      order.settlementType !== "CREDIT" ||
      !["CONFIRMED", "RECEIVED"].includes(order.status) ||
      (options.exchangeAccount && invoice.draftState === "VOIDED")
    ) {
      // Fully paid CASH documents keep their original independently proven settlement,
      // while any verified AP CREDIT return on a fully paid CASH invoice remains an account credit.
      if (order?.settlementType === "CASH") {
        const cashCredit = money(formalCredits.get(invoice.id) ?? 0);
        if (
          cashCredit.gt(0) &&
          order.branchId === input.branchId &&
          ["CONFIRMED", "RECEIVED"].includes(order.status) &&
          !(options.exchangeAccount && invoice.draftState === "VOIDED")
        ) {
          const cashPaidNative = native
            .filter((a) => a.supplierInvoiceId === invoice.id)
            .reduce(
              (s, a) => s.plus(a.allocatedAmount).minus(a.refundedAmount),
              money(0),
            );
          const cashBooked = book.get(invoice.id);
          const cashReturnRows = formal.filter(
            (row) =>
              row.supplierInvoiceId === invoice.id &&
              row.settlement === "CREDIT" &&
              money(row.creditOffsetAmount).gt(0),
          );
          const netCashReturnCredit = cashReturnRows.reduce(
            (sum, row) =>
              sum.plus(
                Decimal.max(
                  money(row.creditOffsetAmount).minus(
                    reversedByReturnId.get(row.id) ?? 0,
                  ),
                  0,
                ),
              ),
            money(0),
          );
          if (
            cashPaidNative
              .plus(invoice.legacySettledAmount)
              .plus(cashBooked?.paidAmount ?? 0)
              .eq(invoice.totalAmount) &&
            cashReturnRows.length > 0 &&
            netCashReturnCredit.eq(cashCredit) &&
            cashReturnRows.every((row) => {
              const entry = entries.find((e) => e.id === row.accountingEntryId);
              return (
                row.status !== "REVERSED" &&
                row.branchId === input.branchId &&
                row.cashRefundReceiptId == null &&
                money(row.cashRefundAmount).isZero() &&
                !bookSources.some(
                  (source) =>
                    source.sourceAccountingEntryId === row.accountingEntryId,
                ) &&
                entry?.entryType === "RETURN" &&
                entry.purchaseLiabilityAccount === "AP" &&
                entry.receiptId == null &&
                entry.branchId === input.branchId
              );
            })
          ) {
            const cashCurrencyTotal =
              invoice.currency === "USD"
                ? money(invoice.usdTotal ?? 0)
                : money(invoice.totalAmount);
            const cashCreditUsd =
              invoice.currency === "USD" && money(invoice.totalAmount).gt(0)
                ? round2(
                    cashCurrencyTotal.mul(cashCredit).div(invoice.totalAmount),
                  )
                : money(0);
            retainedReturns.push({
              invoiceId: invoice.id,
              returnIds: cashReturnRows.map((row) => row.id),
              iqd: toDbMoney(cashCredit),
              usd: toDbMoney(cashCreditUsd),
            });
          }
        }
        continue;
      }
      fail(`حالة أمر شراء الفاتورة ${invoice.id} غير مؤهلة`);
    }
    if (
      invoice.liabilityClass === "LEGACY_UNKNOWN" ||
      (invoice.liabilityClass === "LEGACY_AP" &&
        invoice.paymentGate === "BLOCKED_REVIEW")
    ) {
      const recognized = entries.filter(
        (e) =>
          e.purchaseOrderId === order.id &&
          e.entryType === "PURCHASE" &&
          e.purchaseLiabilityAccount !== "CASH_CLEARING",
      );
      const poPaymentEntries = entries.filter(
        (e) =>
          e.purchaseOrderId === order.id &&
          ["PAYMENT_OUT", "PAYMENT_IN", "EXCHANGE_SETTLE"].includes(
            e.entryType,
          ) &&
          e.purchaseLiabilityAccount !== "CASH_CLEARING" &&
          !e.postingProfile?.includes("SHIPPING") &&
          !e.dedupeKey?.startsWith("PURCHASE_CHARGE_"),
      );
      const poInvoices = invoices.filter(
        (i) =>
          i.status === "POSTED" &&
          i.draftState !== "VOIDED" &&
          i.liabilityClass !== "LEGACY_CASH_CLEARING" &&
          links.get(i.id)?.has(order.id),
      );
      const ownEntry =
        invoice.postingEntryId != null
          ? recognized.find((e) => e.id === invoice.postingEntryId)
          : recognized.length === 1
            ? recognized[0]
            : undefined;
      const recognizedTotal = recognized.reduce(
        (s, e) => s.plus(e.amount),
        money(0),
      );
      const poInvoicesTotal = poInvoices.reduce(
        (s, i) => s.plus(i.totalAmount),
        money(0),
      );
      type ProvenPoUsdItem = {
        entry: (typeof entries)[number];
        receipt: (typeof originalReceipts)[number];
        usdReq: NonNullable<ReturnType<typeof parsePurchaseUsdSystemRequest>>;
        orderId: number;
      };
      let provenPoUsdItems: ProvenPoUsdItem[] | null = null;
      if (
        poPaymentEntries.length > 0 &&
        poInvoices.length === 1 &&
        invoice.origin === "LEGACY" &&
        invoice.currency === "USD" &&
        order.agreedCurrency === "USD" &&
        money(invoice.legacySettledAmount).isZero()
      ) {
        let sumCarryingIqd = money(0);
        let sumSettledUsd = money(0);
        const collected: ProvenPoUsdItem[] = [];
        const allProvenUsd = poPaymentEntries.every((pe) => {
          if (
            pe.entryType !== "PAYMENT_OUT" ||
            pe.supplierId !== input.supplierId ||
            pe.branchId !== input.branchId ||
            pe.receiptId == null ||
            pe.dedupeKey !== `POUSD-PAY:${pe.receiptId}` ||
            payments.some(
              (p) =>
                p.accountingEntryId === pe.id || p.receiptId === pe.receiptId,
            ) ||
            legacy.some(
              (l) =>
                l.sourceAccountingEntryId === pe.id ||
                l.sourceReceiptId === pe.receiptId,
            ) ||
            bookSources.some(
              (b) =>
                b.sourceAccountingEntryId === pe.id ||
                b.sourceReceiptId === pe.receiptId,
            )
          ) {
            return false;
          }
          const rec = originalReceipts.find((r) => r.id === pe.receiptId);
          const usdReq = parsePurchaseUsdSystemRequest(rec?.internalNote);
          if (
            !rec ||
            !usdReq ||
            rec.status !== "COMPLETED" ||
            rec.approvalStatus !== "APPROVED" ||
            rec.direction !== "OUT" ||
            rec.branchId !== input.branchId ||
            usdReq.purchaseOrderId !== order.id ||
            !money(usdReq.carryingIqd).eq(pe.amount) ||
            !money(usdReq.expectedAmount).eq(rec.amount) ||
            !money(usdReq.settledUsd).gt(0)
          ) {
            return false;
          }
          sumCarryingIqd = sumCarryingIqd.plus(usdReq.carryingIqd);
          sumSettledUsd = sumSettledUsd.plus(usdReq.settledUsd);
          collected.push({ entry: pe, receipt: rec, usdReq, orderId: order.id });
          return true;
        });
        if (
          allProvenUsd &&
          sumCarryingIqd.gt(0) &&
          sumCarryingIqd.lte(invoice.totalAmount) &&
          sumSettledUsd.lte(money(invoice.usdTotal ?? 0))
        ) {
          provenPoUsdItems = collected;
        }
      }
      if (
        invoice.origin !== "LEGACY" ||
        !money(invoice.legacySettledAmount).isZero() ||
        (poPaymentEntries.length > 0 && provenPoUsdItems == null) ||
        !ownEntry ||
        !money(ownEntry.amount).eq(invoice.totalAmount) ||
        recognized.some((e) => e.branchId !== input.branchId) ||
        poInvoices.length !== recognized.length ||
        (recognized.length > 1 &&
          (poInvoices.some(
            (i) =>
              i.origin !== "LEGACY" ||
              i.postingEntryId == null ||
              !recognized.some((e) => e.id === i.postingEntryId),
          ) ||
            new Set(poInvoices.map((i) => i.postingEntryId)).size !==
              recognized.length)) ||
        !recognizedTotal.eq(order.total) ||
        !poInvoicesTotal.eq(order.total)
      )
        fail(`تعذر إثبات أصل الذمة الإرثية ${invoice.id}`);
      classify.push(invoice);
      if (provenPoUsdItems != null) {
        classifyPoUsdPayments.set(invoice.id, provenPoUsdItems);
      }
    } else if (!["NATIVE_AP", "LEGACY_AP"].includes(invoice.liabilityClass))
      fail(`تصنيف ذمة غير مدعوم للفـاتورة ${invoice.id}`);
    const provenPoUsdForInvoice = classifyPoUsdPayments.get(invoice.id) ?? [];
    const provenPoUsdIqd = provenPoUsdForInvoice.reduce(
      (s, item) => s.plus(item.usdReq.carryingIqd),
      money(0),
    );
    const provenPoUsdCurrency = provenPoUsdForInvoice.reduce(
      (s, item) => s.plus(item.usdReq.settledUsd),
      money(0),
    );
    const paidNative = native
      .filter((a) => a.supplierInvoiceId === invoice.id)
      .reduce(
        (s, a) => s.plus(a.allocatedAmount).minus(a.refundedAmount),
        money(0),
      );
    const paidNativeCurrency = native
      .filter((a) => a.supplierInvoiceId === invoice.id)
      .reduce(
        (s, a) =>
          s.plus(a.allocatedCurrencyAmount).minus(a.refundedCurrencyAmount),
        money(0),
      );
    const credit = money(formalCredits.get(invoice.id) ?? 0);
    const booked = book.get(invoice.id);
    const paid = paidNative
      .plus(invoice.legacySettledAmount)
      .plus(provenPoUsdIqd)
      .plus(booked?.paidAmount ?? 0);
    const used = paid.plus(credit).plus(booked?.creditedAmount ?? 0);
    const currencyTotal =
      invoice.currency === "USD"
        ? money(invoice.usdTotal ?? 0)
        : money(invoice.totalAmount);
    const hasPositiveInvoiceTotal = money(invoice.totalAmount).gt(0);
    const creditCurrency =
      invoice.currency === "USD"
        ? hasPositiveInvoiceTotal
          ? round2(currencyTotal.mul(credit).div(invoice.totalAmount))
          : money(0)
        : credit;
    const legacyCurrency =
      invoice.currency === "USD"
        ? hasPositiveInvoiceTotal
          ? round2(
              currencyTotal
                .mul(invoice.legacySettledAmount)
                .div(invoice.totalAmount),
            )
          : money(0)
        : money(invoice.legacySettledAmount);
    const paidCurrency = paidNativeCurrency
      .plus(legacyCurrency)
      .plus(provenPoUsdCurrency)
      .plus(booked?.paidCurrencyAmount ?? 0);
    const currencyUsed = paidCurrency
      .plus(creditCurrency)
      .plus(booked?.creditedCurrencyAmount ?? 0);
    if (used.gt(invoice.totalAmount) || currencyUsed.gt(currencyTotal)) {
      // A verified PO-only return on a fully paid legacy USD invoice is an
      // account credit. The payment and return keep their original ownership.
      const returnRows = formal.filter(
        (row) =>
          row.purchaseOrderId === order.id &&
          row.supplierInvoiceId == null &&
          row.settlement === "CREDIT" &&
          money(row.creditOffsetAmount).gt(0),
      );
      const exclusiveInvoice =
        invoices.filter(
          (row) =>
            row.status === "POSTED" &&
            row.draftState !== "VOIDED" &&
            row.liabilityClass !== "LEGACY_CASH_CLEARING" &&
            links.get(row.id)?.has(order.id),
        ).length === 1;
      const proved =
        invoice.origin === "LEGACY" &&
        invoice.liabilityClass === "LEGACY_AP" &&
        invoice.paymentGate === "SETTLED" &&
        invoice.currency === "USD" &&
        order.agreedCurrency === "USD" &&
        exclusiveInvoice &&
        paid.eq(invoice.totalAmount) &&
        paidCurrency.eq(currencyTotal) &&
        money(booked?.creditedAmount).isZero() &&
        money(booked?.creditedCurrencyAmount).isZero() &&
        credit.gt(0) &&
        creditCurrency.gt(0) &&
        money(order.returnedUsd).eq(creditCurrency) &&
        returnRows.length > 0 &&
        returnRows
          .reduce((sum, row) => sum.plus(row.creditOffsetAmount), money(0))
          .eq(credit) &&
        new Set(returnRows.map((row) => row.accountingEntryId)).size ===
          returnRows.length &&
        returnRows.every((row) => {
          const entry = entries.find((e) => e.id === row.accountingEntryId);
          return (
            row.origin === "LEGACY" &&
            row.status === "POSTED" &&
            row.branchId === input.branchId &&
            row.cashRefundReceiptId == null &&
            money(row.cashRefundAmount).isZero() &&
            !reversed.some(
              (reversal) => reversal.purchaseReturnId === row.id,
            ) &&
            !bookSources.some(
              (source) =>
                source.sourceAccountingEntryId === row.accountingEntryId,
            ) &&
            entry?.entryType === "RETURN" &&
            entry.purchaseLiabilityAccount === "AP" &&
            entry.receiptId == null &&
            entry.branchId === input.branchId &&
            entry.purchaseOrderId === order.id &&
            money(entry.amount).negated().eq(row.creditOffsetAmount)
          );
        });
      if (proved) {
        retainedReturns.push({
          invoiceId: invoice.id,
          returnIds: returnRows.map((row) => row.id),
          iqd: toDbMoney(credit),
          usd: toDbMoney(creditCurrency),
        });
        continue;
      }
      const nativeReturnRows = formal.filter(
        (row) =>
          row.supplierInvoiceId === invoice.id &&
          row.settlement === "CREDIT" &&
          money(row.creditOffsetAmount).gt(0),
      );
      const excessIqd = Decimal.max(used.minus(invoice.totalAmount), 0);
      const excessUsd = Decimal.max(currencyUsed.minus(currencyTotal), 0);
      const netNativeReturnCredit = nativeReturnRows.reduce(
        (sum, row) =>
          sum.plus(
            Decimal.max(
              money(row.creditOffsetAmount).minus(
                reversedByReturnId.get(row.id) ?? 0,
              ),
              0,
            ),
          ),
        money(0),
      );
      const nativePaidReturnOverlap =
        paid.plus(booked?.creditedAmount ?? 0).lte(invoice.totalAmount) &&
        paidCurrency.plus(booked?.creditedCurrencyAmount ?? 0).lte(currencyTotal) &&
        credit.gt(0) &&
        nativeReturnRows.length > 0 &&
        netNativeReturnCredit.gte(excessIqd) &&
        nativeReturnRows.every((row) => {
          const entry = entries.find((e) => e.id === row.accountingEntryId);
          return (
            row.status !== "REVERSED" &&
            row.branchId === input.branchId &&
            row.cashRefundReceiptId == null &&
            money(row.cashRefundAmount).isZero() &&
            !bookSources.some(
              (source) => source.sourceAccountingEntryId === row.accountingEntryId,
            ) &&
            entry?.entryType === "RETURN" &&
            entry.purchaseLiabilityAccount === "AP" &&
            entry.receiptId == null &&
            entry.branchId === input.branchId
          );
        });
      if (nativePaidReturnOverlap) {
        retainedReturns.push({
          invoiceId: invoice.id,
          returnIds: nativeReturnRows.map((row) => row.id),
          iqd: toDbMoney(excessIqd),
          usd: invoice.currency === "USD" ? toDbMoney(excessUsd) : "0.00",
        });
        targets.push({
          supplierInvoiceId: invoice.id,
          openingEntryId: null,
          date: invoice.invoiceDate,
          order: invoice.id,
          amount: "0.00",
          total: invoice.totalAmount,
          currencyTotal: toDbMoney(currencyTotal),
          currencyUsed: toDbMoney(currencyTotal),
          snapshot: { invoice, orderId: order.id },
        });
        continue;
      }
      const overage = used.gt(invoice.totalAmount)
        ? `${toDbMoney(used.minus(invoice.totalAmount))} د.ع`
        : `${toDbMoney(currencyUsed.minus(currencyTotal))} دولار`;
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر سداد المورد",
          why: `تجاوزت تسويات الفاتورة ${invoice.invoiceNumber} (رقم السجل ${invoice.id}) قيمتها بـ ${overage}`,
          doThis: `راجع دفعات الفاتورة ومرتجعاتها في أمر الشراء ${order.poNumber} وكشف المورد. لم يُسجَّل هذا السداد`,
        }),
      });
    }
    targets.push({
      supplierInvoiceId: invoice.id,
      openingEntryId: null,
      date: invoice.invoiceDate,
      order: invoice.id,
      amount: toDbMoney(money(invoice.totalAmount).minus(used)),
      total: invoice.totalAmount,
      currencyTotal: toDbMoney(currencyTotal),
      currencyUsed: toDbMoney(currencyUsed),
      snapshot: { invoice, orderId: order.id },
    });
  }
  const openingIds = entries
    .filter((e) => e.entryType === "OPENING" && money(e.amount).gt(0))
    .map((e) => e.id);
  const openingAlloc = openingIds.length
    ? await tx
        .select()
        .from(allocations)
        .where(inArray(allocations.openingEntryId, openingIds))
    : [];
  for (const entry of entries.filter((e) => openingIds.includes(e.id))) {
    const used = openingAlloc
      .filter((a) => a.openingEntryId === entry.id)
      .reduce(
        (s, a) => s.plus(a.allocatedAmount).minus(a.reversedAmount),
        money(0),
      );
    targets.push({
      supplierInvoiceId: null,
      openingEntryId: entry.id,
      date: day(entry.entryDate),
      order: entry.id,
      amount: toDbMoney(money(entry.amount).minus(used)),
      total: entry.amount,
      currencyTotal: entry.amount,
      currencyUsed: toDbMoney(used),
      snapshot: { openingEntry: entry },
    });
  }
  const exceptionRequests = formal.some((r) => r.origin === "OWNER_EXCEPTION")
    ? await tx
        .select()
        .from(purchaseReturnRequests)
        .where(
          inArray(
            purchaseReturnRequests.id,
            formal
              .filter((r) => r.origin === "OWNER_EXCEPTION")
              .flatMap((r) => (r.requestId == null ? [] : [r.requestId])),
          ),
        )
    : [];
  const exceptionAllocations = bookSources.length
    ? await tx
        .select()
        .from(allocations)
        .where(
          inArray(
            allocations.sourceId,
            bookSources.map((s) => s.id),
          ),
        )
        .orderBy(asc(allocations.id))
    : [];
  const physicalReversals = reversed.filter(
    (row) => row.accountingEntryId == null,
  );
  const physicalRequests = physicalReversals.length
    ? await tx
        .select()
        .from(purchaseReturnReversalRequests)
        .where(
          inArray(
            purchaseReturnReversalRequests.id,
            physicalReversals.map((row) => row.requestId),
          ),
        )
    : [];
  const physicalItems = physicalReversals.length
    ? await tx
        .select({
          item: purchaseReturnReversalItems,
          original: purchaseReturnItems,
          movement: inventoryMovements,
        })
        .from(purchaseReturnReversalItems)
        .leftJoin(
          purchaseReturnItems,
          eq(
            purchaseReturnItems.id,
            purchaseReturnReversalItems.purchaseReturnItemId,
          ),
        )
        .leftJoin(
          inventoryMovements,
          eq(
            inventoryMovements.id,
            purchaseReturnReversalItems.inventoryMovementId,
          ),
        )
        .where(
          inArray(
            purchaseReturnReversalItems.reversalId,
            physicalReversals.map((row) => row.id),
          ),
        )
    : [];
  function exceptionCredit(returned: (typeof formal)[number]) {
    const request = exceptionRequests.find((r) => r.id === returned.requestId);
    const entry = entries.find((e) => e.id === returned.accountingEntryId);
    const reversalRows = reversed.filter(
      (r) => r.purchaseReturnId === returned.id,
    );
    if (
      returned.origin !== "OWNER_EXCEPTION" ||
      returned.settlement !== "CREDIT" ||
      returned.supplierInvoiceId != null ||
      returned.purchaseOrderId != null ||
      returned.matchRunId != null ||
      returned.supplierId !== input.supplierId ||
      returned.branchId !== input.branchId ||
      !validExecutionEvidence(returned) ||
      request?.status !== "APPROVED" ||
      request.sourceKind !== "OWNER_EXCEPTION" ||
      request.supplierId !== returned.supplierId ||
      request.branchId !== returned.branchId ||
      request.payloadHash !== returned.payloadHash ||
      sha256(request.payloadCanonical) !== request.payloadHash ||
      !entry ||
      entry.entryType !== "RETURN" ||
      entry.receiptId != null ||
      entry.purchaseOrderId != null ||
      entry.supplierId !== returned.supplierId ||
      entry.branchId !== returned.branchId ||
      entry.dedupeKey !== `PURCHASE_RETURN:${returned.id}` ||
      !money(entry.amount).eq(money(returned.totalAmount).negated())
    )
      fail("مصدر رصيد الاستثناء لا يطابق مستنده واعتماده الفعلي");
    for (const r of reversalRows) {
      if (r.accountingEntryId == null) {
        const approval = physicalRequests.find((row) => row.id === r.requestId);
        const rows = physicalItems.filter(
          (row) => row.item.reversalId === r.id,
        );
        const requested: unknown = JSON.parse(r.payloadCanonical).lines;
        if (
          r.supplierId !== returned.supplierId ||
          r.branchId !== returned.branchId ||
          r.supplierInvoiceId != null ||
          r.cashRepaymentReceiptId != null ||
          ![r.netAmount, r.taxAmount, r.totalAmount].every((value) =>
            money(value).isZero(),
          ) ||
          sha256(r.payloadCanonical) !== r.payloadHash ||
          approval?.status !== "APPROVED" ||
          approval.purchaseReturnId !== returned.id ||
          approval.branchId !== returned.branchId ||
          approval.payloadHash !== r.payloadHash ||
          approval.payloadCanonical !== r.payloadCanonical ||
          approval.appliedAt == null ||
          approval.reviewedBy !== r.postedBy ||
          approval.reviewedAt == null ||
          approval.decisionKey == null ||
          approval.decisionHash == null ||
          !rows.length ||
          !Array.isArray(requested) ||
          requested.length !== rows.length ||
          new Set(requested.map((line) => line.purchaseReturnItemId)).size !==
            rows.length ||
          !requested.every((line) =>
            rows.some(
              (row) =>
                row.item.purchaseReturnItemId === line.purchaseReturnItemId &&
                row.item.baseQuantity === line.baseQuantity,
            ),
          )
        )
          fail("عكس المخزون الصفري غير مثبت بمصدره واعتماده");
        for (const { item, original, movement } of rows) {
          if (
            !original ||
            original.purchaseReturnId !== returned.id ||
            !movement ||
            movement.variantId !== original.variantId ||
            movement.branchId !== returned.branchId ||
            movement.referenceType !== "PURCHASE_RETURN_REVERSAL" ||
            movement.referenceId !== r.id ||
            movement.movementType !== "IN" ||
            movement.quantity !== item.baseQuantity ||
            movement.signedDelta !== item.baseQuantity ||
            ![item.netAmount, item.taxAmount, item.totalAmount].every((value) =>
              money(value).isZero(),
            )
          )
            fail("حركة عكس المخزون الصفري لا تطابق دليلها");
          const originalValue = readValuation(
            original.valuationEvidence,
            original.valuationEvidenceHash,
            {
              variantId: original.variantId,
              branchId: returned.branchId,
              baseQuantity: original.baseQuantity,
            },
          );
          if (!money(originalValue.inventoryAmount).isZero() || !money(originalValue.inventoryUnitCost).isZero())
            fail("عكس المخزون بلا قيد لا يطابق قيمة المخزون الأصلية");
          const saved = readReversalValuation(
            item.valuationEvidence,
            item.valuationEvidenceHash,
            original.id,
            original.valuationEvidenceHash!,
            item.baseQuantity,
          );
          if (
            ![
              saved.inventoryAmount,
              saved.netAmount,
              saved.varianceAmount,
            ].every((value) => money(value).isZero())
          )
            fail("عكس المخزون بلا قيد يجب أن يكون صفري القيمة بالكامل");
        }
        continue;
      }
      const e = entries.find((e) => e.id === r.accountingEntryId);
      if (
        !e ||
        e.entryType !== "RETURN" ||
        e.supplierId !== returned.supplierId ||
        e.branchId !== returned.branchId ||
        e.purchaseOrderId != null ||
        e.dedupeKey !== `PURCHASE_RETURN_REVERSAL_REQUEST:${r.requestId}` ||
        !money(e.amount).eq(r.totalAmount) ||
        sha256(r.payloadCanonical) !== r.payloadHash
      )
        fail("عكس رصيد الاستثناء غير مثبت بقيده الفعلي");
    }
    const available = money(returned.creditOffsetAmount).minus(
      reversalRows.reduce((s, r) => s.plus(r.totalAmount), money(0)),
    );
    if (available.lt(0)) fail("عكوس الاستثناء تتجاوز أصل الرصيد");
    return { entry, request, returned, reversals: reversalRows, available };
  }
  const candidate: BookSource[] = [];
  let accountObligationsNet = manualJournalApNet;
  let excludedFromPlanApNet = money(0);
  const invoiceEntryIds = new Set<number>(
    invoices
      .flatMap((inv) => [inv.postingEntryId, inv.reversalEntryId])
      .filter((id): id is number => id != null),
  );
  // First pass: accumulate account-level AP obligations before building candidate
  // sources so earlier entry IDs still observe net account obligations.
  for (const entry of entries) {
    if (entry.purchaseLiabilityAccount === "CASH_CLEARING") continue;
    if (
      entry.entryType === "PURCHASE" &&
      entry.purchaseOrderId == null &&
      !invoiceEntryIds.has(entry.id) &&
      money(entry.amount).gt(0)
    ) {
      if (isExcludedNonTradeApEntry(entry)) {
        excludedFromPlanApNet = excludedFromPlanApNet.plus(entry.amount);
      } else {
        accountObligationsNet = accountObligationsNet.plus(entry.amount);
      }
      continue;
    }
    if (
      entry.entryType === "ADJUST" &&
      entry.dedupeKey?.startsWith("FULFILLMENT_CHARGE_COST:")
    ) {
      excludedFromPlanApNet = excludedFromPlanApNet.plus(entry.amount);
      continue;
    }
    if (
      entry.entryType === "PAYMENT_IN" &&
      !entry.dedupeKey?.startsWith("PURCHASE_CHARGE_REVERSAL:") &&
      !entry.dedupeKey?.startsWith("SUPPLIER_PAYMENT_REFUND_REQUEST:") &&
      !entry.dedupeKey?.startsWith("POUSD-CANCEL-PAY:") &&
      money(entry.amount).gt(0)
    ) {
      const receipt =
        entry.receiptId != null
          ? originalReceipts.find((r) => r.id === entry.receiptId)
          : undefined;
      if (!receipt) {
        accountObligationsNet = accountObligationsNet.plus(entry.amount);
        continue;
      }
      if (receipt.status === "REVERSED") continue;
      if (
        receipt.status !== "COMPLETED" ||
        receipt.approvalStatus !== "APPROVED"
      )
        continue;
      if (receipt.referenceNumber?.startsWith("CANCEL-VCH-")) {
        const cancelledId = Number(
          /^CANCEL-VCH-([1-9][0-9]*)$/.exec(receipt.referenceNumber)?.[1],
        );
        const cancelledOut = originalReceipts.find((r) => r.id === cancelledId);
        if (
          cancelledOut &&
          cancelledOut.direction === "OUT" &&
          cancelledOut.status === "REVERSED"
        ) {
          continue;
        }
      }
      if (
        advanceRefundReceiptIds.has(receipt.id) ||
        receipt.referenceNumber?.startsWith("SUPPLIER-REFUND-REQ:")
      ) {
        continue;
      }
      if (
        entry.dedupeKey?.startsWith("PURCHASE_RETURN") ||
        formal.some((r) => r.cashRefundReceiptId === receipt.id) ||
        reversed.some((r) => r.cashRepaymentReceiptId === receipt.id)
      ) {
        continue;
      }
      accountObligationsNet = accountObligationsNet.plus(entry.amount);
    }
  }
  // Second pass: build candidate PAYMENT and CREDIT book sources.
  for (const entry of entries) {
    if (entry.purchaseLiabilityAccount === "CASH_CLEARING") continue;
    if (
      (entry.entryType === "PURCHASE" &&
        entry.purchaseOrderId == null &&
        !invoiceEntryIds.has(entry.id) &&
        money(entry.amount).gt(0)) ||
      (entry.entryType === "ADJUST" &&
        entry.dedupeKey?.startsWith("FULFILLMENT_CHARGE_COST:")) ||
      (entry.entryType === "PAYMENT_IN" &&
        !entry.dedupeKey?.startsWith("PURCHASE_CHARGE_REVERSAL:") &&
        money(entry.amount).gt(0))
    ) {
      continue;
    }
    if (entry.entryType === "OPENING" && money(entry.amount).lt(0)) {
      if (bookSources.some((b) => b.sourceAccountingEntryId === entry.id))
        continue;
      if (options.retainedExcessOnly) {
        excludedFromPlanApNet = excludedFromPlanApNet.plus(entry.amount);
        continue;
      }
      candidate.push({
        entryId: entry.id,
        receiptId: null,
        exchangeId: null,
        kind: "CREDIT",
        date: day(entry.entryDate),
        allowUnallocated: true,
        ignoreTargetDate: true,
        amount: toDbMoney(money(entry.amount).abs()),
        snapshot: {
          entry,
          purpose: "NEGATIVE_OPENING_CREDIT_V1",
          onAccountRetained: true,
        },
      });
      continue;
    }
    if (entry.purchaseOrderId != null || entry.branchId !== input.branchId)
      continue;
    if (
      payments.some(
        (p) =>
          p.accountingEntryId === entry.id ||
          (entry.receiptId != null && p.receiptId === entry.receiptId),
      ) ||
      legacy.some(
        (l) =>
          l.sourceAccountingEntryId === entry.id ||
          (entry.receiptId != null && l.sourceReceiptId === entry.receiptId),
      ) ||
      bookSources.some(
        (b) =>
          b.sourceAccountingEntryId === entry.id ||
          (entry.receiptId != null && b.sourceReceiptId === entry.receiptId),
      )
    )
      continue;
    const exceptionReturn = formal.find(
      (r) => r.accountingEntryId === entry.id && r.origin === "OWNER_EXCEPTION",
    );
    if (exceptionReturn) {
      if (exceptionReturn.settlement !== "CREDIT") continue;
      const proof = exceptionCredit(exceptionReturn);
      if (proof.available.gt(0)) {
        if (options.retainedExcessOnly) {
          excludedFromPlanApNet = excludedFromPlanApNet.minus(proof.available);
        } else {
          candidate.push({
            entryId: entry.id,
            receiptId: null,
            exchangeId: null,
            kind: "CREDIT",
            date: day(entry.entryDate),
            amount: toDbMoney(proof.available),
            snapshot: {
              purpose: "OWNER_EXCEPTION_RETURN_CREDIT",
              version: 1,
              entry: proof.entry,
              returned: proof.returned,
              request: proof.request,
              reversals: proof.reversals,
            },
          });
        }
      }
      continue;
    }
    if (
      entry.entryType === "RETURN" &&
      money(entry.amount).lt(0) &&
      entry.receiptId == null &&
      !formal.some((r) => r.accountingEntryId === entry.id)
    ) {
      if (options.retainedExcessOnly) {
        excludedFromPlanApNet = excludedFromPlanApNet.plus(entry.amount);
      } else {
        const date = day(entry.entryDate);
        const applyOn = options.verifiedAccountCreditsAt;
        const accountDate = applyOn && date <= applyOn ? applyOn : undefined;
        const onAccountFlow = Boolean(
          options.onAccountVoucher ||
            options.allowSupplierOverpay ||
            accountObligationsNet.gt(0),
        );
        candidate.push({
          entryId: entry.id,
          receiptId: null,
          exchangeId: null,
          kind: "CREDIT",
          date,
          ...(accountDate ? { eligibleThrough: accountDate } : {}),
          ...(options.onAccountVoucher ? { ignoreTargetDate: true } : {}),
          ...(onAccountFlow ? { allowUnallocated: true } : {}),
          amount: toDbMoney(money(entry.amount).abs()),
          snapshot: {
            entry,
            receipt: null,
            exchange: null,
            ...(accountDate ? { accountAllocationDate: accountDate } : {}),
          },
        });
      }
      continue;
    }
    if (
      !["PAYMENT_OUT", "EXCHANGE_SETTLE"].includes(entry.entryType) ||
      !money(entry.amount).gt(0) ||
      entry.receiptId == null
    )
      continue;
    if (entry.dedupeKey?.startsWith("PURCHASE_CHARGE_")) continue;
    const receipt = originalReceipts.find((r) => r.id === entry.receiptId);
    if (
      !receipt ||
      receipt.status !== "COMPLETED" ||
      receipt.approvalStatus !== "APPROVED" ||
      receipt.direction !== "OUT" ||
      receipt.branchId !== input.branchId ||
      !money(receipt.amount).eq(entry.amount)
    )
      continue;
    if (receipt.referenceNumber?.startsWith("CANCEL-VCH-")) {
      const cancelledId = Number(
        /^CANCEL-VCH-([1-9][0-9]*)$/.exec(receipt.referenceNumber)?.[1],
      );
      const cancelled = originalReceipts.find((r) => r.id === cancelledId);
      const cancelledEntries = entries.filter(
        (e) =>
          e.receiptId === cancelledId &&
          e.entryType === "PAYMENT_IN" &&
          e.purchaseOrderId == null &&
          e.branchId === input.branchId &&
          money(e.amount).eq(entry.amount),
      );
      if (
        !cancelled ||
        cancelled.status !== "REVERSED" ||
        cancelled.direction !== "IN" ||
        cancelled.branchId !== input.branchId ||
        !money(cancelled.amount).eq(entry.amount) ||
        cancelledEntries.length !== 1
      )
        fail(`إيصال العكس ${receipt.id} لا يملك سند قبض أصلي معكوساً مطابقاً`);
      continue;
    }
    if (isExcludedNonTradeApEntry(entry, receipt)) {
      excludedFromPlanApNet = excludedFromPlanApNet.minus(entry.amount);
      continue;
    }
    if (options.retainedExcessOnly) {
      excludedFromPlanApNet = excludedFromPlanApNet.minus(entry.amount);
      continue;
    }
    if (
      pendingCancellations.some(
        (c) => c.reference === `CANCEL-VCH-${receipt.id}`,
      )
    )
      fail(`إيصال ${receipt.id} له طلب إلغاء معلق`);
    if (
      entries.filter(
        (e) =>
          e.receiptId === receipt.id &&
          ["PAYMENT_OUT", "EXCHANGE_SETTLE"].includes(e.entryType),
      ).length !== 1
    )
      fail(`إيصال ${receipt.id} يملك أكثر من أصل سداد`);
    const exchange = exchanges.filter((e) => e.receiptId === receipt.id);
    if (entry.entryType === "EXCHANGE_SETTLE") {
      if (
        exchange.length !== 1 ||
        exchange[0].status !== "ACTIVE" ||
        exchange[0].type !== "SETTLE" ||
        exchange[0].purchaseOrderId != null ||
        exchange[0].branchId !== input.branchId ||
        exchange[0].currency !== "IQD" ||
        !money(exchange[0].settledUsd).isZero() ||
        !money(exchange[0].settledIqd).eq(entry.amount)
      )
        fail(`مصدر الصرافة ${receipt.id} لا يمثل تسديد IQD دفترياً مثبتاً`);
    } else if (exchange.length)
      fail(`ملكية إيصال ${receipt.id} تتعارض مع الصرافة`);
    const date = day(entry.entryDate);
    const applyOn = options.verifiedAccountCreditsAt;
    const accountDate = applyOn && date <= applyOn ? applyOn : undefined;
    const onAccountFlow = Boolean(
      options.onAccountVoucher ||
        options.allowSupplierOverpay ||
        accountObligationsNet.gt(0),
    );
    candidate.push({
      entryId: entry.id,
      receiptId: receipt.id,
      exchangeId: exchange[0]?.id ?? null,
      kind: "PAYMENT",
      date,
      ...(accountDate ? { eligibleThrough: accountDate } : {}),
      ...(options.onAccountVoucher ? { ignoreTargetDate: true } : {}),
      ...(onAccountFlow ? { allowUnallocated: true } : {}),
      amount: entry.amount,
      snapshot: {
        entry,
        receipt,
        exchange: exchange[0] ?? null,
        ...(accountDate ? { accountAllocationDate: accountDate } : {}),
      },
    });
  }
  const retainedOnAccountSources = bookSources.filter(
    (s) =>
      isOnAccountRetainedSnapshot(s.sourceSnapshot) &&
      !isPurchaseAdvanceSnapshot(s.sourceSnapshot) &&
      !isExceptionReturnCreditSnapshot(s.sourceSnapshot),
  );
  const retainedWithAvail: Array<{
    source: (typeof bookSources)[number];
    avail: Decimal;
    snapshot: unknown;
  }> = [];
  for (const source of retainedOnAccountSources) {
    if (sha256(source.sourceSnapshot) !== source.sourceHash)
      fail("تلفت بصمة الرصيد المحتفظ به للمورد");
    const rows = exceptionAllocations.filter((a) => a.sourceId === source.id);
    if (rows.some((a) => sha256(a.targetSnapshot) !== a.targetHash))
      fail("تلفت بصمة تخصيص الرصيد المحتفظ به للمورد");
    const avail = money(purchaseAdvanceAvailableAmount(source, rows));
    retainedWithAvail.push({
      source,
      avail,
      snapshot: JSON.parse(source.sourceSnapshot),
    });
  }
  const retainedPoolBefore = retainedWithAvail.reduce(
    (sum, r) => sum.plus(r.avail),
    money(0),
  );
  const freeExcessPoolBefore = Decimal.max(
    0,
    retainedPoolBefore.minus(Decimal.max(0, accountObligationsNet)),
  );
  const openTargetsTotal = targets.reduce(
    (sum, t) => sum.plus(t.amount),
    money(0),
  );
  let toPull = Decimal.min(freeExcessPoolBefore, openTargetsTotal);
  let pulledRetainedTotal = money(0);
  for (const item of retainedWithAvail) {
    if (toPull.lte(0) || item.avail.lte(0)) continue;
    const take = Decimal.min(toPull, item.avail);
    candidate.push({
      retainedSourceId: item.source.id,
      entryId: item.source.sourceAccountingEntryId,
      receiptId: item.source.sourceReceiptId,
      exchangeId: item.source.sourceExchangeTransactionId,
      kind: item.source.kind,
      date: day(item.source.adoptedAt),
      ignoreTargetDate: true,
      allowUnallocated: true,
      amount: toDbMoney(take),
      snapshot: item.snapshot,
    });
    toPull = toPull.minus(take);
    pulledRetainedTotal = pulledRetainedTotal.plus(take);
  }
  const unpulledRetainedTotal = retainedPoolBefore.minus(pulledRetainedTotal);
  for (const source of bookSources.filter((s) =>
    isExceptionReturnCreditSnapshot(s.sourceSnapshot),
  )) {
    if (
      source.kind !== "CREDIT" ||
      sha256(source.sourceSnapshot) !== source.sourceHash
    )
      fail("تلفت هوية رصيد الاستثناء الدفتري");
    const snapshot = JSON.parse(source.sourceSnapshot);
    const returned = formal.find((r) => r.id === snapshot.returned.id);
    if (!returned) fail("مستند رصيد الاستثناء غير موجود");
    const proof = exceptionCredit(returned);
    if (
      source.sourceAccountingEntryId !== proof.entry.id ||
      source.supplierId !== returned.supplierId ||
      source.branchId !== returned.branchId ||
      !money(source.amount).minus(source.reversedAmount).eq(proof.available)
    )
      fail("رصيد الاستثناء الدفتري لا يطابق العكوس الفعلية");
    const rows = exceptionAllocations.filter((a) => a.sourceId === source.id);
    if (rows.some((a) => sha256(a.targetSnapshot) !== a.targetHash))
      fail("تلفت بصمة تخصيص رصيد الاستثناء");
    const available = purchaseAdvanceAvailableAmount(source, rows);
    if (money(available).gt(0)) {
      if (options.retainedExcessOnly) {
        excludedFromPlanApNet = excludedFromPlanApNet.minus(available);
      } else {
        candidate.push({
          retainedSourceId: source.id,
          entryId: source.sourceAccountingEntryId,
          receiptId: null,
          exchangeId: null,
          kind: "CREDIT",
          date: day(source.adoptedAt),
          amount: available,
          snapshot,
        });
      }
    }
  }
  if (options.futurePayment)
    candidate.push({
      entryId: PREVIEW_SOURCE_ID,
      receiptId: null,
      exchangeId: null,
      kind: "PAYMENT",
      date: options.futurePayment.date,
      ignoreTargetDate: !options.futurePayment.allocations,
      allowUnallocated: !options.futurePayment.allocations,
      amount: options.futurePayment.amount,
      snapshot: { previewOnly: true },
    });
  const manualSources = new Map<number, SupplierVoucherAllocation[]>();
  if (options.futurePayment?.allocations)
    manualSources.set(PREVIEW_SOURCE_ID, options.futurePayment.allocations);
  if (options.manualSource)
    manualSources.set(
      options.manualSource.entryId,
      options.manualSource.allocations,
    );
  const plan = buildSupplierBookFifo(targets, candidate, manualSources);
  const advanceSources = bookSources.filter((source) =>
    isPurchaseAdvanceSnapshot(source.sourceSnapshot),
  );
  if (
    advanceSources.some(
      (source) => sha256(source.sourceSnapshot) !== source.sourceHash,
    )
  )
    fail("تلفت بصمة مصدر الرصيد المقدم للمورد");
  const advanceAllocations = advanceSources.length
    ? await tx
        .select()
        .from(allocations)
        .where(
          inArray(
            allocations.sourceId,
            advanceSources.map((source) => source.id),
          ),
        )
    : [];
  const unusedAdvances = advanceSources.reduce(
    (sum, source) =>
      sum.plus(
        purchaseAdvanceAvailableAmount(
          source,
          advanceAllocations.filter((row) => row.sourceId === source.id),
        ),
      ),
    money(0),
  );
  if (
    plan.sources.length > 100 ||
    plan.sources.reduce((n, s) => n + s.allocations.length, 0) > 2000 ||
    new Set(
      plan.sources.flatMap((s) =>
        s.allocations.flatMap((a) =>
          a.supplierInvoiceId ? [a.supplierInvoiceId] : [],
        ),
      ),
    ).size > 200
  )
    fail("التوزيع أكبر من حد الاعتماد الذري؛ قسم نطاق المراجعة");
  const retainedReturnIqd = retainedReturns.reduce(
    (sum, row) => sum.plus(row.iqd),
    money(0),
  );
  const retainedReturnUsd = retainedReturns.reduce(
    (sum, row) => sum.plus(row.usd),
    money(0),
  );
  const newSourcesUnallocated = plan.sources.reduce(
    (sum, s) => sum.plus(s.unallocatedAmount),
    money(0),
  );
  const retainedPoolAfter = unpulledRetainedTotal.plus(newSourcesUnallocated);
  const freeExcessPoolAfter = Decimal.max(
    0,
    retainedPoolAfter.minus(Decimal.max(0, accountObligationsNet)),
  );
  if (
    !money(plan.remaining)
      .minus(retainedReturnIqd)
      .minus(unusedAdvances)
      .plus(accountObligationsNet)
      .plus(excludedFromPlanApNet)
      .minus(retainedPoolAfter)
      .eq(
        money(supplier.currentBalance).minus(
          options.futurePayment?.amount ?? 0,
        ),
      )
  )
    fail(
      `تخصيص المصادر لا يطابق صافي AP: المتبقي ${plan.remaining} والدفتر ${supplier.currentBalance}`,
    );
  const usdIds = new Set(
    invoices.filter((i) => i.currency === "USD").map((i) => i.id),
  );
  const usdBefore = targets
    .filter(
      (t) => t.supplierInvoiceId != null && usdIds.has(t.supplierInvoiceId),
    )
    .reduce(
      (sum, t) => sum.plus(t.currencyTotal).minus(t.currencyUsed),
      retainedReturnUsd.negated(),
    );
  if (options.strictUsdMatch && !usdBefore.eq(supplier.currentBalanceUsd))
    fail(
      "رصيد الدولار المشتق لا يطابق مستندات المورد قبل الربط؛ يلزم تدقيقه قبل الاعتماد",
    );
  const usdDelta = plan.sources.reduce(
    (sum, s) =>
      sum.plus(
        s.allocations
          .filter(
            (a) =>
              a.supplierInvoiceId != null && usdIds.has(a.supplierInvoiceId),
          )
          .reduce((sub, a) => sub.plus(a.currencyAmount), money(0)),
      ),
    money(0),
  );
  const usdAfter = options.strictUsdMatch
    ? usdBefore.minus(usdDelta)
    : Decimal.max(0, usdBefore.minus(usdDelta));
  if (options.strictUsdMatch && usdAfter.lt(0))
    fail("تجاوز التخصيص رصيد عملة مستندات المورد");
  const financial = {
    supplier,
    entries,
    receipts: originalReceipts,
    exchanges,
    formal,
    reversed,
  };
  const classifyPoUsdObj = Object.fromEntries(
    Array.from(classifyPoUsdPayments.entries())
      .sort(([a], [b]) => a - b)
      .map(([invId, items]) => [
        invId,
        items.map((item) => ({
          entryId: item.entry.id,
          receiptId: item.receipt.id,
          carryingIqd: item.usdReq.carryingIqd,
          settledUsd: item.usdReq.settledUsd,
        })),
      ]),
  );
  const planHash = hash({
    basis: "BOOK_FIFO_V1",
    scope: input,
    financial,
    invoices,
    orders,
    native,
    legacy,
    bookSources,
    exceptionAllocations,
    plan,
    ...(retainedReturns.length ? { retainedReturns } : {}),
    ...(classifyPoUsdPayments.size ? { classifyPoUsd: classifyPoUsdObj } : {}),
    classify: classify.map((i) => i.id),
  });
  return {
    planHash,
    ...plan,
    financial,
    invoices,
    orders,
    links,
    classify,
    classifyPoUsdPayments,
    targets,
    retainedReturns,
    usdBefore: toDbMoney(usdBefore),
    usdAfter: toDbMoney(usdAfter),
    usdDelta: toDbMoney(usdDelta),
    accountObligationsNet: toDbMoney(accountObligationsNet),
    retainedPoolAfter: toDbMoney(retainedPoolAfter),
    freeExcessPoolAfter: toDbMoney(freeExcessPoolAfter),
  };
}

export type AccountExchangePlan = {
  supplierId: number;
  branchId: number;
  amountIqd: string;
  unallocatedAmount?: string;
  tenderUsd: string;
  bookUsd: string;
  appliedUsdDelta?: string;
  allocations: BookAllocation[];
  evidenceHash: string;
};

/** Match verified prior account credits as of today's payment, then allocate
 * the new amount. Only the latter owns a new wallet movement and receipt. */
export async function prepareSupplierBookExchangeTx(
  tx: Tx,
  input: {
    supplierId: number;
    branchId: number;
    currency: "IQD" | "USD";
    amount: string;
    date: string;
    requestId: string;
  },
  actor: Actor,
): Promise<AccountExchangePlan> {
  assertGovernanceGateHeld(tx);
  const scope = { supplierId: input.supplierId, branchId: input.branchId };
  const options: ContextOptions = {
    exchangeAccount: true,
    strictUsdMatch: input.currency === "USD",
    verifiedAccountCreditsAt: input.date,
  };
  let c = await loadContext(tx, scope, options);
  const amount = money(input.amount);
  const usd = input.currency === "USD";
  const available = usd
    ? money(c.usdAfter)
    : money(c.financial.supplier.currentBalance);
  if (!amount.gt(0) || amount.gt(available))
    fail(
      `المبلغ يتجاوز المستحق المتاح: ${toDbMoney(available)} ${usd ? "دولار" : "د.ع"}`,
    );

  const hasUnmatched = () =>
    c.classify.length > 0 ||
    c.sources.some(
      (source) => !source.retainedSourceId || source.allocations.length > 0,
    );
  if (hasUnmatched()) {
    await adoptSupplierBookSettlementInTx(
      tx,
      {
        ...scope,
        requestKey: `EX-ACCOUNT-PRIOR:${hash(input.requestId).slice(0, 48)}`,
        expectedPlanHash: c.planHash,
      },
      actor,
      options,
    );
    c = await loadContext(tx, scope, options);
    if (hasUnmatched())
      fail("لم يكتمل توزيع الدفعات السابقة المثبتة على حساب المورد");
  }

  const invoiceById = new Map(
    c.invoices.map((invoice) => [Number(invoice.id), invoice]),
  );
  const targets = c.targets.filter(
    (target) => target.date <= input.date && money(target.amount).gt(0),
  );
  let allocations: BookAllocation[];
  let unallocatedAmount = "0.00";
  if (!usd) {
    const retainedReturnIqd = c.retainedReturns.reduce(
      (sum, row) => sum.plus(row.iqd),
      money(0),
    );
    const netAccountPayable = Decimal.max(
      0,
      money(c.accountObligationsNet)
        .minus(retainedReturnIqd)
        .minus(c.retainedPoolAfter),
    );
    const eligibleTargets = targets.reduce(
      (sum, target) => sum.plus(target.amount),
      money(0),
    );
    const eligible = eligibleTargets.plus(netAccountPayable);
    if (amount.gt(eligible))
      fail(`المستحق القابل للسداد حتى اليوم ${toDbMoney(eligible)} د.ع`);
    const plan = buildSupplierBookFifo(targets, [
      {
        entryId: PREVIEW_SOURCE_ID,
        receiptId: null,
        exchangeId: null,
        kind: "PAYMENT",
        date: input.date,
        allowUnallocated: netAccountPayable.gt(0),
        amount: input.amount,
        snapshot: { previewOnly: true },
      },
    ]);
    allocations = plan.sources[0].allocations;
    unallocatedAmount = plan.sources[0].unallocatedAmount;
  } else {
    allocations = [];
    let left = amount;
    for (const target of targets.sort(
      (a, b) => a.date.localeCompare(b.date) || a.order - b.order,
    )) {
      if (left.isZero()) break;
      if (
        target.supplierInvoiceId == null ||
        invoiceById.get(target.supplierInvoiceId)?.currency !== "USD"
      )
        continue;
      const capacity = money(target.currencyTotal).minus(target.currencyUsed);
      if (!capacity.gt(0)) continue;
      const take = toDbMoney(Decimal.min(left, capacity));
      const carrying = cumulativeCurrencyDelta(
        target.currencyTotal,
        target.total,
        target.currencyUsed,
        toDbMoney(money(target.total).minus(target.amount)),
        take,
      );
      const targetSnapshot = canonical(target.snapshot);
      allocations.push({
        supplierInvoiceId: target.supplierInvoiceId,
        openingEntryId: null,
        amount: carrying,
        currencyAmount: take,
        targetSnapshot,
        targetHash: sha256(targetSnapshot),
      });
      left = left.minus(take);
    }
    if (!left.isZero())
      fail(
        `المستحق من فواتير الدولار حتى اليوم ${toDbMoney(amount.minus(left))} دولار`,
      );
  }

  const touched = allocations.flatMap((row) =>
    row.supplierInvoiceId == null
      ? []
      : [invoiceById.get(row.supplierInvoiceId)!],
  );
  if (allocations.length > 200)
    fail("الدفعة تغطي أكثر من 200 مستحق؛ سجّلها على دفعتين");
  for (const invoice of touched) assertSupplierInvoicePayable(invoice);
  const orderIds = new Set(
    touched.flatMap((invoice) => Array.from(c.links.get(invoice.id) ?? [])),
  );
  await assertNativePurchaseSettlementEvidence(tx, {
    supplier: c.financial.supplier,
    orders: c.orders.filter((order) => orderIds.has(order.id)),
    invoices: touched,
  });

  const allocatedIqd = allocations.reduce(
    (sum, row) => sum.plus(row.amount),
    money(0),
  );
  const amountIqd = toDbMoney(allocatedIqd.plus(unallocatedAmount));
  const bookUsd = toDbMoney(
    allocations.reduce(
      (sum, row) =>
        row.supplierInvoiceId != null &&
        invoiceById.get(row.supplierInvoiceId)?.currency === "USD"
          ? sum.plus(row.currencyAmount)
          : sum,
      money(0),
    ),
  );
  if (usd ? !money(bookUsd).eq(amount) : !money(amountIqd).eq(amount))
    fail("مجموع التوزيع لا يساوي المبلغ المدفوع");
  if (usd && money(bookUsd).gt(c.usdBefore))
    fail("توزيع المبلغ يتجاوز ما تبقّى من فواتير الدولار");
  const appliedUsdDelta = usd
    ? bookUsd
    : boundedSupplierUsdDelta(c.financial.supplier.currentBalanceUsd, bookUsd);
  return {
    supplierId: input.supplierId,
    branchId: input.branchId,
    amountIqd,
    ...(money(unallocatedAmount).gt(0) ? { unallocatedAmount } : {}),
    tenderUsd: usd ? toDbMoney(amount) : "0.00",
    bookUsd,
    appliedUsdDelta,
    allocations,
    evidenceHash: c.planHash,
  };
}

export async function previewSupplierBookSettlement(
  input: {
    supplierId: number;
    branchId: number;
    accountDate?: string;
  },
  actor?: Actor,
) {
  if (actor) assertPurchaseBranch({ branchId: input.branchId }, actor);
  return withTx(
    async (tx) => {
      const c = await loadContext(
        tx,
        { supplierId: input.supplierId, branchId: input.branchId },
        {
          verifiedAccountCreditsAt: input.accountDate,
        },
      );
      return {
        planHash: c.planHash,
        supplierId: input.supplierId,
        branchId: input.branchId,
        sources: c.sources,
        remaining: c.remaining,
        usdBefore: c.usdBefore,
        usdAfter: c.usdAfter,
        usdDelta: c.usdDelta,
        classifyInvoiceIds: c.classify.map((i) => i.id),
        retainedReturnCredits: c.retainedReturns,
      };
    },
    { gate: "NONE" },
  );
}

export type LiveSupplierBookVoucherPlan = {
  mode: "BOOK";
  supplierId: number;
  branchId: number;
  amount: string;
  evidenceHash: string;
  allocations?: SupplierVoucherAllocation[];
  allowSupplierOverpay?: boolean;
  excessUnallocatedAmount?: string;
};
const liveVoucherPlans = new WeakMap<
  LiveSupplierBookVoucherPlan,
  {
    tx: Tx;
    receiptId?: number;
    beforeBalance: string;
    verifiedAccountCreditsAt?: string;
    allocations?: SupplierVoucherAllocation[];
    allowSupplierOverpay?: boolean;
    excessUnallocatedAmount?: string;
    planHash: string;
  }
>();

/** Shared scope detector for voucher gate upgrade and book voucher preflight. */
export async function hasSupplierBookSettlementScopeTx(
  tx: Tx,
  supplierId: number,
): Promise<boolean> {
  const [opening] = await tx
    .select({ id: accountingEntries.id })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.supplierId, supplierId),
        eq(accountingEntries.entryType, "OPENING"),
        sql`${accountingEntries.amount} <> 0`,
      ),
    )
    .limit(1);
  if (opening) return true;
  const [legacyInvoice] = await tx
    .select({ id: supplierInvoices.id })
    .from(supplierInvoices)
    .where(
      and(
        eq(supplierInvoices.supplierId, supplierId),
        eq(supplierInvoices.status, "POSTED"),
        inArray(supplierInvoices.liabilityClass, [
          "LEGACY_AP",
          "LEGACY_UNKNOWN",
        ]),
      ),
    )
    .limit(1);
  if (legacyInvoice) return true;
  const [poCredit] = await tx
    .select({ id: purchaseReturns.id })
    .from(purchaseReturns)
    .where(
      and(
        eq(purchaseReturns.supplierId, supplierId),
        sql`${purchaseReturns.supplierInvoiceId} IS NULL`,
        sql`${purchaseReturns.creditOffsetAmount} > 0`,
      ),
    )
    .limit(1);
  if (poCredit) return true;
  const [existingBookSource] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.supplierId, supplierId))
    .limit(1);
  if (existingBookSource) return true;
  const [accountObligation] = await tx
    .select({ id: accountingEntries.id })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.supplierId, supplierId),
        sql`(${accountingEntries.purchaseLiabilityAccount} IS NULL OR ${accountingEntries.purchaseLiabilityAccount} <> 'CASH_CLEARING')`,
        or(
          and(
            eq(accountingEntries.entryType, "PAYMENT_IN"),
            sql`${accountingEntries.amount} > 0`,
            sql`(${accountingEntries.dedupeKey} IS NULL OR (${accountingEntries.dedupeKey} NOT LIKE 'PURCHASE_CHARGE_REVERSAL:%' AND ${accountingEntries.dedupeKey} NOT LIKE 'SUPPLIER_PAYMENT_REFUND_REQUEST:%' AND ${accountingEntries.dedupeKey} NOT LIKE 'POUSD-CANCEL-PAY:%' AND ${accountingEntries.dedupeKey} NOT LIKE 'PURCHASE_RETURN%'))`,
            or(
              sql`${accountingEntries.receiptId} IS NULL`,
              exists(
                tx
                  .select({ id: receipts.id })
                  .from(receipts)
                  .where(
                    and(
                      eq(receipts.id, accountingEntries.receiptId),
                      eq(receipts.status, "COMPLETED"),
                      eq(receipts.approvalStatus, "APPROVED"),
                      sql`(${receipts.referenceNumber} IS NULL OR (${receipts.referenceNumber} NOT LIKE 'CANCEL-VCH-%' AND ${receipts.referenceNumber} NOT LIKE 'SUPPLIER-REFUND-REQ:%'))`,
                    ),
                  ),
              ),
            ),
          ),
          and(
            eq(accountingEntries.entryType, "PURCHASE"),
            sql`${accountingEntries.purchaseOrderId} IS NULL`,
            sql`${accountingEntries.amount} > 0`,
            sql`(${accountingEntries.dedupeKey} IS NULL OR ${accountingEntries.dedupeKey} NOT LIKE 'ASSET_ACQ:%')`,
            sql`(${accountingEntries.postingProfile} IS NULL OR ${accountingEntries.postingProfile} <> 'ASSET_ACQUISITION')`,
            notExists(
              tx
                .select({ id: supplierInvoices.id })
                .from(supplierInvoices)
                .where(
                  or(
                    eq(supplierInvoices.postingEntryId, accountingEntries.id),
                    eq(supplierInvoices.reversalEntryId, accountingEntries.id),
                  ),
                ),
            ),
          ),
        ),
      ),
    )
    .limit(1);
  if (accountObligation) return true;
  const [unclaimedBookEntry] = await tx
    .select({ id: accountingEntries.id })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.supplierId, supplierId),
        sql`${accountingEntries.purchaseOrderId} IS NULL`,
        sql`(${accountingEntries.purchaseLiabilityAccount} IS NULL OR ${accountingEntries.purchaseLiabilityAccount} <> 'CASH_CLEARING')`,
        or(
          and(
            eq(accountingEntries.entryType, "RETURN"),
            sql`${accountingEntries.amount} < 0`,
            sql`${accountingEntries.receiptId} IS NULL`,
            notExists(
              tx
                .select({ id: purchaseReturns.id })
                .from(purchaseReturns)
                .where(
                  eq(purchaseReturns.accountingEntryId, accountingEntries.id),
                ),
            ),
            notExists(
              tx
                .select({ id: sources.id })
                .from(sources)
                .where(
                  eq(sources.sourceAccountingEntryId, accountingEntries.id),
                ),
            ),
          ),
          and(
            inArray(accountingEntries.entryType, [
              "PAYMENT_OUT",
              "EXCHANGE_SETTLE",
            ]),
            sql`${accountingEntries.amount} > 0`,
            sql`${accountingEntries.receiptId} IS NOT NULL`,
            sql`(${accountingEntries.dedupeKey} IS NULL OR ${accountingEntries.dedupeKey} NOT LIKE 'PURCHASE_CHARGE_%')`,
            exists(
              tx
                .select({ id: receipts.id })
                .from(receipts)
                .where(
                  and(
                    eq(receipts.id, accountingEntries.receiptId),
                    eq(receipts.status, "COMPLETED"),
                    eq(receipts.approvalStatus, "APPROVED"),
                    eq(receipts.direction, "OUT"),
                    sql`(${receipts.referenceNumber} IS NULL OR (${receipts.referenceNumber} NOT LIKE 'CANCEL-VCH-%' AND ${receipts.referenceNumber} NOT LIKE 'ASSET-SUP-SETTLE-%'))`,
                  ),
                ),
            ),
            notExists(
              tx
                .select({ id: supplierPayments.id })
                .from(supplierPayments)
                .where(
                  or(
                    eq(supplierPayments.accountingEntryId, accountingEntries.id),
                    eq(supplierPayments.receiptId, accountingEntries.receiptId),
                  ),
                ),
            ),
            notExists(
              tx
                .select({ id: legacySupplierInvoiceSettlements.id })
                .from(legacySupplierInvoiceSettlements)
                .where(
                  or(
                    eq(
                      legacySupplierInvoiceSettlements.sourceAccountingEntryId,
                      accountingEntries.id,
                    ),
                    eq(
                      legacySupplierInvoiceSettlements.sourceReceiptId,
                      accountingEntries.receiptId,
                    ),
                  ),
                ),
            ),
            notExists(
              tx
                .select({ id: sources.id })
                .from(sources)
                .where(
                  or(
                    eq(sources.sourceAccountingEntryId, accountingEntries.id),
                    eq(sources.sourceReceiptId, accountingEntries.receiptId),
                  ),
                ),
            ),
          ),
        ),
      ),
    )
    .limit(1);
  if (unclaimedBookEntry) return true;
  const [manualAp] = await tx
    .select({ id: journalLines.id })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .where(
      and(
        eq(journalLines.supplierId, supplierId),
        inArray(journalLines.role, ["AP", "ACCOUNTS_PAYABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
      ),
    )
    .limit(1);
  return Boolean(manualAp);
}

/** Read-only preflight. Callers acquire the exclusive governance gate before domain locks. */
export async function prepareSupplierBookVoucherTx(
  tx: Tx,
  input: {
    supplierId: number;
    branchId: number;
    amount: string;
    receiptId?: number;
    voucherDate?: string;
    allocations?: SupplierVoucherAllocation[];
    allowSupplierOverpay?: boolean;
  },
  actor: Actor,
): Promise<LiveSupplierBookVoucherPlan | null> {
  checkedScope(input);
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, input.supplierId));
  if (!supplier || supplier.supplierKind !== "REGULAR") return null;
  const [invoiceTarget] = await tx
    .select({ id: supplierInvoices.id })
    .from(supplierInvoices)
    .where(
      and(
        eq(supplierInvoices.supplierId, input.supplierId),
        eq(supplierInvoices.status, "POSTED"),
        inArray(supplierInvoices.liabilityClass, [
          "NATIVE_AP",
          "LEGACY_AP",
          "LEGACY_UNKNOWN",
        ]),
      ),
    )
    .limit(1);
  // Without invoices there is nothing to allocate unless explicit overpay was authorized.
  if (!invoiceTarget && !input.allowSupplierOverpay) return null;
  if (
    actor.branchId !== input.branchId &&
    !actor.isOwner &&
    actor.role !== "admin"
  )
    fail("فرع سند الصرف خارج نطاق المستخدم");
  if (
    !input.allowSupplierOverpay &&
    !(await hasSupplierBookSettlementScopeTx(tx, input.supplierId))
  )
    return null;
  if (!money(input.amount).gt(0)) fail("المورد أو مبلغ سند الصرف غير صالح");
  if (input.allowSupplierOverpay && input.allocations != null) {
    fail("الدفع الزائد على الحساب غير متاح مع التخصيص اليدوي للفواتير؛ اترك التوزيع تلقائياً");
  }
  // A pending BOOK receipt reserves account capacity, without creating cash or a fictitious invoice.
  const pendingReceipts = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.partyType, "SUPPLIER"),
        eq(receipts.partyId, input.supplierId),
        eq(receipts.direction, "OUT"),
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "PENDING_APPROVAL"),
      ),
    )
    .for("share");
  const markers = pendingReceipts.length
    ? await tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, "supplier.bookVoucher.request"),
            eq(auditLogs.entityType, "receipt"),
            inArray(
              auditLogs.entityId,
              pendingReceipts.map((r) => String(r.id)),
            ),
          ),
        )
        .for("share")
    : [];
  let reserved = money(0);
  for (const receipt of pendingReceipts) {
    if (receipt.id === input.receiptId) continue;
    const matching = markers.filter((m) => m.entityId === String(receipt.id));
    if (!matching.length) continue;
    const marker = matching[0]
      .newValue as Partial<LiveSupplierBookVoucherPlan> & { version?: number };
    if (
      matching.length !== 1 ||
      marker.version !== 1 ||
      marker.mode !== "BOOK" ||
      marker.supplierId !== input.supplierId ||
      marker.branchId !== receipt.branchId ||
      !money(marker.amount ?? 0).eq(receipt.amount)
    )
      fail("دليل حجز سند صرف المورد لا يطابق أصله");
    reserved = reserved.plus(receipt.amount);
  }
  if (
    !input.allowSupplierOverpay &&
    money(input.amount).gt(money(supplier.currentBalance).minus(reserved))
  )
    fail("المبلغ يتجاوز صافي الذمة المتاح بعد حجوزات سندات الصرف المعلقة");
  const voucherDate = input.voucherDate ?? baghdadToday();
  const verifiedAccountCreditsAt = input.allocations ? undefined : voucherDate;
  const c = await loadContext(
    tx,
    { supplierId: input.supplierId, branchId: input.branchId },
    {
      onAccountVoucher: !input.allocations,
      allowSupplierOverpay: Boolean(input.allowSupplierOverpay),
      strictUsdMatch: false,
      verifiedAccountCreditsAt,
      futurePayment: {
        amount: toDbMoney(money(input.amount)),
        date: voucherDate,
        allocations: input.allocations,
        allowSupplierOverpay: Boolean(input.allowSupplierOverpay),
      },
    },
  );
  const plan: LiveSupplierBookVoucherPlan = {
    mode: "BOOK",
    supplierId: input.supplierId,
    branchId: input.branchId,
    amount: toDbMoney(money(input.amount)),
    evidenceHash: c.planHash,
    ...(input.allocations
      ? { allocations: input.allocations.map((a) => ({ ...a })) }
      : {}),
    ...(input.allowSupplierOverpay ? { allowSupplierOverpay: true } : {}),
    excessUnallocatedAmount: c.freeExcessPoolAfter,
  };
  liveVoucherPlans.set(plan, {
    tx,
    receiptId: input.receiptId,
    beforeBalance: supplier.currentBalance,
    verifiedAccountCreditsAt,
    allocations: input.allocations?.map((a) => ({ ...a })),
    allowSupplierOverpay: Boolean(input.allowSupplierOverpay),
    excessUnallocatedAmount: c.freeExcessPoolAfter,
    planHash: hash({
      mode: plan.mode,
      supplierId: plan.supplierId,
      branchId: plan.branchId,
      amount: plan.amount,
      evidenceHash: plan.evidenceHash,
      ...(plan.allocations ? { allocations: plan.allocations } : {}),
    }),
  });
  return plan;
}

/** Materialize the real posted source only; original voucher code owns cash and the AP entry. */
export async function applySupplierBookVoucherTx(
  tx: Tx,
  input: {
    receiptId: number;
    accountingEntryId: number;
    plan: LiveSupplierBookVoucherPlan;
  },
  actor: Actor,
): Promise<{ sourceId: number }> {
  const prepared = liveVoucherPlans.get(input.plan);
  if (
    !prepared ||
    prepared.tx !== tx ||
    prepared.planHash !==
      hash({
        mode: input.plan.mode,
        supplierId: input.plan.supplierId,
        branchId: input.plan.branchId,
        amount: input.plan.amount,
        evidenceHash: input.plan.evidenceHash,
        ...(input.plan.allocations ? { allocations: input.plan.allocations } : {}),
      }) ||
    (prepared.receiptId != null && prepared.receiptId !== input.receiptId)
  )
    fail("خطة سند الصرف لا تنتمي إلى المعاملة الحالية");
  liveVoucherPlans.delete(input.plan);
  const [entry] = await tx
    .select()
    .from(accountingEntries)
    .where(eq(accountingEntries.id, input.accountingEntryId));
  const [receipt] = await tx
    .select()
    .from(receipts)
    .where(eq(receipts.id, input.receiptId));
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, input.plan.supplierId));
  if (
    !entry ||
    !receipt ||
    !supplier ||
    entry.receiptId !== receipt.id ||
    entry.supplierId !== input.plan.supplierId ||
    entry.branchId !== input.plan.branchId ||
    entry.entryType !== "PAYMENT_OUT" ||
    entry.purchaseOrderId != null ||
    entry.purchaseLiabilityAccount === "CASH_CLEARING" ||
    !money(entry.amount).eq(input.plan.amount) ||
    receipt.partyType !== "SUPPLIER" ||
    receipt.partyId !== input.plan.supplierId ||
    receipt.direction !== "OUT" ||
    receipt.status !== "COMPLETED" ||
    receipt.approvalStatus !== "APPROVED" ||
    !money(receipt.amount).eq(input.plan.amount) ||
    !money(supplier.currentBalance).eq(
      money(prepared.beforeBalance).minus(input.plan.amount),
    )
  )
    fail("أصل سند الصرف أو أثر الذمة لا يطابق خطة التسوية");
  const contextOptions: ContextOptions = prepared.allocations
    ? {
        manualSource: { entryId: entry.id, allocations: prepared.allocations },
        strictUsdMatch: false,
      }
    : {
        onAccountVoucher: true,
        allowSupplierOverpay: prepared.allowSupplierOverpay,
        strictUsdMatch: false,
        verifiedAccountCreditsAt: prepared.verifiedAccountCreditsAt,
      };
  const c = await loadContext(
    tx,
    {
      supplierId: input.plan.supplierId,
      branchId: input.plan.branchId,
    },
    contextOptions,
  );
  if (
    !c.sources.some((s) => s.entryId === entry.id && s.receiptId === receipt.id)
  )
    fail("مصدر سند الصرف غير مؤهل أو مخصص سابقاً");
  await adoptSupplierBookSettlementInTx(
    tx,
    {
      supplierId: input.plan.supplierId,
      branchId: input.plan.branchId,
      requestKey: `BOOK-VOUCHER:${receipt.id}`,
      expectedPlanHash: c.planHash,
    },
    actor,
    contextOptions,
  );
  const [source] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.sourceAccountingEntryId, entry.id));
  if (!source) fail("لم يثبت ربط مصدر سند الصرف");
  return { sourceId: source.id };
}

/** Rebuild derived invoice gates and PO caches; source money/AP is changed only by its original service. */
export async function refreshTargets(tx: Tx, invoiceIds: number[]) {
  if (!invoiceIds.length) return;
  const invoices = await tx
    .select()
    .from(supplierInvoices)
    .where(inArray(supplierInvoices.id, invoiceIds));
  const links = await invoiceOrders(tx, invoices);
  const poIds = Array.from(
    new Set(Array.from(links.values()).flatMap((v) => Array.from(v))),
  );
  const orders = poIds.length
    ? await tx
        .select()
        .from(purchaseOrders)
        .where(inArray(purchaseOrders.id, poIds))
    : [];
  const projections = await loadPurchaseSettlements(tx, orders, {
    currentRead: true,
  });
  for (const order of orders) {
    const projection = projections.get(order.id);
    if (!projection) fail("فقد إسقاط التسوية أثناء تحديث المخبأ");
    await tx
      .update(purchaseOrders)
      .set({
        paidAmount: projection.paidAmountIqd,
        ...(order.agreedCurrency === "USD"
          ? {
              paidUsd: projection.paidAmountCurrency,
              returnedUsd: projection.returnedAmountCurrency,
            }
          : {}),
      })
      .where(eq(purchaseOrders.id, order.id));
  }
  const book = await loadSupplierBookInvoiceTotals(tx, invoiceIds, {
    currentRead: true,
  });
  const formalCredits = await loadSupplierFormalCreditTotals(tx, invoiceIds, {
    currentRead: true,
  });
  const native = await tx
    .select()
    .from(supplierPaymentAllocations)
    .where(inArray(supplierPaymentAllocations.supplierInvoiceId, invoiceIds))
    .for("share");
  for (const invoice of invoices) {
    if (!["NATIVE_AP", "LEGACY_AP"].includes(invoice.liabilityClass))
      fail("تصنيف الفاتورة لا يسمح بتحديث بوابة التسوية");
    const po = Array.from(links.get(invoice.id) ?? []);
    if (po.length !== 1) fail("تعذر تحديث بوابة فاتورة مشتركة بين أوامر شراء");
    const ownPaid = native
      .filter((a) => a.supplierInvoiceId === invoice.id)
      .reduce(
        (sum, a) => sum.plus(a.allocatedAmount).minus(a.refundedAmount),
        money(invoice.legacySettledAmount),
      )
      .plus(book.get(invoice.id)?.paidAmount ?? 0);
    const ownCredit = money(formalCredits.get(invoice.id) ?? 0).plus(
      book.get(invoice.id)?.creditedAmount ?? 0,
    );
    if (ownPaid.plus(ownCredit).gt(invoice.totalAmount))
      fail("تجاوزت التسوية قيمة فاتورة المورد");
    const settled = ownPaid.plus(ownCredit).eq(invoice.totalAmount);
    await tx
      .update(supplierInvoices)
      .set({
        version: invoice.version + 1,
        paymentGate: settled ? "SETTLED" : "OPEN",
        paymentGateReason: settled
          ? "تسوية دفترية من مصادر أصلية قائمة؛ لا صرف جديد"
          : null,
      })
      .where(eq(supplierInvoices.id, invoice.id));
  }
  for (const supplierId of Array.from(
    new Set(invoices.map((row) => row.supplierId)),
  ))
    await refreshPoCreditSiblingGates(tx, {
      orderIds: poIds,
      supplierId,
      updatedInvoiceIds: invoiceIds,
    });
}

type AdoptionInput = {
  supplierId: number;
  branchId: number;
  requestKey: string;
  expectedPlanHash: string;
};
type AdoptionResult = {
  planHash: string;
  sourceIds: number[];
  invoiceIds: number[];
  usdBefore: string;
  usdAfter: string;
  usdDelta: string;
  replayed: boolean;
  resolvedCaseIds: number[];
};
export async function adoptSupplierBookSettlement(
  input: AdoptionInput,
  actor: Actor,
) {
  return withGovernanceTx((tx) =>
    adoptSupplierBookSettlementInTx(tx, input, actor),
  );
}
async function persistBookSourcesAndAllocationsTx(
  tx: Tx,
  params: {
    supplierId: number;
    branchId: number;
    adoptedBy: number;
    adoptionKeyPrefix: string;
    planHash: string;
    plannedSources: PlannedSource[];
    usdInvoiceIds: ReadonlySet<number>;
  },
): Promise<{
  sourceIds: number[];
  touched: Set<number>;
  settledAmount: Decimal;
  usdDelta: Decimal;
  retainedSourceUsdDeltas: Map<number, Decimal>;
}> {
  const sourceIds: number[] = [];
  const touched = new Set<number>();
  let settledAmount = money(0);
  let usdDelta = money(0);
  const retainedSourceUsdDeltas = new Map<number, Decimal>();

  for (const source of params.plannedSources) {
    const rawSnapshot = source.snapshot;
    const snapshotObj =
      !source.retainedSourceId &&
      money(source.unallocatedAmount).gt(0) &&
      typeof rawSnapshot === "object" &&
      rawSnapshot !== null &&
      !isPurchaseAdvanceSnapshot(canonical(rawSnapshot)) &&
      !isExceptionReturnCreditSnapshot(canonical(rawSnapshot))
        ? { ...(rawSnapshot as Record<string, unknown>), onAccountRetained: true }
        : rawSnapshot;
    const snapshot = canonical(snapshotObj);
    const sourceId =
      source.retainedSourceId ??
      extractInsertId(
        await tx.insert(sources).values({
          supplierId: params.supplierId,
          branchId: params.branchId,
          sourceAccountingEntryId: source.entryId,
          sourceReceiptId: source.receiptId,
          sourceExchangeTransactionId: source.exchangeId,
          kind: source.kind,
          amount: source.amount,
          sourceSnapshot: snapshot,
          sourceHash: sha256(snapshot),
          planHash: params.planHash,
          adoptionKey: `${params.adoptionKeyPrefix}:${source.entryId}`,
          adoptedBy: params.adoptedBy,
          reversalHistory: "[]",
        }),
      );
    sourceIds.push(sourceId);
    if (source.retainedSourceId && source.allocations.length > 0) {
      await tx
        .update(sources)
        .set({ version: sql`${sources.version}+1` })
        .where(eq(sources.id, sourceId));
    }
    for (const a of source.allocations) {
      settledAmount = settledAmount.plus(a.amount);
      if (a.supplierInvoiceId != null) {
        touched.add(a.supplierInvoiceId);
        if (params.usdInvoiceIds.has(a.supplierInvoiceId)) {
          usdDelta = usdDelta.plus(a.currencyAmount);
          if (source.retainedSourceId != null) {
            retainedSourceUsdDeltas.set(
              sourceId,
              (retainedSourceUsdDeltas.get(sourceId) ?? money(0)).plus(
                a.currencyAmount,
              ),
            );
          }
        }
      }
      const [prior] = source.retainedSourceId
        ? await tx
            .select()
            .from(allocations)
            .where(
              and(
                eq(allocations.sourceId, sourceId),
                a.supplierInvoiceId != null
                  ? eq(allocations.supplierInvoiceId, a.supplierInvoiceId)
                  : eq(allocations.openingEntryId, a.openingEntryId!),
              ),
            )
            .for("update")
        : [];
      if (prior) {
        if (sha256(prior.targetSnapshot) !== prior.targetHash) {
          fail("تلف دليل التخصيص السابق");
        }
        await tx
          .update(allocations)
          .set({
            allocatedAmount: toDbMoney(
              money(prior.allocatedAmount).plus(a.amount),
            ),
            allocatedCurrencyAmount: toDbMoney(
              money(prior.allocatedCurrencyAmount).plus(a.currencyAmount),
            ),
          })
          .where(eq(allocations.id, prior.id));
      } else {
        await tx.insert(allocations).values({
          sourceId,
          supplierInvoiceId: a.supplierInvoiceId,
          openingEntryId: a.openingEntryId,
          allocatedAmount: a.amount,
          allocatedCurrencyAmount: a.currencyAmount,
          targetSnapshot: a.targetSnapshot,
          targetHash: a.targetHash,
        });
      }
    }
  }

  return { sourceIds, touched, settledAmount, usdDelta, retainedSourceUsdDeltas };
}

async function recordRetainedSourceAppliedUsdTx(
  tx: Tx,
  retainedSourceUsdDeltas: ReadonlyMap<number, Decimal>,
  appliedSafeUsd: Decimal,
) {
  if (!retainedSourceUsdDeltas.size || !appliedSafeUsd.gt(0)) return;
  let remaining = appliedSafeUsd;
  for (const [sourceId, rawUsd] of Array.from(
    retainedSourceUsdDeltas.entries(),
  ).sort(([a], [b]) => a - b)) {
    if (!remaining.gt(0)) break;
    const share = Decimal.min(remaining, rawUsd);
    if (!share.gt(0)) continue;
    remaining = remaining.minus(share);
    const [src] = await tx
      .select()
      .from(sources)
      .where(eq(sources.id, sourceId))
      .for("update");
    if (!src) continue;
    const parsed = JSON.parse(src.sourceSnapshot) as Record<
      string,
      unknown
    > | null;
    if (parsed && typeof parsed.appliedUsdDelta === "string") {
      const nextSnapshot = canonical({
        ...parsed,
        appliedUsdDelta: toDbMoney(money(parsed.appliedUsdDelta).plus(share)),
      });
      await tx
        .update(sources)
        .set({
          sourceSnapshot: nextSnapshot,
          sourceHash: sha256(nextSnapshot),
        })
        .where(eq(sources.id, sourceId));
    }
  }
}

async function adoptSupplierBookSettlementInTx(
  tx: Tx,
  input: AdoptionInput,
  actor: Actor,
  contextOptions: ContextOptions = {},
): Promise<AdoptionResult> {
  checkedScope(input);
  if (
    !/^[A-Za-z0-9:_-]{8,80}$/.test(input.requestKey) ||
    !/^[a-f0-9]{64}$/.test(input.expectedPlanHash)
  )
    fail("مفتاح الاعتماد أو البصمة غير صالح");
  const [owner] = await tx
    .select()
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("update");
  if (!owner?.isOwner || !owner.isActive)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: contextOptions.exchangeAccount ? "يلزم حساب المالك لهذه الدفعة" : "تعذر اعتماد الروابط الدفترية",
        why: contextOptions.exchangeAccount ? "للمورد دفعات سابقة مثبتة يلزم ربطها بحسابه أولاً" : "يلزم مالك نشط مثبت في قاعدة البيانات",
        doThis: contextOptions.exchangeAccount ? "سجّل هذه الدفعة بحساب المالك؛ يطابق النظام السندات السابقة تلقائياً" : "نفذ القرار بحساب مالك مخول",
      }),
    });
  const entityId = auditEntity(
    `${input.supplierId}:${input.branchId}:${input.requestKey}`,
  );
  const prior = await tx
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.action, ACTION),
        eq(auditLogs.entityId, entityId),
        eq(auditLogs.entityType, "supplierBookSettlement"),
      ),
    );
  if (prior.length) {
    const saved = prior[0].newValue as AdoptionResult;
    if (
      prior.length !== 1 ||
      saved?.planHash !== input.expectedPlanHash ||
      !Array.isArray(saved.sourceIds) ||
      !Array.isArray(saved.invoiceIds)
    )
      fail("أعيد مفتاح الاعتماد بمضمون مختلف");
    return { ...saved, replayed: true };
  }
  const c = await loadContext(
    tx,
    {
      supplierId: input.supplierId,
      branchId: input.branchId,
    },
    contextOptions,
  );
  if (c.planHash !== input.expectedPlanHash)
    fail("تغير دليل المصدر أو التخصيص منذ المعاينة");
  if (!c.sources.length && !c.classify.length)
    fail("لا توجد مصادر جديدة كاملة قابلة للربط");
  for (const invoice of c.classify) {
    const oldHash = invoice.legacySettlementEvidenceHash;
    const nextEvidenceHash = hash({
      oldHash,
      planHash: c.planHash,
      invoiceId: invoice.id,
    });
    await tx
      .update(supplierInvoices)
      .set({
        liabilityClass: "LEGACY_AP",
        paymentGate: "OPEN",
        paymentGateReason: "إثبات أصل CREDIT بقيد شراء وأمر مطابقين",
        legacySettlementEvidenceHash: nextEvidenceHash,
        version: invoice.version + 1,
      })
      .where(eq(supplierInvoices.id, invoice.id));
    await logAuditTx(tx, actor, {
      action: "supplier.bookSettlement.classify",
      entityType: "supplierInvoice",
      entityId: String(invoice.id),
      oldValue: invoice,
      newValue: {
        liabilityClass: "LEGACY_AP",
        planHash: c.planHash,
      },
    });
  }
  const usdInvoiceIds = new Set(
    c.invoices.filter((i) => i.currency === "USD").map((i) => i.id),
  );
  const { sourceIds, touched, retainedSourceUsdDeltas } =
    await persistBookSourcesAndAllocationsTx(tx, {
      supplierId: input.supplierId,
      branchId: input.branchId,
      adoptedBy: owner.id,
      adoptionKeyPrefix: input.requestKey,
      planHash: c.planHash,
      plannedSources: c.sources,
      usdInvoiceIds,
    });
  for (const invoice of c.classify) {
    touched.add(invoice.id);
    const poUsdItems = c.classifyPoUsdPayments.get(invoice.id) ?? [];
    for (const item of poUsdItems) {
      const sourceSnapshot = canonical({
        version: 1,
        purpose: "PURCHASE_USD_INVOICE_SETTLEMENT",
        sourceReceiptId: Number(item.receipt.id),
        sourceAccountingEntryId: Number(item.entry.id),
        settledIqd: item.usdReq.carryingIqd,
        settledUsd: item.usdReq.settledUsd,
        appliedUsdDelta: "0.00",
        entry: item.entry,
        receipt: item.receipt,
        request: item.usdReq,
      });
      const targetSnapshot = canonical({
        purchaseOrderId: item.orderId,
        invoice: {
          ...invoice,
          liabilityClass: "LEGACY_AP",
          paymentGate: "OPEN",
          version: invoice.version + 1,
        },
        amount: item.usdReq.carryingIqd,
        currencyAmount: item.usdReq.settledUsd,
      });
      const poUsdSourceId = extractInsertId(
        await tx.insert(sources).values({
          supplierId: input.supplierId,
          branchId: input.branchId,
          sourceAccountingEntryId: item.entry.id,
          sourceReceiptId: item.receipt.id,
          sourceExchangeTransactionId: null,
          kind: "PAYMENT",
          amount: item.usdReq.carryingIqd,
          sourceSnapshot,
          sourceHash: sha256(sourceSnapshot),
          planHash: c.planHash,
          adoptionKey: `${input.requestKey}:POUSD:${item.entry.id}`,
          adoptedBy: owner.id,
          reversalHistory: "[]",
        }),
      );
      sourceIds.push(poUsdSourceId);
      await tx.insert(allocations).values({
        sourceId: poUsdSourceId,
        supplierInvoiceId: invoice.id,
        openingEntryId: null,
        allocatedAmount: item.usdReq.carryingIqd,
        allocatedCurrencyAmount: item.usdReq.settledUsd,
        targetSnapshot,
        targetHash: sha256(targetSnapshot),
      });
    }
  }
  await refreshTargets(tx, Array.from(touched));
  const resolvedCaseIds: number[] = [];
  const issues = touched.size
    ? await tx
        .select()
        .from(purchaseIntegrityCases)
        .where(
          and(
            eq(purchaseIntegrityCases.supplierId, input.supplierId),
            eq(purchaseIntegrityCases.branchId, input.branchId),
            inArray(
              purchaseIntegrityCases.supplierInvoiceId,
              Array.from(touched),
            ),
            inArray(purchaseIntegrityCases.code, [
              "LEGACY_AP_CLASSIFICATION",
              "LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS",
            ]),
            inArray(purchaseIntegrityCases.status, [
              "OPEN",
              "IN_REVIEW",
              "PENDING_RESOLUTION",
            ]),
          ),
        )
        .orderBy(asc(purchaseIntegrityCases.id))
        .for("update")
    : [];
  for (const issue of issues) {
    if (issue.status === "PENDING_RESOLUTION")
      fail(`قضية ${issue.id} لها قرار حل معلق؛ لا يجوز استبداله ضمن التصحيح`);
    const linked = Array.from(c.links.get(issue.supplierInvoiceId!) ?? []);
    if (linked.length !== 1 || linked[0] !== issue.purchaseOrderId)
      fail("هوية قضية النزاهة لا تطابق هدف التسوية");
    const reason =
      "ثبت أصل ذمة CREDIT وروابط مصادر التسوية الدفترية كاملة بالقيمة الحاكمة مع حفظ الإيصالات والقيود الأصلية؛ أزيل غموض التصنيف والتوزيع دون صرف جديد.";
    await requestPurchaseIntegrityResolutionInTx(
      tx,
      {
        caseId: issue.id,
        requestKey: `BOOK-RESOLVE:${c.planHash.slice(0, 40)}:${issue.id}`,
        reason,
        evidenceReference: `BOOK_FIFO_V1:${c.planHash}:INVOICE:${issue.supplierInvoiceId}:SOURCES_SHA256:${hash(sourceIds)}`,
      },
      actor,
    );
    await decidePurchaseIntegrityResolutionInTx(
      tx,
      {
        caseId: issue.id,
        decisionKey: `BOOK-DECIDE:${c.planHash.slice(0, 40)}:${issue.id}`,
        decision: "APPROVE_RESOLVED",
        reason,
      },
      actor,
    );
    resolvedCaseIds.push(issue.id);
  }
  const safeUsdDelta = contextOptions.strictUsdMatch
    ? money(c.usdDelta)
    : money(
        boundedSupplierUsdDelta(
          c.financial.supplier.currentBalanceUsd,
          c.usdDelta,
        ),
      );
  await adjustSupplierBalanceUsd(
    tx,
    input.supplierId,
    safeUsdDelta.negated(),
  );
  await recordRetainedSourceAppliedUsdTx(
    tx,
    retainedSourceUsdDeltas,
    safeUsdDelta,
  );
  const after = await loadFinancialIdentity(tx, input.supplierId);
  const immutable = (state: typeof after) => ({
    ...state,
    supplier: {
      ...state.supplier,
      currentBalanceUsd: undefined,
      updatedAt: undefined,
    },
  });
  const expectedUsdAfter = contextOptions.strictUsdMatch
    ? money(c.usdAfter)
    : money(c.financial.supplier.currentBalanceUsd).minus(safeUsdDelta);
  if (
    !money(after.supplier.currentBalanceUsd).eq(expectedUsdAfter) ||
    hash(immutable(c.financial)) !== hash(immutable(after))
  )
    fail("تغير أصل نقد أو ذمة أثناء اعتماد الروابط؛ ألغيت المعاملة");
  const result = {
    planHash: c.planHash,
    sourceIds,
    invoiceIds: Array.from(touched),
    usdBefore: c.usdBefore,
    usdAfter: c.usdAfter,
    usdDelta: c.usdDelta,
    replayed: false,
    resolvedCaseIds,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 6500)
    fail("سجل اعتماد التوزيع أكبر من حد التدقيق الآمن");
  await logAuditTx(tx, actor, {
    action: ACTION,
    entityType: "supplierBookSettlement",
    entityId,
    oldValue: { financialHash: hash(c.financial) },
    newValue: result,
  });
  enqueueFinancialRefresh(tx, input.branchId);
  return result;
}

/** All requested supplier scopes commit together; failure in the last scope rolls back the first. */
export async function adoptSupplierBookSettlementBatch(
  input: {
    requestKey: string;
    plans: Array<{
      supplierId: number;
      branchId: number;
      expectedPlanHash: string;
    }>;
  },
  actor: Actor,
) {
  if (
    !/^[A-Za-z0-9:_-]{8,60}$/.test(input.requestKey) ||
    !input.plans.length ||
    input.plans.length > 10 ||
    new Set(input.plans.map((p) => `${p.supplierId}:${p.branchId}`)).size !==
      input.plans.length
  )
    fail("نطاق دفعة اعتماد الروابط غير صالح");
  const sorted = [...input.plans].sort(
    (a, b) => a.supplierId - b.supplierId || a.branchId - b.branchId,
  );
  const inputHash = hash({ requestKey: input.requestKey, plans: sorted });
  return withGovernanceTx(async (tx) => {
    const entityId = auditEntity(`BSA-BATCH:${input.requestKey}`);
    const prior = await tx
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, `${ACTION}.batch`),
          eq(auditLogs.entityType, "supplierBookSettlement"),
          eq(auditLogs.entityId, entityId),
        ),
      );
    if (
      prior.length !== 0 &&
      (prior.length !== 1 ||
        (prior[0].newValue as { inputHash?: string })?.inputHash !== inputHash)
    )
      fail("مفتاح الدفعة مكرر ببصمة أخرى");
    const results = [];
    for (const plan of sorted)
      results.push({
        ...(await adoptSupplierBookSettlementInTx(
          tx,
          {
            ...plan,
            requestKey: `BATCH:${hash({ requestKey: input.requestKey, supplierId: plan.supplierId, branchId: plan.branchId })}`,
          },
          actor,
        )),
        supplierId: plan.supplierId,
        branchId: plan.branchId,
      });
    if (prior.length && results.some((r) => !r.replayed))
      fail("سجل الدفعة لا يطابق اعتماد جميع نطاقاتها");
    if (!prior.length)
      await logAuditTx(tx, actor, {
        action: `${ACTION}.batch`,
        entityType: "supplierBookSettlement",
        entityId,
        newValue: {
          inputHash,
          scopeCount: results.length,
          sourceCount: results.reduce((n, r) => n + r.sourceIds.length, 0),
          invoiceCount: results.reduce((n, r) => n + r.invoiceIds.length, 0),
        },
      });
    return { inputHash, results, replayed: prior.length === 1 };
  });
}

async function loadFinancialIdentity(tx: Tx, supplierId: number) {
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, supplierId));
  const entries = await tx
    .select()
    .from(accountingEntries)
    .where(eq(accountingEntries.supplierId, supplierId))
    .orderBy(asc(accountingEntries.id));
  const originalReceipts = await tx
    .select()
    .from(receipts)
    .where(
      and(eq(receipts.partyType, "SUPPLIER"), eq(receipts.partyId, supplierId)),
    )
    .orderBy(asc(receipts.id));
  const exchanges = await tx
    .select()
    .from(exchangeTransactions)
    .where(eq(exchangeTransactions.supplierId, supplierId))
    .orderBy(asc(exchangeTransactions.id));
  const formal = await tx
    .select()
    .from(purchaseReturns)
    .where(eq(purchaseReturns.supplierId, supplierId));
  const ids = formal.map((r) => r.id);
  const reversed = ids.length
    ? await tx
        .select()
        .from(purchaseReturnReversals)
        .where(inArray(purchaseReturnReversals.purchaseReturnId, ids))
    : [];
  return {
    supplier,
    entries,
    receipts: originalReceipts,
    exchanges,
    formal,
    reversed,
  };
}

/** Internal companion to the ORIGINAL reversal, under the same exclusive governance transaction. */
export async function unapplySupplierBookSettlementSourceTx(
  tx: Tx,
  input: {
    sourceAccountingEntryId?: number;
    sourceReceiptId?: number;
    sourceExchangeTransactionId?: number;
    amount?: string;
    reversalKey: string;
  },
  actor: Actor,
): Promise<{ usdUndo: string }> {
  const identity = [
    input.sourceAccountingEntryId,
    input.sourceReceiptId,
    input.sourceExchangeTransactionId,
  ].filter((n) => n !== undefined);
  if (
    identity.length !== 1 ||
    !Number.isSafeInteger(identity[0]) ||
    identity[0]! <= 0 ||
    !input.reversalKey.trim() ||
    input.reversalKey.length > 160
  )
    fail("هوية مصدر العكس غير صالحة");
  const where =
    input.sourceAccountingEntryId !== undefined
      ? eq(sources.sourceAccountingEntryId, input.sourceAccountingEntryId)
      : input.sourceReceiptId !== undefined
        ? eq(sources.sourceReceiptId, input.sourceReceiptId)
        : eq(
            sources.sourceExchangeTransactionId,
            input.sourceExchangeTransactionId!,
          );
  const [source] = await tx.select().from(sources).where(where).for("update");
  if (!source) return { usdUndo: "0.00" };
  if (sha256(source.sourceSnapshot) !== source.sourceHash)
    fail("تلفت بصمة مصدر الربط الدفتري");
  const history = JSON.parse(source.reversalHistory) as {
    key: string;
    amount: string;
  }[];
  const prior = history.find((h) => h.key === input.reversalKey);
  if (prior) {
    if (input.amount !== undefined && !money(prior.amount).eq(input.amount))
      fail("مفتاح العكس مكرر بمبلغ مختلف");
    return { usdUndo: "0.00" };
  }
  const amount =
    input.amount === undefined
      ? money(source.amount).minus(source.reversedAmount)
      : money(input.amount);
  if (
    !amount.gt(0) ||
    amount.gt(money(source.amount).minus(source.reversedAmount))
  )
    fail("مبلغ العكس يتجاوز الباقي من المصدر");
  const rows = await tx
    .select()
    .from(allocations)
    .where(eq(allocations.sourceId, source.id))
    .orderBy(asc(allocations.id))
    .for("update");
  const advance =
    isPurchaseAdvanceSnapshot(source.sourceSnapshot) ||
    isOnAccountRetainedSnapshot(source.sourceSnapshot) ||
    (source.kind === "CREDIT" &&
      isExceptionReturnCreditSnapshot(source.sourceSnapshot));
  const unusedAdvance = advance
    ? money(purchaseAdvanceAvailableAmount(source, rows))
    : money(0);
  if (
    (!advance &&
      !rows
        .reduce((s, a) => s.plus(a.allocatedAmount), money(0))
        .eq(source.amount)) ||
    (!advance &&
      !rows
        .reduce((s, a) => s.plus(a.reversedAmount), money(0))
        .eq(source.reversedAmount)) ||
    rows.some((a) => sha256(a.targetSnapshot) !== a.targetHash)
  )
    fail("تعارض مجموع تخصيصات المصدر أو بصماتها");
  // An explicit advance refunds its unused money first, then releases invoice allocations.
  let left = amount.minus(Decimal.min(amount, unusedAdvance));
  let usdUndo = money(0);
  let priorReversedUsd = money(0);
  for (const row of rows) {
    const target = JSON.parse(row.targetSnapshot) as {
      invoice?: { currency?: string };
    };
    if (target.invoice?.currency === "USD") {
      priorReversedUsd = priorReversedUsd.plus(row.reversedCurrencyAmount);
    }
  }
  const touched = new Set<number>();
  for (const row of [...rows].reverse()) {
    if (left.isZero()) break;
    const available = money(row.allocatedAmount).minus(row.reversedAmount);
    const undo = Decimal.min(left, available);
    if (!undo.gt(0)) continue;
    const totalUndo = money(row.reversedAmount).plus(undo);
    const currency = totalUndo.eq(row.allocatedAmount)
      ? money(row.allocatedCurrencyAmount)
      : round2(
          money(row.allocatedCurrencyAmount)
            .mul(totalUndo)
            .div(row.allocatedAmount),
        );
    const target = JSON.parse(row.targetSnapshot) as {
      invoice?: { currency?: string };
    };
    if (target.invoice?.currency === "USD")
      usdUndo = usdUndo.plus(currency.minus(row.reversedCurrencyAmount));
    await tx
      .update(allocations)
      .set({
        reversedAmount: toDbMoney(totalUndo),
        reversedCurrencyAmount: toDbMoney(currency),
      })
      .where(eq(allocations.id, row.id));
    if (row.supplierInvoiceId) touched.add(row.supplierInvoiceId);
    left = left.minus(undo);
  }
  if (!left.isZero()) fail("لم تغط تخصيصات المصدر مبلغ العكس");
  const parsedSourceSnapshot = JSON.parse(source.sourceSnapshot) as {
    appliedUsdDelta?: unknown;
  } | null;
  if (typeof parsedSourceSnapshot?.appliedUsdDelta === "string") {
    const remainingAppliedUsd = Decimal.max(
      0,
      money(parsedSourceSnapshot.appliedUsdDelta).minus(priorReversedUsd),
    );
    usdUndo = Decimal.min(usdUndo, remainingAppliedUsd);
  }
  const totalReversed = money(source.reversedAmount).plus(amount);
  await tx
    .update(sources)
    .set({
      reversedAmount: toDbMoney(totalReversed),
      status: totalReversed.eq(source.amount)
        ? "REVERSED"
        : "PARTIALLY_REVERSED",
      version: source.version + 1,
      reversalHistory: canonical([
        ...history,
        { key: input.reversalKey, amount: toDbMoney(amount) },
      ]),
    })
    .where(eq(sources.id, source.id));
  await refreshTargets(tx, Array.from(touched));
  await adjustSupplierBalanceUsd(tx, source.supplierId, usdUndo);
  await logAuditTx(tx, actor, {
    action: "supplier.bookSettlement.unapply",
    entityType: "supplierBookSettlementSource",
    entityId: String(source.id),
    oldValue: { reversedAmount: source.reversedAmount },
    newValue: {
      reversedAmount: toDbMoney(totalReversed),
      reversalKey: input.reversalKey,
    },
  });
  enqueueFinancialRefresh(tx, source.branchId);
  return { usdUndo: toDbMoney(usdUndo) };
}

/**
 * استهلاك الفائض الدفتري غير المخصّص (وسندات الصرف الحرة غير المعتمدة كسلف مقفلة)
 * تلقائياً لتغطية الفواتير الآجلة المفتوحة (`CREDIT`) دون المساس بـ `LEGACY_UNKNOWN`.
 */
export async function consumeRetainedSupplierBookExcessTx(
  tx: Tx,
  supplierId: number,
  actor: Actor,
  options?: { branchId?: number },
): Promise<{
  settledInvoicesCount: number;
  settledAmount: string;
  settledInvoiceIds: number[];
}> {
  // الترتيب القانوني الصارم: purchaseOrders -> suppliers -> supplierInvoices -> sources.
  await tx
    .select({ id: purchaseOrders.id })
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.supplierId, supplierId),
        inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
        ...(options?.branchId != null
          ? [eq(purchaseOrders.branchId, options.branchId)]
          : []),
      ),
    )
    .orderBy(asc(purchaseOrders.id))
    .for("update");
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, supplierId))
    .for("update");
  if (!supplier || supplier.supplierKind !== "REGULAR") {
    return { settledInvoicesCount: 0, settledAmount: "0.00", settledInvoiceIds: [] };
  }
  const openInvoices = await tx
    .select({ id: supplierInvoices.id, branchId: supplierInvoices.branchId })
    .from(supplierInvoices)
    .where(
      and(
        eq(supplierInvoices.supplierId, supplierId),
        eq(supplierInvoices.status, "POSTED"),
        eq(supplierInvoices.paymentGate, "OPEN"),
        inArray(supplierInvoices.liabilityClass, ["NATIVE_AP", "LEGACY_AP"]),
        ...(options?.branchId != null
          ? [eq(supplierInvoices.branchId, options.branchId)]
          : []),
      ),
    )
    .orderBy(asc(supplierInvoices.id))
    .for("update");
  if (!openInvoices.length) {
    return { settledInvoicesCount: 0, settledAmount: "0.00", settledInvoiceIds: [] };
  }
  const lockedSources = await tx
    .select()
    .from(sources)
    .where(
      and(
        eq(sources.supplierId, supplierId),
        ...(options?.branchId != null ? [eq(sources.branchId, options.branchId)] : []),
      ),
    )
    .orderBy(asc(sources.id))
    .for("update");
  const retainedOnAccount = lockedSources.filter(
    (s) =>
      isOnAccountRetainedSnapshot(s.sourceSnapshot) &&
      !isPurchaseAdvanceSnapshot(s.sourceSnapshot) &&
      !isExceptionReturnCreditSnapshot(s.sourceSnapshot),
  );
  if (!retainedOnAccount.length) {
    return { settledInvoicesCount: 0, settledAmount: "0.00", settledInvoiceIds: [] };
  }
  const retainedAllocations = await tx
    .select()
    .from(allocations)
    .where(
      inArray(
        allocations.sourceId,
        retainedOnAccount.map((s) => s.id),
      ),
    );
  const usableRetainedSources = retainedOnAccount.filter((src) =>
    money(
      purchaseAdvanceAvailableAmount(
        src,
        retainedAllocations.filter((a) => a.sourceId === src.id),
      ),
    ).gt(0),
  );
  if (!usableRetainedSources.length) {
    return { settledInvoicesCount: 0, settledAmount: "0.00", settledInvoiceIds: [] };
  }
  const supplierBranchRows = await tx
    .select({ branchId: supplierInvoices.branchId })
    .from(supplierInvoices)
    .where(eq(supplierInvoices.supplierId, supplierId));
  const entryBranchRows = await tx
    .select({ branchId: accountingEntries.branchId })
    .from(accountingEntries)
    .where(eq(accountingEntries.supplierId, supplierId));
  const manualBranchRows = await tx
    .select({
      branchId: sql<number | null>`COALESCE(${journalLines.branchId}, ${journalEntries.branchId})`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalId))
    .where(
      and(
        eq(journalLines.supplierId, supplierId),
        inArray(journalLines.role, ["AP", "ACCOUNTS_PAYABLE"]),
        eq(journalEntries.status, "POSTED"),
        eq(journalEntries.postingProfile, "MANUAL_JOURNAL"),
      ),
    );
  const supplierBranches = new Set<number>([
    ...supplierBranchRows.map((r) => Number(r.branchId)),
    ...entryBranchRows.filter((r) => r.branchId != null).map((r) => Number(r.branchId)),
    ...manualBranchRows.filter((r) => r.branchId != null).map((r) => Number(r.branchId)),
  ]);
  const branchIds = Array.from(new Set(openInvoices.map((i) => Number(i.branchId))));
  let totalSettled = money(0);
  const touchedAll = new Set<number>();

  for (const branchId of branchIds) {
    if (supplierBranches.size !== 1 || !supplierBranches.has(branchId)) continue;
    const c = await loadContext(
      tx,
      { supplierId, branchId },
      { onAccountVoucher: true, strictUsdMatch: false, retainedExcessOnly: true },
    );
    const actionable = c.sources.filter(
      (s) => s.retainedSourceId != null && s.allocations.length > 0,
    );
    if (!actionable.length) continue;

    const usdInvoiceIds = new Set(
      c.invoices.filter((i) => i.currency === "USD").map((i) => i.id),
    );
    const {
      touched,
      settledAmount: branchSettled,
      usdDelta: branchUsdDelta,
      retainedSourceUsdDeltas,
    } = await persistBookSourcesAndAllocationsTx(tx, {
      supplierId,
      branchId,
      adoptedBy: actor.userId,
      adoptionKeyPrefix: `AUTO-EXCESS:${supplierId}:${branchId}:${c.planHash.slice(0, 24)}`,
      planHash: c.planHash,
      plannedSources: actionable,
      usdInvoiceIds,
    });
    for (const id of Array.from(touched)) touchedAll.add(id);

    if (touched.size > 0) {
      await refreshTargets(tx, Array.from(touched));
      const safeUsd = money(
        boundedSupplierUsdDelta(c.financial.supplier.currentBalanceUsd, toDbMoney(branchUsdDelta)),
      );
      if (safeUsd.gt(0)) {
        await adjustSupplierBalanceUsd(tx, supplierId, safeUsd.negated());
        await recordRetainedSourceAppliedUsdTx(
          tx,
          retainedSourceUsdDeltas,
          safeUsd,
        );
      }
      await logAuditTx(tx, actor, {
        action: "supplier.bookSettlement.consumeExcess",
        entityType: "supplier",
        entityId: String(supplierId),
        branchId,
        newValue: {
          settledAmount: toDbMoney(branchSettled),
          invoiceIds: Array.from(touched),
          usdReduced: toDbMoney(safeUsd),
        },
      });
      totalSettled = totalSettled.plus(branchSettled);
      enqueueFinancialRefresh(tx, branchId);
    }
  }

  return {
    settledInvoicesCount: touchedAll.size,
    settledAmount: toDbMoney(totalSettled),
    settledInvoiceIds: Array.from(touchedAll),
  };
}
