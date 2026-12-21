import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { DB, Tx } from "../../db";
import type { StoredOperationSnapshot } from "../authorization/operationAuthority";
import type { CurrentOperationalAuthority } from "../authorization/currentOperationalAuthority";

const state = vi.hoisted(() => ({
  db: null as DB | null,
  tx: null as Tx | null,
  operationUser: null as StoredOperationSnapshot | null,
  authorityByUserId: new Map<number, CurrentOperationalAuthority>(),
  charge: {
    id: 42,
    branchId: 1,
    requestId: null,
    invoiceId: 500,
    customerId: 9,
    category: "SERVICE" as const,
    status: "APPROVED" as const,
    description: "خدمة تغليف خاصة",
    amount: "25000.00",
    externalCost: "0.00",
    paidAmount: "25000.00",
    refundedAmount: "0.00",
    payeePaidAmount: "0.00",
    payeeSupplierId: null,
    payeePartyId: null,
    payeeUserId: null,
    payeeName: null,
    payeePhone: null,
    approvedBy: 1,
    createdBy: 2,
    legacyPostedAt: null,
    version: 3,
    clientRequestId: "fc-init",
    sourceHash: "src-hash",
    createdAt: new Date("2026-08-10T10:00:00.000Z"),
    updatedAt: new Date("2026-08-10T10:00:00.000Z"),
  },
  insertedReceipts: [] as Array<Record<string, unknown>>,
  updatedReceipts: [] as Array<Record<string, unknown>>,
  postedEntries: [] as Array<Record<string, unknown>>,
  executedSqlQueries: [] as Array<{ sql: string; params: unknown[] }>,
  lockOrder: [] as string[],
  createSaleInTxMock: vi.fn(async () => ({
    invoiceId: 910,
    invoiceNumber: "10910",
    status: "PENDING" as const,
    total: "80000.00",
  })),
  autoSettleMock: vi.fn(async () => ({
    totalSettledAmount: "15000.00",
    allocationsCount: 1,
  })),
}));

vi.mock("../../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db")>()),
  getDb: () => state.db,
}));

vi.mock("../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tx")>()),
  requireDb: () => state.db!,
  withTx: async (fn: (tx: Tx) => Promise<unknown>) => fn(state.tx!),
  enqueuePostCommit: () => undefined,
}));

vi.mock("../authorization/operationAuthority", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../authorization/operationAuthority")
    >();
  return {
    ...original,
    loadOperationUserTx: vi.fn(async () => state.operationUser!),
    assertOperationAuthorityTx: vi.fn(async () => true),
  };
});

vi.mock(
  "../authorization/currentOperationalAuthority",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../authorization/currentOperationalAuthority")
    >()),
    loadCurrentOperationalAuthorityTx: vi.fn(
      async (_tx: Tx, userId: number) => {
        const hit = state.authorityByUserId.get(Number(userId));
        if (!hit) {
          throw Object.assign(
            new Error("حساب منفذ العملية غير موجود في سجل المستخدمين"),
            { code: "FORBIDDEN" },
          );
        }
        return hit;
      },
    ),
  }),
);

vi.mock("../fulfillment/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fulfillment/core")>()),
  loadFulfillmentChargeTx: vi.fn(
    async (
      _tx: Tx,
      _id: number,
      _actor: unknown,
      opts?: { lock?: boolean },
    ) => {
      if (opts?.lock) state.lockOrder.push("fulfillmentCharges");
      return { ...state.charge };
    },
  ),
  findFulfillmentReplayTx: vi.fn(async () => null),
  recordFulfillmentMutationTx: vi.fn(async () => undefined),
}));

vi.mock("../ledgerService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ledgerService")>()),
  postEntry: vi.fn(async (_tx: Tx, entry: Record<string, unknown>) => {
    state.postedEntries.push(entry);
    return 901;
  }),
  adjustSupplierBalance: vi.fn(async () => undefined),
  adjustCustomerBalance: vi.fn(async () => undefined),
}));

vi.mock("../auditService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auditService")>()),
  logAuditTx: vi.fn(async () => undefined),
}));

vi.mock("../periodLockService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../periodLockService")>()),
  assertPeriodOpen: vi.fn(async () => undefined),
}));

vi.mock("../reports/monthCloseGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reports/monthCloseGate")>()),
  lockBranchMonthCloseGate: vi.fn(async () => undefined),
  lockFinancialPostingGate: vi.fn(async () => undefined),
}));

vi.mock(
  "../employeeAdvanceCapacityService",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../employeeAdvanceCapacityService")
    >()),
    getEmployeeAdvanceCapacityTx: vi.fn(async () => ({
      availableCapacity: "500000.00",
      blockers: [],
    })),
    assertAdvanceWithinCapacity: vi.fn(() => undefined),
  }),
);

vi.mock("../sale/create", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sale/create")>()),
  createSaleInTx: (...args: unknown[]) =>
    (state.createSaleInTxMock as (...a: unknown[]) => Promise<unknown>)(
      ...args,
    ),
  notifySaleCustomerAfterCommit: vi.fn(() => undefined),
}));

vi.mock("../reconciliation/autoSettlementService", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../reconciliation/autoSettlementService")
  >()),
  autoSettleCustomerAccountTx: (...args: unknown[]) =>
    (state.autoSettleMock as (...a: unknown[]) => Promise<unknown>)(...args),
}));

import { storedOperationUser } from "../authorization/operationAuthority";
import { getFinancialPosition } from "../reportsFinancialService";
import {
  BRANCH_OPERATIONAL_ROLES,
  CONFIRMED_OPERATIONAL_ROLES,
} from "../accounting/shadowOpening";
import { cancelExpense } from "../expenseService";
import { refundDeposit } from "../reception/deposits";
import { refundFulfillmentChargeExcess, refundFulfillmentChargeInTx } from "../fulfillment/charges";
import { reserveExternalRefundConfirmationTx } from "../externalRefundConfirmation";
import { failAndFallbackComponentRightsRefund } from "../fulfillment/componentRights";
import { computeAvailableDigitalCardRefundCap, computeAvailableDigitalCashRefundCap } from "../digitalCards/refundPayments";
import { settleCashVarianceSurplus } from "../cashVarianceService";
import {
  requestAdditionalShiftFunding,
  respondToShiftFundingRequest,
} from "../shiftFundingService";
import { customerEntryArNetExprSql } from "../customerReceiptSettlement";
import { getARAging, invoiceCorrectionArMovement } from "../reports/arAging";
import { nextAssetCode } from "../assets/create";
import { generateNextPenaltyDecisionNumberTx } from "../employeePenaltyService";
import { convertQuotation } from "../quotationService";
import {
  employeeAdvanceReference,
  employeeAdvanceSourceHash,
  encodeSystemPaymentRequest,
} from "../voucher/create";
import { approveVoucherTx } from "../voucher/approval";

const mysqlDialect = new MySqlDialect();

