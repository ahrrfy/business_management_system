import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import * as audit from "../auditService";
import { openPurchaseIntegrityCase } from "../purchase/integrityCases";
import { withGovernanceTx } from "../tx";
import { money, toDbMoney } from "../money";
import {
  adoptSupplierBookSettlement,
  adoptSupplierBookSettlementBatch,
  consumeRetainedSupplierBookExcessTx,
  hasSupplierBookSettlementScopeTx,
  prepareSupplierBookExchangeTx,
  prepareSupplierBookVoucherTx,
  previewSupplierBookSettlement,
  unapplySupplierBookSettlementSourceTx,
  buildSupplierBookFifo,
} from "../purchase/supplierBookSettlement";
import { applyExchangeAccountSettlementTx } from "../exchange/supplierInvoiceSettlement";
import { loadPurchaseSettlements } from "../purchase/settlementProjection";
import { settlePurchaseUsdDirect } from "../purchase/usdSettlement";
import { approveVoucher, cancelVoucher, createVoucher } from "../voucherService";
import { withTx } from "../tx";
import { randomUUID } from "node:crypto";
import { getAPAging } from "../reports/apAging";
import { getArApAgingDetail } from "../reportsAgingDetailService";
const db = () => getDb()!;
const actor = { userId: 9, branchId: 1, role: "manager" };
beforeEach(async () => {
  vi.restoreAllMocks();
  await db()
    .insert(s.branches)
    .values({ id: 1, name: "MAIN", code: "MAIN", type: "MAIN" });
  await db()
    .insert(s.users)
    .values([
      {
        id: 7,
        openId: "book-maker",
        name: "Maker",
        role: "accountant",
        branchId: 1,
      },
      {
        id: 9,
        openId: "book-owner",
        name: "Owner",
        role: "manager",
        branchId: 1,
        isOwner: true,
      },
    ]);
});
async function fixture(
  options: {
    total?: string;
    opening?: string;
    payment?: string;
    credit?: string;
    usd?: boolean;
  } = {},
) {
  const total = options.total ?? "100.00",
    opening = options.opening ?? "30.00",
    payment = options.payment ?? "80.00",
    credit = options.credit ?? "0.00";
  const balance = toDbMoney(
    money(total).plus(opening).minus(payment).minus(credit),
  );
  await db()
    .insert(s.suppliers)
    .values({
      id: 1,
      name: "Book Supplier",
      currentBalance: balance,
      currentBalanceUsd: options.usd ? "1.00" : "0.00",
    });
  await db()
    .insert(s.purchaseOrders)
    .values({
      id: 1,
      poNumber: "BOOK-PO",
      supplierId: 1,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: total,
      total,
      paidAmount: "0.00",
      orderDate: new Date("2026-01-02T00:00:00Z"),
      agreedCurrency: options.usd ? "USD" : "IQD",
      usdTotal: options.usd ? "1.00" : null,
      agreedRate: options.usd ? "1450.1200" : null,
    });
  const postingEntryId = extractInsertId(
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "PURCHASE",
        entryDate: new Date("2026-01-02T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 1,
        amount: total,
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
  );
  await db()
    .insert(s.supplierInvoices)
    .values({
      id: 1,
      invoiceNumber: "BOOK-SIN",
      clientRequestId: "BOOK-INVOICE",
      origin: "LEGACY",
      liabilityClass: "LEGACY_UNKNOWN",
      paymentGate: "BLOCKED_REVIEW",
      legacyPurchaseOrderId: 1,
      supplierId: 1,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-01-02",
      currency: options.usd ? "USD" : "IQD",
      agreedRate: options.usd ? "1450.1200" : null,
      usdTotal: options.usd ? "1.00" : null,
      subtotal: total,
      totalAmount: total,
      payloadCanonical: "{}",
      payloadHash: "a".repeat(64),
      evidenceType: "LEGACY_LEDGER",
      legacySettlementEvidenceHash: "b".repeat(64),
      postingEntryId,
    });
  if (money(opening).gt(0))
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "OPENING",
        entryDate: new Date("2026-01-01T00:00:00Z"),
        supplierId: 1,
        branchId: null,
        amount: opening,
        createdBy: 7,
      });
  const receiptId = extractInsertId(
    await db()
      .insert(s.receipts)
      .values({
        direction: "OUT",
        branchId: 1,
        amount: payment,
        paymentMethod: "CARD",
        partyType: "SUPPLIER",
        partyId: 1,
        voucherNumber: "BOOK-PV",
        voucherDate: new Date("2026-01-03T00:00:00Z"),
        createdBy: 7,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: 9,
        approvedAt: new Date("2026-01-03T00:00:00Z"),
      }),
  );
  const entryId = extractInsertId(
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-01-03T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        receiptId,
        amount: payment,
        paymentMethod: "CARD",
        createdBy: 7,
      }),
  );
  if (money(credit).gt(0))
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "RETURN",
        entryDate: new Date("2026-01-04T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        amount: toDbMoney(money(credit).negated()),
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      });
  return { entryId, receiptId, balance };
}
async function adopt(key = "BOOK-TEST-ADOPT") {
  const proposal = await previewSupplierBookSettlement({
    supplierId: 1,
    branchId: 1,
  });
  return {
    proposal,
    result: await adoptSupplierBookSettlement(
      {
        supplierId: 1,
        branchId: 1,
        requestKey: key,
        expectedPlanHash: proposal.planHash,
      },
      actor,
    ),
  };
}
async function originals() {
  return {
    suppliers: (await db().select().from(s.suppliers)).map((r) => ({
      ...r,
      currentBalanceUsd: undefined,
      updatedAt: undefined,
    })),
    entries: await db().select().from(s.accountingEntries),
    receipts: await db().select().from(s.receipts),
    payments: await db().select().from(s.supplierPayments),
  };
}

