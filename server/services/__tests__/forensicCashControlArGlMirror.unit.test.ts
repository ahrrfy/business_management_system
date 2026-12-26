import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { getTableName, sql, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dialect = new MySqlDialect();

type MockDbShape = {
  execute: (query: SQL) => Promise<unknown>;
  select: (selection?: Record<string, unknown>) => Record<string, unknown>;
  transaction?: (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
};

const mockState = vi.hoisted(() => ({
  db: null as MockDbShape | null,
  installmentGuardMock: vi.fn(
    async (_tx?: unknown, _input?: unknown) => undefined,
  ),
  clearInterbranchMock: vi.fn(async () => ({
    settledAmount: "15000.00",
    outEntryId: 901,
    inEntryId: 902,
  })),
  computeScopeMock: vi.fn(async () => new Map()),
  trackedCreditTotalMock: vi.fn(async () => new Decimal(0)),
  applyReceiptCreditMock: vi.fn(async () => new Decimal(0)),
  applyHistoricalCreditMock: vi.fn(async () => new Decimal(0)),
  logAuditTxMock: vi.fn(async () => undefined),
  collectChargesMock: vi.fn(async () => ({
    receiptId: 777,
    allocatedAmount: "10000.00",
    excessAmount: "0.00",
  })),
  activeDeliveryMock: vi.fn(async () => new Set<number>()),
  syncSadaqahMock: vi.fn(async () => undefined),
}));

vi.mock("../../db", () => ({
  getDb: vi.fn(() => mockState.db),
}));

vi.mock("../auditService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auditService")>();
  return {
    ...actual,
    logAuditTx: mockState.logAuditTxMock,
  };
});

vi.mock("../installment/guards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../installment/guards")>();
  return {
    ...actual,
    assertNoActiveInstallmentPlanAfterInvoiceLockTx:
      mockState.installmentGuardMock,
    hasActiveInstallmentPlanAfterInvoiceLockTx: vi.fn(
      async (tx: unknown, invoiceId: number) => {
        try {
          await mockState.installmentGuardMock(tx, { invoiceId });
          return false;
        } catch {
          return true;
        }
      },
    ),
  };
});

vi.mock("../customerReceiptSettlement", () => ({
  clearCustomerCreditInterbranchTx: mockState.clearInterbranchMock,
  computeCustomerBranchScopeTx: mockState.computeScopeMock,
  customerReceiptCreditTotalTx: mockState.trackedCreditTotalMock,
  applyCustomerReceiptCreditTx: mockState.applyReceiptCreditMock,
  applyCustomerHistoricalCreditTx: mockState.applyHistoricalCreditMock,
  adoptHistoricalCustomerReceiptTx: vi.fn(),
  verifyCustomerReceiptSettlementTx: vi.fn(),
}));

vi.mock("../fulfillment/charges", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fulfillment/charges")>();
  return {
    ...actual,
    collectInvoiceChargesInTx: mockState.collectChargesMock,
  };
});

vi.mock("../delivery/guards", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery/guards")>();
  return {
    ...actual,
    activeDeliveryInvoiceIdsTx: mockState.activeDeliveryMock,
  };
});

vi.mock("../zakatSadaqah/invoiceHook", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../zakatSadaqah/invoiceHook")>();
  return {
    ...actual,
    syncInvoiceSadaqahInTx: mockState.syncSadaqahMock,
  };
});

import { customerHistoryEntryArAmount } from "../customerReceiptHistory";
import {
  arAgingDocumentsSql,
  deliveryReturnArMovement,
  getARAging,
  invoiceCorrectionArMovement,
  notHeldCustomerDepositSql,
} from "../reports/arAging";
import { getCreditExposure } from "../reportsCreditExposureService";
import { getFinancialPosition, plSnapshot } from "../reportsFinancialService";
import { workOrderProfitability } from "../reports/workOrderProfitability";
import { getProfitByCategory, getTopProducts } from "../reports/salesAnalytics";
import { autoSettleCustomerAccountTx } from "../reconciliation/autoSettlementService";
import { enrichShiftListProvenance, getShiftReport } from "../shiftService";
import { getTreasurySummary } from "../reportsTreasuryService";
import { allocateVoucherToInvoiceTx } from "../voucher/invoiceAllocation";
import type { Tx } from "../../db";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function compileSql(query: SQL): string {
  const compiled = dialect.sqlToQuery(query);
  return `${compiled.sql} /* params:${JSON.stringify(compiled.params)} */`;
}

