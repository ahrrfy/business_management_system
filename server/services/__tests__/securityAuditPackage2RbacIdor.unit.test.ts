import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shifts, users } from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import type { CustomerInTransitCodExposure } from "../delivery/inTransitCodExposure";

const state = vi.hoisted(() => ({
  db: null as unknown as DB | null,
  tx: null as unknown as Tx,
  auditCalls: [] as Array<Record<string, unknown>>,
  anomalyWatchResult: null as Record<string, unknown> | null,
  apAgingResult: [] as Array<Record<string, unknown>>,
  stockStatusResult: { rows: [], totals: { outCount: 0, lowCount: 0 } },
  creditExposureResult: null as Record<string, unknown> | null,
  listSupplierPaymentCashSourcesSpy: null as
    | ((...args: unknown[]) => unknown)
    | null,
  codExposureSpy: null as
    | ((
        runner: unknown,
        customerIds: number[],
        branchId?: number | null,
      ) => Promise<Map<number, CustomerInTransitCodExposure>>)
    | null,
}));

vi.mock("../../db", () => ({
  getDb: () => state.db,
}));

vi.mock("../tx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tx")>();
  return {
    ...actual,
    requireDb: () => {
      if (!state.db) throw new Error("Mock DB not configured");
      return state.db;
    },
    withTx: async <T>(fn: (tx: Tx) => Promise<T>) => fn(state.tx),
  };
});

vi.mock("../auditService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auditService")>();
  return {
    ...actual,
    logAudit: vi.fn(async (_ctx: unknown, entry: Record<string, unknown>) => {
      state.auditCalls.push(entry);
    }),
    logAuditTx: vi.fn(async (_tx: unknown, _actor: unknown, entry: Record<string, unknown>) => {
      state.auditCalls.push(entry);
    }),
  };
});

vi.mock("../reports/anomalyWatch", () => ({
  getAnomalyWatch: vi.fn(async () => state.anomalyWatchResult),
}));

vi.mock("../reports/apAging", () => ({
  getAPAging: vi.fn(async () => state.apAgingResult),
}));

vi.mock("../reportsInventoryService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../reportsInventoryService")>();
  return {
    ...actual,
    getStockStatus: vi.fn(async () => state.stockStatusResult),
  };
});

vi.mock("../reportsCreditExposureService", () => ({
  getCreditExposure: vi.fn(async () => state.creditExposureResult),
}));

vi.mock("../delivery/inTransitCodExposure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery/inTransitCodExposure")>();
  return {
    ...actual,
    getCustomerInTransitCodExposure: vi.fn(async (runner, customerIds, branchId) =>
      state.codExposureSpy
        ? state.codExposureSpy(runner, customerIds, branchId)
        : actual.getCustomerInTransitCodExposure(runner, customerIds, branchId),
    ),
  };
});

import { customerRouter } from "../../routers/customerRouter";
import { deliveryWorkflowRouter } from "../../routers/deliveryWorkflowRouter";
import { dashboardRouter } from "../../routers/digitalCards/dashboardRouter";
import { offeringsRouter } from "../../routers/digitalCards/offeringsRouter";
import { salesRouter } from "../../routers/digitalCards/salesRouter";
import { walletsRouter } from "../../routers/digitalCards/walletsRouter";
import { exchangeRouter } from "../../routers/exchangeRouter";
import { purchaseReturnsRouter } from "../../routers/purchaseReturns";
import { purchaseRouter } from "../../routers/purchaseRouter";
import { reportsRouter } from "../../routers/reportsRouter";
import { statutoryAccountingRouter } from "../../routers/statutoryAccountingRouter";
import { supplierPaymentsRouter } from "../../routers/supplierPaymentsRouter";
import { updateCustomerFeedbackStatus } from "../customerFeedbackService";
import { getCustomerOperations } from "../customerOperationsService";
import { listConsignmentCustodyReviewItems } from "../delivery/custody";
import { expireStaleIntents } from "../digitalCards/intentService";
import { reconcileExchange } from "../exchange/reconcile";
import { updatePurchaseControlSettings } from "../purchase/requisitions";
import { autoSettleCustomerAccountTx } from "../reconciliation/autoSettlementService";
import { getManagementAlerts } from "../reportsAlertsService";