describe("owned full-source supplier book settlement", () => {
  it("uses BOOK projection in aging detail without creating payments or changing allocations", async () => {
    await fixture({ opening: "0.00", total: "100.00", payment: "60.00" });
    await adopt();
    const before = await originals();
    const allocationRows = await db().select().from(s.supplierBookSettlementAllocations);
    const summary = await getAPAging({ branchId: 1 });
    const detail = await getArApAgingDetail({ side: "AP", branchId: 1 });
    expect(detail.totals.unpaid).toBe("40.00");
    expect(detail.totals.unpaid).toBe(summary[0].unpaidTotal);
    expect(detail.rows).toMatchObject([{ id: 1, unpaid: "40.00" }]);
    expect(await originals()).toEqual(before);
    expect(await db().select().from(s.supplierBookSettlementAllocations)).toEqual(allocationRows);

    await db().update(s.suppliers).set({ isActive: false }).where(eq(s.suppliers.id, 1));
    const inactiveBefore = await originals();
    for (const branchId of [1, undefined]) {
      const inactiveSummary = await getAPAging({ branchId });
      const inactiveDetail = await getArApAgingDetail({ side: "AP", branchId });
      expect(inactiveSummary.find(row => row.supplierId === 1)?.unpaidTotal).toBe("40.00");
      expect(inactiveDetail.totals).toMatchObject({ unpaid: "40.00", unallocatedCredit: "0.00" });
      expect(inactiveDetail.rows).toMatchObject([{ id: 1, unpaid: "40.00" }]);
    }
    expect(await originals()).toEqual(inactiveBefore);
    expect(await db().select().from(s.supplierBookSettlementAllocations)).toEqual(allocationRows);
  });
  it("replays maximum accepted scope request keys within the persisted audit width", async () => {
    await fixture();
    const p = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    const request = {
      supplierId: 1,
      branchId: 1,
      requestKey: "K".repeat(80),
      expectedPlanHash: p.planHash,
    };
    const applied = await adoptSupplierBookSettlement(request, actor);
    expect((await adoptSupplierBookSettlement(request, actor)).replayed).toBe(
      true,
    );
    expect(applied.sourceIds).toHaveLength(1);
    const records = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "supplier.bookSettlement.adopt"));
    expect(records).toHaveLength(1);
    expect(records[0].entityId!.length).toBeLessThanOrEqual(50);
  });
  it("bounds batch audit identifiers and case evidence for thirty real bigint source identities", async () => {
    await fixture({ total: "100.00", opening: "0.00", payment: "1.00" });
    await db()
      .insert(s.receipts)
      .values(
        Array.from({ length: 29 }, (_, i) => ({
          branchId: 1,
          direction: "OUT" as const,
          partyType: "SUPPLIER" as const,
          partyId: 1,
          amount: "1.00",
          paymentMethod: "CARD" as const,
          voucherNumber: `BOOK-LARGE-${i}`,
          voucherDate: new Date("2026-01-03T00:00:00Z"),
          status: "COMPLETED" as const,
          approvalStatus: "APPROVED" as const,
          createdBy: 7,
          approvedBy: 9,
        })),
      );
    const extra = (await db().select().from(s.receipts)).filter((r) =>
      r.voucherNumber?.startsWith("BOOK-LARGE-"),
    );
    await db()
      .insert(s.accountingEntries)
      .values(
        extra.map((r) => ({
          entryType: "PAYMENT_OUT" as const,
          supplierId: 1,
          branchId: 1,
          receiptId: r.id,
          amount: "1.00",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          createdBy: 7,
        })),
      );
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "70.00" })
      .where(eq(s.suppliers.id, 1));
    // Isolated test DB only: real bigint IDs exercise the external 500-character evidence contract.
    await db().execute(
      sql`ALTER TABLE supplierBookSettlementSources AUTO_INCREMENT = 1000000000000`,
    );
    const issue = await openPurchaseIntegrityCase(
      {
        caseKey: "BOOK-LARGE-CASE",
        branchId: 1,
        supplierId: 1,
        purchaseOrderId: 1,
        supplierInvoiceId: 1,
        code: "LEGACY_AP_CLASSIFICATION",
        severity: "HIGH",
        title: "Legacy classification",
        description: "Original purchase proof",
        reason: "Source evidence",
        evidence: { invoiceId: 1 },
      },
      actor,
    );
    const p = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    const request = {
      requestKey: "B".repeat(60),
      plans: [{ supplierId: 1, branchId: 1, expectedPlanHash: p.planHash }],
    };
    const result = await adoptSupplierBookSettlementBatch(request, actor);
    expect(result.results[0].sourceIds).toHaveLength(30);
    expect(result.results[0].resolvedCaseIds).toEqual([issue.caseId]);
    expect(
      (await adoptSupplierBookSettlementBatch(request, actor)).replayed,
    ).toBe(true);
    const [closed] = await db().select().from(s.purchaseIntegrityCases);
    expect(closed.status).toBe("RESOLVED");
    expect(closed.resolutionEvidenceReference!.length).toBeLessThanOrEqual(500);
    expect(closed.resolutionEvidenceReference).toContain("SOURCES_SHA256:");
  });
  it("automatically splits a real CARD source over opening and legacy invoice without a fabricated bank reference or cash/AP", async () => {
    await fixture();
    const issue = await openPurchaseIntegrityCase(
      {
        caseKey: "BOOK-CLASSIFY-CASE",
        branchId: 1,
        supplierId: 1,
        purchaseOrderId: 1,
        supplierInvoiceId: 1,
        code: "LEGACY_AP_CLASSIFICATION",
        severity: "HIGH",
        title: "Legacy AP classification",
        description:
          "An existing CREDIT purchase has a matching original liability entry",
        reason: "Historical proof needs classification",
        evidence: { invoiceId: 1 },
      },
      actor,
    );
    const before = await originals();
    const { proposal, result } = await adopt();
    expect(proposal.sources).toHaveLength(1);
    expect(
      proposal.sources[0].allocations.map((a) => [
        a.openingEntryId != null ? "OPENING" : "INVOICE",
        a.amount,
      ]),
    ).toEqual([
      ["OPENING", "30.00"],
      ["INVOICE", "50.00"],
    ]);
    expect(await originals()).toEqual(before);
    const [invoice] = await db().select().from(s.supplierInvoices);
    expect(invoice.liabilityClass).toBe("LEGACY_AP");
    expect(invoice.legacySettledAmount).toBe("0.00");
    expect(invoice.paymentGate).toBe("OPEN");
    expect(result.resolvedCaseIds).toEqual([issue.caseId]);
    expect((await db().select().from(s.purchaseIntegrityCases))[0].status).toBe(
      "RESOLVED",
    );
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "50.00",
    );
    const snapshot = await db().select().from(s.supplierBookSettlementSources);
    expect(
      JSON.parse(snapshot[0].sourceSnapshot).receipt.referenceNumber,
    ).toBeNull();
    const replay = await adoptSupplierBookSettlement(
      {
        supplierId: 1,
        branchId: 1,
        requestKey: "BOOK-TEST-ADOPT",
        expectedPlanHash: proposal.planHash,
      },
      actor,
    );
    expect(replay).toEqual({ ...result, replayed: true });
    expect(await db().select().from(s.supplierBookSettlementSources)).toEqual(
      snapshot,
    );
    expect(await originals()).toEqual(before);
  });
  it("automatically applies a prior proved account payment only when the new supplier voucher is approved", async () => {
    const prior = await fixture({
      total: "100000.00",
      opening: "0.00",
      payment: "20000.00",
    });
    const earlier = new Date("2026-01-01T00:00:00Z");
    await db()
      .update(s.accountingEntries)
      .set({ entryDate: earlier })
      .where(eq(s.accountingEntries.id, prior.entryId));
    await db()
      .update(s.receipts)
      .set({ voucherDate: earlier })
      .where(eq(s.receipts.id, prior.receiptId));
    const result = await createVoucher(
      {
        voucherType: "PAYMENT",
        branchId: 1,
        partyType: "SUPPLIER",
        partyId: 1,
        paymentMethod: "CARD",
        amount: "30000.00",
        cardLastFour: "1234",
        referenceNumber: "BOOK-CURRENT-ACCOUNT-CARD",
        description: "دفعة حساب المورد",
        clientRequestId: "book-current-account-card-request",
      },
      { userId: 7, branchId: 1, role: "accountant" },
    );
    expect(result.approvalStatus).toBe("PENDING_APPROVAL");
    expect(
      await db().select().from(s.supplierBookSettlementSources),
    ).toHaveLength(0);
    expect((await db().select().from(s.suppliers))[0].currentBalance).toBe(
      "80000.00",
    );
    await approveVoucher(result.receiptId, actor);
    expect((await db().select().from(s.suppliers))[0].currentBalance).toBe(
      "50000.00",
    );
    expect(await db().select().from(s.supplierBookSettlementSources)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceReceiptId: prior.receiptId,
          amount: "20000.00",
        }),
        expect.objectContaining({
          sourceReceiptId: result.receiptId,
          amount: "30000.00",
        }),
      ]),
    );
  });

  it("retains a proved USD return on a paid legacy invoice as an account credit without rewriting its payment", async () => {
    await fixture({
      total: "1450.12",
      opening: "0.00",
      payment: "1450.12",
      usd: true,
    });
    await adopt();
    const [paid] = await db().select().from(s.supplierInvoices);
    const [order] = await db().select().from(s.purchaseOrders);
    const secondOrder = extractInsertId(
      await db()
        .insert(s.purchaseOrders)
        .values({
          ...order,
          id: 2,
          poNumber: "BOOK-PO-OPEN",
          paidAmount: "0.00",
          paidUsd: "0.00",
        }),
    );
    const purchase = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PURCHASE",
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: secondOrder,
        entryDate: new Date("2026-01-02T00:00:00Z"),
        amount: "1450.12",
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
    );
    await db()
      .insert(s.supplierInvoices)
      .values({
        ...paid,
        id: 2,
        invoiceNumber: "BOOK-OPEN-USD",
        clientRequestId: "BOOK-OPEN-USD",
        legacyPurchaseOrderId: secondOrder,
        postingEntryId: purchase,
        paymentGate: "OPEN",
      });
    const returnEntryId = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "RETURN",
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: order.id,
        entryDate: new Date("2026-01-04T00:00:00Z"),
        amount: "-145.01",
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
    );
    const returnId = extractInsertId(
      await db().insert(s.purchaseReturns).values({
        returnNumber: "BOOK-PAID-USD-RETURN",
        clientRequestId: "BOOK-PAID-USD-RETURN",
        origin: "LEGACY",
        purchaseOrderId: order.id,
        supplierId: 1,
        branchId: 1,
        settlement: "CREDIT",
        netAmount: "145.01",
        totalAmount: "145.01",
        creditOffsetAmount: "145.01",
        accountingEntryId: returnEntryId,
        createdBy: 7,
        createdByNameSnapshot: "Maker",
      }),
    );
    await db()
      .update(s.purchaseOrders)
      .set({ returnedUsd: "0.10" })
      .where(eq(s.purchaseOrders.id, order.id));
    await db()
      .update(s.suppliers)
      .set({
        currentBalance: "1305.11",
        currentBalanceUsd: "0.90",
      })
      .where(eq(s.suppliers.id, 1));

    const before = await originals();
    const plan = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    expect(plan.retainedReturnCredits).toEqual([
      { invoiceId: 1, returnIds: [returnId], iqd: "145.01", usd: "0.10" },
    ]);
    expect(plan.usdBefore).toBe("0.90");
    await expect(
      withGovernanceTx((tx) =>
        prepareSupplierBookVoucherTx(
          tx,
          {
            supplierId: 1,
            branchId: 1,
            amount: "500.00",
            voucherDate: "2026-01-05",
          },
          actor,
        ),
      ),
    ).resolves.toMatchObject({ mode: "BOOK", amount: "500.00" });
    expect(await originals()).toEqual(before);

    // Same totals are not enough: remove the ledger classification proof.
    await db()
      .update(s.accountingEntries)
      .set({ purchaseLiabilityAccount: null })
      .where(eq(s.accountingEntries.id, returnEntryId));
    await expect(
      previewSupplierBookSettlement({ supplierId: 1, branchId: 1 }),
    ).rejects.toThrow(/تجاوزت تسويات الفاتورة/);
  });

  it("separates unbound credit and allows an exact zero USD book residual without a tender payment", async () => {
    await fixture({
      opening: "0.00",
      total: "1450.12",
      payment: "1449.28",
      credit: "0.84",
      usd: true,
    });
    const before = await originals();
    await adopt();
    const source = await db().select().from(s.supplierBookSettlementSources);
    const rows = await db().select().from(s.supplierBookSettlementAllocations);
    const credit = source.find((r) => r.kind === "CREDIT")!;
    expect(
      rows.find((r) => r.sourceId === credit.id)?.allocatedCurrencyAmount,
    ).toBe("0.00");
    expect((await db().select().from(s.supplierInvoices))[0].paymentGate).toBe(
      "SETTLED",
    );
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "1449.28",
    );
    expect((await db().select().from(s.purchaseOrders))[0].paidUsd).toBe(
      "1.00",
    );
    expect((await db().select().from(s.suppliers))[0].currentBalanceUsd).toBe(
      "0.00",
    );
    expect(await originals()).toEqual(before);
    const order = (await db().select().from(s.purchaseOrders))[0];
    const projection = (await loadPurchaseSettlements(db(), [order])).get(1)!;
    expect(projection.remainingAmountIqd).toBe("0.00");
    expect(projection.returnedAmountIqd).toBe("0.84");
    expect(projection.returnedAmountCurrency).toBe("0.00");
    const paidSource = source.find((r) => r.kind === "PAYMENT")!;
    await withGovernanceTx((tx) =>
      unapplySupplierBookSettlementSourceTx(
        tx,
        {
          sourceAccountingEntryId: paidSource.sourceAccountingEntryId,
          amount: "700.00",
          reversalKey: "BOOK-USD-UNDO-PART",
        },
        actor,
      ),
    );
    expect((await db().select().from(s.suppliers))[0].currentBalanceUsd).toBe(
      "0.48",
    );
    await withGovernanceTx((tx) =>
      unapplySupplierBookSettlementSourceTx(
        tx,
        {
          sourceAccountingEntryId: paidSource.sourceAccountingEntryId,
          amount: "749.28",
          reversalKey: "BOOK-USD-UNDO-FULL",
        },
        actor,
      ),
    );
    expect((await db().select().from(s.suppliers))[0].currentBalanceUsd).toBe(
      "1.00",
    );
  });
  it("rejects changed source proof and an impersonated owner before writing allocations", async () => {
    const { entryId } = await fixture();
    const p = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    await expect(
      adoptSupplierBookSettlement(
        {
          supplierId: 1,
          branchId: 1,
          requestKey: "BOOK-STALE-OWNER",
          expectedPlanHash: p.planHash,
        },
        { ...actor, userId: 7 },
      ),
    ).rejects.toThrow();
    await db()
      .update(s.accountingEntries)
      .set({ notes: "changed source" })
      .where(eq(s.accountingEntries.id, entryId));
    await expect(
      adoptSupplierBookSettlement(
        {
          supplierId: 1,
          branchId: 1,
          requestKey: "BOOK-STALE-OWNER",
          expectedPlanHash: p.planHash,
        },
        actor,
      ),
    ).rejects.toThrow(/تغير/);
    expect(
      await db().select().from(s.supplierBookSettlementSources),
    ).toHaveLength(0);
    expect(
      (await db().select().from(s.supplierInvoices))[0].liabilityClass,
    ).toBe("LEGACY_UNKNOWN");
  });
  it("rolls back classification, source ownership, allocations and caches if the final audit fails", async () => {
    await fixture();
    const p = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    const before = await originals();
    const real = audit.logAuditTx;
    vi.spyOn(audit, "logAuditTx").mockImplementation(async (...args) => {
      if (args[2].action === "supplier.bookSettlement.adopt")
        throw new Error("audit failed");
      return real(...args);
    });
    await expect(
      adoptSupplierBookSettlement(
        {
          supplierId: 1,
          branchId: 1,
          requestKey: "BOOK-AUDIT-ROLLBACK",
          expectedPlanHash: p.planHash,
        },
        actor,
      ),
    ).rejects.toThrow("audit failed");
    expect(
      await db().select().from(s.supplierBookSettlementSources),
    ).toHaveLength(0);
    expect(
      await db().select().from(s.supplierBookSettlementAllocations),
    ).toHaveLength(0);
    expect(
      (await db().select().from(s.supplierInvoices))[0].liabilityClass,
    ).toBe("LEGACY_UNKNOWN");
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "0.00",
    );
    expect(await originals()).toEqual(before);
  });
  it("partially and fully unapplies the newest target first with stable reversal keys", async () => {
    const { entryId } = await fixture();
    await adopt();
    const undo = (amount: string, key: string) =>
      withGovernanceTx((tx) =>
        unapplySupplierBookSettlementSourceTx(
          tx,
          { sourceAccountingEntryId: entryId, amount, reversalKey: key },
          actor,
        ),
      );
    await undo("20.00", "BOOK-UNDO-20");
    await undo("20.00", "BOOK-UNDO-20");
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "30.00",
    );
    await expect(undo("21.00", "BOOK-UNDO-20")).rejects.toThrow(/مكرر/);
    await undo("60.00", "BOOK-UNDO-REST");
    expect(
      (await db().select().from(s.supplierBookSettlementSources))[0].status,
    ).toBe("REVERSED");
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "0.00",
    );
    expect((await db().select().from(s.supplierInvoices))[0].paymentGate).toBe(
      "OPEN",
    );
    await expect(undo("0.01", "BOOK-UNDO-OVER")).rejects.toThrow(/يتجاوز/);
  });
  it("rejects a source that cannot be covered instead of inventing an opening invoice", () => {
    expect(() =>
      buildSupplierBookFifo(
        [],
        [
          {
            entryId: 1,
            receiptId: 1,
            exchangeId: null,
            kind: "PAYMENT",
            date: "2026-01-01",
            amount: "10.00",
            snapshot: {},
          },
        ],
      ),
    ).toThrow(/بالكامل/);
  });
  it("rolls back the entire supplier batch when its later scope fails, then replays a valid batch once", async () => {
    await fixture();
    const p = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    const before = await originals();
    await expect(
      adoptSupplierBookSettlementBatch(
        {
          requestKey: "BOOK-BATCH-ROLLBACK",
          plans: [
            { supplierId: 1, branchId: 1, expectedPlanHash: p.planHash },
            { supplierId: 2, branchId: 1, expectedPlanHash: "f".repeat(64) },
          ],
        },
        actor,
      ),
    ).rejects.toThrow();
    expect(
      await db().select().from(s.supplierBookSettlementSources),
    ).toHaveLength(0);
    expect(
      (await db().select().from(s.supplierInvoices))[0].liabilityClass,
    ).toBe("LEGACY_UNKNOWN");
    expect(await originals()).toEqual(before);
    const request = {
      requestKey: "BOOK-BATCH-ROLLBACK",
      plans: [{ supplierId: 1, branchId: 1, expectedPlanHash: p.planHash }],
    };
    const applied = await adoptSupplierBookSettlementBatch(request, actor);
    const replayed = await adoptSupplierBookSettlementBatch(request, actor);
    expect(applied.replayed).toBe(false);
    expect(replayed.replayed).toBe(true);
    expect(replayed.results.every((r) => r.replayed)).toBe(true);
    expect(
      await db().select().from(s.supplierBookSettlementSources),
    ).toHaveLength(1);
  });
  it("uses ascending opening identities within the same day", () => {
    const targets = [20, 10].map((id) => ({
      supplierInvoiceId: null,
      openingEntryId: id,
      date: "2026-01-01",
      order: id,
      amount: "10.00",
      total: "10.00",
      currencyTotal: "10.00",
      currencyUsed: "0.00",
      snapshot: { id },
    }));
    const plan = buildSupplierBookFifo(targets, [
      {
        entryId: 1,
        receiptId: 1,
        exchangeId: null,
        kind: "PAYMENT",
        date: "2026-01-02",
        amount: "10.00",
        snapshot: {},
      },
    ]);
    expect(plan.sources[0].allocations[0].openingEntryId).toBe(10);
  });
  it("keeps a settled invoice closed and applies a PO-only credit to the remaining invoice", async () => {
    await fixture({ opening: "0.00", payment: "100.00" });
    const [first] = await db().select().from(s.supplierInvoices);
    await db()
      .update(s.supplierInvoices)
      .set({ liabilityClass: "LEGACY_AP", paymentGate: "OPEN" })
      .where(eq(s.supplierInvoices.id, 1));
    const entryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "PURCHASE",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "100.00",
          purchaseLiabilityAccount: "AP",
          createdBy: 7,
        }),
    );
    await db()
      .insert(s.supplierInvoices)
      .values({
        ...first,
        id: 2,
        invoiceNumber: "BOOK-SIN-2",
        clientRequestId: "BOOK-INVOICE-2",
        postingEntryId: entryId,
        invoiceDate: "2026-01-03",
        liabilityClass: "LEGACY_AP",
        paymentGate: "OPEN",
      });
    await db()
      .update(s.purchaseOrders)
      .set({ total: "200.00", subtotal: "200.00" })
      .where(eq(s.purchaseOrders.id, 1));
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "100.00" })
      .where(eq(s.suppliers.id, 1));
    await adopt();
    const invoices = await db().select().from(s.supplierInvoices);
    expect(invoices.find((i) => i.id === 1)?.paymentGate).toBe("SETTLED");
    expect(invoices.find((i) => i.id === 2)?.paymentGate).toBe("OPEN");
    expect((await db().select().from(s.purchaseOrders))[0].paidAmount).toBe(
      "100.00",
    );

    const returnEntryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "RETURN",
          entryDate: new Date("2026-01-04T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "-40.00",
        }),
    );
    await db().insert(s.purchaseReturns).values({
      returnNumber: "BOOK-PO-CREDIT-PAID-SIBLING",
      clientRequestId: "book-po-credit-paid-sibling",
      origin: "LEGACY",
      purchaseOrderId: 1,
      supplierId: 1,
      branchId: 1,
      settlement: "CREDIT",
      netAmount: "40.00",
      totalAmount: "40.00",
      creditOffsetAmount: "40.00",
      accountingEntryId: returnEntryId,
      createdBy: 7,
      createdByNameSnapshot: "Maker",
    });
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "60.00" })
      .where(eq(s.suppliers.id, 1));
    const plan = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    expect(plan.remaining).toBe("60.00");
    const before = await originals();
    await expect(
      withGovernanceTx((tx) =>
        prepareSupplierBookVoucherTx(
          tx,
          {
            supplierId: 1,
            branchId: 1,
            amount: "60.00",
            voucherDate: "2026-01-05",
          },
          actor,
        ),
      ),
    ).resolves.toMatchObject({ mode: "BOOK", amount: "60.00" });
    expect(await originals()).toEqual(before);
  });
  it("proves, classifies, and settles multi-batch LEGACY_UNKNOWN invoices on a single PO with a PO-only credit return", async () => {
    await fixture({ opening: "0.00", payment: "80.00" });
    const [first] = await db().select().from(s.supplierInvoices);
    const secondPurchaseEntryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "PURCHASE",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "50.00",
          purchaseLiabilityAccount: "AP",
          createdBy: 7,
        }),
    );
    await db()
      .insert(s.supplierInvoices)
      .values({
        ...first,
        id: 2,
        invoiceNumber: "BOOK-SIN-2",
        clientRequestId: "BOOK-INVOICE-2",
        postingEntryId: secondPurchaseEntryId,
        invoiceDate: "2026-01-03",
        subtotal: "50.00",
        totalAmount: "50.00",
        liabilityClass: "LEGACY_UNKNOWN",
        paymentGate: "BLOCKED_REVIEW",
      });
    const returnEntryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "RETURN",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "-30.00",
          createdBy: 7,
        }),
    );
    await db()
      .insert(s.purchaseReturns)
      .values({
        returnNumber: `RET-${returnEntryId}`,
        clientRequestId: `ret-${returnEntryId}`,
        origin: "LEGACY",
        supplierInvoiceId: null,
        purchaseOrderId: 1,
        supplierId: 1,
        branchId: 1,
        accountingEntryId: returnEntryId,
        settlement: "CREDIT",
        netAmount: "30.00",
        totalAmount: "30.00",
        creditOffsetAmount: "30.00",
        createdBy: 7,
        createdByNameSnapshot: "owner",
      });
    await db()
      .update(s.purchaseOrders)
      .set({ total: "150.00", subtotal: "150.00" })
      .where(eq(s.purchaseOrders.id, 1));
    // Total AP: 100 + 50 - 30 (return) - 80 (payment) = 40.00
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "40.00" })
      .where(eq(s.suppliers.id, 1));
    await adopt();
    const invoices = await db().select().from(s.supplierInvoices);
    const inv1 = invoices.find((i) => i.id === 1)!;
    const inv2 = invoices.find((i) => i.id === 2)!;
    expect(inv1.liabilityClass).toBe("LEGACY_AP");
    expect(inv2.liabilityClass).toBe("LEGACY_AP");
    // Invoice 1 (100) has 30 credit + 70 payment = 100 -> SETTLED
    expect(inv1.paymentGate).toBe("SETTLED");
    // Invoice 2 (50) has 10 payment -> OPEN (40 remaining)
    expect(inv2.paymentGate).toBe("OPEN");
    const [order] = await db().select().from(s.purchaseOrders);
    expect(order.paidAmount).toBe("80.00");
    const projection = (await loadPurchaseSettlements(db(), [order])).get(1)!;
    expect(projection).toMatchObject({
      recognizedAmountIqd: "150.00",
      returnedAmountIqd: "30.00",
      paidAmountIqd: "80.00",
      remainingAmountIqd: "40.00",
      requiresReview: false,
    });
  });
  it("proves and unblocks multi-batch LEGACY_AP + BLOCKED_REVIEW invoices on a PO with a PO-only credit return and resolves LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS cases", async () => {
    await fixture({ opening: "0.00", payment: "20.00" });
    await db()
      .update(s.supplierInvoices)
      .set({
        liabilityClass: "LEGACY_AP",
        paymentGate: "BLOCKED_REVIEW",
      })
      .where(eq(s.supplierInvoices.id, 1));
    const [first] = await db().select().from(s.supplierInvoices);
    const secondPurchaseEntryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "PURCHASE",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "50.00",
          purchaseLiabilityAccount: "AP",
          createdBy: 7,
        }),
    );
    await db()
      .insert(s.supplierInvoices)
      .values({
        ...first,
        id: 2,
        invoiceNumber: "BOOK-SIN-2",
        clientRequestId: "BOOK-INVOICE-2",
        postingEntryId: secondPurchaseEntryId,
        invoiceDate: "2026-01-03",
        subtotal: "50.00",
        totalAmount: "50.00",
        liabilityClass: "LEGACY_AP",
        paymentGate: "BLOCKED_REVIEW",
      });
    // PO-only credit return of 100.00 fully covers invoice 1 (100.00) with 0 payment needed on invoice 1
    const returnEntryId = extractInsertId(
      await db()
        .insert(s.accountingEntries)
        .values({
          entryType: "RETURN",
          entryDate: new Date("2026-01-03T00:00:00Z"),
          supplierId: 1,
          branchId: 1,
          purchaseOrderId: 1,
          amount: "-100.00",
          createdBy: 7,
        }),
    );
    await db()
      .insert(s.purchaseReturns)
      .values({
        returnNumber: `RET-${returnEntryId}`,
        clientRequestId: `ret-${returnEntryId}`,
        origin: "LEGACY",
        supplierInvoiceId: null,
        purchaseOrderId: 1,
        supplierId: 1,
        branchId: 1,
        accountingEntryId: returnEntryId,
        settlement: "CREDIT",
        netAmount: "100.00",
        totalAmount: "100.00",
        creditOffsetAmount: "100.00",
        createdBy: 7,
        createdByNameSnapshot: "owner",
      });
    await db()
      .update(s.purchaseOrders)
      .set({ total: "150.00", subtotal: "150.00" })
      .where(eq(s.purchaseOrders.id, 1));
    // Total AP: 100 + 50 - 100 (return) - 20 (payment) = 30.00
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "30.00" })
      .where(eq(s.suppliers.id, 1));
    await openPurchaseIntegrityCase(
      {
        caseKey: "MULTI-BATCH-AMBIGUOUS-1",
        branchId: 1,
        supplierId: 1,
        purchaseOrderId: 1,
        supplierInvoiceId: 1,
        code: "LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS",
        severity: "HIGH",
        title: "Multi-invoice PO ambiguity",
        description: "Multi-invoice PO had candidateInvoiceCount > 1",
        reason: "Historical migration blocked review",
        evidence: { invoiceId: 1 },
      },
      actor,
    );
    await openPurchaseIntegrityCase(
      {
        caseKey: "MULTI-BATCH-AMBIGUOUS-2",
        branchId: 1,
        supplierId: 1,
        purchaseOrderId: 1,
        supplierInvoiceId: 2,
        code: "LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS",
        severity: "HIGH",
        title: "Multi-invoice PO ambiguity",
        description: "Multi-invoice PO had candidateInvoiceCount > 1",
        reason: "Historical migration blocked review",
        evidence: { invoiceId: 2 },
      },
      actor,
    );

    // prepareSupplierBookVoucherTx should also prepare a plan instead of returning null on provable BLOCKED_REVIEW
    await withGovernanceTx(async (tx) => {
      const prepared = await prepareSupplierBookVoucherTx(
        tx,
        {
          supplierId: 1,
          branchId: 1,
          amount: "10.00",
        },
        actor,
      );
      expect(prepared).not.toBeNull();
    });

    await adopt();
    const invoices = await db().select().from(s.supplierInvoices);
    const inv1 = invoices.find((i) => i.id === 1)!;
    const inv2 = invoices.find((i) => i.id === 2)!;
    // Invoice 1 (100) is 100% settled by the PO-only credit return even with 0 payment allocated to it
    expect(inv1.paymentGate).toBe("SETTLED");
    // Invoice 2 (50) has 20 payment -> OPEN (30 remaining)
    expect(inv2.paymentGate).toBe("OPEN");
    const cases = await db().select().from(s.purchaseIntegrityCases);
    expect(cases.every((c) => c.status === "RESOLVED")).toBe(true);
  });
  it("ignores a compensating CANCEL-VCH-* OUT receipt paired with a REVERSED IN PAYMENT_IN receipt and fails closed on an unmatched CANCEL-VCH-* receipt", async () => {
    await fixture({ opening: "0.00", payment: "80.00" });
    const reversedInReceiptId = extractInsertId(
      await db()
        .insert(s.receipts)
        .values({
          direction: "IN",
          branchId: 1,
          amount: "50.00",
          paymentMethod: "CASH",
          partyType: "SUPPLIER",
          partyId: 1,
          voucherNumber: "IN-VCH-1",
          voucherDate: new Date("2026-01-04T00:00:00Z"),
          createdBy: 7,
          status: "REVERSED",
          approvalStatus: "APPROVED",
          approvedBy: 9,
          approvedAt: new Date("2026-01-04T00:00:00Z"),
        }),
    );
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "PAYMENT_IN",
        entryDate: new Date("2026-01-04T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        receiptId: reversedInReceiptId,
        amount: "50.00",
        createdBy: 7,
      });
    const cancelOutReceiptId = extractInsertId(
      await db()
        .insert(s.receipts)
        .values({
          direction: "OUT",
          branchId: 1,
          amount: "50.00",
          paymentMethod: "CASH",
          partyType: "SUPPLIER",
          partyId: 1,
          voucherNumber: "OUT-CANCEL-1",
          referenceNumber: `CANCEL-VCH-${reversedInReceiptId}`,
          voucherDate: new Date("2026-01-04T00:00:00Z"),
          createdBy: 7,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: 9,
          approvedAt: new Date("2026-01-04T00:00:00Z"),
        }),
    );
    await db()
      .insert(s.accountingEntries)
      .values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-01-04T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        receiptId: cancelOutReceiptId,
        amount: "50.00",
        createdBy: 7,
      });

    const preview = await previewSupplierBookSettlement({
      supplierId: 1,
      branchId: 1,
    });
    expect(preview.remaining).toBe("20.00");
    expect(preview.sources).toHaveLength(1);

    // Corrupting the CANCEL-VCH reference to a non-existent receipt ID must fail closed
    await db()
      .update(s.receipts)
      .set({ referenceNumber: "CANCEL-VCH-999999" })
      .where(eq(s.receipts.id, cancelOutReceiptId));
    await expect(
      previewSupplierBookSettlement({ supplierId: 1, branchId: 1 }),
    ).rejects.toThrow(/لا يملك سند قبض أصلي معكوساً مطابقاً/);
  });

  it("يتيح تخطي سقف الذمة مع allowSupplierOverpay ويستهلك الفائض تلقائياً عند فاتورة لاحقة", async () => {
    await fixture({ total: "100.00", opening: "0.00", payment: "0.00" });
    const payVoucher = await createVoucher(
      {
        voucherType: "PAYMENT",
        branchId: 1,
        amount: "250.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "OVERPAY-BOOK-1",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "دفعة تفوق المستحق كرصيد لنا عليه",
        allowSupplierOverpay: true,
        clientRequestId: randomUUID(),
      },
      { userId: 9, branchId: 1, role: "manager", isOwner: true },
    );
    expect(payVoucher.balanceBefore).toBe("100.00");
    expect(payVoucher.balanceAfter).toBe("-150.00");
    expect(payVoucher.excessUnallocatedAmount).toBe("150.00");

    // فاتورة مورد جديدة بمبلغ 120.00 — يُفترض أن يستهلك الفائض المحتفظ به تلقائياً
    await db().insert(s.purchaseOrders).values({
      id: 2,
      poNumber: "BOOK-PO-2",
      supplierId: 1,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: "120.00",
      total: "120.00",
      paidAmount: "0.00",
      orderDate: new Date("2026-01-10T00:00:00Z"),
      agreedCurrency: "IQD",
    });
    const entry2 = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PURCHASE",
        entryDate: new Date("2026-01-10T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 2,
        amount: "120.00",
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
    );
    await db().insert(s.supplierInvoices).values({
      id: 2,
      invoiceNumber: "BOOK-SIN-2",
      clientRequestId: "BOOK-INVOICE-2",
      origin: "LEGACY",
      liabilityClass: "LEGACY_AP",
      paymentGate: "OPEN",
      legacyPurchaseOrderId: 2,
      supplierId: 1,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-01-10",
      currency: "IQD",
      subtotal: "120.00",
      totalAmount: "120.00",
      legacySettledAmount: "0.00",
      legacySettlementEvidenceHash: "c".repeat(64),
      payloadCanonical: "{}",
      payloadHash: "c".repeat(64),
      evidenceType: "OTHER",
      postingEntryId: entry2,
    });
    await db()
      .update(s.suppliers)
      .set({ currentBalance: "-30.00" })
      .where(eq(s.suppliers.id, 1));

    const settled = await withTx((tx) =>
      consumeRetainedSupplierBookExcessTx(tx, 1, { userId: 9, branchId: 1, role: "manager", isOwner: true }),
    );
    expect(settled.settledAmount).toBe("120.00");
    expect(settled.settledInvoicesCount).toBe(1);
    const [inv2] = await db().select().from(s.supplierInvoices).where(eq(s.supplierInvoices.id, 2));
    expect(inv2.paymentGate).toBe("SETTLED");
  });

  it("handles unlinked legacy RETURN credit offset by PAYMENT_IN refund before a later invoice (voucher & exchange)", async () => {
    await fixture({ total: "100.00", opening: "0.00", payment: "100.00" });
    // Unlinked legacy RETURN (-40.00) on 2026-01-05 followed by PAYMENT_IN (+40.00) on 2026-01-05
    await db().insert(s.accountingEntries).values({
      entryType: "RETURN",
      entryDate: new Date("2026-01-05T00:00:00Z"),
      supplierId: 1,
      branchId: 1,
      purchaseOrderId: null,
      receiptId: null,
      purchaseLiabilityAccount: "AP",
      amount: "-40.00",
      cost: "-40.00",
      createdBy: 7,
    });
    const inRecId = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "IN",
        branchId: 1,
        amount: "40.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        voucherNumber: "RV-RET-40",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "قبض معادلة مرتجع",
        voucherDate: new Date("2026-01-05T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-05T00:00:00Z"),
        createdBy: 7,
      }),
    );
    await db().insert(s.accountingEntries).values({
      entryType: "PAYMENT_IN",
      entryDate: new Date("2026-01-05T00:00:00Z"),
      supplierId: 1,
      branchId: 1,
      receiptId: inRecId,
      amount: "40.00",
      createdBy: 7,
    });
    // Later open CREDIT invoice of 250.00 on 2026-01-20
    await db().insert(s.purchaseOrders).values({
      id: 2,
      poNumber: "BOOK-PO-LATER",
      supplierId: 1,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: "250.00",
      total: "250.00",
      paidAmount: "0.00",
      orderDate: new Date("2026-01-20T00:00:00Z"),
      agreedCurrency: "IQD",
    });
    const entry2 = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PURCHASE",
        entryDate: new Date("2026-01-20T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 2,
        amount: "250.00",
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
    );
    await db().insert(s.supplierInvoices).values({
      id: 2,
      invoiceNumber: "BOOK-SIN-LATER",
      clientRequestId: "BOOK-INV-LATER",
      origin: "LEGACY",
      liabilityClass: "LEGACY_AP",
      paymentGate: "OPEN",
      legacyPurchaseOrderId: 2,
      supplierId: 1,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-01-20",
      currency: "IQD",
      subtotal: "250.00",
      totalAmount: "250.00",
      legacySettledAmount: "0.00",
      legacySettlementEvidenceHash: "d".repeat(64),
      payloadCanonical: "{\"later\":true}",
      payloadHash: "d".repeat(64),
      evidenceType: "LEGACY_LEDGER",
      postingEntryId: entry2,
    });
    await db().update(s.suppliers).set({ currentBalance: "250.00" }).where(eq(s.suppliers.id, 1));

    // Preview without accountDate retains the -40.00 credit against the +40.00 PAYMENT_IN obligation
    const previewNoDate = await previewSupplierBookSettlement({ supplierId: 1, branchId: 1 });
    expect(previewNoDate.remaining).toBe("250.00");

    // Paying full 250.00 via Payment Voucher settles all invoices to 0.00 with zero free excess
    const paid = await createVoucher(
      {
        voucherType: "PAYMENT",
        branchId: 1,
        amount: "250.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "HUDHUD-FULL-250",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "تصفير",
        voucherDate: "2026-01-25",
        clientRequestId: randomUUID(),
      },
      { userId: 9, branchId: 1, role: "manager", isOwner: true },
    );
    expect(paid.balanceAfter).toBe("0.00");
    expect(paid.excessUnallocatedAmount).toBe("0.00");
    const invs = await db().select().from(s.supplierInvoices);
    expect(invs.every((i) => i.paymentGate === "SETTLED")).toBe(true);
  });

  it("does not double-count SUPPLIER_PAYMENT_REFUND_REQUEST PAYMENT_IN entries in accountObligationsNet", async () => {
    await fixture({ total: "100.00", opening: "0.00", payment: "100.00" });
    const refundRecId = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "IN",
        branchId: 1,
        amount: "40.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        referenceNumber: "SUPPLIER-REFUND-REQ:1",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "استرداد دفعة مورد",
        voucherDate: new Date("2026-01-06T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-06T00:00:00Z"),
        createdBy: 9,
      }),
    );
    await db().insert(s.accountingEntries).values({
      entryType: "PAYMENT_IN",
      entryDate: new Date("2026-01-06T00:00:00Z"),
      supplierId: 1,
      branchId: 1,
      receiptId: refundRecId,
      amount: "40.00",
      dedupeKey: "SUPPLIER_PAYMENT_REFUND_REQUEST:1",
      createdBy: 9,
    });
    // Native invoice of 100 paid 100, refunded 40 (so 60 net native paid), plus 40 re-paid by PO-linked native payment
    await db().insert(s.products).values({ id: 901, name: "صنف مرجعي" });
    await db().insert(s.productVariants).values({
      id: 901,
      productId: 901,
      variantName: "افتراضي",
      sku: "SKU-NAT-REF-901",
    });
    await db().insert(s.purchaseOrders).values({
      id: 2,
      poNumber: "PO-NAT-REF",
      supplierId: 1,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: "100.00",
      total: "100.00",
      paidAmount: "100.00",
      orderDate: new Date("2026-01-06T00:00:00Z"),
      agreedCurrency: "IQD",
    });
    await db().insert(s.purchaseOrderRevisions).values({
      id: 201,
      purchaseOrderId: 2,
      revisionNo: 1,
      origin: "NATIVE",
      supplierId: 1,
      branchId: 1,
      agreedCurrency: "IQD",
      settlementType: "CREDIT",
      subtotal: "100.00",
      total: "100.00",
      taxAmount: "0.00",
      shippingCost: "0.00",
      customsCost: "0.00",
      invoiceDiscount: "0.00",
      payloadCanonical: "{}",
      payloadHash: "e".repeat(64),
      revisionReason: "اختبار استرداد",
      createdBy: 9,
    });
    await db().insert(s.purchaseOrderRevisionItems).values({
      id: 201,
      revisionId: 201,
      lineNo: 1,
      variantId: 901,
      quantity: "1.000",
      baseQuantity: 1,
      listUnitPrice: "100.00",
      unitPrice: "100.00",
      lineTotal: "100.00",
      productNameSnapshot: "صنف مرجعي",
    });
    const adjId = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "ADJUST",
        entryDate: new Date("2026-01-06T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 2,
        amount: "100.00",
        dedupeKey: "GRNI:SUPPLIER_INVOICE:2",
        createdBy: 9,
      }),
    );
    await db().insert(s.supplierInvoices).values({
      id: 2,
      invoiceNumber: "SIN-NAT-REF",
      clientRequestId: "SIN-NAT-REF",
      origin: "NATIVE",
      liabilityClass: "NATIVE_AP",
      paymentGate: "OPEN",
      supplierId: 1,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-01-06",
      currency: "IQD",
      subtotal: "100.00",
      totalAmount: "100.00",
      externalInvoiceNumber: "EXT-NAT-REF",
      externalNumberNorm: "EXTNATREF",
      evidenceReference: "ev-nat-ref",
      payloadCanonical: "{\"natRef\":true}",
      payloadHash: "e".repeat(64),
      evidenceType: "OTHER",
      postingEntryId: adjId,
      createdBy: 9,
      postedBy: 9,
      postedAt: new Date("2026-01-06T00:00:00Z"),
    });
    await db().insert(s.supplierInvoiceLines).values({
      supplierInvoiceId: 2,
      lineNo: 1,
      purchaseOrderRevisionItemId: 201,
      variantId: 901,
      description: "بند",
      invoicedBaseQuantity: 1,
      unitPriceIqd: "100.00",
      netAmount: "100.00",
      totalAmount: "100.00",
    });
    // Two native payments (100 - 40 refund + 40 repay = 100 net paid, balancing the +40 PAYMENT_IN)
    const p1Rec = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "OUT",
        branchId: 1,
        amount: "100.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "SUPPLIER-PAY-REQ:1",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "سداد 1",
        voucherDate: new Date("2026-01-06T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-06T00:00:00Z"),
        createdBy: 9,
      }),
    );
    const p1Ae = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-01-06T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 2,
        receiptId: p1Rec,
        amount: "100.00",
        dedupeKey: "SUPPLIER_PAYMENT_REQUEST:1",
        createdBy: 9,
      }),
    );
    const req1Id = extractInsertId(
      await db().insert(s.supplierPaymentRequests).values({
        requestKey: "SP-REQ-NAT-1",
        supplierId: 1,
        branchId: 1,
        currency: "IQD",
        requestedAmount: "100.00",
        requestedCurrencyAmount: "100.00",
        paymentMethod: "TRANSFER",
        externalReference: "TR-NAT-1",
        payloadCanonical: "{}",
        payloadHash: "1".repeat(64),
        evidenceType: "TRANSFER_RECEIPT",
        evidenceReference: "ev-tr-1",
        evidenceHash: "1".repeat(64),
        reason: "سداد أول",
        status: "APPROVED",
        requestedBy: 7,
        reviewedBy: 9,
        reviewedAt: new Date("2026-01-06T00:00:00Z"),
        decisionKey: "SP-DEC-NAT-1",
        decisionHash: "1".repeat(64),
        appliedAt: new Date("2026-01-06T00:00:00Z"),
      }),
    );
    const reqAlloc1Id = extractInsertId(
      await db().insert(s.supplierPaymentRequestAllocations).values({
        requestId: req1Id,
        supplierInvoiceId: 2,
        invoiceVersion: 1,
        requestedAmount: "100.00",
        requestedCurrencyAmount: "100.00",
        invoiceSnapshot: "{}",
        invoiceHash: "1".repeat(64),
      }),
    );
    await db()
      .update(s.supplierPaymentRequestAllocations)
      .set({ activeInvoiceGuard: null })
      .where(eq(s.supplierPaymentRequestAllocations.id, reqAlloc1Id));
    const sp1Id = extractInsertId(
      await db().insert(s.supplierPayments).values({
        paymentNumber: "SP-NAT-1",
        requestId: req1Id,
        supplierId: 1,
        branchId: 1,
        status: "PARTIALLY_REFUNDED",
        currency: "IQD",
        amount: "100.00",
        currencyAmount: "100.00",
        paymentMethod: "TRANSFER",
        externalReference: "TR-NAT-1",
        receiptId: p1Rec,
        accountingEntryId: p1Ae,
        payloadCanonical: "{}",
        payloadHash: "7".repeat(64),
        postedBy: 9,
      }),
    );
    await db().insert(s.supplierPaymentAllocations).values({
      supplierPaymentId: sp1Id,
      requestAllocationId: reqAlloc1Id,
      supplierInvoiceId: 2,
      allocatedAmount: "100.00",
      allocatedCurrencyAmount: "100.00",
      refundedAmount: "40.00",
      refundedCurrencyAmount: "40.00",
      invoiceHash: "1".repeat(64),
    });
    const p2Rec = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "OUT",
        branchId: 1,
        amount: "40.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "SUPPLIER-PAY-REQ:2",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 1,
        description: "سداد 2",
        voucherDate: new Date("2026-01-06T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-06T00:00:00Z"),
        createdBy: 9,
      }),
    );
    const p2Ae = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-01-06T00:00:00Z"),
        supplierId: 1,
        branchId: 1,
        purchaseOrderId: 2,
        receiptId: p2Rec,
        amount: "40.00",
        dedupeKey: "SUPPLIER_PAYMENT_REQUEST:2",
        createdBy: 9,
      }),
    );
    const req2Id = extractInsertId(
      await db().insert(s.supplierPaymentRequests).values({
        requestKey: "SP-REQ-NAT-2",
        supplierId: 1,
        branchId: 1,
        currency: "IQD",
        requestedAmount: "40.00",
        requestedCurrencyAmount: "40.00",
        paymentMethod: "TRANSFER",
        externalReference: "TR-NAT-2",
        payloadCanonical: "{}",
        payloadHash: "2".repeat(64),
        evidenceType: "TRANSFER_RECEIPT",
        evidenceReference: "ev-tr-2",
        evidenceHash: "2".repeat(64),
        reason: "سداد ثان",
        status: "APPROVED",
        requestedBy: 7,
        reviewedBy: 9,
        reviewedAt: new Date("2026-01-06T00:00:00Z"),
        decisionKey: "SP-DEC-NAT-2",
        decisionHash: "2".repeat(64),
        appliedAt: new Date("2026-01-06T00:00:00Z"),
      }),
    );
    const reqAlloc2Id = extractInsertId(
      await db().insert(s.supplierPaymentRequestAllocations).values({
        requestId: req2Id,
        supplierInvoiceId: 2,
        invoiceVersion: 1,
        requestedAmount: "40.00",
        requestedCurrencyAmount: "40.00",
        invoiceSnapshot: "{}",
        invoiceHash: "2".repeat(64),
      }),
    );
    await db()
      .update(s.supplierPaymentRequestAllocations)
      .set({ activeInvoiceGuard: null })
      .where(eq(s.supplierPaymentRequestAllocations.id, reqAlloc2Id));
    const sp2Id = extractInsertId(
      await db().insert(s.supplierPayments).values({
        paymentNumber: "SP-NAT-2",
        requestId: req2Id,
        supplierId: 1,
        branchId: 1,
        status: "POSTED",
        currency: "IQD",
        amount: "40.00",
        currencyAmount: "40.00",
        paymentMethod: "TRANSFER",
        externalReference: "TR-NAT-2",
        receiptId: p2Rec,
        accountingEntryId: p2Ae,
        payloadCanonical: "{}",
        payloadHash: "8".repeat(64),
        postedBy: 9,
      }),
    );
    await db().insert(s.supplierPaymentAllocations).values({
      supplierPaymentId: sp2Id,
      requestAllocationId: reqAlloc2Id,
      supplierInvoiceId: 2,
      allocatedAmount: "40.00",
      allocatedCurrencyAmount: "40.00",
      refundedAmount: "0.00",
      refundedCurrencyAmount: "0.00",
      invoiceHash: "2".repeat(64),
    });
    await db()
      .update(s.supplierInvoices)
      .set({ paymentGate: "SETTLED" })
      .where(eq(s.supplierInvoices.id, 2));
    const preview = await previewSupplierBookSettlement({ supplierId: 1, branchId: 1 });
    expect(preview.remaining).toBe("0.00");
  });

  it("classifies LEGACY_UNKNOWN without payment sources and previews empty suppliers cleanly", async () => {
    await db().insert(s.suppliers).values({
      id: 2,
      name: "Empty Regular Supplier",
      currentBalance: "0.00",
      currentBalanceUsd: "0.00",
    });
    const emptyPreview = await previewSupplierBookSettlement({
      supplierId: 2,
      branchId: 1,
    });
    expect(emptyPreview.remaining).toBe("0.00");
    expect(emptyPreview.sources).toHaveLength(0);

    // Supplier 1 with OPENING + LEGACY_UNKNOWN invoice and zero payments
    await fixture({ total: "100.00", opening: "50.00", payment: "0.00" });
    const p = await previewSupplierBookSettlement({ supplierId: 1, branchId: 1 });
    expect(p.sources).toHaveLength(0);
    expect(p.classifyInvoiceIds).toEqual([1]);
    const adopted = await adoptSupplierBookSettlement(
      {
        supplierId: 1,
        branchId: 1,
        requestKey: "CLASSIFY-ONLY-001",
        expectedPlanHash: p.planHash,
      },
      actor,
    );
    expect(adopted.invoiceIds).toEqual([1]);
    const [inv] = await db().select().from(s.supplierInvoices).where(eq(s.supplierInvoices.id, 1));
    expect(inv.liabilityClass).toBe("LEGACY_AP");
    expect(inv.paymentGate).toBe("OPEN");
  });

  it("proves POUSD-PAY legacy USD invoices, detects NATIVE-only unclaimed payments, and bounds IQD exchange USD delta on apply & unapply", async () => {
    // 1. NATIVE-only supplier with unclaimed PAYMENT_OUT triggers hasSupplierBookSettlementScopeTx
    await db().insert(s.suppliers).values({
      id: 3,
      name: "Native Unclaimed Supplier",
      currentBalance: "0.00",
      currentBalanceUsd: "10.00",
    });
    const outRec = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "OUT",
        branchId: 1,
        amount: "15000.00",
        paymentMethod: "TRANSFER",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 3,
        description: "دفعة قديمة",
        voucherDate: new Date("2026-01-03T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-03T00:00:00Z"),
        createdBy: 7,
      }),
    );
    await db().insert(s.accountingEntries).values({
      entryType: "PAYMENT_OUT",
      entryDate: new Date("2026-01-03T00:00:00Z"),
      supplierId: 3,
      branchId: 1,
      receiptId: outRec,
      amount: "15000.00",
      createdBy: 7,
    });
    expect(await withTx((tx) => hasSupplierBookSettlementScopeTx(tx, 3))).toBe(true);

    // 2. IQD exchange settlement with bounded appliedUsdDelta + unallocated account obligation + reversal
    await db().insert(s.suppliers).values({
      id: 4,
      name: "Exchange Multi-Rate Supplier",
      currentBalance: "2000.00",
      currentBalanceUsd: "0.90",
    });
    await db().insert(s.purchaseOrders).values({
      id: 40,
      poNumber: "PO-EX-40",
      supplierId: 4,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: "1500.00",
      total: "1500.00",
      paidAmount: "0.00",
      orderDate: new Date("2026-01-02T00:00:00Z"),
      agreedCurrency: "USD",
      usdTotal: "1.00",
      agreedRate: "1500.0000",
    });
    const pe40 = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PURCHASE",
        entryDate: new Date("2026-01-02T00:00:00Z"),
        supplierId: 4,
        branchId: 1,
        purchaseOrderId: 40,
        amount: "1500.00",
        purchaseLiabilityAccount: "AP",
        createdBy: 7,
      }),
    );
    await db().insert(s.supplierInvoices).values({
      id: 40,
      invoiceNumber: "SIN-EX-40",
      clientRequestId: "SIN-EX-40",
      origin: "LEGACY",
      liabilityClass: "LEGACY_AP",
      paymentGate: "OPEN",
      legacyPurchaseOrderId: 40,
      supplierId: 4,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-01-02",
      currency: "USD",
      agreedRate: "1500.0000",
      usdTotal: "1.00",
      subtotal: "1500.00",
      totalAmount: "1500.00",
      legacySettledAmount: "0.00",
      legacySettlementEvidenceHash: "f".repeat(64),
      payloadCanonical: "{\"ex40\":true}",
      payloadHash: "f".repeat(64),
      evidenceType: "OTHER",
      postingEntryId: pe40,
    });
    const in40 = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "IN",
        branchId: 1,
        amount: "500.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 4,
        description: "قبض من مورد",
        voucherDate: new Date("2026-01-03T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-01-03T00:00:00Z"),
        createdBy: 7,
      }),
    );
    await db().insert(s.accountingEntries).values({
      entryType: "PAYMENT_IN",
      entryDate: new Date("2026-01-03T00:00:00Z"),
      supplierId: 4,
      branchId: 1,
      receiptId: in40,
      amount: "500.00",
      createdBy: 7,
    });
    await db().insert(s.exchangeHouses).values({
      id: 1,
      name: "House 1",
      balanceIqd: "10000.00",
      balanceUsd: "0.00",
      balanceUsdCarryingIqd: "0.00",
      usdCostRate: "1500.0000",
    } as any);

    await withGovernanceTx(async (tx) => {
      const exPlan = await prepareSupplierBookExchangeTx(
        tx,
        {
          supplierId: 4,
          branchId: 1,
          currency: "IQD",
          amount: "2000.00",
          date: "2026-01-10",
          requestId: "EX-REQ-40",
        },
        { userId: 9, branchId: 1, role: "manager", isOwner: true },
      );
      expect(exPlan.amountIqd).toBe("2000.00");
      expect(exPlan.unallocatedAmount).toBe("500.00");
      expect(exPlan.bookUsd).toBe("1.00");
      expect(exPlan.appliedUsdDelta).toBe("0.90");

      const exRecId = extractInsertId(
        await tx.insert(s.receipts).values({
          direction: "OUT",
          branchId: 1,
          amount: "2000.00",
          paymentMethod: "EXCHANGE",
          referenceNumber: "EX-TXN-40",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          partyType: "SUPPLIER",
          partyId: 4,
          description: "تسديد صيرفة",
          voucherDate: new Date("2026-01-10T00:00:00Z"),
          approvedBy: 9,
          approvedAt: new Date("2026-01-10T00:00:00Z"),
          createdBy: 9,
        }),
      );
      const txnId = extractInsertId(
        await tx.insert(s.exchangeTransactions).values({
          txnNumber: "EX-TXN-40",
          exchangeHouseId: 1,
          branchId: 1,
          type: "SETTLE",
          currency: "IQD",
          iqdAmount: "2000.00",
          usdAmount: "0.00",
          exchangeRate: "0.0000",
          commission: "0.00",
          commissionIqd: "0.00",
          fxDiff: "0.00",
          supplierId: 4,
          settledUsd: "0.00",
          settledIqd: "2000.00",
          balanceIqdAfter: "8000.00",
          balanceUsdAfter: "0.00",
          status: "ACTIVE",
          receiptId: exRecId,
          createdBy: 9,
        } as any),
      );
      const exAeId = extractInsertId(
        await tx.insert(s.accountingEntries).values({
          entryType: "EXCHANGE_SETTLE",
          entryDate: new Date("2026-01-10T00:00:00Z"),
          supplierId: 4,
          branchId: 1,
          receiptId: exRecId,
          exchangeHouseId: 1,
          amount: "2000.00",
          dedupeKey: "EXSET:EX-TXN-40",
          createdBy: 9,
        }),
      );
      await tx
        .update(s.suppliers)
        .set({ currentBalance: "0.00", currentBalanceUsd: "0.00" })
        .where(eq(s.suppliers.id, 4));
      await applyExchangeAccountSettlementTx(
        tx,
        exPlan,
        { txnId, receiptId: exRecId, accountingEntryId: exAeId },
        { userId: 9, branchId: 1, role: "manager", isOwner: true },
      );

      // Suppose the +500 PAYMENT_IN is reversed (with matching CANCEL-VCH OUT entry) and a new USD
      // invoice of 500.00 IQD / 0.35 USD opens while supplier currentBalanceUsd is 0.30 USD;
      // consuming retained excess allocates the remaining 500.00 IQD and increments appliedUsdDelta by 0.30 (total 1.20 USD).
      await tx
        .update(s.receipts)
        .set({ status: "REVERSED" })
        .where(eq(s.receipts.id, in40));
      const cancelIn40Rec = extractInsertId(
        await tx.insert(s.receipts).values({
          direction: "OUT",
          branchId: 1,
          amount: "500.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          referenceNumber: `CANCEL-VCH-${in40}`,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          partyType: "SUPPLIER",
          partyId: 4,
          description: "عكس سند قبض",
          voucherDate: new Date("2026-01-11T00:00:00Z"),
          approvedBy: 9,
          approvedAt: new Date("2026-01-11T00:00:00Z"),
          createdBy: 9,
        }),
      );
      await tx.insert(s.accountingEntries).values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-01-11T00:00:00Z"),
        supplierId: 4,
        branchId: 1,
        receiptId: cancelIn40Rec,
        amount: "500.00",
        createdBy: 9,
      });
      await tx.insert(s.purchaseOrders).values({
        id: 41,
        poNumber: "PO-EX-41",
        supplierId: 4,
        branchId: 1,
        status: "RECEIVED",
        settlementType: "CREDIT",
        subtotal: "500.00",
        total: "500.00",
        paidAmount: "0.00",
        orderDate: new Date("2026-01-12T00:00:00Z"),
        agreedCurrency: "USD",
        usdTotal: "0.35",
        agreedRate: "1428.5714",
      });
      const pur41 = extractInsertId(
        await tx.insert(s.accountingEntries).values({
          entryType: "PURCHASE",
          entryDate: new Date("2026-01-12T00:00:00Z"),
          supplierId: 4,
          branchId: 1,
          purchaseOrderId: 41,
          amount: "500.00",
          createdBy: 7,
        }),
      );
      await tx.insert(s.supplierInvoices).values({
        id: 41,
        invoiceNumber: "SIN-EX-41",
        clientRequestId: "SIN-EX-41",
        origin: "LEGACY",
        liabilityClass: "LEGACY_AP",
        paymentGate: "OPEN",
        legacyPurchaseOrderId: 41,
        supplierId: 4,
        branchId: 1,
        status: "POSTED",
        invoiceDate: "2026-01-12",
        currency: "USD",
        agreedRate: "1428.5714",
        usdTotal: "0.35",
        subtotal: "500.00",
        totalAmount: "500.00",
        legacySettledAmount: "0.00",
        legacySettlementEvidenceHash: "6".repeat(64),
        payloadCanonical: "{\"id\":41}",
        payloadHash: "6".repeat(64),
        evidenceType: "LEGACY_LEDGER",
        postingEntryId: pur41,
      });
      await tx
        .update(s.suppliers)
        .set({ currentBalance: "0.00", currentBalanceUsd: "0.30" })
        .where(eq(s.suppliers.id, 4));
      const consumed = await consumeRetainedSupplierBookExcessTx(tx, 4, {
        userId: 9,
        branchId: 1,
        role: "manager",
        isOwner: true,
      });
      expect(consumed.settledAmount).toBe("500.00");

      // Reversing restores both initial 0.90 USD + subsequent 0.30 USD = 1.20 USD
      const undone = await unapplySupplierBookSettlementSourceTx(
        tx,
        {
          sourceExchangeTransactionId: txnId,
          reversalKey: "REV-EX-40",
        },
        { userId: 9, branchId: 1, role: "manager", isOwner: true },
      );
      expect(undone.usdUndo).toBe("1.20");
      const [sup4After] = await tx
        .select()
        .from(s.suppliers)
        .where(eq(s.suppliers.id, 4));
      expect(sup4After.currentBalanceUsd).toBe("1.20");
    });
  });

  it("handles LEGACY_UNKNOWN USD invoice settled via POUSD-PAY plus CASH PO AP CREDIT return offset by PAYMENT_IN", async () => {
    await db().insert(s.suppliers).values({
      id: 50,
      name: "Shvan Supplier",
      currentBalance: "914760.00",
      currentBalanceUsd: "594.00",
    });
    await db().insert(s.purchaseOrders).values({
      id: 56,
      poNumber: "PO-USD-56",
      supplierId: 50,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CREDIT",
      subtotal: "914760.00",
      total: "914760.00",
      paidAmount: "0.00",
      paidUsd: "0.00",
      returnedUsd: "0.00",
      orderDate: new Date("2026-08-20T00:00:00Z"),
      agreedCurrency: "USD",
      usdTotal: "594.00",
      agreedRate: "1540.0000",
      createdBy: 7,
    });
    const purEntry = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PURCHASE",
        entryDate: new Date("2026-08-20T00:00:00Z"),
        supplierId: 50,
        branchId: 1,
        purchaseOrderId: 56,
        amount: "914760.00",
        createdBy: 7,
      }),
    );
    // Execute real direct PO USD settlement BEFORE the legacy invoice row exists
    const usdPayment = await settlePurchaseUsdDirect(
      {
        purchaseOrderId: 56,
        settledUsd: "594.00",
        chargedIqd: "914760.00",
        feeIqd: "0.00",
        method: "WALLET",
        referenceNumber: "WALLET-REF-56",
        clientRequestId: "usd-settle-po-56",
      },
      { userId: 7, branchId: 1, role: "accountant" },
    );
    await approveVoucher(usdPayment.receiptId, actor);

    // Backfill the LEGACY_UNKNOWN invoice linked to PO 56
    await db().insert(s.supplierInvoices).values({
      id: 50,
      invoiceNumber: "LEGACY-AP-7663",
      clientRequestId: "LEGACY-AP-7663",
      origin: "LEGACY",
      liabilityClass: "LEGACY_UNKNOWN",
      paymentGate: "BLOCKED_REVIEW",
      legacyPurchaseOrderId: 56,
      supplierId: 50,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-08-20",
      currency: "USD",
      agreedRate: "1540.0000",
      usdTotal: "594.00",
      subtotal: "914760.00",
      totalAmount: "914760.00",
      legacySettledAmount: "0.00",
      legacySettlementEvidenceHash: "1".repeat(64),
      payloadCanonical: "{\"id\":50}",
      payloadHash: "1".repeat(64),
      evidenceType: "LEGACY_LEDGER",
      postingEntryId: purEntry,
    });

    // CASH PO 123 paid 100.00 + AP CREDIT return 27.00 + PAYMENT_IN 27.00
    await db().insert(s.products).values({ id: 950, name: "صنف نقدي" });
    await db().insert(s.productVariants).values({
      id: 950,
      productId: 950,
      variantName: "افتراضي",
      sku: "SKU-CASH-950",
    });
    await db().insert(s.purchaseOrders).values({
      id: 123,
      poNumber: "PO-CASH-123",
      supplierId: 50,
      branchId: 1,
      status: "RECEIVED",
      settlementType: "CASH",
      subtotal: "100.00",
      total: "100.00",
      paidAmount: "100.00",
      orderDate: new Date("2026-09-07T00:00:00Z"),
      agreedCurrency: "IQD",
    });
    await db().insert(s.purchaseOrderRevisions).values({
      id: 501,
      purchaseOrderId: 123,
      revisionNo: 1,
      origin: "NATIVE",
      supplierId: 50,
      branchId: 1,
      agreedCurrency: "IQD",
      settlementType: "CASH",
      subtotal: "100.00",
      total: "100.00",
      taxAmount: "0.00",
      shippingCost: "0.00",
      customsCost: "0.00",
      invoiceDiscount: "0.00",
      payloadCanonical: "{}",
      payloadHash: "2".repeat(64),
      revisionReason: "اختبار نقدي",
      createdBy: 9,
    });
    await db().insert(s.purchaseOrderRevisionItems).values({
      id: 501,
      revisionId: 501,
      lineNo: 1,
      variantId: 950,
      quantity: "1.000",
      baseQuantity: 1,
      listUnitPrice: "100.00",
      unitPrice: "100.00",
      lineTotal: "100.00",
      productNameSnapshot: "صنف نقدي",
    });
    const cashAdj = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "ADJUST",
        entryDate: new Date("2026-09-07T00:00:00Z"),
        supplierId: 50,
        branchId: 1,
        purchaseOrderId: 123,
        amount: "100.00",
        dedupeKey: "GRNI:SUPPLIER_INVOICE:155",
        createdBy: 9,
      }),
    );
    await db().insert(s.supplierInvoices).values({
      id: 155,
      invoiceNumber: "SIN-CASH-155",
      clientRequestId: "SIN-CASH-155",
      origin: "NATIVE",
      liabilityClass: "NATIVE_AP",
      paymentGate: "OPEN",
      supplierId: 50,
      branchId: 1,
      status: "POSTED",
      invoiceDate: "2026-09-07",
      currency: "IQD",
      subtotal: "100.00",
      totalAmount: "100.00",
      externalInvoiceNumber: "EXT-CASH-155",
      externalNumberNorm: "EXTCASH155",
      evidenceReference: "ev-cash-155",
      payloadCanonical: "{\"id\":155}",
      payloadHash: "2".repeat(64),
      evidenceType: "OTHER",
      postingEntryId: cashAdj,
      createdBy: 9,
      postedBy: 9,
      postedAt: new Date("2026-09-07T00:00:00Z"),
    });
    await db().insert(s.supplierInvoiceLines).values({
      supplierInvoiceId: 155,
      lineNo: 1,
      purchaseOrderRevisionItemId: 501,
      variantId: 950,
      description: "بند نقدي",
      invoicedBaseQuantity: 1,
      unitPriceIqd: "100.00",
      netAmount: "100.00",
      totalAmount: "100.00",
    });
    const cashPayRec = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "OUT",
        branchId: 1,
        amount: "100.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        referenceNumber: "SUPPLIER-PAY-REQ:8",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 50,
        description: "سداد نقدي",
        voucherDate: new Date("2026-09-07T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-09-07T00:00:00Z"),
        createdBy: 9,
      }),
    );
    const cashPayAe = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "PAYMENT_OUT",
        entryDate: new Date("2026-09-07T00:00:00Z"),
        supplierId: 50,
        branchId: 1,
        purchaseOrderId: 123,
        receiptId: cashPayRec,
        amount: "100.00",
        dedupeKey: "SUPPLIER_PAYMENT_REQUEST:8",
        createdBy: 9,
      }),
    );
    const cashReqId = extractInsertId(
      await db().insert(s.supplierPaymentRequests).values({
        requestKey: "SP-REQ-CASH-155",
        supplierId: 50,
        branchId: 1,
        currency: "IQD",
        requestedAmount: "100.00",
        requestedCurrencyAmount: "100.00",
        paymentMethod: "CASH",
        payloadCanonical: "{}",
        payloadHash: "3".repeat(64),
        evidenceType: "CASH_ACKNOWLEDGEMENT",
        evidenceReference: "ev-cash-req-155",
        evidenceHash: "3".repeat(64),
        reason: "سداد نقدي",
        status: "APPROVED",
        requestedBy: 7,
        reviewedBy: 9,
        reviewedAt: new Date("2026-09-07T00:00:00Z"),
        decisionKey: "SP-DEC-CASH-155",
        decisionHash: "3".repeat(64),
        appliedAt: new Date("2026-09-07T00:00:00Z"),
      }),
    );
    const cashReqAllocId = extractInsertId(
      await db().insert(s.supplierPaymentRequestAllocations).values({
        requestId: cashReqId,
        supplierInvoiceId: 155,
        invoiceVersion: 1,
        requestedAmount: "100.00",
        requestedCurrencyAmount: "100.00",
        invoiceSnapshot: "{}",
        invoiceHash: "3".repeat(64),
      }),
    );
    await db()
      .update(s.supplierPaymentRequestAllocations)
      .set({ activeInvoiceGuard: null })
      .where(eq(s.supplierPaymentRequestAllocations.id, cashReqAllocId));
    const spId = extractInsertId(
      await db().insert(s.supplierPayments).values({
        paymentNumber: "SP-CASH-155",
        requestId: cashReqId,
        supplierId: 50,
        branchId: 1,
        status: "POSTED",
        currency: "IQD",
        amount: "100.00",
        currencyAmount: "100.00",
        paymentMethod: "CASH",
        receiptId: cashPayRec,
        accountingEntryId: cashPayAe,
        payloadCanonical: "{}",
        payloadHash: "3".repeat(64),
        postedBy: 9,
      }),
    );
    await db().insert(s.supplierPaymentAllocations).values({
      supplierPaymentId: spId,
      requestAllocationId: cashReqAllocId,
      supplierInvoiceId: 155,
      allocatedAmount: "100.00",
      allocatedCurrencyAmount: "100.00",
      refundedAmount: "0.00",
      refundedCurrencyAmount: "0.00",
      invoiceHash: "3".repeat(64),
    });
    await db()
      .update(s.supplierInvoices)
      .set({ paymentGate: "SETTLED" })
      .where(eq(s.supplierInvoices.id, 155));
    const retAe = extractInsertId(
      await db().insert(s.accountingEntries).values({
        entryType: "RETURN",
        entryDate: new Date("2026-09-10T00:00:00Z"),
        supplierId: 50,
        branchId: 1,
        purchaseOrderId: 123,
        purchaseLiabilityAccount: "AP",
        amount: "-27.00",
        cost: "-27.00",
        dedupeKey: "PURCHASE_RETURN:15",
        createdBy: 9,
      }),
    );
    await db().insert(s.purchaseReturns).values({
      id: 15,
      returnNumber: "PR-15",
      clientRequestId: "PR-15",
      origin: "LEGACY",
      status: "POSTED",
      settlement: "CREDIT",
      supplierId: 50,
      branchId: 1,
      purchaseOrderId: 123,
      supplierInvoiceId: 155,
      netAmount: "27.00",
      taxAmount: "0.00",
      totalAmount: "27.00",
      creditOffsetAmount: "27.00",
      cashRefundAmount: "0.00",
      accountingEntryId: retAe,
      createdBy: 9,
      createdByNameSnapshot: "مالك",
    });
    const inRec50 = extractInsertId(
      await db().insert(s.receipts).values({
        direction: "IN",
        branchId: 1,
        amount: "27.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "SUPPLIER",
        partyId: 50,
        description: "قبض فرق مرتجع",
        voucherDate: new Date("2026-10-21T00:00:00Z"),
        approvedBy: 9,
        approvedAt: new Date("2026-10-21T00:00:00Z"),
        createdBy: 9,
      }),
    );
    await db().insert(s.accountingEntries).values({
      entryType: "PAYMENT_IN",
      entryDate: new Date("2026-10-21T00:00:00Z"),
      supplierId: 50,
      branchId: 1,
      receiptId: inRec50,
      amount: "27.00",
      createdBy: 9,
    });

    const p = await previewSupplierBookSettlement({ supplierId: 50, branchId: 1 });
    expect(p.classifyInvoiceIds).toEqual([50]);
    expect(p.usdBefore).toBe("0.00");
    expect(p.retainedReturnCredits).toEqual([
      { invoiceId: 155, returnIds: [15], iqd: "27.00", usd: "0.00" },
    ]);
    await adoptSupplierBookSettlement(
      {
        supplierId: 50,
        branchId: 1,
        requestKey: "ADOPT-SHVAN-50",
        expectedPlanHash: p.planHash,
      },
      actor,
    );
    const [inv50] = await db()
      .select()
      .from(s.supplierInvoices)
      .where(eq(s.supplierInvoices.id, 50));
    expect(inv50.liabilityClass).toBe("LEGACY_AP");
    expect(inv50.paymentGate).toBe("SETTLED");
    expect(inv50.legacySettledAmount).toBe("0.00");

    // Cancelling the adopted POUSD-PAY receipt through the production cancelVoucher + approveVoucher
    // flow coordinates unapply with reversePurchaseUsdSettlementTx without double-subtracting PO caches
    const cancellation = await cancelVoucher(usdPayment.receiptId, {
      userId: 7,
      branchId: 1,
      role: "accountant",
    });
    await approveVoucher(Number(cancellation.approvalReceiptId), actor);
    const [inv50Reopened] = await db()
      .select()
      .from(s.supplierInvoices)
      .where(eq(s.supplierInvoices.id, 50));
    expect(inv50Reopened.paymentGate).toBe("OPEN");
    const [po56After] = await db()
      .select()
      .from(s.purchaseOrders)
      .where(eq(s.purchaseOrders.id, 56));
    expect(po56After.paidAmount).toBe("0.00");
    expect(po56After.paidUsd).toBe("0.00");
    const [sup50After] = await db()
      .select()
      .from(s.suppliers)
      .where(eq(s.suppliers.id, 50));
    expect(sup50After.currentBalance).toBe("914760.00");
    expect(sup50After.currentBalanceUsd).toBe("594.00");
  });
});