function makeSelectChain(
  resolver: (
    table: string,
    selection: Record<string, unknown> | undefined,
    sqlHints: string,
  ) => unknown[],
) {
  return vi.fn((selection?: Record<string, unknown>) => {
    let primaryTable = "";
    const joinedTables: string[] = [];
    const chunks: string[] = [];

    const captureTable = (t: unknown): string => {
      try {
        return getTableName(t as Table);
      } catch {
        return "subquery";
      }
    };

    const captureSql = (arg: unknown) => {
      if (
        arg &&
        typeof arg === "object" &&
        "queryChunks" in (arg as Record<string, unknown>)
      ) {
        try {
          chunks.push(compileSql(arg as SQL));
        } catch {
          // ignore mock wrappers
        }
      }
    };

    if (selection) {
      for (const val of Object.values(selection)) {
        captureSql(val);
      }
    }

    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        primaryTable = captureTable(t);
        captureSql(t);
        return chain;
      },
      innerJoin: (t: unknown, cond?: unknown) => {
        joinedTables.push(`INNER:${captureTable(t)}`);
        captureSql(cond);
        return chain;
      },
      leftJoin: (t: unknown, cond?: unknown) => {
        joinedTables.push(`LEFT:${captureTable(t)}`);
        captureSql(cond);
        return chain;
      },
      where: (cond?: unknown) => {
        captureSql(cond);
        return chain;
      },
      groupBy: (...args: unknown[]) => {
        args.forEach(captureSql);
        return chain;
      },
      orderBy: (...args: unknown[]) => {
        args.forEach(captureSql);
        return chain;
      },
      for: () => chain,
      limit: () => chain,
      offset: () => chain,
      getSQL: () => dialect.sqlToQuery({ queryChunks: [] } as unknown as SQL),
      as: () => ({ __subquery: primaryTable }),
      then: (
        onFulfilled: (rows: unknown[]) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => {
        const rows = resolver(
          primaryTable,
          selection,
          `${joinedTables.join(",")} | ${chunks.join(" ; ")}`,
        );
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return chain;
  });
}

const SEVEN_MISSING_AR_FAMILIES = [
  "DELIVERY_RETURN:%",
  "CHARGE_CORRECTION_CUSTOMER_RECLASS:%",
  "FULFILLMENT_CHARGE_CANCEL:%",
  "FULFILLMENT_CHARGE_PARTIAL_RETURN:%",
  "FULFILLMENT_CHARGE_STORE_CREDIT:%",
  "FULFILLMENT_CHARGE_COURIER_CANCEL:%",
  "FULFILLMENT_CHARGE_SHORTFALL_CANCEL:%",
] as const;

beforeEach(() => {
  mockState.db = null;
  vi.clearAllMocks();
  mockState.installmentGuardMock.mockResolvedValue(undefined);
  mockState.clearInterbranchMock.mockResolvedValue({
    settledAmount: "15000.00",
    outEntryId: 901,
    inEntryId: 902,
  });
  mockState.computeScopeMock.mockResolvedValue(new Map());
  mockState.trackedCreditTotalMock.mockResolvedValue(new Decimal(0));
  mockState.applyReceiptCreditMock.mockResolvedValue(new Decimal(0));
  mockState.applyHistoricalCreditMock.mockResolvedValue(new Decimal(0));
  mockState.logAuditTxMock.mockResolvedValue(undefined);
  mockState.collectChargesMock.mockResolvedValue({
    receiptId: 777,
    allocatedAmount: "10000.00",
    excessAmount: "0.00",
  });
  mockState.activeDeliveryMock.mockResolvedValue(new Set<number>());
});

describe("Forensic Cash Control, Shifts/Treasury, AR/GL Mirror, Profitability & Cross-Module Fixes", () => {
  describe("1. LM-02 & LM-08 — 5-Reader AR Parity, COMPLETED Charges & Held Deposit Isolation", () => {
    it("LM-02: unifies all 7 missing AR-affecting dedupeKey families across all 5 AR readers without breaking reconcileService", async () => {
      // Reader 1: customerReceiptSettlement.ts (customerEntryArNetExprSql)
      const { customerEntryArNetExprSql } = await vi.importActual<
        typeof import("../customerReceiptSettlement")
      >("../customerReceiptSettlement");
      const settlementExprSql = compileSql(customerEntryArNetExprSql());
      for (const family of SEVEN_MISSING_AR_FAMILIES) {
        expect(settlementExprSql).toContain(family);
      }

      // Reader 2: reports/arAging.ts (invoiceCorrectionArMovement + deliveryReturnArMovement + getARAging)
      const invCorrSql = compileSql(invoiceCorrectionArMovement());
      const delivRetSql = compileSql(deliveryReturnArMovement());
      expect(delivRetSql).toContain("DELIVERY_RETURN:");
      // DELIVERY_RETURN must NOT be inside invoiceCorrectionArMovement (prevents reconcileService double-count)
      expect(invCorrSql).not.toContain("DELIVERY_RETURN:");
      for (const family of SEVEN_MISSING_AR_FAMILIES.filter(
        (f) => f !== "DELIVERY_RETURN:%",
      )) {
        expect(invCorrSql).toContain(family.replace(/%$/, ""));
      }

      const arAgingQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          arAgingQueries.push(compileSql(query));
          return [[]];
        }),
      };
      await getARAging({ branchId: 1 });
      const arAgingCombinedSql = arAgingQueries.join("\n");
      for (const family of SEVEN_MISSING_AR_FAMILIES) {
        expect(arAgingCombinedSql).toContain(family.replace(/%$/, ""));
      }

      // Reader 3: reportsCreditExposureService.ts
      const exposureQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          exposureQueries.push(compileSql(query));
          return [[]];
        }),
      };
      await getCreditExposure({ branchId: 1 });
      const exposureCombinedSql = exposureQueries.join("\n");
      for (const family of SEVEN_MISSING_AR_FAMILIES) {
        expect(exposureCombinedSql).toContain(family.replace(/%$/, ""));
      }

      // Reader 4: reportsFinancialService.ts (reconstructSubledgersFromEntries)
      const finPosQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          const q = compileSql(query);
          finPosQueries.push(q);
          if (q.includes("FROM doubleEntrySettings")) {
            return [[{ mode: "OFF", cycleId: null }]];
          }
          return [[{ d: "0", c: "0", v: "0" }]];
        }),
      };
      await getFinancialPosition({ asOf: "2026-12-01", branchId: 1 });
      const finPosArQuery = finPosQueries.find(
        (q) =>
          q.includes("FULFILLMENT_CHARGE_ACCRUAL:%") &&
          q.includes("FROM accountingEntries ae"),
      );
      expect(finPosArQuery).toBeDefined();
      for (const family of SEVEN_MISSING_AR_FAMILIES) {
        expect(finPosArQuery!).toContain(family);
      }

      // Reader 5: customerReceiptHistory.ts (customerHistoryEntryArAmount)
      expect(
        customerHistoryEntryArAmount({
          entryType: "DELIVERY_REMIT",
          amount: "12000.00",
          dedupeKey: "DELIVERY_RETURN:CN:45",
        }).toFixed(2),
      ).toBe("12000.00");

      for (const adjustPrefix of [
        "CHARGE_CORRECTION_CUSTOMER_RECLASS:10",
        "FULFILLMENT_CHARGE_CANCEL:10",
        "FULFILLMENT_CHARGE_PARTIAL_RETURN:10",
        "FULFILLMENT_CHARGE_STORE_CREDIT:10",
        "FULFILLMENT_CHARGE_COURIER_CANCEL:10",
        "FULFILLMENT_CHARGE_SHORTFALL_CANCEL:10",
      ]) {
        expect(
          customerHistoryEntryArAmount({
            entryType: "ADJUST",
            amount: "-5000.00",
            dedupeKey: adjustPrefix,
          }).toFixed(2),
        ).toBe("-5000.00");
      }

      // Interbranch signs & excess charge collection cap parity
      expect(
        customerHistoryEntryArAmount({
          entryType: "ADJUST",
          amount: "8000.00",
          dedupeKey: "CUSTOMER_INTERBRANCH_OUT:1",
        }).toFixed(2),
      ).toBe("8000.00");
      expect(
        customerHistoryEntryArAmount({
          entryType: "ADJUST",
          amount: "8000.00",
          dedupeKey: "CUSTOMER_INTERBRANCH_IN:1",
        }).toFixed(2),
      ).toBe("-8000.00");
      expect(
        customerHistoryEntryArAmount(
          {
            entryType: "PAYMENT_IN",
            amount: "15000.00",
            dedupeKey: "FULFILLMENT_CHARGE_COLLECTION:R:55",
            receiptId: 55,
          },
          { 55: "10000.00" },
        ).toFixed(2),
      ).toBe("-10000.00");
      expect(
        customerHistoryEntryArAmount({
          entryType: "PAYMENT_OUT",
          amount: "5000.00",
          dedupeKey: "FULFILLMENT_CHARGE_EXCESS_REFUND:R:56",
        }).toFixed(2),
      ).toBe("0.00");
    });

    it("LM-08: includes unpaid COMPLETED fulfillmentCharges alongside APPROVED and isolates held WO/draft deposits from branch AR aging", async () => {
      const docsSql = compileSql(arAgingDocumentsSql());
      expect(docsSql).toContain("FROM fulfillmentCharges");
      expect(docsSql).toMatch(/status IN \('APPROVED',\s*'COMPLETED'\)/);

      const notHeldSql = compileSql(
        notHeldCustomerDepositSql(
          sql`ae.receiptId`,
          sql`ae.invoiceId`,
          sql`ae.notes`,
        ),
      );
      expect(notHeldSql).toContain("[DRAFT_DEPOSIT:%");
      expect(notHeldSql).toContain("[WO_DEPOSIT:%");

      const arQueries: string[] = [];
      const exposureQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        execute: vi.fn(async (q: SQL) => {
          arQueries.push(compileSql(q));
          return [[]];
        }),
      };
      await getARAging({ branchId: 2 });
      expect(arQueries[0]).toMatch(/status IN \('APPROVED',\s*'COMPLETED'\)/);
      expect(arQueries[0]).toContain("[DRAFT_DEPOSIT:%");
      expect(arQueries[0]).toContain("[WO_DEPOSIT:%");

      mockState.db = {
        select: makeSelectChain(() => []),
        execute: vi.fn(async (q: SQL) => {
          exposureQueries.push(compileSql(q));
          return [[]];
        }),
      };
      await getCreditExposure({ branchId: 2 });
      expect(exposureQueries[0]).toMatch(
        /status IN \('APPROVED',\s*'COMPLETED'\)/,
      );
    });
  });

  describe("2. LM-03 & XR-03 — Cross-Branch Credit Interbranch Clearing & Active Installment Guard", () => {
    function makeAutoSettleTx(opts: {
      customerBalance: string;
      invoices: Array<{
        id: number;
        invoiceNumber: string;
        branchId: number;
        total: string;
        returnedTotal: string;
        paidAmount: string;
        status: string;
        invoiceDate: Date;
      }>;
    }) {
      const updatedInvoices: Array<{ values: Record<string, unknown> }> = [];
      const tx = {
        select: makeSelectChain((table) => {
          if (table === "invoices") return opts.invoices;
          if (table === "customers") {
            return [{ id: 10, name: "عميل تجريبي", currentBalance: opts.customerBalance }];
          }
          if (table === "deliveryConsignments") return [];
          return [];
        }),
        update: vi.fn(() => ({
          set: (values: Record<string, unknown>) => ({
            where: async () => {
              updatedInvoices.push({ values });
            },
          }),
        })),
        insert: vi.fn(() => ({
          values: async () => [{ insertId: 1 }],
        })),
      };
      return { tx: tx as unknown as Tx, updatedInvoices };
    }

    it("XR-03: skips active installment invoices during auto-settlement without mutating their paidAmount or aborting checkout", async () => {
      mockState.installmentGuardMock.mockRejectedValueOnce(
        new Error("ACTIVE_INSTALLMENT_PLAN_BLOCKED"),
      );
      const { tx, updatedInvoices } = makeAutoSettleTx({
        customerBalance: "-10000.00",
        invoices: [
          {
            id: 501,
            invoiceNumber: "INV-501",
            branchId: 1,
            total: "25000.00",
            returnedTotal: "0.00",
            paidAmount: "15000.00",
            status: "PARTIALLY_PAID",
            invoiceDate: new Date("2026-11-01T10:00:00Z"),
          },
        ],
      });

      const res = await autoSettleCustomerAccountTx(tx, 10, {
        userId: 1,
        branchId: 1,
      });
      expect(mockState.installmentGuardMock).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ invoiceId: 501 }),
      );
      expect(updatedInvoices).toHaveLength(0);
      expect(res.totalSettledAmount).toBe("0.00");
    });

    it("LM-03: routes cross-branch customer credit through clearCustomerCreditInterbranchTx instead of raw cross-branch paidAmount double-spend", async () => {
      // Customer owes +15,000 in Branch 2 (open invoice 25,000, paid 10,000 -> +15,000 AR in branch 2)
      // and holds 25,000 credit in Branch 1 -> global currentBalance = -10,000, surplus over open = 25,000 (alloc 15,000).
      mockState.computeScopeMock.mockResolvedValue(
        new Map([
          [
            "10:1",
            {
              customerId: 10,
              branchId: 1,
              totalCrossBranchCredit: new Decimal("25000.00"),
              crossBranchAdditionalHistorical: new Decimal("15000.00"),
              sameBranchAdditionalHistorical: new Decimal("15000.00"),
            },
          ],
          [
            "10:2",
            {
              customerId: 10,
              branchId: 2,
              totalCrossBranchCredit: new Decimal("0.00"),
              crossBranchAdditionalHistorical: new Decimal("0.00"),
              sameBranchAdditionalHistorical: new Decimal("0.00"),
            },
          ],
        ]),
      );
      const { tx, updatedInvoices } = makeAutoSettleTx({
        customerBalance: "-10000.00",
        invoices: [
          {
            id: 602,
            invoiceNumber: "INV-602",
            branchId: 2,
            total: "25000.00",
            returnedTotal: "0.00",
            paidAmount: "10000.00",
            status: "PARTIALLY_PAID",
            invoiceDate: new Date("2026-11-05T10:00:00Z"),
          },
        ],
      });

      const res = await autoSettleCustomerAccountTx(tx, 10, {
        userId: 1,
        branchId: 1,
      });

      expect(mockState.installmentGuardMock).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ invoiceId: 602 }),
      );
      expect(mockState.computeScopeMock).toHaveBeenCalledTimes(2);
      expect(mockState.clearInterbranchMock).toHaveBeenCalledTimes(1);
      expect(mockState.clearInterbranchMock).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          customerId: 10,
          sourceBranchId: 1,
          targetBranchId: 2,
          invoiceId: 602,
          amount: "15000.00",
          historicalOnly: true,
        }),
        { userId: 1, branchId: 1 },
      );
      // clearCustomerCreditInterbranchTx owns the cross-branch invoice update; autoSettlementService never mutates foreign-branch invoices raw!
      expect(updatedInvoices).toHaveLength(0);
      expect(res.totalSettledAmount).toBe("15000.00");
      expect(res.settledInvoicesCount).toBe(1);
    });
  });

  describe("3. PF-16 — LEGACY_DERIVED P&L Reversal Parity & SHOP Free-Shipping Delivery Expense", () => {
    it("PF-16 (P&L): includes DELIVERY_FEE in LEGACY_DERIVED revenue/expense and preserves negative expense reversals (!isZero)", async () => {
      const executedQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          const q = compileSql(query);
          executedQueries.push(q);
          if (q.includes("FROM doubleEntrySettings")) {
            return [[{ mode: "OFF", cycleId: null }]];
          }
          if (
            q.includes("workOrderMaterialsCogs") &&
            q.includes("FROM accountingEntries ae")
          ) {
            expect(q).toContain("'DELIVERY_FEE'");
            expect(q).toContain("FULFILLMENT_CHARGE_CANCEL:%");
            expect(q).toContain("FULFILLMENT_CHARGE_PARTIAL_RETURN:%");
            return [
              [
                {
                  revenue: "100000.00",
                  cogs: "40000.00",
                  workOrderMaterialsCogs: "0.00",
                  merchandiseCogs: "40000.00",
                  stockLoss: "-1500.00",
                  woWaste: "0.00",
                  revalProfit: "0.00",
                  purchRetLanded: "-500.00",
                  purchRetPriceVar: "0.00",
                  assetDispPl: "0.00",
                  depreciation: "0.00",
                  deliveryCost: "-2000.00",
                  sadaqahCost: "0.00",
                  giftCost: "-1000.00",
                  commissions: "0.00",
                  fxGainLoss: "0.00",
                },
              ],
            ];
          }
          return [[]];
        }),
      };

      const snap = await plSnapshot("2026-11-01", "2026-11-30", 1);
      // Gross profit = 100000 - 40000 = 60000.
      // Negative expense reversals (-1500, -500, -2000, -1000 = -5000 total expense) MUST increase netProfit to 65000.00!
      expect(String(snap.grossProfit)).toBe("60000.00");
      expect(String(snap.totalExpenses)).toBe("-5000.00");
      expect(String(snap.netProfit)).toBe("65000.00");
      expect(snap.expenseLines.find((c) => c.key === "STOCK_LOSS")?.amount).toBe(
        "-1500.00",
      );
      expect(
        snap.expenseLines.find((c) => c.key === "DELIVERY_COST")?.amount,
      ).toBe("-2000.00");
      expect(snap.expenseLines.find((c) => c.key === "GIFTS")?.amount).toBe(
        "-1000.00",
      );
    });

    it("PF-16 (WorkOrder & Product Profitability): deducts library-borne SHOP / waived delivery fee from workOrderProfitability, getTopProducts, and getProfitByCategory", async () => {
      const woSqlQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          const q = compileSql(query);
          woSqlQueries.push(q);
          if (q.includes("wo.orderNumber AS orderNumber")) {
            return [
              [
                {
                  id: 88,
                  orderNumber: "WO-88",
                  title: "لوحة إعلانية",
                  customerName: "زبون تجربة",
                  branchName: "الفرع الرئيسي",
                  deliveredDate: "2026-11-10",
                  invoiceId: 901,
                  invoiceNumber: "INV-901",
                  invStatus: "PAID",
                  salePrice: "50000.00",
                  invTotal: "50000.00",
                  invTax: "0.00",
                  invReturnedTotal: "0.00",
                  invCashRounding: "0.00",
                  invDeliveryFee: "0.00",
                  shopDeliveryCost: "5000.00",
                  materialsCost: "20000.00",
                  quotedLaborCost: "0.00",
                  workSeconds: null,
                  materialsCount: 2,
                  serviceMaterialsSnapshotted: 1,
                  allowZeroMaterials: 0,
                },
              ],
            ];
          }
          if (q.includes(" AS shopDelivery,")) {
            return [
              [
                {
                  count: 1,
                  revenue: "50000.00",
                  materials: "20000.00",
                  quotedLabor: "0.00",
                  hours: "0.00",
                  labor: "0.00",
                  shopDelivery: "5000.00",
                  profit: "25000.00",
                },
              ],
            ];
          }
          return [[]];
        }),
      };

      const woReport = await workOrderProfitability({
        from: "2026-11-01",
        to: "2026-11-30",
        branchId: 1,
      });
      expect(woSqlQueries[0]).toContain("deliveryWaivedAmount");
      expect(woSqlQueries[0]).toContain("consignmentFeeCollection = 'SHOP'");
      expect(woReport.rows).toHaveLength(1);
      // Revenue = 50,000; Material Cost = 20,000; SHOP Free-Shipping Cost = 5,000 -> Net Profit = 25,000.00 (NOT 30,000!)
      expect(woReport.rows[0]?.revenue).toBe("50000.00");
      expect(woReport.rows[0]?.materialsCost).toBe("20000.00");
      expect(woReport.rows[0]?.shopDeliveryCost).toBe("5000.00");
      expect(woReport.rows[0]?.profit).toBe("25000.00");
      expect(woReport.totals.shopDeliveryCost).toBe("5000.00");
      expect(woReport.totals.profit).toBe("25000.00");

      const analyticsQueries: string[] = [];
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          analyticsQueries.push(compileSql(query));
          return [[]];
        }),
      };
      await getTopProducts({
        from: "2026-11-01",
        to: "2026-11-30",
        branchId: 1,
        by: "profit",
      });
      await getProfitByCategory({
        from: "2026-11-01",
        to: "2026-11-30",
        branchId: 1,
      });
      const analyticsCombined = analyticsQueries.join("\n");
      expect(analyticsCombined).toContain("LEFT JOIN productVariants");
      expect(analyticsCombined).toContain("LEFT JOIN products");
      expect(analyticsCombined).not.toContain("INNER JOIN productVariants");
      expect(analyticsCombined).toContain("deliveryWaivedAmount");
      expect(analyticsCombined).toContain("consignmentFeeCollection = 'SHOP'");
    });
  });

  describe("4. CR-10, OP-06, OP-07, LM-05, LM-06, LM-07, LM-09, TR-05 — Shifts, Blind Count, Card Reconciliation & Cash Guards", () => {
    it("CR-10, OP-06 & LM-06 (shiftService): separates CASH (>0) heldDeposits from heldCardDeposits, exposes cardTerminalSummary & 8-part breakdown, and redacts blind-count shifts for branch recipients", async () => {
      const buildShiftMockDb = () => ({
        execute: vi.fn(async (query: SQL) => {
          const q = compileSql(query);
          expect(q).toContain("op.orderPayMethod = 'CASH'");
          expect(q).toContain("op.orderPayMethod <> 'CASH'");
          return [
            [
              {
                cashCount: 2,
                cashTotal: "15000.00",
                cardCount: 1,
                cardTotal: "40000.00",
              },
            ],
          ];
        }),
        select: makeSelectChain((table, selection) => {
          if (table === "shifts") {
            return [
              {
                id: 33,
                userId: 12,
                branchId: 1,
                shiftType: "RECEPTION",
                status: "CLOSED",
                openingBalance: "25000.00",
                expectedCash: "60000.00",
                countedCash: "60000.00",
                variance: "0.00",
                openedAt: new Date("2026-11-12T08:00:00Z"),
                closedAt: new Date("2026-11-12T16:00:00Z"),
              },
            ];
          }
          if (table === "receipts") {
            // 1) Main receiptRows query (has payrollEventKind)
            if (selection && "payrollEventKind" in selection) {
              return [
                {
                  id: 101,
                  invoiceId: 500,
                  workOrderId: null,
                  reservationId: null,
                  branchId: 1,
                  shiftId: 33,
                  direction: "IN",
                  amount: "35000.00",
                  paymentMethod: "CASH",
                  cashBucket: "DRAWER",
                  referenceNumber: "SL-500",
                  voucherNumber: null,
                  internalNote: null,
                  payrollEventKind: null,
                  description: "بيع نقدي",
                  status: "COMPLETED",
                  approvalStatus: "APPROVED",
                  createdBy: 12,
                  createdAt: new Date("2026-11-12T10:00:00Z"),
                  createdByName: "كاشير ١٢",
                  invoiceNumber: "INV-500",
                  invoiceShiftId: 33,
                },
                {
                  id: 102,
                  invoiceId: 501,
                  workOrderId: null,
                  reservationId: null,
                  branchId: 1,
                  shiftId: 33,
                  direction: "IN",
                  amount: "40000.00",
                  paymentMethod: "CARD",
                  cashBucket: null,
                  referenceNumber: "MC-991",
                  voucherNumber: null,
                  internalNote: null,
                  payrollEventKind: null,
                  description: "بيع ماستر",
                  status: "COMPLETED",
                  approvalStatus: "APPROVED",
                  createdBy: 12,
                  createdAt: new Date("2026-11-12T11:00:00Z"),
                  createdByName: "كاشير ١٢",
                  invoiceNumber: "INV-501",
                  invoiceShiftId: 33,
                },
                {
                  id: 103,
                  invoiceId: null,
                  workOrderId: null,
                  reservationId: null,
                  branchId: 1,
                  shiftId: 33,
                  direction: "OUT",
                  amount: "60000.00",
                  paymentMethod: "CASH",
                  cashBucket: "DRAWER",
                  referenceNumber: "CH-33",
                  voucherNumber: null,
                  internalNote: null,
                  payrollEventKind: null,
                  description: "ترحيل إغلاق الوردية",
                  status: "COMPLETED",
                  approvalStatus: "APPROVED",
                  createdBy: 12,
                  createdAt: new Date("2026-11-12T16:00:00Z"),
                  createdByName: "كاشير ١٢",
                  invoiceNumber: null,
                  invoiceShiftId: null,
                },
              ];
            }
            // 2) treasuryPairs query (has firstCountId) -> PENDING & uncounted (firstCountId: null)
            if (selection && "firstCountId" in selection) {
              return [
                {
                  id: 204,
                  branchId: 1,
                  referenceNumber: "CH-33",
                  amount: "60000.00",
                  status: "PENDING",
                  firstCountId: null,
                },
              ];
            }
            // 3) dlvRows query (has cardInTotal)
            if (selection && "cardInTotal" in selection) {
              return [
                {
                  inCount: 0,
                  inTotal: "0.00",
                  outCount: 0,
                  outTotal: "0.00",
                  cardInCount: 1,
                  cardInTotal: "18000.00",
                  cardOutCount: 0,
                  cardOutTotal: "0.00",
                },
              ];
            }
            // 4) enrichShiftListProvenance uncountedTreasuryPairs
            if (
              selection &&
              "referenceNumber" in selection &&
              !("shiftId" in selection)
            ) {
              return [
                {
                  id: 204,
                  branchId: 1,
                  referenceNumber: "CH-33",
                  amount: "60000.00",
                },
              ];
            }
            // 5) enrichShiftListProvenance receiptRows
            return [
              {
                id: 103,
                shiftId: 33,
                branchId: 1,
                direction: "OUT",
                amount: "60000.00",
                referenceNumber: "CH-33",
                voucherNumber: null,
                invoiceId: null,
                workOrderId: null,
                reservationId: null,
                createdBy: 12,
                invoiceShiftId: null,
                expenseId: null,
              },
            ];
          }
          if (table === "invoices") {
            return [
              {
                count: 2,
                total: "75000.00",
                discountTotal: "0.00",
                returnsTotal: "0.00",
              },
            ];
          }
          if (table === "users") {
            return [{ name: "كاشير ١٢" }];
          }
          return [];
        }),
      });

      // A) Global admin (branchId: null) sees full report including heldDeposits (CASH only), heldCardDeposits, cardTerminalSummary, and 8-part breakdown
      mockState.db = buildShiftMockDb();
      const adminRep = await getShiftReport(33, {
        actor: { userId: 1, role: "admin", branchId: null },
      });
      expect(adminRep).not.toBeNull();
      expect(adminRep!.blindCountProtected).toBe(false);
      expect(adminRep!.heldDeposits).toEqual({ count: 2, total: "15000.00" });
      expect(adminRep!.heldCardDeposits).toEqual({
        count: 1,
        total: "40000.00",
      });
      expect(adminRep!.cardTerminalSummary).toEqual({
        inCount: 1,
        inTotal: "40000.00",
        outCount: 0,
        outTotal: "0.00",
        netTotal: "40000.00",
      });
      expect(adminRep!.cardDeliveryRemittances).toEqual({
        inCount: 1,
        inTotal: "18000.00",
        outCount: 0,
        outTotal: "0.00",
        netTotal: "18000.00",
      });
      expect(adminRep!.cashReconciliationBreakdown).toEqual({
        opening: "25000.00",
        cashSales: "35000.00",
        priorInvoiceCollections: "0.00",
        otherCashIn: "0.00",
        cashRefunds: "0.00",
        expenses: "0.00",
        cashDrops: "0.00",
        otherCashOut: "0.00",
      });

      // B) Branch manager (potential blind-count recipient in branch 1) is REDACTED before first count!
      mockState.db = buildShiftMockDb();
      const mgrRep = await getShiftReport(33, {
        actor: { userId: 5, role: "manager", branchId: 1 },
      });
      expect(mgrRep!.blindCountProtected).toBe(true);
      expect(mgrRep!.shift.expectedCash).toBeNull();
      expect(mgrRep!.shift.countedCash).toBeNull();
      expect(mgrRep!.expectedCash).toBe("0.00");
      expect(mgrRep!.payments.some((p) => p.method === "CASH")).toBe(false);
      // Card terminal figures remain visible (non-cash)
      expect(mgrRep!.cardTerminalSummary.netTotal).toBe("40000.00");

      // C) Shift list provenance redacts expected/counted/variance for branch manager while allowing shift owner (userId: 12)
      mockState.db = buildShiftMockDb();
      const [mgrListRow] = await enrichShiftListProvenance(
        [
          {
            id: 33,
            userId: 12,
            branchId: 1,
            shiftType: "RECEPTION",
            status: "CLOSED",
            openingBalance: "25000.00",
            expectedCash: "60000.00",
            countedCash: "60000.00",
            variance: "0.00",
          },
        ],
        { actor: { userId: 5, role: "manager", branchId: 1 } },
      );
      expect(mgrListRow?.blindCountProtected).toBe(true);
      expect(mgrListRow?.expectedCash).toBeNull();
      expect(mgrListRow?.countedCash).toBeNull();

      mockState.db = buildShiftMockDb();
      const [ownerListRow] = await enrichShiftListProvenance(
        [
          {
            id: 33,
            userId: 12,
            branchId: 1,
            shiftType: "RECEPTION",
            status: "CLOSED",
            openingBalance: "25000.00",
            expectedCash: "60000.00",
            countedCash: "60000.00",
            variance: "0.00",
          },
        ],
        { actor: { userId: 12, role: "cashier", branchId: 1 } },
      );
      expect(
        (ownerListRow as { blindCountProtected?: boolean }).blindCountProtected,
      ).not.toBe(true);
      expect(ownerListRow?.expectedCash).toBe("60000.00");

      // D) Open shift with hideOpenShiftCash: true redacts live expectedCash and provenance for blind count
      mockState.db = buildShiftMockDb();
      const [blindOpenListRow] = await enrichShiftListProvenance(
        [
          {
            id: 33,
            userId: 12,
            branchId: 1,
            shiftType: "RECEPTION",
            status: "OPEN",
            openingBalance: "25000.00",
            expectedCash: null,
            countedCash: null,
            variance: null,
          },
        ],
        {
          actor: { userId: 12, role: "cashier", branchId: 1 },
          hideOpenShiftCash: true,
        },
      );
      expect(blindOpenListRow?.blindCountProtected).toBe(true);
      expect(blindOpenListRow?.expectedCash).toBeNull();
      expect(blindOpenListRow?.provenance).toBeUndefined();
    });

    it("OP-07 & LM-06 (reportsTreasuryService): exposes shift vs shiftless Card terminal reconciliation and redacts uncounted CH-*/CD-* shifts", async () => {
      mockState.db = {
        select: makeSelectChain(() => []),
        transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(mockState.db),
        execute: vi.fn(async (query: SQL) => {
          const q = compileSql(query);
          if (q.includes("shiftlessAmount") && q.includes("FROM receipts r")) {
            return [
              [
                {
                  direction: "IN",
                  method: "CARD",
                  settlement: "NON_CASH",
                  txCount: 4,
                  amount: "125000.00",
                  shiftCount: 3,
                  shiftAmount: "90000.00",
                  shiftlessCount: 1,
                  shiftlessAmount: "35000.00",
                },
                {
                  direction: "OUT",
                  method: "CARD",
                  settlement: "NON_CASH",
                  txCount: 1,
                  amount: "10000.00",
                  shiftCount: 1,
                  shiftAmount: "10000.00",
                  shiftlessCount: 0,
                  shiftlessAmount: "0.00",
                },
              ],
            ];
          }
          if (q.includes("cashCustodyCounts ccc")) {
            return [
              [
                {
                  shiftId: 44,
                  branchId: 1,
                  handedOverByUserId: 12,
                  shiftOwnerUserId: 12,
                },
              ],
            ];
          }
          if (
            q.includes("s.variance AS variance") &&
            !q.includes("LEFT JOIN branches")
          ) {
            return [
              [
                { id: 44, variance: "-2000.00", countedCash: "48000.00" },
                { id: 45, variance: "0.00", countedCash: "30000.00" },
              ],
            ];
          }
          if (q.includes("LEFT JOIN branches b ON b.id = s.branchId")) {
            return [
              [
                {
                  id: 44,
                  branchName: "الفرع ١",
                  cashierName: "كاشير ١٢",
                  shiftType: "RETAIL",
                  status: "CLOSED",
                  openedAt: "2026-11-12T08:00:00Z",
                  closedAt: "2026-11-12T16:00:00Z",
                  openingBalance: "10000.00",
                  expectedCash: "50000.00",
                  countedCash: "48000.00",
                  variance: "-2000.00",
                  reconciliationStatus: "VARIANCE_RECORDED",
                },
                {
                  id: 45,
                  branchName: "الفرع ١",
                  cashierName: "كاشير ١٣",
                  shiftType: "RETAIL",
                  status: "CLOSED",
                  openedAt: "2026-11-12T09:00:00Z",
                  closedAt: "2026-11-12T17:00:00Z",
                  openingBalance: "10000.00",
                  expectedCash: "30000.00",
                  countedCash: "30000.00",
                  variance: "0.00",
                  reconciliationStatus: "RECONCILED",
                },
              ],
            ];
          }
          return [[]];
        }),
      };

      const summary = await getTreasurySummary({
        from: "2026-11-12",
        to: "2026-11-12",
        branchId: 1,
        actor: { userId: 5, role: "manager", branchId: 1 },
      });

      expect(summary.cardReconciliation).toEqual({
        inCount: 4,
        inTotal: "125000.00",
        outCount: 1,
        outTotal: "10000.00",
        netTotal: "115000.00",
        shiftInCount: 3,
        shiftInTotal: "90000.00",
        shiftOutCount: 1,
        shiftOutTotal: "10000.00",
        shiftNetTotal: "80000.00",
        shiftlessInCount: 1,
        shiftlessInTotal: "35000.00",
        shiftlessOutCount: 0,
        shiftlessOutTotal: "0.00",
        shiftlessNetTotal: "35000.00",
      });

      // Shift 44 has an uncounted CH-*/CD-* envelope -> redacted from row AND excluded from totals!
      expect(summary.shifts.withheldBlindCountShiftCount).toBe(1);
      expect(summary.shifts.totalCounted).toBe("30000.00");
      expect(summary.shifts.totalVariance).toBe("0.00");
      const sh44 = summary.shifts.rows.find((r) => r.id === 44);
      expect(sh44?.blindCountProtected).toBe(true);
      expect(sh44?.expectedCash).toBeNull();
      expect(sh44?.countedCash).toBeNull();
      expect(sh44?.variance).toBeNull();
    });

    it("LM-05, LM-06 (wallet), LM-07, LM-09, TR-05 & OP-06/OP-07 UI: enforces live DRAWER fallback, wallet cash lock, grouped leader codClaimVersion bump, commission dedupe, and UI card reconciliation", () => {
      const chargesSrc = readRepoFile("server/services/fulfillment/charges.ts");
      expect(chargesSrc).toContain("computeDrawerCashBalance(");
      expect(chargesSrc).toContain('entryType: "DELIVERY_DISPATCH"');
      expect(chargesSrc).toContain(
        "DELIVERY_DISPATCH:CHARGE_CUSTODY:${input.branchId}:${input.clientRequestId}",
      );

      const walletSrc = readRepoFile(
        "server/services/digitalCards/walletOpsService.ts",
      );
      expect(walletSrc).toContain("assertWalletBranch(cashBranchHint, actor)");
      expect(walletSrc).toContain("lockCashSourceForUpdate(tx");

      const chargeDeliverySrc = readRepoFile(
        "server/services/fulfillment/chargeDelivery.ts",
      );
      expect(chargeDeliverySrc).toContain("deliveryShipmentMembers");
      expect(chargeDeliverySrc).toContain("codClaimVersion");

      const commissionBaseSrc = readRepoFile(
        "server/services/commissions/base.ts",
      );
      expect(commissionBaseSrc).toContain("COUNT(DISTINCT");
      expect(commissionBaseSrc).toContain("THEN ${invoices.id}");
      expect(commissionBaseSrc).toContain(
        "NOT IN ('CANCELLED', 'SUPERSEDED')",
      );
      expect(commissionBaseSrc).toContain("correctionOfInvoiceId");

      const shiftSvcSrc = readRepoFile("server/services/shiftService.ts");
      expect(shiftSvcSrc).toContain("isTestRuntime");
      expect(shiftSvcSrc).toContain(
        "const effectiveEnforceCashGovernance =",
      );

      const treasuryUiSrc = readRepoFile("client/src/pages/Treasury.tsx");
      expect(treasuryUiSrc).toContain("treasurySummary");
      expect(treasuryUiSrc).toContain("cardRecon.shiftlessNetTotal");

      const shiftsUiSrc = readRepoFile("client/src/pages/Shifts.tsx");
      expect(shiftsUiSrc).toContain("buildShiftCloseBreakdownProps");
      expect(shiftsUiSrc).toContain("BLIND_COUNT_REDACTED_LABEL");
      expect(shiftsUiSrc).toContain("cardRecon.shiftlessNetTotal");
    });
  });

  describe("5. XR-01 & XR-02 — Cross-Module Sadaqah Sync & Voucher Allocation to Unpaid Extra Charges", () => {
    it("XR-02: allocates incoming customer voucher to unpaid COMPLETED/APPROVED extra charges on an invoice whose goods balance is already settled", async () => {
      let selectIdx = 0;
      const updatedInvoiceSets: Array<Record<string, unknown>> = [];
      const tx = {
        select: vi.fn(() => {
          selectIdx += 1;
          const current = selectIdx;
          const rowsFor = () => {
            if (current === 1) {
              // Locked invoice: goods already settled (50,000 / 50,000)
              return [
                {
                  id: 701,
                  branchId: 1,
                  customerId: 22,
                  total: "50000.00",
                  returnedTotal: "0.00",
                  paidAmount: "50000.00",
                  status: "PAID",
                },
              ];
            }
            if (current === 2) {
              // Locked invoice charges: one COMPLETED charge with 10,000 unpaid
              return [
                {
                  id: 91,
                  invoiceId: 701,
                  branchId: 1,
                  customerId: 22,
                  status: "COMPLETED",
                  amount: "10000.00",
                  paidAmount: "0.00",
                  refundedAmount: "0.00",
                },
              ];
            }
            return [];
          };
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            orderBy: () => chain,
            for: () => chain,
            limit: () => chain,
            then: (
              onFulfilled: (rows: unknown[]) => unknown,
              onRejected?: (err: unknown) => unknown,
            ) => Promise.resolve(rowsFor()).then(onFulfilled, onRejected),
          };
          return chain;
        }),
        update: vi.fn(() => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              updatedInvoiceSets.push(vals);
            },
          }),
        })),
      } as unknown as Tx;

      const res = await allocateVoucherToInvoiceTx(tx, {
        invoiceId: 701,
        amount: new Decimal("10000.00"),
        direction: "IN",
        voucherBranchId: 1,
      });

      expect(res.allocated).toBe(true);
      expect(res.paidAmount).toBe("50000.00");
      expect(res.status).toBe("PAID");
      expect(updatedInvoiceSets[0]?.paidAmount ?? "50000.00").toBe("50000.00");
      expect(mockState.collectChargesMock).toHaveBeenCalledTimes(1);
      expect(mockState.collectChargesMock).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          invoiceId: 701,
          branchId: 1,
          allocations: [{ chargeId: 91, amount: "10000.00" }],
          existingVoucherAllocation: expect.objectContaining({
            receiptId: null,
          }),
        }),
        expect.objectContaining({ userId: 1, branchId: 1, role: "admin" }),
      );
      expect(mockState.syncSadaqahMock).toHaveBeenCalledWith(tx, 701, null);
    });

    it("XR-01: wires syncInvoiceSadaqahInTx into cartReturnOperations.ts and fulfillment/charges.ts", () => {
      const cartRetSrc = readRepoFile(
        "server/services/returns/cartReturnOperations.ts",
      );
      expect(cartRetSrc).toContain(
        "syncInvoiceSadaqahInTx(tx, Number(matchedInvoice.id), actor.id)",
      );

      const chargesSrc = readRepoFile("server/services/fulfillment/charges.ts");
      const matches = chargesSrc.match(/syncInvoiceSadaqahInTx\(/g) ?? [];
      expect(matches.length).toBeGreaterThanOrEqual(4);
    });

    it("Codex review guards: persists CHARGE_REFUND_ALLOC markers on OUT refund vouchers, restores charge paidAmount on reversal, and guards split-leg voucher idempotency replay", async () => {
      const updatedChargeSets: Array<Record<string, unknown>> = [];
      const updatedReceiptSets: Array<Record<string, unknown>> = [];
      let selectIdx = 0;
      const makeChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          for: () => chain,
          limit: () => chain,
          then: (
            onFulfilled: (r: unknown[]) => unknown,
            onRejected?: (e: unknown) => unknown,
          ) => Promise.resolve(rows).then(onFulfilled, onRejected),
        };
        return chain;
      };

      const txRefund = {
        select: vi.fn(() => {
          selectIdx += 1;
          if (selectIdx === 1) {
            return makeChain([
              {
                id: 702,
                branchId: 1,
                total: "40000.00",
                returnedTotal: "0.00",
                paidAmount: "40000.00",
                status: "PAID",
              },
            ]);
          }
          if (selectIdx === 2) {
            return makeChain([
              {
                id: 95,
                amount: "10000.00",
                paidAmount: "10000.00",
                refundedAmount: "0.00",
                version: 1,
              },
            ]);
          }
          return makeChain([{ internalNote: "سند رد عميل" }]);
        }),
        update: vi.fn(() => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              if ("internalNote" in vals) updatedReceiptSets.push(vals);
              else if (!("status" in vals)) updatedChargeSets.push(vals);
            },
          }),
        })),
      } as unknown as Tx;

      const outAlloc = await allocateVoucherToInvoiceTx(txRefund, {
        invoiceId: 702,
        amount: new Decimal("50000.00"),
        direction: "OUT",
        voucherBranchId: 1,
        voucherReceiptId: 888,
      });
      expect(outAlloc.allocated).toBe(true);
      expect(outAlloc.paidAmount).toBe("0.00");
      expect(updatedChargeSets[0]).toEqual({ paidAmount: "0.00", version: 2 });
      expect(String(updatedReceiptSets[0]?.internalNote ?? "")).toContain(
        '[CHARGE_REFUND_ALLOC:[{"chargeId":95,"amount":"10000.00"}]]',
      );

      // Now cancel/reverse that OUT voucher (restoreReversedRefund: true) and confirm charge #95 paidAmount is restored to 10000.00 and goods paidAmount to 40000.00!
      let revSelectIdx = 0;
      const restoredCharges: Array<Record<string, unknown>> = [];
      const txReverse = {
        select: vi.fn(() => {
          revSelectIdx += 1;
          if (revSelectIdx === 1) {
            return makeChain([
              {
                id: 702,
                branchId: 1,
                total: "40000.00",
                returnedTotal: "0.00",
                paidAmount: "0.00",
                status: "UNPAID",
              },
            ]);
          }
          if (revSelectIdx === 2) {
            return makeChain([
              {
                id: 95,
                amount: "10000.00",
                paidAmount: "0.00",
                refundedAmount: "0.00",
                version: 2,
              },
            ]);
          }
          return makeChain([
            {
              internalNote:
                'سند رد عميل\n[CHARGE_REFUND_ALLOC:[{"chargeId":95,"amount":"10000.00"}]]',
            },
          ]);
        }),
        update: vi.fn(() => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              if (!("status" in vals)) restoredCharges.push(vals);
            },
          }),
        })),
      } as unknown as Tx;

      const restored = await allocateVoucherToInvoiceTx(txReverse, {
        invoiceId: 702,
        amount: new Decimal("50000.00"),
        direction: "IN",
        voucherBranchId: 1,
        voucherReceiptId: 889,
        restoreReversedRefund: true,
        installmentEffect: {
          sourceReceiptId: 888,
          effectReceiptId: 889,
          effectKey: "REVERSE:889",
          reverseEffectReceiptId: 888,
        },
      });
      expect(restored.allocated).toBe(true);
      expect(restored.paidAmount).toBe("40000.00");
      expect(restored.status).toBe("PAID");
      expect(restoredCharges[0]).toEqual({ paidAmount: "10000.00", version: 3 });

      const voucherCreateSrc = readRepoFile("server/services/voucher/create.ts");
      expect(voucherCreateSrc).toMatch(
        /findIdempotentRefId\(\s*tx,\s*"voucher\.create",\s*legReqId/,
      );
      expect(voucherCreateSrc).toContain("consumeExternalReceiptAllocationsTx");
      expect(voucherCreateSrc).toContain("resolvedInternalNote");
      const voucherApprovalSrc = readRepoFile("server/services/voucher/approval.ts");
      expect(voucherApprovalSrc).toContain("voucherReceiptId: receiptId");
    });
  });
});