function makeCtx(userOverrides: Record<string, unknown> = {}) {
  return {
    req: { headers: {}, ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
    res: { cookie() {}, clearCookie() {} },
    sessionId: 1,
    user: {
      id: 50,
      openId: "u-50",
      name: "Test User",
      role: "manager",
      branchId: 2,
      isOwner: false,
      isActive: true,
      mustChangePassword: false,
      passwordHash: "scrypt$00$00",
      totpEnabledAt: new Date(),
      lockedUntil: null,
      permissionsOverride: null,
      atomicPermissions: null,
      resolvedAtomicPermissions: null,
      operationPolicyEnabled: false,
      resolvedOperationPolicy: null,
      ...userOverrides,
    },
  } as never;
}

type QueryRecorder = {
  limits: number[];
  wheres: unknown[];
  tables: unknown[];
  updates: Array<{ table: unknown; values: unknown }>;
};

function createChainDb(
  resolver: (ctx: {
    table: unknown;
    callIndex: number;
    limit?: number;
    where?: unknown;
  }) => unknown[],
  executeResolver?: (query: unknown) => unknown,
): { db: DB; recorder: QueryRecorder } {
  const recorder: QueryRecorder = {
    limits: [],
    wheres: [],
    tables: [],
    updates: [],
  };
  let callIndex = 0;

  const makeSelect = () => () => {
    let table: unknown = null;
    let limitVal: number | undefined;
    let whereVal: unknown;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        recorder.tables.push(t);
        return chain;
      },
      innerJoin() {
        return chain;
      },
      leftJoin() {
        return chain;
      },
      where(w: unknown) {
        whereVal = w;
        recorder.wheres.push(w);
        return chain;
      },
      groupBy() {
        return chain;
      },
      having() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      limit(n: number) {
        limitVal = n;
        recorder.limits.push(n);
        return chain;
      },
      offset() {
        return chain;
      },
      for() {
        return chain;
      },
      then(onFulfilled: (rows: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) {
        const idx = callIndex++;
        const rows = resolver({ table, callIndex: idx, limit: limitVal, where: whereVal });
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return chain;
  };

  const db = {
    select: makeSelect(),
    update: (table: unknown) => ({
      set: (values: unknown) => {
        recorder.updates.push({ table, values });
        return {
          where: async () => [{ affectedRows: 1 }],
        };
      },
    }),
    insert: () => ({
      values: async () => [{ insertId: 1 }],
    }),
    delete: () => ({
      where: async () => [{ affectedRows: 1 }],
    }),
    execute: async (q: unknown) => (executeResolver ? executeResolver(q) : [[]]),
  } as unknown as DB;

  return { db, recorder };
}

beforeEach(() => {
  state.db = null;
  state.tx = null as unknown as Tx;
  state.auditCalls = [];
  state.anomalyWatchResult = null;
  state.apAgingResult = [];
  state.stockStatusResult = { rows: [], totals: { outCount: 0, lowCount: 0 } };
  state.creditExposureResult = null;
  state.listSupplierPaymentCashSourcesSpy = null;
  state.codExposureSpy = null;
});

describe("Package 2 — Fix 1: Cross-branch IDOR in customers.autoSettle & autoSettleAll", () => {
  it("blocks non-cross-branch manager from customers.autoSettleAll and allows admin with audit log", async () => {
    const managerCaller = customerRouter.createCaller(
      makeCtx({ role: "manager", branchId: 2, isOwner: false }),
    );
    await expect(managerCaller.autoSettleAll({ limit: 10 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const { db } = createChainDb(() => []);
    state.tx = db as unknown as Tx;
    const adminCaller = customerRouter.createCaller(
      makeCtx({ role: "admin", branchId: null, isOwner: true }),
    );
    const res = await adminCaller.autoSettleAll({ limit: 10 });
    expect(res.customerCount).toBe(0);
    expect(state.auditCalls.some((c) => c.action === "customer.autoSettleAll")).toBe(true);
  });

  it("fails closed on customers.autoSettle when non-cross-branch user has branchId=null", async () => {
    const unassignedMgr = customerRouter.createCaller(
      makeCtx({ role: "manager", branchId: null, isOwner: false }),
    );
    await expect(unassignedMgr.autoSettle({ customerId: 10 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("scopes customers.autoSettle to caller branch and records audit entry", async () => {
    const { db, recorder } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) return []; // openInvoices scoped by branchId
      return [{ id: 10, name: "عميل فرع 2", currentBalance: "0.00" }];
    });
    state.tx = db as unknown as Tx;

    const branch2Mgr = customerRouter.createCaller(
      makeCtx({ role: "manager", branchId: 2, isOwner: false }),
    );
    const res = await branch2Mgr.autoSettle({ customerId: 10 });
    expect(res.settledInvoicesCount).toBe(0);
    expect(recorder.wheres.length).toBeGreaterThanOrEqual(1);
    expect(state.auditCalls).toContainEqual(
      expect.objectContaining({
        action: "customer.autoSettle",
        entityType: "customer",
        entityId: 10,
        newValue: expect.objectContaining({ branchId: 2 }),
      }),
    );
  });

  it("autoSettleCustomerAccountTx accepts branchId option without touching foreign-branch invoices", async () => {
    const { db, recorder } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) return [];
      return [{ id: 10, name: "عميل", currentBalance: "-5000.00" }];
    });
    const res = await autoSettleCustomerAccountTx(
      db as unknown as Tx,
      10,
      { userId: 50, branchId: 2, role: "manager" },
      { branchId: 2 },
    );
    expect(res.settledInvoicesCount).toBe(0);
    expect(recorder.updates).toHaveLength(0);
  });
});

describe("Package 2 — Fix 2: Strict canSeeCostForUser on reports, statutoryAccounting & managementAlerts", () => {
  it("blocks auditor (without cost visibility) on AP, supplier, trialBalance, GL & all 7 statutoryAccounting report routes", async () => {
    const auditorCtx = makeCtx({ role: "auditor", branchId: 1, isOwner: false });
    const repCaller = reportsRouter.createCaller(auditorCtx);
    const statCaller = statutoryAccountingRouter.createCaller(auditorCtx);

    await expect(repCaller.apAging()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      repCaller.supplierStatement({ supplierId: 1 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      repCaller.batchInvoicesData({ partyType: "SUPPLIER", partyId: 1 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      repCaller.arApAgingDetail({ side: "AP" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      repCaller.trialBalance({ from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      repCaller.generalLedger({ accountId: 1, from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Customer side of batchInvoicesData stays accessible to auditor
    state.db = null;
    const customerBatch = await repCaller.batchInvoicesData({
      partyType: "CUSTOMER",
      partyId: 1,
    });
    expect(customerBatch.partyType).toBe("CUSTOMER");

    await expect(
      statCaller.trialBalance({ from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.incomeStatement({ from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.balanceSheet({ asOf: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.accountLedger({ accountId: 1, from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.accountLedgerExport({ accountId: 1, from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.generalJournal({ from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      statCaller.accountantPack({ from: "2026-01-01", to: "2026-01-31" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("masks currentBalance in reports.supplierSearch & supplierGet when !canSeeCostForUser, preserves for accountant", async () => {
    const { db } = createChainDb(() => [
      { id: 7, name: "مورد الورق", phone: "07800000001", currentBalance: "450000.00" },
    ]);
    state.db = db;

    const auditorCaller = reportsRouter.createCaller(
      makeCtx({ role: "auditor", branchId: 1 }),
    );
    const searchAud = await auditorCaller.supplierSearch({ q: "ورق" });
    expect(searchAud.rows[0]?.currentBalance).toBeNull();
    const getAud = await auditorCaller.supplierGet({ supplierId: 7 });
    expect(getAud?.currentBalance).toBeNull();

    const acctCaller = reportsRouter.createCaller(
      makeCtx({ role: "accountant", branchId: 1 }),
    );
    const searchAcct = await acctCaller.supplierSearch({ q: "ورق" });
    expect(searchAcct.rows[0]?.currentBalance).toBe("450000.00");
    const getAcct = await acctCaller.supplierGet({ supplierId: 7 });
    expect(getAcct?.currentBalance).toBe("450000.00");
  });

  it("strips dead-stock, ap-due, and radar-below-cost alerts when includeCost=false while retaining non-cost alerts", async () => {
    let executeCall = 0;
    const { db } = createChainDb(
      () => [],
      () => {
        executeCall += 1;
        // Return deadStock row when queried
        return [[{ cnt: 3, total: "900000.00" }]];
      },
    );
    state.db = db;
    state.apAgingResult = [{ currentBalance: "500000.00", unpaidTotal: "500000.00" }];
    state.anomalyWatchResult = {
      kpis: {
        belowCostLines: 4,
        belowCostLoss: "120000.00",
        flaggedDiscountCashiers: 2,
        flaggedReturnSellers: 0,
        flaggedShortageCashiers: 0,
        flaggedDeliveryCustody: 0,
        sequenceGapDays: 0,
        reversedVouchers: 0,
        flaggedConsignWithdrawers: 0,
        flaggedCancelledFundedDrafters: 0,
        flaggedTelecomCollectors: 0,
        fundedStaleDrafts: 0,
        flaggedOthersCollectors: 0,
        flaggedFundedReducers: 0,
        flaggedDeliveryShortRemits: 0,
      },
    };

    const hidden = await getManagementAlerts({ branchId: 1, isAdmin: false, includeCost: false });
    const hiddenKeys = hidden.alerts.map((a) => a.key);
    expect(hiddenKeys).not.toContain("dead-stock");
    expect(hiddenKeys).not.toContain("ap-due");
    expect(hiddenKeys).not.toContain("radar-below-cost");
    expect(hiddenKeys).toContain("radar-cashier-discounts");

    const visible = await getManagementAlerts({ branchId: 1, isAdmin: false, includeCost: true });
    const visibleKeys = visible.alerts.map((a) => a.key);
    expect(visibleKeys).toContain("dead-stock");
    expect(visibleKeys).toContain("ap-due");
    expect(visibleKeys).toContain("radar-below-cost");
    expect(executeCall).toBeGreaterThan(0);
  });

  it("lists all 12 newly cost-gated operations in COST_VISIBILITY_PATHS in scripts/generate-operation-permissions.mjs", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "scripts/generate-operation-permissions.mjs"),
      "utf8",
    );
    for (const opPath of [
      "reports.apAging",
      "reports.supplierStatement",
      "reports.trialBalance",
      "reports.generalLedger",
      "statutoryAccounting.trialBalance",
      "statutoryAccounting.incomeStatement",
      "statutoryAccounting.balanceSheet",
      "statutoryAccounting.accountLedger",
      "statutoryAccounting.accountLedgerExport",
      "statutoryAccounting.generalJournal",
      "statutoryAccounting.accountantPack",
      "digitalCards.wallets.statement",
    ]) {
      expect(src, opPath).toContain(`"${opPath}"`);
    }
  });
});

describe("Package 2 — Fix 3: Cross-branch IDOR in digitalCards.sales.expireStale", () => {
  it("fails closed for non-cross-branch user without branchId and filters foreign intents in expireStaleIntents", async () => {
    const unassigned = salesRouter.createCaller(
      makeCtx({ role: "manager", branchId: null, isOwner: false }),
    );
    await expect(unassigned.expireStale()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Even if DB returned a stale intent from branch 9, expireStaleIntents skips it when branchId=3
    const past = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-02T00:00:00.000Z");
    const { db, recorder } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) return [{ id: 99 }];
      return [
        {
          id: 99,
          branchId: 9,
          status: "PREPARED",
          expiresAt: past,
          externalPaymentAttemptId: null,
          paymentMethod: "CASH",
          checkoutSnapshot: null,
        },
      ];
    });
    const res = await expireStaleIntents(db as unknown as Tx, now, 3);
    expect(res).toEqual({ expired: 0, needsReview: 0 });
    expect(recorder.updates).toHaveLength(0);
  });
});

describe("Package 2 — Fix 4: Cross-branch scoping & pending cap in exchange.reconcile", () => {
  it("rejects unassigned branch and foreign branchId on exchange.reconcile", async () => {
    const unassigned = exchangeRouter.createCaller(
      makeCtx({ role: "manager", branchId: null, isOwner: false }),
    );
    await expect(
      unassigned.reconcile({
        exchangeHouseId: 1,
        statedBalanceIqd: "0",
        statedBalanceUsd: "0",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const branch2 = exchangeRouter.createCaller(
      makeCtx({ role: "manager", branchId: 2, isOwner: false }),
    );
    await expect(
      branch2.reconcile({
        exchangeHouseId: 1,
        statedBalanceIqd: "0",
        statedBalanceUsd: "0",
        branchId: 5,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("computes branch-scoped balances when branchId is provided and caps pending rows at 500 with truncated=true", async () => {
    const manyPending = Array.from({ length: 501 }, (_, idx) => ({
      txnNumber: `EX-1-${idx + 1}`,
      type: "DEPOSIT",
      currency: "IQD",
      iqdAmount: "1000.00",
      usdAmount: "0.00",
      executedAt: new Date("2026-08-12T10:00:00.000Z"),
      createdAt: new Date("2026-08-12T10:00:00.000Z"),
    }));
    const { db, recorder } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        // Company-wide house balance is 9,999,999, but branch 2 only deposited 250,000
        return [{ id: 1, name: "صيرفة", balanceIqd: "9999999.00", balanceUsd: "5000.00" }];
      }
      if (callIndex === 1) {
        return [
          {
            txnNumber: "EX-B2-1",
            type: "DEPOSIT",
            currency: "IQD",
            iqdAmount: "250000.00",
            usdAmount: "0.00",
            commission: "0.00",
            commissionIqd: "0.00",
            fxDiff: "0.00",
          },
        ];
      }
      return manyPending;
    });
    state.db = db;

    const rec = await reconcileExchange({
      exchangeHouseId: 1,
      statedBalanceIqd: "250000.00",
      statedBalanceUsd: "0.00",
      asOfDate: "2026-08-10",
      branchId: 2,
    });
    expect(rec).not.toBeNull();
    expect(rec?.ourBalanceIqd).toBe("250000.00");
    expect(rec?.ourBalanceUsd).toBe("0.00");
    expect(rec?.matched).toBe(true);
    expect(rec?.pending).toHaveLength(500);
    expect(rec?.truncated).toBe(true);
    expect(recorder.limits).toContain(501);
  });
});

describe("Package 2 — Fix 5: customers.{dossier360,operations,updateFeedbackStatus} scoping & redaction", () => {
  it("masks recentInvoices monetary fields and ACTIVE coupon codes in dossier360 for cashier without sales/campaigns", async () => {
    const { db } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [{ id: 11, name: "زبون", currentBalance: "50000.00", creditLimit: "100000.00", isActive: true }];
      }
      if (callIndex === 1) return [{ totalSpend: "150000.00", count: 2, lastDate: "2026-08-01" }];
      if (callIndex === 2) return [{ count: 1, lastDate: "2026-08-02" }];
      if (callIndex === 3) {
        return [
          {
            id: 101,
            invoiceNumber: "INV-101",
            invoiceDate: new Date("2026-08-01"),
            total: "75000.00",
            status: "PAID",
            paidAmount: "75000.00",
            remainingAmount: "0.00",
          },
        ];
      }
      if (callIndex === 4) return [];
      if (callIndex === 5) return [{ totalCount: 1, avgRating: "5", openComplaints: 0, resolvedComplaints: 1, uninvitedFiveStars: 0 }];
      if (callIndex === 6) {
        return [
          {
            id: 201,
            workOrderId: null,
            workOrderNumber: null,
            rating: 5,
            category: "GENERAL",
            sentiment: "POSITIVE",
            comment: "ممتاز",
            issueStatus: "RESOLVED",
            rootCauseStation: null,
            resolutionAction: null,
            smartGuidance: null,
            googleReviewInviteSent: true,
            createdAt: new Date("2026-08-01"),
            giftCouponCode: "SECRET-ACTIVE-CODE",
            giftCouponStatus: "ACTIVE",
          },
        ];
      }
      if (callIndex === 7) {
        return [
          {
            id: 301,
            code: "SECRET-ACTIVE-CODE",
            status: "ACTIVE",
            issuedAt: new Date("2026-08-01"),
            redemptionCount: 0,
            programName: "ترضية",
            discountAmount: "10000.00",
            discountPercent: "0.00",
            discountType: "FIXED",
            validTo: null,
          },
          {
            id: 302,
            code: "USED-COUPON-1",
            status: "REDEEMED",
            issuedAt: new Date("2026-07-01"),
            redemptionCount: 1,
            programName: "ترضية",
            discountAmount: "5000.00",
            discountPercent: "0.00",
            discountType: "FIXED",
            validTo: null,
          },
        ];
      }
      return [];
    });
    state.db = db;

    const cashierCaller = customerRouter.createCaller(
      makeCtx({
        role: "cashier",
        branchId: 2,
        permissionsOverride: { crm: "READ", sales: "NONE", campaigns: "NONE" },
      }),
    );
    const res = await cashierCaller.dossier360({ customerId: 11 });
    expect(res.recentInvoices[0]?.total).toBeNull();
    expect(res.recentInvoices[0]?.paidAmount).toBeNull();
    expect(res.recentInvoices[0]?.remainingAmount).toBeNull();
    expect(res.recentFeedback[0]?.giftCouponCode).toBeNull();
    expect(res.recentCoupons[0]?.code).toBeNull();
    expect(res.recentCoupons[1]?.code).toBe("USED-COUPON-1");
  });

  it("rejects customers.operations when non-cross-branch manager has branchId=null", async () => {
    const unassignedMgr = customerRouter.createCaller(
      makeCtx({ role: "manager", branchId: null, isOwner: false }),
    );
    await expect(unassignedMgr.operations({})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("blocks cross-branch and unassigned feedback status updates in updateCustomerFeedbackStatus", async () => {
    const { db, recorder } = createChainDb(() => [
      { id: 44, customerId: 11, branchId: 5, issueStatus: "NEW" },
    ]);
    state.tx = db as unknown as Tx;

    // Non-cross-branch actor in branch 2 cannot update branch 5 feedback
    await expect(
      updateCustomerFeedbackStatus(
        { feedbackId: 44, customerId: 11, issueStatus: "RESOLVED" },
        { userId: 50, branchId: 2, role: "cashier", isOwner: false },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Non-cross-branch actor with unassigned branchId=null fails closed
    await expect(
      updateCustomerFeedbackStatus(
        { feedbackId: 44, customerId: 11, issueStatus: "RESOLVED" },
        { userId: 50, branchId: null, role: "manager", isOwner: false },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(recorder.updates).toHaveLength(0);

    // Same-branch actor succeeds
    const ok = await updateCustomerFeedbackStatus(
      { feedbackId: 44, customerId: 11, issueStatus: "RESOLVED" },
      { userId: 50, branchId: 5, role: "cashier", isOwner: false },
    );
    expect(ok).toEqual({ ok: true, status: "RESOLVED" });
    expect(recorder.updates).toHaveLength(1);
  });
});

describe("Package 2 — Fix 6: Blind shift close enforcement in supplierPayments.cashSources", () => {
  it("hides drawer availableCash & treasuryAvailableCash for purchasing role without canViewDrawerCash, and exposes them for manager", async () => {
    const purchasingUserRow = {
      id: 50,
      role: "purchasing",
      branchId: 1,
      isOwner: false,
      isActive: true,
      accessExpiresAt: null,
      customRoleId: null,
      permissionsOverride: null,
      operationPolicy: null,
      operationPolicyEnabled: false,
    };
    const { db } = createChainDb(({ table }) => {
      if (table === users) return [purchasingUserRow];
      if (table === shifts) return [{ id: 77, shiftType: "RETAIL", openingBalance: "100000.00" }];
      return [];
    });
    state.tx = db as unknown as Tx;

    const purchasingCaller = supplierPaymentsRouter.createCaller(
      makeCtx({ role: "purchasing", branchId: 1, isOwner: false }),
    );
    const res = await purchasingCaller.cashSources({ branchId: 1 });
    expect(res.drawers).toEqual([{ id: 77, shiftType: "RETAIL" }]);
    expect("availableCash" in (res.drawers[0] ?? {})).toBe(false);
    expect("treasuryAvailableCash" in res).toBe(false);

    // Manager has canViewDrawerCash === true -> balances included
    const managerUserRow = {
      id: 51,
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      accessExpiresAt: null,
      customRoleId: null,
      permissionsOverride: null,
      operationPolicy: null,
      operationPolicyEnabled: false,
    };
    const { db: mgrDb } = createChainDb(
      ({ table }) => {
        if (table === users) return [managerUserRow];
        if (table === shifts) return [{ id: 78, shiftType: "RETAIL", openingBalance: "100000.00" }];
        return [{ total: "0.00", v: "0.00", net: "0.00" }];
      },
      () => [[{ total: "0.00", v: "0.00", net: "0.00" }]],
    );
    state.tx = mgrDb as unknown as Tx;
    const managerCaller = supplierPaymentsRouter.createCaller(
      makeCtx({ id: 51, role: "manager", branchId: 1, isOwner: false }),
    );
    const mgrRes = await managerCaller.cashSources({ branchId: 1 });
    expect(mgrRes.drawers[0]?.id).toBe(78);
    expect("availableCash" in (mgrRes.drawers[0] ?? {})).toBe(true);
    expect("treasuryAvailableCash" in mgrRes).toBe(true);
  });
});

describe("Package 2 — Fix 7: purchaseReturns.{list,get} redaction & purchases.updateControlSettings role gate", () => {
  it("redacts all purchase cost fields on purchaseReturns.list and purchaseReturns.get when !canSeeCostForUser", async () => {
    const { db } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [
          {
            id: 1,
            purchaseReturnId: 10,
            returnNumber: "PR-10",
            origin: "GOVERNED",
            entryDate: "2026-08-01",
            supplierId: 3,
            supplierName: "مورد",
            branchId: 1,
            purchaseOrderId: 5,
            purchaseOrderNumber: "PO-5",
            amount: "250000.00",
            notes: null,
            createdBy: 1,
            createdByName: "أحمد",
            createdAt: new Date("2026-08-01"),
            settlement: "CREDIT",
            cashRefundAmount: "50000.00",
            creditOffsetAmount: "200000.00",
          },
        ];
      }
      return [{ c: 1 }];
    });
    state.db = db;

    const purchasingCaller = purchaseReturnsRouter.createCaller(
      makeCtx({ role: "purchasing", branchId: 1, isOwner: false }),
    );
    const listRes = await purchasingCaller.list({});
    expect(listRes.rows[0]?.amount).toBeNull();
    expect(listRes.rows[0]?.cashRefundAmount).toBeNull();
    expect(listRes.rows[0]?.creditOffsetAmount).toBeNull();

    // Now test get
    const { db: dbGet } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [
          {
            id: 10,
            returnNumber: "PR-10",
            origin: "GOVERNED",
            status: "POSTED",
            netAmount: "200000.00",
            taxAmount: "50000.00",
            totalAmount: "250000.00",
            cashRefundAmount: "50000.00",
            creditOffsetAmount: "200000.00",
          },
        ];
      }
      return [
        {
          item: {
            id: 1,
            purchaseReturnId: 10,
            variantId: 9,
            quantity: "2",
            baseQuantity: 2,
            unitPrice: "125000.00",
            lineTotal: "250000.00",
            valuationEvidence: null,
            valuationEvidenceHash: null,
            productNameSnapshot: "ورق A4",
            variantNameSnapshot: "أبيض",
          },
          liveVariantName: "أبيض",
          liveColor: null,
          liveColorHex: null,
          liveSize: null,
          liveVariantKind: null,
          liveSku: "A4-W",
        },
      ];
    });
    state.db = dbGet;
    const getRes = await purchasingCaller.get({ id: 10 });
    expect(getRes.netAmount).toBeNull();
    expect(getRes.taxAmount).toBeNull();
    expect(getRes.totalAmount).toBeNull();
    expect(getRes.cashRefundAmount).toBeNull();
    expect(getRes.creditOffsetAmount).toBeNull();
    expect(getRes.items[0]?.unitPrice).toBeNull();
    expect(getRes.items[0]?.lineTotal).toBeNull();
  });

  it("blocks purchasing & warehouse roles from purchases.updateControlSettings and updatePurchaseControlSettings", async () => {
    const payload = {
      branchId: 1,
      expectedVersion: 0,
      requireRequisition: true,
      allowEmergencyOrder: false,
      requireEmergencyApproval: true,
      priceTolerancePercent: "5",
      totalToleranceAmount: "10000",
      blockUninvoicedReceiptsAtClose: true,
    };
    const purchasingCaller = purchaseRouter.createCaller(
      makeCtx({ role: "purchasing", branchId: 1, isOwner: false }),
    );
    await expect(purchasingCaller.updateControlSettings(payload)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    await expect(
      updatePurchaseControlSettings(payload, { userId: 50, branchId: 1, role: "warehouse" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("Package 2 — Fix 8: Profit-margin & balance redaction in digitalCards admin reads", () => {
  it("redacts margins in offerings.{list,get}, wallet balances in wallets.{list,get,lowBalance} & dashboard.providerBalances, and blocks wallets.statement", async () => {
    const nonCostCtx = makeCtx({
      role: "auditor",
      branchId: 1,
      isOwner: false,
      permissionsOverride: { digital_cards: "READ" },
    });

    // 1) offerings.list & offerings.get
    const { db: offerDb } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [
          {
            id: 1,
            providerId: 2,
            fixedMargin: "1500.00",
            marginPercent: "3.50",
            minimumMargin: "500.00",
            ownImageDataUrl: null,
            providerLogoDataUrl: null,
          },
        ];
      }
      return [{ offeringId: 1, branchId: 1, branchName: "الفرع 1", walletId: 1, displayOrder: 0 }];
    });
    state.db = offerDb;
    const offCaller = offeringsRouter.createCaller(nonCostCtx);
    const offList = await offCaller.list();
    expect(offList[0]?.fixedMargin).toBeNull();
    expect(offList[0]?.marginPercent).toBeNull();
    expect(offList[0]?.minimumMargin).toBeNull();

    const { db: offerGetDb } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [
          {
            id: 1,
            providerId: 2,
            fixedMargin: "1500.00",
            marginPercent: "3.50",
            minimumMargin: "500.00",
            ownImageDataUrl: null,
            providerLogoDataUrl: null,
          },
        ];
      }
      return [{ offeringId: 1, branchId: 1 }];
    });
    state.db = offerGetDb;
    const offGet = await offCaller.get({ id: 1 });
    expect(offGet.fixedMargin).toBeNull();
    expect(offGet.marginPercent).toBeNull();
    expect(offGet.minimumMargin).toBeNull();

    // 2) wallets.list, wallets.get, wallets.lowBalance, wallets.statement
    const { db: walletDb } = createChainDb(() => [
      {
        id: 10,
        walletId: 10,
        walletName: "محفظة زين",
        branchId: 1,
        branchName: "الفرع 1",
        providerId: 2,
        providerName: "زين",
        currentBalance: "5000000.00",
        reservedBalance: "250000.00",
        threshold: "1000000.00",
      },
    ]);
    state.db = walletDb;
    const walCaller = walletsRouter.createCaller(nonCostCtx);
    const wList = await walCaller.list();
    expect(wList[0]?.currentBalance).toBeNull();
    expect(wList[0]?.reservedBalance).toBeNull();
    const wGet = await walCaller.get({ id: 10 });
    expect(wGet.currentBalance).toBeNull();
    expect(wGet.reservedBalance).toBeNull();
    const wLow = await walCaller.lowBalance();
    expect(wLow[0]?.currentBalance).toBeNull();
    expect(wLow[0]?.reservedBalance).toBeNull();
    expect(wLow[0]?.threshold).toBeNull();
    await expect(walCaller.statement({ walletId: 10 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // 3) dashboard.providerBalances
    const dashCaller = dashboardRouter.createCaller(nonCostCtx);
    const pb = await dashCaller.providerBalances();
    expect(pb.totalAsset).toBeNull();
    expect(pb.wallets[0]?.currentBalance).toBeNull();
    expect(pb.wallets[0]?.reservedBalance).toBeNull();
    expect(pb.wallets[0]?.available).toBeNull();
  });
});

describe("Package 2 — Fix 9: Unit cost redaction in delivery.workflow.listCustodyReviews", () => {
  it("redacts originalIssueUnitCost & originalIssueValue for non-cost callers and preserves for managers", async () => {
    const custodyRows = [
      {
        id: 1,
        consignmentId: 55,
        sourceLineKey: "line-1",
        itemKind: "PRODUCT",
        baseQuantity: 4,
        originalIssueUnitCost: "12500.00",
        originalIssueValue: "50000.00",
        reviewStatus: "REVIEW_REQUIRED",
        reviewReason: "NEEDS_VERIFY",
        version: 1,
      },
    ];
    const makeTx = () =>
      createChainDb(({ callIndex }) =>
        callIndex === 0 ? [{ id: 55, branchId: 1 }] : custodyRows,
      ).db as unknown as Tx;

    // Default service call fails closed (includeCost=false)
    state.tx = makeTx();
    const directDefault = await listConsignmentCustodyReviewItems(55, {
      userId: 50,
      branchId: 1,
      role: "cashier",
    });
    expect(directDefault[0]?.originalIssueUnitCost).toBeNull();
    expect(directDefault[0]?.originalIssueValue).toBeNull();

    // Router call as cashier (delivery READ, no cost visibility)
    state.tx = makeTx();
    const cashierCaller = deliveryWorkflowRouter.createCaller(
      makeCtx({ role: "cashier", branchId: 1, permissionsOverride: { delivery: "READ" } }),
    );
    const redacted = await cashierCaller.listCustodyReviews({ consignmentId: 55 });
    expect(redacted[0]?.originalIssueUnitCost).toBeNull();
    expect(redacted[0]?.originalIssueValue).toBeNull();

    // Router call as manager (has cost visibility)
    state.tx = makeTx();
    const mgrCaller = deliveryWorkflowRouter.createCaller(
      makeCtx({ role: "manager", branchId: 1 }),
    );
    const full = await mgrCaller.listCustodyReviews({ consignmentId: 55 });
    expect(full[0]?.originalIssueUnitCost).toBe("12500.00");
    expect(full[0]?.originalIssueValue).toBe("50000.00");
  });
});

describe("Package 2 — Fix 10: Unbounded query caps in reports.{batchInvoicesData,customersIndex,suppliersIndex}", () => {
  it("caps customersIndex and suppliersIndex at 5000 rows", async () => {
    const { db, recorder } = createChainDb(() => []);
    state.db = db;
    const mgrCaller = reportsRouter.createCaller(
      makeCtx({ role: "manager", branchId: 1 }),
    );
    await mgrCaller.customersIndex();
    await mgrCaller.suppliersIndex();
    expect(recorder.limits).toEqual([5000, 5000]);
  });

  it("caps reports.batchInvoicesData at 500 rows with hasMore=true when >500 invoices exist", async () => {
    const manyInvoices = Array.from({ length: 501 }, (_, idx) => ({
      id: idx + 1,
      invoiceNumber: `INV-${idx + 1}`,
      invoiceDate: new Date("2026-08-01"),
      status: "PAID",
      branchId: 1,
      branchName: "الفرع 1",
      subtotal: "1000.00",
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: "1000.00",
      paidAmount: "1000.00",
      returnedTotal: "0.00",
      paymentMethod: "CASH",
      notes: null,
      createdByName: "كاشير",
    }));
    const { db, recorder } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) return [{ id: 1, name: "عميل", currentBalance: "0.00" }];
      if (callIndex === 1) return manyInvoices;
      return [];
    });
    state.db = db;

    const mgrCaller = reportsRouter.createCaller(
      makeCtx({ role: "manager", branchId: 1 }),
    );
    const res = await mgrCaller.batchInvoicesData({
      partyType: "CUSTOMER",
      partyId: 1,
      includeItems: false,
    });
    expect(res.invoices).toHaveLength(500);
    expect(res.hasMore).toBe(true);
    expect(recorder.limits).toContain(501);

    // Supplier side also caps at 500 with hasMore=true for cost-authorized manager
    const manyPos = Array.from({ length: 501 }, (_, idx) => ({
      id: idx + 1,
      poNumber: `PO-${idx + 1}`,
      orderDate: new Date("2026-08-01"),
      status: "RECEIVED",
      branchId: 1,
      branchName: "الفرع 1",
      settlementType: "CREDIT",
      agreedCurrency: "IQD",
      agreedRate: null,
      usdTotal: null,
      subtotal: "2000.00",
      taxAmount: "0.00",
      invoiceDiscount: "0.00",
      total: "2000.00",
      paidAmount: "0.00",
      notes: null,
      createdByName: "مدير",
      approvedByName: "مدير",
    }));
    const { db: supDb, recorder: supRec } = createChainDb(({ callIndex }) => {
      if (callIndex === 0) {
        return [{ id: 2, name: "مورد", currentBalance: "1000000.00", currentBalanceUsd: "0.00" }];
      }
      if (callIndex === 1) return manyPos;
      return [];
    });
    state.db = supDb;
    const supRes = await mgrCaller.batchInvoicesData({
      partyType: "SUPPLIER",
      partyId: 2,
      includeItems: false,
    });
    expect(supRes.invoices).toHaveLength(500);
    expect(supRes.hasMore).toBe(true);
    expect(supRec.limits).toContain(501);
  });

  it("uses branch-scoped fresh COD for branch overdueAmount while keeping company-wide COD for realCreditBalance", async () => {
    let execIdx = 0;
    const { db } = createChainDb(
      () => [],
      () => {
        const i = execIdx++;
        if (i === 0) {
          return [[
            {
              id: 77,
              name: "عميل متعدد الفروع",
              phone: null,
              whatsapp: null,
              city: null,
              district: null,
              customerType: "REGULAR",
              defaultPriceTier: "RETAIL",
              creditLimit: "500000.00",
              currentBalance: "200000.00",
              legacyCode: null,
              isActive: 1,
              createdAt: new Date("2026-08-01"),
              overdueAmount: "100000.00",
              oldestDueDate: "2026-07-01",
              lastPurchaseDate: "2026-07-01",
              lastContactAt: null,
              promisedDate: null,
              lastReminderAt: null,
              openTasks: 0,
            },
          ]];
        }
        if (i === 1) return [[{ total: 1, receivable: "200000.00" }]];
        return [[]];
      },
    );
    state.db = db;

    const observedBranchArgs: Array<number | null | undefined> = [];
    state.codExposureSpy = async (_runner, _customerIds, branchId) => {
      observedBranchArgs.push(branchId);
      if (branchId == null) {
        // Company-wide: 100,000 IQD fresh COD sitting in branch B
        return new Map([
          [
            77,
            {
              totalInTransitCod: "100000.00",
              freshInTransitCod: "100000.00",
              overdueInTransitCod: "0.00",
              overdueConsignmentCount: 0,
            },
          ],
        ]);
      }
      // Branch A has NO fresh COD
      return new Map();
    };

    const res = await getCustomerOperations({ branchId: 1 });
    expect(observedBranchArgs).toEqual([undefined, 1]);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      realCreditBalance: "100000.00",
      overdueAmount: "100000.00",
    });
  });
});