function makeChainSelect(
  resolver: (
    table: string,
    locked: boolean,
    callIndex: number,
    selectedKeys: string,
    whereSql: string,
    whereParams: unknown[],
  ) => unknown[],
) {
  let callCounter = 0;
  return vi.fn((selection?: Record<string, unknown>) => {
    const callIdx = callCounter++;
    const selectedKeys = selection ? Object.keys(selection).join(",") : "";
    let table = "";
    let locked = false;
    let limitVal: number | null = null;
    let whereSql = "";
    let whereParams: unknown[] = [];
    const query: Record<string, unknown> = {
      from: (target: Table) => {
        table = getTableName(target);
        return query;
      },
      innerJoin: () => query,
      leftJoin: () => query,
      where: (cond?: SQL) => {
        if (cond) {
          try {
            const compiled = mysqlDialect.sqlToQuery(cond);
            whereSql = compiled.sql;
            whereParams = compiled.params;
          } catch {
            whereSql = "";
          }
        }
        return query;
      },
      orderBy: () => query,
      groupBy: () => query,
      limit: (n: number) => {
        limitVal = n;
        return query;
      },
      offset: () => query,
      for: (mode: string) => {
        if (mode === "update") {
          locked = true;
          state.lockOrder.push(table);
        }
        return query;
      },
      then: (
        onFulfilled: (rows: unknown[]) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => {
        const rows = resolver(
          table,
          locked,
          callIdx,
          selectedKeys,
          whereSql,
          whereParams,
        );
        const sliced =
          limitVal != null && Array.isArray(rows)
            ? rows.slice(0, limitVal)
            : rows;
        return Promise.resolve(sliced).then(onFulfilled, onRejected);
      },
    };
    return query;
  });
}

beforeEach(() => {
  state.insertedReceipts = [];
  state.updatedReceipts = [];
  state.postedEntries = [];
  state.executedSqlQueries = [];
  state.lockOrder = [];
  state.createSaleInTxMock.mockClear();
  state.autoSettleMock.mockClear();
  state.authorityByUserId.clear();

  const defaultCaps: CurrentOperationalAuthority["caps"] = {
    maxDiscountPercent: 100,
    maxDiscountAmountIqd: null,
    maxCreditSaleLimitIqd: null,
    maxPaymentVoucherAmountIqd: null,
    maxExpenseVoucherAmountIqd: null,
    maxRefundAmountIqd: null,
    maxServiceChargeAmountIqd: null,
  };
  state.authorityByUserId.set(1, {
    role: "admin",
    branchId: 1,
    isOwner: true,
    caps: defaultCaps,
    explicitCaps: {},
  });
  state.authorityByUserId.set(2, {
    role: "cashier",
    branchId: 1,
    isOwner: false,
    caps: defaultCaps,
    explicitCaps: {},
  });
  state.authorityByUserId.set(3, {
    role: "manager",
    branchId: 1,
    isOwner: false,
    caps: {
      ...defaultCaps,
      maxDiscountPercent: 5,
      maxDiscountAmountIqd: "5000.00",
    },
    explicitCaps: {
      maxDiscountPercent: 5,
      maxDiscountAmountIqd: "5000.00",
    },
  });

  state.operationUser = storedOperationUser({
    id: 1,
    role: "admin",
    isActive: true,
    isOwner: true,
    customRoleId: null,
    branchId: 1,
    permissionsOverride: null,
    operationPolicy: null,
  });
});

describe("Forensic Wave 3 — Deep Accounting, Balance Sheet, Treasury Reversals, Lock Order & Numbering", () => {
  describe("A-02: Balance Sheet (getFinancialPosition) & shadowOpening completeness", () => {
    it("includes inactive exchangeHouses carrying IQD value plus FOREIGN_CASH_USD, CASH_IN_TRANSIT, WIP, GRNI, ACCRUED_EXPENSES, TAX_PAYABLE, and SHIFT_VARIANCE_SURPLUS in totalAssets/totalLiabilities", async () => {
      const execute = vi.fn(async (query: SQL) => {
        const compiled = mysqlDialect.sqlToQuery(query);
        state.executedSqlQueries.push(compiled);
        const s = compiled.sql;

        if (s.includes("FROM exchangeHouses")) {
          // Verifies inactive exchange houses are NOT filtered out by isActive = TRUE
          expect(s).not.toMatch(/isActive\s*=\s*TRUE/i);
          expect(s).toContain("balanceUsdCarryingIqd");
          return [[{ d: "150000.00", c: "20000.00" }]];
        }
        if (
          s.includes("FROM exchangeTransactions et") &&
          s.includes("et.exchangeTxnCurrency = 'USD'")
        ) {
          return [[{ balance: "75000.00" }]]; // foreignCashUsdAsset
        }
        if (s.includes("FROM cashTransfers t")) {
          return [[{ balance: "50000.00" }]]; // cashInTransit
        }
        if (s.includes("wip_event")) {
          return [[{ balance: "30000.00" }]]; // workInProgress
        }
        if (s.includes("GRNI:RECEIPT:%")) {
          return [[{ balance: "40000.00" }]]; // grniLiability
        }
        if (s.includes("accrued_event")) {
          return [[{ balance: "15000.00" }]]; // accruedExpensesLiability
        }
        if (s.includes("ae.taxAmount")) {
          return [[{ balance: "10000.00" }]]; // taxPayable
        }
        if (s.includes("surplus_event")) {
          return [[{ balance: "5000.00" }]]; // shiftVarianceSurplusLiability
        }
        return [[]];
      });
      const select = makeChainSelect(() => []);
      state.db = { execute, select } as unknown as DB;

      const pos = await getFinancialPosition({ verify: false });

      expect(pos.exchangeDebit).toBe("150000.00");
      expect(pos.exchangeCredit).toBe("20000.00");
      expect(pos.foreignCashUsdAsset).toBe("75000.00");
      expect(pos.cashInTransit).toBe("50000.00");
      expect(pos.workInProgress).toBe("30000.00");

      expect(pos.grniLiability).toBe("40000.00");
      expect(pos.accruedExpensesLiability).toBe("15000.00");
      expect(pos.taxPayable).toBe("10000.00");
      expect(pos.shiftVarianceSurplusLiability).toBe("5000.00");

      // Total assets = 150,000 + 75,000 + 50,000 + 30,000 = 305,000.00
      expect(pos.totalAssets).toBe("305000.00");
      // Total liabilities = 20,000 + 40,000 + 15,000 + 10,000 + 5,000 = 90,000.00
      expect(pos.totalLiabilities).toBe("90000.00");
      // Equity = 305,000 - 90,000 = 215,000.00
      expect(pos.equity).toBe("215000.00");
    });

    it("registers LOAN_RECEIVABLE and DEFERRED_REVENUE in shadowOpening roles and snapshots variance surplus & pass-through fulfillment liabilities", () => {
      expect(CONFIRMED_OPERATIONAL_ROLES).toContain("LOAN_RECEIVABLE");
      expect(CONFIRMED_OPERATIONAL_ROLES).toContain("DEFERRED_REVENUE");
      expect(BRANCH_OPERATIONAL_ROLES.has("LOAN_RECEIVABLE")).toBe(true);
      expect(BRANCH_OPERATIONAL_ROLES.has("DEFERRED_REVENUE")).toBe(true);
      expect(new Set(CONFIRMED_OPERATIONAL_ROLES).size).toBe(
        CONFIRMED_OPERATIONAL_ROLES.length,
      );

      const shadowSrc = readFileSync(
        new URL("../accounting/shadowOpening.ts", import.meta.url),
        "utf8",
      );
      expect(shadowSrc).toContain("vc.postingRole = 'LOAN_RECEIVABLE'");
      expect(shadowSrc).toContain("SHIFT_VARIANCE_SURPLUS:%");
      expect(shadowSrc).toContain("VARIANCE_SURPLUS_SETTLE:%");
      expect(shadowSrc).toContain("fc.category = 'PASS_THROUGH'");
      expect(shadowSrc).toContain("SELECT 'DEFERRED_REVENUE' AS role");
    });
  });

  describe("A-03 & A-05: Post-close TREASURY reversals, non-cash deposit refund guard, and advance shiftId protection", () => {
    it("routes cancelExpense cash reversal to TREASURY (shiftId: null) when the expense's original drawer shift is CLOSED", async () => {
      const select = makeChainSelect((table, _locked, _idx, selectedKeys) => {
        if (table === "expenses") {
          return [
            {
              id: 88,
              branchId: 1,
              shiftId: 77,
              receiptId: 501,
              amount: "35000.00",
              paymentMethod: "CASH",
              cashBucket: "DRAWER",
              category: "SUPPLIES",
              description: "قرطاسية مكتبية",
              status: "ACTIVE",
              source: "CASH",
            },
          ];
        }
        if (table === "receipts") {
          if (selectedKeys === "direction,amount") {
            return [{ direction: "IN", amount: "200000.00" }];
          }
          return [
            {
              id: 501,
              branchId: 1,
              shiftId: 77,
              direction: "OUT",
              amount: "35000.00",
              paymentMethod: "CASH",
              cashBucket: "DRAWER",
              status: "COMPLETED",
              approvalStatus: "APPROVED",
            },
          ];
        }
        if (table === "shifts") {
          return [{ id: 77, branchId: 1, userId: 2, status: "CLOSED" }];
        }
        if (table === "branches") {
          return [{ id: 1, name: "الرئيسي" }];
        }
        if (table === "users") {
          return [{ id: 1, isActive: true, isOwner: true }];
        }
        return [];
      });
      const insert = vi.fn((target: Table) => ({
        values: async (payload: Record<string, unknown>) => {
          if (getTableName(target) === "receipts") {
            state.insertedReceipts.push(payload);
            return [{ insertId: 601 }];
          }
          return [{ insertId: 1 }];
        },
      }));
      const update = vi.fn(() => ({
        set: () => ({ where: async () => [{ affectedRows: 1 }] }),
      }));
      state.tx = { select, insert, update } as unknown as Tx;

      const res = await cancelExpense(88, {
        userId: 1,
        branchId: 1,
        role: "admin",
        isOwner: true,
      });

      expect(res).toMatchObject({ expenseId: 88, status: "CANCELLED" });
      expect(state.insertedReceipts).toHaveLength(1);
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "IN",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "35000.00",
        referenceNumber: "CANCEL-EXP-88",
      });
    });

    it("blocks cashier non-cash deposit refund without external reference, allows with reference, and routes closed-shift cash deposit refund to TREASURY", async () => {
      const baseDraft = {
        id: 31,
        draftNumber: "DRF-31",
        branchId: 1,
        status: "OPEN",
        customerId: 12,
        depositPaid: "50000.00",
      };

      const makeDepositTx = (
        method: "CARD" | "CASH",
        shiftStatus: "OPEN" | "CLOSED",
      ) => {
        let shiftReadIdx = 0;
        const select = makeChainSelect((table, _locked, _idx, selectedKeys) => {
          if (table === "receptionDrafts") return [{ ...baseDraft }];
          if (table === "orderPayments") {
            if (selectedKeys === "v") return [{ v: "0" }];
            return [
              {
                id: 401,
                draftId: 31,
                kind: "COLLECTION",
                status: "HELD",
                direction: "IN",
                amount: "50000.00",
                method,
                shiftId: 55,
                receiptId: 501,
                customerId: 12,
              },
            ];
          }
          if (table === "shifts") {
            shiftReadIdx += 1;
            if (shiftStatus === "OPEN") {
              return [{ id: 55, branchId: 1, userId: 2, status: "OPEN" }];
            }
            // 1st read checks collShift (55 -> CLOSED); 2nd read checks openBranchShifts ([])
            return shiftReadIdx === 1
              ? [{ id: 55, branchId: 1, userId: 2, status: "CLOSED" }]
              : [];
          }
          if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
          if (table === "users") return [{ id: 1, isActive: true, isOwner: true }];
          if (table === "receipts") {
            if (selectedKeys === "direction,amount") {
              return [{ direction: "IN", amount: "250000.00" }];
            }
            return [];
          }
          return [];
        });
        const insert = vi.fn((target: Table) => ({
          values: async (payload: Record<string, unknown>) => {
            if (getTableName(target) === "receipts") {
              state.insertedReceipts.push(payload);
              return [{ insertId: 701 }];
            }
            return [{ insertId: 702 }];
          },
        }));
        const update = vi.fn(() => ({
          set: () => ({ where: async () => [{ affectedRows: 1 }] }),
        }));
        state.tx = { select, insert, update } as unknown as Tx;
      };

      // 1) Plain cashier requesting CARD deposit refund -> routed to Owner PENDING_APPROVAL queue (zero immediate receipt/entry/ref reuse)
      state.operationUser = storedOperationUser({
        id: 2,
        role: "cashier",
        isActive: true,
        isOwner: false,
        customRoleId: null,
        branchId: 1,
        permissionsOverride: null,
        operationPolicy: null,
      });
      makeDepositTx("CARD", "OPEN");
      const pendingCardRes = await refundDeposit(
        {
          paymentId: 401,
          amount: "50000.00",
          reason: "تراجع الزبون عن الطلب",
          clientRequestId: "dep-card-no-ref",
        },
        { userId: 2, branchId: 1, role: "cashier" },
      );
      expect(pendingCardRes.pendingApproval).toBe(true);
      expect(pendingCardRes.refundPaymentId).toBeNull();
      expect(pendingCardRes.refundReceiptId).toBe(701);
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "OUT",
        paymentMethod: "CARD",
        cashBucket: null,
        status: "PENDING",
        approvalStatus: "PENDING_APPROVAL",
        referenceNumber: null,
      });

      // 2) Plain cashier requesting TREASURY cash bucket on own open shift -> FORBIDDEN
      state.insertedReceipts = [];
      makeDepositTx("CASH", "OPEN");
      await expect(
        refundDeposit(
          {
            paymentId: 401,
            amount: "50000.00",
            reason: "محاولة صرف من الخزينة بينما الوردية مفتوحة",
            cashBucket: "TREASURY",
            clientRequestId: "dep-cash-open-treasury-blocked",
          },
          { userId: 2, branchId: 1, role: "cashier" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.insertedReceipts).toHaveLength(0);

      // 2b) Even when original shift is CLOSED, plain cashier cannot withdraw from TREASURY
      makeDepositTx("CASH", "CLOSED");
      await expect(
        refundDeposit(
          {
            paymentId: 401,
            amount: "50000.00",
            reason: "محاولة كاشير سحب من الخزينة بعد إغلاق الوردية",
            clientRequestId: "dep-cash-closed-cashier-blocked",
          },
          { userId: 2, branchId: 1, role: "cashier" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.insertedReceipts).toHaveLength(0);

      // 3) Closed-shift CASH deposit refund by owner/manager without open drawer -> routes to TREASURY
      state.insertedReceipts = [];
      state.operationUser = storedOperationUser({
        id: 1,
        role: "admin",
        isActive: true,
        isOwner: true,
        customRoleId: null,
        branchId: 1,
        permissionsOverride: null,
        operationPolicy: null,
      });
      makeDepositTx("CASH", "CLOSED");
      const cashRes = await refundDeposit(
        {
          paymentId: 401,
          amount: "50000.00",
          reason: "استرداد عربون نقدي بعد إغلاق الوردية",
          clientRequestId: "dep-cash-closed-treasury",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(cashRes.refundReceiptId).toBe(701);
      expect(state.insertedReceipts).toHaveLength(1);
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "OUT",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "50000.00",
      });
    });

    it("routes refundFulfillmentChargeInTx to TREASURY after original shift closes and enforces canonical lock order (branches -> invoices -> fulfillmentCharges -> fulfillmentChargePayments)", async () => {
      let paymentReadCount = 0;
      const select = makeChainSelect((table) => {
        if (table === "fulfillmentChargePayments") {
          paymentReadCount += 1;
          // 1st unlocked preview + 2nd locked read return original payment; 3rd read returns prior refunds []
          if (paymentReadCount <= 2) {
            return [
              {
                id: 91,
                chargeId: 42,
                kind: "COLLECTION",
                receiptId: 301,
                amount: "25000.00",
              },
            ];
          }
          return [];
        }
        if (table === "receipts") {
          return [
            {
              id: 301,
              branchId: 1,
              invoiceId: 500,
              shiftId: 66,
              direction: "IN",
              amount: "200000.00",
              net: "200000.00",
              total: "200000.00",
              paymentMethod: "CASH",
              cashBucket: "DRAWER",
              status: "COMPLETED",
              approvalStatus: "APPROVED",
            },
          ];
        }
        if (table === "shifts") {
          return [{ id: 66, branchId: 1, userId: 2, status: "CLOSED" }];
        }
        if (table === "branches") {
          return [{ id: 1, name: "الرئيسي" }];
        }
        if (table === "users") {
          return [{ id: 1, isActive: true, isOwner: true }];
        }
        if (table === "invoices") {
          return [{ id: 500 }];
        }
        return [];
      });
      const insert = vi.fn((target: Table) => ({
        values: async (payload: Record<string, unknown>) => {
          if (getTableName(target) === "receipts") {
            state.insertedReceipts.push(payload);
            return [{ insertId: 811 }];
          }
          return [{ insertId: 812 }];
        },
      }));
      const update = vi.fn(() => ({
        set: () => ({ where: async () => [{ affectedRows: 1 }] }),
      }));
      state.tx = {
        select,
        insert,
        update,
        execute: vi.fn(async () => [[{ net: "200000.00" }]]),
      } as unknown as Tx;

      state.operationUser = storedOperationUser({
        id: 1,
        role: "admin",
        isActive: true,
        isOwner: true,
        customRoleId: null,
        branchId: 1,
        permissionsOverride: null,
        operationPolicy: null,
      });
      const res = await refundFulfillmentChargeInTx(
        state.tx,
        {
          id: 42,
          expectedVersion: 3,
          originalPaymentId: 91,
          amount: "25000.00",
          reason: "إلغاء خدمة التغليف بعد إغلاق الوردية",
          clientRequestId: "fc-refund-treasury-1",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );

      expect(res).toEqual({ receiptId: 811 });
      expect(state.insertedReceipts).toHaveLength(1);
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "OUT",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "25000.00",
      });
      // Canonical lock order: cash source (branches) -> invoices -> fulfillmentCharges -> fulfillmentChargePayments
      const branchLockIdx = state.lockOrder.indexOf("branches");
      const invoiceLockIdx = state.lockOrder.indexOf("invoices");
      const chargeLockIdx = state.lockOrder.indexOf("fulfillmentCharges");
      const paymentLockIdx = state.lockOrder.indexOf(
        "fulfillmentChargePayments",
      );
      expect(branchLockIdx).toBeGreaterThanOrEqual(0);
      expect(invoiceLockIdx).toBeGreaterThan(branchLockIdx);
      expect(chargeLockIdx).toBeGreaterThan(invoiceLockIdx);
      expect(paymentLockIdx).toBeGreaterThan(chargeLockIdx);
    });

    it("blocks non-owner cashier from refundFulfillmentChargeInTx TREASURY fallback and rejects incoming payment refs in reserveExternalRefundConfirmationTx", async () => {
      state.operationUser = storedOperationUser({
        id: 2,
        role: "cashier",
        isActive: true,
        isOwner: false,
        customRoleId: null,
        branchId: 1,
        permissionsOverride: null,
        operationPolicy: null,
      });
      const selectCashier = makeChainSelect((table) => {
        if (table === "fulfillmentChargePayments") {
          return [{ id: 91, chargeId: 42, kind: "COLLECTION", receiptId: 301, amount: "25000.00" }];
        }
        if (table === "receipts") {
          return [{
            id: 301, branchId: 1, invoiceId: 500, shiftId: 66, direction: "IN",
            amount: "200000.00", paymentMethod: "CASH", cashBucket: "DRAWER",
            status: "COMPLETED", approvalStatus: "APPROVED",
          }];
        }
        if (table === "shifts") return [{ id: 66, branchId: 1, userId: 2, status: "CLOSED" }];
        if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
        if (table === "users") return [{ id: 2, isActive: true, isOwner: false }];
        return [];
      });
      state.tx = { select: selectCashier, insert: vi.fn(), update: vi.fn() } as unknown as Tx;
      await expect(
        refundFulfillmentChargeInTx(
          state.tx,
          {
            id: 42, expectedVersion: 3, originalPaymentId: 91, amount: "25000.00",
            reason: "محاولة كاشير سحب من الخزينة", clientRequestId: "fc-cashier-treasury-blocked",
          },
          { userId: 2, branchId: 1, role: "cashier", isOwner: false },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Incoming payment reference POS-9912 must be rejected as refund confirmation
      const selectAttempt = makeChainSelect((table) => {
        if (table === "externalPaymentAttempts") {
          return [{ id: 10, normalizedReference: "POS-9912" }];
        }
        return [];
      });
      await expect(
        reserveExternalRefundConfirmationTx(
          { select: selectAttempt, insert: vi.fn(), update: vi.fn() } as unknown as Tx,
          { receiptId: 77, method: "CARD", reference: "pos-9912" },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Incoming receipt reference RV-7788 must also be rejected
      const selectReceiptRef = makeChainSelect((table) => {
        if (table === "receipts") {
          return [{ id: 55, direction: "IN", status: "COMPLETED", refNorm: "RV-7788", referenceNumber: "RV-7788" }];
        }
        return [];
      });
      await expect(
        reserveExternalRefundConfirmationTx(
          { select: selectReceiptRef, insert: vi.fn(), update: vi.fn() } as unknown as Tx,
          { receiptId: 78, method: "TRANSFER", reference: "rv-7788" },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("blocks refundFulfillmentChargeExcess when source receipt is NOT a standalone FULFILLMENT_CHARGE_COLLECTION, blocks non-owner componentRights TREASURY fallback, and caps digital MIXED cash refund", async () => {
      // 1) 60k combined invoice+charge receipt lacks FULFILLMENT_CHARGE_COLLECTION:R:* -> rejected
      state.operationUser = storedOperationUser({
        id: 1, role: "admin", isActive: true, isOwner: true,
        customRoleId: null, branchId: 1, permissionsOverride: null, operationPolicy: null,
      });
      const selectExcess = makeChainSelect((table) => {
        if (table === "receipts") {
          return [{
            id: 901, branchId: 1, invoiceId: 500, shiftId: 66,
            partyType: "CUSTOMER", partyId: 9, direction: "IN",
            amount: "60000.00", paymentMethod: "CARD", cashBucket: null,
            status: "COMPLETED", approvalStatus: "APPROVED",
          }];
        }
        if (table === "fulfillmentChargePayments") {
          return [{ id: 1, chargeId: 42, receiptId: 901, kind: "COLLECTION", amount: "10000.00" }];
        }
        if (table === "accountingEntries") {
          return []; // combined invoice sale receipt, NOT FULFILLMENT_CHARGE_COLLECTION:R:901
        }
        return [];
      });
      state.tx = { select: selectExcess, insert: vi.fn(), update: vi.fn() } as unknown as Tx;
      await expect(
        refundFulfillmentChargeExcess(
          {
            id: 42, expectedVersion: 3, originalReceiptId: 901, amount: "50000.00",
            reason: "محاولة صرف حصة البضاعة كفائض أجور", reference: "REF-NEW-1",
            clientRequestId: "fc-excess-goods-blocked",
          },
          { userId: 1, branchId: 1, role: "admin", isOwner: true },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 2) Non-owner manager cannot pull TREASURY cash in failAndFallbackComponentRightsRefund
      state.operationUser = storedOperationUser({
        id: 3, role: "manager", isActive: true, isOwner: false,
        customRoleId: null, branchId: 1, permissionsOverride: null, operationPolicy: null,
      });
      const selectCr = makeChainSelect((table) => {
        if (table === "componentRightsRefunds") {
          return [{ bindingId: 1, adjustmentId: 2, invoiceId: 500, settlementId: 3, branchId: 1 }];
        }
        if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
        if (table === "users") return [{ id: 3, isActive: true, isOwner: false }];
        return [];
      });
      state.tx = { select: selectCr, insert: vi.fn(), update: vi.fn() } as unknown as Tx;
      await expect(
        failAndFallbackComponentRightsRefund(
          {
            receiptId: 99, reason: "رفض المصرف للبطاقة",
            fallbackMode: "CASH", cashBucket: "TREASURY",
            clientRequestId: "cr-treasury-manager-blocked",
          },
          { userId: 3, branchId: 1, role: "manager", isOwner: false },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 3) Mixed digital card caps prevent 30k refund from draining 20k CARD as CASH
      const cardCap = computeAvailableDigitalCardRefundCap("20000.00", []);
      const cashCap = computeAvailableDigitalCashRefundCap("10000.00", []);
      expect(cardCap.toFixed(2)).toBe("20000.00");
      expect(cashCap.toFixed(2)).toBe("10000.00");
      expect(cardCap.gte("30000.00")).toBe(false);
      expect(cashCap.gte("30000.00")).toBe(false);
    });

    it("preserves original cashier shiftId on EMPLOYEE_ADVANCE approval when open and routes to TREASURY when closed without overwriting with owner's shift", async () => {
      const advSource = {
        employeeId: 7,
        branchId: 1,
        expectedAmount: "100000.00",
        monthlyDeduction: "100000.00",
        note: "سلفة موظف معلقة على وردية الكاشير",
        sourceClientRequestId: "emp-adv-shift-protect",
      };
      const sysReq = {
        kind: "EMPLOYEE_ADVANCE" as const,
        ...advSource,
        sourceHash: employeeAdvanceSourceHash(advSource),
      };
      const refNum = employeeAdvanceReference(sysReq)!;
      const internalNote = encodeSystemPaymentRequest(sysReq);

      const runAdvanceApproval = async (cashierShiftStatus: "OPEN" | "CLOSED") => {
        state.updatedReceipts = [];
        const select = makeChainSelect((table, _locked, _idx, selectedKeys) => {
          if (table === "receipts") {
            if (selectedKeys === "direction,amount") {
              return [{ direction: "IN", amount: "500000.00" }];
            }
            return [
              {
                id: 950,
                branchId: 1,
                shiftId: 501, // Cashier's original shift (NOT owner's shift 999)
                cashBucket: null,
                direction: "OUT",
                amount: "100000.00",
                paymentMethod: "CASH",
                referenceNumber: refNum,
                voucherNumber: "PV-1-20260815-0001",
                voucherDate: new Date("2026-08-15T00:00:00.000Z"),
                partyType: "OTHER",
                partyId: null,
                counterpartyName: "أحمد علي",
                description: "سلفة موظف",
                internalNote,
                status: "PENDING",
                approvalStatus: "PENDING_APPROVAL",
                createdBy: 2,
                createdAt: new Date(),
              },
            ];
          }
          if (table === "idempotencyKeys") {
            return [{ id: 1 }];
          }
          if (table === "shifts") {
            return [
              {
                id: 501,
                branchId: 1,
                userId: 2,
                openingBalance: "500000.00",
                status: cashierShiftStatus,
              },
            ];
          }
          if (table === "users") {
            return [
              {
                id: 1,
                name: "المالك",
                role: "admin",
                branchId: 1,
                isActive: true,
                isOwner: true,
              },
            ];
          }
          if (table === "employees") {
            return [
              {
                id: 7,
                userId: 8,
                branchId: 1,
                name: "أحمد علي",
                baseSalary: "2000000.00",
                hireDate: "2020-01-01",
                isActive: true,
                employmentStatus: "active",
              },
            ];
          }
          if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
          if (table === "users") return [{ id: 1, isActive: true, isOwner: true }];
          return [];
        });
        const update = vi.fn((target: Table) => ({
          set: (payload: Record<string, unknown>) => {
            if (getTableName(target) === "receipts") {
              state.updatedReceipts.push(payload);
            }
            return { where: async () => [{ affectedRows: 1 }] };
          },
        }));
        const insert = vi.fn(() => ({
          values: async () => [{ insertId: 1 }],
        }));
        const tx = {
          select,
          selectDistinct: select,
          update,
          insert,
          execute: vi.fn(async () => [[{ net: "500000.00" }]]),
        } as unknown as Tx;

        await approveVoucherTx(tx, 950, {
          userId: 1,
          branchId: 1,
          role: "admin",
          isOwner: true,
        });
        return state.updatedReceipts.find((u) => u.status === "COMPLETED");
      };

      const completedWhenOpen = await runAdvanceApproval("OPEN");
      expect(completedWhenOpen).toMatchObject({
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        cashBucket: "DRAWER",
        shiftId: 501,
      });

      const completedWhenClosed = await runAdvanceApproval("CLOSED");
      expect(completedWhenClosed).toMatchObject({
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        cashBucket: "TREASURY",
        shiftId: null,
      });
    });
  });

  describe("A-04 & A-06: Variance surplus settlement, owner shift deficit loss, closed-month returns, and sole-owner funding", () => {
    it("settles approved variance surplus via REFUND_TO_CLAIMANT and RECLASSIFY_TO_REVENUE (balanced receipt pair zeroing OTHER_LIABILITY)", async () => {
      const makeSurplusTx = () => {
        const select = makeChainSelect((table, _locked, _idx, selectedKeys) => {
          if (table === "cashVarianceCases") {
            return [
              {
                id: 19,
                branchId: 1,
                sourceReference: "DAILY-2026-08-14",
                variance: "40000.00",
              },
            ];
          }
          if (table === "cashVarianceCaseEvents") {
            return [
              {
                id: 2,
                caseId: 19,
                version: 2,
                eventType: "APPROVED",
                counterAccountRole: "OTHER_LIABILITY",
                resolvedVariance: "40000.00",
                adjustmentReceiptId: 410,
              },
            ];
          }
          if (table === "users") {
            return [{ id: 1, isActive: true, isOwner: true }];
          }
          if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
          if (table === "users") return [{ id: 1, isActive: true, isOwner: true }];
          if (table === "receipts") {
            if (selectedKeys === "direction,amount") {
              return [{ direction: "IN", amount: "300000.00" }];
            }
            return [];
          }
          return [];
        });
        const insert = vi.fn((target: Table) => ({
          values: async (payload: Record<string, unknown>) => {
            if (getTableName(target) === "receipts") {
              state.insertedReceipts.push(payload);
              return [{ insertId: 1100 + state.insertedReceipts.length }];
            }
            return [{ insertId: 1 }];
          },
        }));
        state.tx = {
          select,
          insert,
          update: vi.fn(() => ({
            set: () => ({ where: async () => [{ affectedRows: 1 }] }),
          })),
          execute: vi.fn(async () => [[{ net: "300000.00" }]]),
        } as unknown as Tx;
      };

      // 1) Refund surplus to claimant
      makeSurplusTx();
      const refundRes = await settleCashVarianceSurplus(
        {
          sourceKind: "CASE",
          sourceId: 19,
          action: "REFUND_TO_CLAIMANT",
          amount: "15000.00",
          claimantName: "زبون راجع بإثبات الدفع",
          reason: "مطابقة كاميرا الكاشير وإثبات زيادة الدفع النقدي",
          clientRequestId: "vss-refund-19",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(refundRes).toMatchObject({
        action: "REFUND_TO_CLAIMANT",
        settledAmount: "15000.00",
        remainingSurplus: "25000.00",
        inReceiptId: null,
      });
      expect(state.insertedReceipts).toHaveLength(1);
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "OUT",
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "15000.00",
      });
      expect(state.postedEntries[0]?.dedupeKey).toBe(
        "VARIANCE_SURPLUS_SETTLE:CASE:19:vss-refund-19",
      );

      // 2) Reclassify unclaimed surplus to OTHER_REVENUE via balanced IN + OUT receipt pair
      state.insertedReceipts = [];
      state.postedEntries = [];
      makeSurplusTx();
      const reclassRes = await settleCashVarianceSurplus(
        {
          sourceKind: "CASE",
          sourceId: 19,
          action: "RECLASSIFY_TO_REVENUE",
          reason: "انقضاء مدة المطالبة القانونية وترحيل الفائض لإيرادات أخرى",
          clientRequestId: "vss-reclass-19",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(reclassRes).toMatchObject({
        action: "RECLASSIFY_TO_REVENUE",
        settledAmount: "40000.00",
        remainingSurplus: "0.00",
      });
      expect(state.insertedReceipts).toHaveLength(2);
      expect(
        state.insertedReceipts.find((r) => r.direction === "IN"),
      ).toMatchObject({
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "40000.00",
      });
      expect(
        state.insertedReceipts.find((r) => r.direction === "OUT"),
      ).toMatchObject({
        cashBucket: "TREASURY",
        shiftId: null,
        amount: "40000.00",
      });
      expect(state.postedEntries.map((e) => e.dedupeKey)).toEqual([
        "VARIANCE_SURPLUS_REVENUE:CASE:19:vss-reclass-19",
        "VARIANCE_SURPLUS_SETTLE:CASE:19:vss-reclass-19",
      ]);
    });

    it("enables sole active owner TREASURY drawer funding while blocking CASH_DROP self-funding and multi-owner self-funding", async () => {
      let pendingReceiptRow: Record<string, unknown> | null = null;
      let drawerInReceiptRow: Record<string, unknown> | null = null;
      let activeOwners = [
        { id: 1, name: "المالك الوحيد", branchId: 1, isOwner: true, isActive: true },
      ];

      const buildFundingEnv = () => {
        const select = makeChainSelect(
          (table, _locked, _idx, selectedKeys, _whereSql, whereParams) => {
            if (table === "shifts") {
              return [
                {
                  id: 101,
                  branchId: 1,
                  userId: 1,
                  openingBalance: "100000.00",
                  status: "OPEN",
                },
                {
                  id: 103,
                  branchId: 1,
                  userId: 3,
                  openingBalance: "500000.00",
                  status: "OPEN",
                },
              ];
            }
            if (table === "users") return activeOwners;
            if (table === "branches") return [{ id: 1, name: "الرئيسي" }];
          if (table === "users") return [{ id: 1, isActive: true, isOwner: true }];
            if (table === "receipts") {
              if (selectedKeys === "direction,amount") {
                return [{ direction: "IN", amount: "500000.00" }];
              }
              if (selectedKeys === "reference,branchId") {
                return [{ reference: "CD-1-1", branchId: 1 }];
              }
              if (selectedKeys === "shiftId") {
                return [{ shiftId: 103 }];
              }
              if (
                whereParams.includes("DRAWER") &&
                whereParams.includes("IN")
              ) {
                return drawerInReceiptRow ? [drawerInReceiptRow] : [];
              }
              if (pendingReceiptRow) return [pendingReceiptRow];
              return [];
            }
            return [];
          },
        );
        const insert = vi.fn((target: Table) => ({
          values: async (payload: Record<string, unknown>) => {
            if (getTableName(target) === "receipts") {
              const id = 1200 + state.insertedReceipts.length + 1;
              const row = { id, createdAt: new Date(), ...payload };
              state.insertedReceipts.push(row);
              if (payload.status === "PENDING") pendingReceiptRow = row;
              if (
                payload.direction === "IN" &&
                payload.cashBucket === "DRAWER"
              ) {
                drawerInReceiptRow = row;
              }
              return [{ insertId: id }];
            }
            return [{ insertId: 1 }];
          },
        }));
        const update = vi.fn((target: Table) => ({
          set: (payload: Record<string, unknown>) => ({
            where: async () => {
              if (getTableName(target) === "receipts" && pendingReceiptRow) {
                pendingReceiptRow = { ...pendingReceiptRow, ...payload };
              }
              return [{ affectedRows: 1 }];
            },
          }),
        }));
        state.tx = {
          select,
          insert,
          update,
          execute: vi.fn(async () => [[{ net: "500000.00", total: "500000.00" }]]),
        } as unknown as Tx;
        state.db = state.tx as unknown as DB;
      };

      // 1) CASH_DROP self-funding remains FORBIDDEN even for sole owner (preserves shiftAdditionalFunding.test.ts contract)
      buildFundingEnv();
      await expect(
        requestAdditionalShiftFunding(
          {
            shiftId: 101,
            amount: "50000",
            sourceKind: "CASH_DROP",
            sourceTreasuryReceiptId: 99,
            evidenceNote: "محاولة تدوير سحب درج آخر لدرج المالك نفسه",
            clientRequestId: "sole-owner-drop-blocked",
          },
          { userId: 1, branchId: 1, role: "admin", isOwner: true },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 2) Multi-owner TREASURY self-funding remains FORBIDDEN (Maker-Checker required when 2+ active owners exist)
      activeOwners = [
        { id: 1, name: "المالك الأول", branchId: 1, isOwner: true, isActive: true },
        { id: 5, name: "المالك الثاني", branchId: 1, isOwner: true, isActive: true },
      ];
      buildFundingEnv();
      await expect(
        requestAdditionalShiftFunding(
          {
            shiftId: 101,
            amount: "50000",
            sourceKind: "TREASURY",
            evidenceNote: "محاولة تمويل ذاتي مع وجود مالك نشط ثانٍ",
            clientRequestId: "multi-owner-self-blocked",
          },
          { userId: 1, branchId: 1, role: "admin", isOwner: true },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 3) Sole active owner TREASURY drawer funding succeeds (request + accept)
      activeOwners = [
        { id: 1, name: "المالك الوحيد", branchId: 1, isOwner: true, isActive: true },
      ];
      pendingReceiptRow = null;
      state.insertedReceipts = [];
      buildFundingEnv();

      const req = await requestAdditionalShiftFunding(
        {
          shiftId: 101,
          amount: "50000",
          sourceKind: "TREASURY",
          evidenceNote: "تغذية درج المالك الوحيد من الخزينة مباشرة",
          clientRequestId: "sole-owner-treasury-ok",
        },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(req.status).toBe("PENDING");

      const accepted = await respondToShiftFundingRequest(
        { requestReceiptId: req.requestReceiptId, decision: "ACCEPT" },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(accepted.status).toBe("COMPLETED");

      // Verify shiftService owner deficit loss & returnService period check contracts
      const shiftSrc = readFileSync(
        new URL("../shiftService.ts", import.meta.url),
        "utf8",
      );
      expect(shiftSrc).toContain("ownerApprovedLoss");
      expect(shiftSrc).toContain('"PAYMENT_OUT_EXPENSE"');
      expect(shiftSrc).toContain('signedPostingLines("LOSSES", "CASH"');

      const returnSrc = readFileSync(
        new URL("../returnService.ts", import.meta.url),
        "utf8",
      );
      expect(returnSrc).toContain("if (input.internalCorrectionReversal)");
      expect(returnSrc).toContain("await assertPeriodOpen(tx, inv.invoiceDate)");
      expect(returnSrc).toContain("await assertPeriodOpen(tx, new Date())");
    });
  });

  describe("A-07, C-03 & W-02: ADJUST:IQD AR unification, nextCounterValue generators, printSale auto-settle & quotation caps", () => {
    it("unifies ADJUST:IQD:% in customerEntryArNetExprSql and getARAging branch reconstruction without double-counting invoiceCorrectionArMovement", async () => {
      const exprSql = mysqlDialect.sqlToQuery(customerEntryArNetExprSql()).sql;
      expect(exprSql).toContain("LIKE 'ADJUST:IQD:%'");

      const corrSql = mysqlDialect.sqlToQuery(
        invoiceCorrectionArMovement(),
      ).sql;
      expect(corrSql).not.toContain("ADJUST:IQD:%");

      const execute = vi.fn(async (query: SQL) => {
        const compiled = mysqlDialect.sqlToQuery(query);
        state.executedSqlQueries.push(compiled);
        return [[]];
      });
      state.db = { execute } as unknown as DB;
      await getARAging({ branchId: 1 });
      expect(state.executedSqlQueries[0]?.sql).toContain(
        "ae.dedupeKey LIKE 'ADJUST:IQD:%'",
      );
    });

    it("routes asset, penalty, and purchase requisition numbering through nextCounterValue with safe existing floors", async () => {
      const executedCounters: Array<{ sql: string; params: unknown[] }> = [];
      let lastCounterVal = 0;

      const makeCounterTx = (floorRow: Record<string, unknown>) =>
        ({
          select: makeChainSelect(() => [floorRow]),
          execute: vi.fn(async (query: SQL) => {
            const compiled = mysqlDialect.sqlToQuery(query);
            executedCounters.push(compiled);
            if (compiled.sql.includes("INSERT INTO documentCounters")) {
              // Extract floor + 1 parameter passed to LAST_INSERT_ID
              const numericParams = compiled.params
                .map((p) => Number(p))
                .filter((n) => Number.isSafeInteger(n) && n > 0);
              lastCounterVal = Math.max(...numericParams);
              return [{ affectedRows: 1 }];
            }
            if (compiled.sql.includes("LAST_INSERT_ID()")) {
              return [[{ v: lastCounterVal }]];
            }
            return [[{ maxExisting: 0 }]];
          }),
        }) as unknown as Tx;

      // 1) Fixed Asset code with existing floor 1042 (even if auto_increment_increment=2 had higher ID with lower code)
      const assetCode = await nextAssetCode(makeCounterTx({ maxSeq: 1042 }));
      expect(assetCode).toBe("AST-1043");
      expect(
        executedCounters.some(
          (q) =>
            q.sql.includes("INSERT INTO documentCounters") &&
            q.params.includes("fixed_asset"),
        ),
      ).toBe(true);

      // 2) Employee Penalty decision number with existing floor 17
      executedCounters.length = 0;
      const penNo = await generateNextPenaltyDecisionNumberTx(
        makeCounterTx({ maxSeq: 17 }),
        "2026-08-19",
      );
      expect(penNo).toBe("PEN-202608-0018");
      expect(
        executedCounters.some(
          (q) =>
            q.sql.includes("INSERT INTO documentCounters") &&
            q.params.includes("employee_penalty:202608"),
        ),
      ).toBe(true);

      // 3) Purchase Requisition uses nextCounterValue("purchase_requisition:...") without FOR UPDATE gap lock
      const reqSrc = readFileSync(
        new URL("../purchase/requisitions.ts", import.meta.url),
        "utf8",
      );
      expect(reqSrc).toContain(
        "nextCounterValue(\n      tx,\n      `purchase_requisition:${input.branchId}:${dayStr}`,\n      maxExisting,\n    )",
      );

      // 4) printSaleService calls autoSettleCustomerAccountTx on credit print sales (excluding COD invoiceId)
      const printSrc = readFileSync(
        new URL("../printSaleService.ts", import.meta.url),
        "utf8",
      );
      expect(printSrc).toContain(
        "await autoSettleCustomerAccountTx(tx, input.customerId, actor,",
      );
      expect(printSrc).toContain("excludeInvoiceIds: [invoiceId]");
    });

    it("enforces converting manager explicitCaps in convertQuotation while allowing active owner override", async () => {
      const setupQuotationTx = () => {
        const select = makeChainSelect((table) => {
          if (table === "quotations") {
            return [
              {
                id: 71,
                quoteNumber: "QUO-1-20260815-0001",
                branchId: 1,
                customerId: 9,
                priceTier: "RETAIL",
                status: "ACCEPTED",
                validUntil: null,
                convertedInvoiceId: null,
                subtotal: "100000.00",
                discountAmount: "20000.00", // 20% discount (exceeds manager 5% / 5,000 IQD explicit cap)
                taxRatePercent: "0",
                total: "80000.00",
                createdBy: 2, // Created originally by cashier
              },
            ];
          }
          if (table === "quotationItems") {
            return [
              {
                id: 1,
                quotationId: 71,
                variantId: 10,
                productUnitId: 10,
                quantity: "1",
                unitPrice: "100000.00",
                discountAmount: "0.00",
              },
            ];
          }
          return [];
        });
        state.tx = {
          select,
          insert: vi.fn(() => ({ values: async () => [{ insertId: 1 }] })),
          update: vi.fn(() => ({
            set: () => ({ where: async () => [{ affectedRows: 1 }] }),
          })),
        } as unknown as Tx;
      };

      // 1) Manager (userId 3) has explicitCaps { maxDiscountPercent: 5, maxDiscountAmountIqd: "5000.00" } -> FORBIDDEN!
      setupQuotationTx();
      await expect(
        convertQuotation(
          { quotationId: 71 },
          { userId: 3, branchId: 1, role: "manager" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.createSaleInTxMock).not.toHaveBeenCalled();

      // 2) Active Owner (userId 1) converts the same 20%-discounted quotation -> succeeds!
      setupQuotationTx();
      const converted = await convertQuotation(
        { quotationId: 71 },
        { userId: 1, branchId: 1, role: "admin", isOwner: true },
      );
      expect(converted).toMatchObject({
        quotationId: 71,
        invoiceId: 910,
      });
      expect(state.createSaleInTxMock).toHaveBeenCalledTimes(1);
    });

    it("recognizes VARIANCE_SURPLUS_REVENUE and owner shift shortage losses in OFF and SHADOW legacy P&L while excluding employee-advance shortages", async () => {
      const { voucherFinancialEffect } = await import(
        "../reports/financialActivity"
      );
      const {
        createPostingIntent,
        createPostingIntentEvidence,
        creditLine,
        debitLine,
      } = await import("../accounting/postingEngine");
      const { money } = await import("../money");

      const baseRow = {
        receiptId: 501,
        postingProfile: null,
        postingIntentJson: null,
        postingIntentHash: null,
        partyType: "OTHER",
        invoiceId: null,
        workOrderId: null,
        voucherNumber: null,
        category: null,
        postingRole: null,
        internalNote: null,
        representedExpense: 0,
        returnSettlement: 0,
        accrualSettlement: 0,
        charitySettlement: 0,
        payrollSettlement: 0,
        advanceRepayment: 0,
        employeeAdvance: 0,
        spotBonus: 0,
      };

      // 1) OFF mode: VARIANCE_SURPLUS_REVENUE without persisted postingIntentJson or voucherNumber
      expect(
        voucherFinancialEffect({
          ...baseRow,
          entryType: "PAYMENT_IN",
          amount: "15000.00",
          cost: "0.00",
          referenceNumber: "VSS-REV-C19-abc",
          dedupeKey: "VARIANCE_SURPLUS_REVENUE:CASE:19:vss-reclass-19",
        }),
      ).toEqual({ expense: "0.00", revenue: "15000.00" });

      // Liability settlement leg remains pure balance-sheet (0 P&L effect)
      expect(
        voucherFinancialEffect({
          ...baseRow,
          entryType: "PAYMENT_OUT",
          amount: "15000.00",
          cost: "0.00",
          referenceNumber: "VSS-OUT-C19-abc",
          dedupeKey: "VARIANCE_SURPLUS_SETTLE:CASE:19:vss-reclass-19",
        }),
      ).toEqual({ expense: "0.00", revenue: "0.00" });

      // 2) OFF & SHADOW modes: owner shift shortage loss (no employeeAdvances row, cost > 0 / LOSSES intent)
      expect(
        voucherFinancialEffect({
          ...baseRow,
          entryType: "PAYMENT_OUT",
          amount: "5000.00",
          cost: "5000.00",
          referenceNumber: "SV-42",
          dedupeKey: "SHIFT_VARIANCE_SHORTAGE:42",
          employeeAdvance: 0,
        }),
      ).toEqual({ expense: "5000.00", revenue: "0.00" });

      const lossAmt = money("5000.00");
      const lossIntent = createPostingIntent(
        "PAYMENT_OUT_EXPENSE",
        "PAYMENT_OUT",
        [debitLine("LOSSES", lossAmt), creditLine("CASH", lossAmt)],
        {
          roleDebits: { LOSSES: lossAmt },
          roleCredits: { CASH: lossAmt },
        },
      );
      const lossEvidence = createPostingIntentEvidence(lossIntent, {
        amount: "5000.00",
        roleDebits: { LOSSES: lossAmt },
        roleCredits: { CASH: lossAmt },
      });
      expect(
        voucherFinancialEffect({
          ...baseRow,
          entryType: "PAYMENT_OUT",
          amount: "5000.00",
          cost: "5000.00",
          postingProfile: lossEvidence.postingProfile,
          postingIntentJson: lossEvidence.postingIntentJson,
          postingIntentHash: lossEvidence.postingIntentHash,
          referenceNumber: "SV-42",
          dedupeKey: "SHIFT_VARIANCE_SHORTAGE:42",
          employeeAdvance: 0,
        }),
      ).toEqual({ expense: "5000.00", revenue: "0.00" });

      // 3) Employee-advance shift shortage remains balance-sheet (0 P&L effect)
      expect(
        voucherFinancialEffect({
          ...baseRow,
          entryType: "PAYMENT_OUT",
          amount: "5000.00",
          cost: "0.00",
          referenceNumber: "SV-43",
          dedupeKey: "SHIFT_VARIANCE_SHORTAGE:43",
          employeeAdvance: 1,
        }),
      ).toEqual({ expense: "0.00", revenue: "0.00" });
    });
  });
});
