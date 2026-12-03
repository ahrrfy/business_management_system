import { readFileSync } from "node:fs";
import Decimal from "decimal.js";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "../../../context";

const dialect = new MySqlDialect();

type MockDbShape = {
  execute: (query: SQL) => Promise<unknown>;
  select: (selection?: Record<string, unknown>) => Record<string, unknown>;
};

const mockState = vi.hoisted(() => ({
  db: null as MockDbShape | null,
}));

vi.mock("../../../db", () => ({
  getDb: vi.fn(() => mockState.db),
}));

import { reportWorkOrderCogsSql } from "../../fulfillment/componentRightsReportSql";
import { plSnapshot } from "../../reportsFinancialService";
import { getWorkOrdersReport } from "../../reportsProductionService";
import { workOrderProfitability } from "../workOrderProfitability";
import {
  buildInvoiceSadaqahFactsBatchTx,
  type InvoiceHeaderForSadaqah,
} from "../../zakatSadaqah/invoiceHook";
import { listSadaqahAllocations } from "../../zakatSadaqah/sadaqahService";
import { reportsRouter } from "../../../routers/reportsRouter";
import { zakatSadaqahRouter } from "../../../routers/zakatSadaqahRouter";
import { router } from "../../../trpc";
import type { Tx } from "../../../db";

function compileSql(query: SQL): string {
  return dialect.sqlToQuery(query).sql;
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

function makeSelectChain(
  resolver: (table: string, selection: Record<string, unknown> | undefined, sqlHints: string) => unknown[],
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
      if (arg && typeof arg === "object" && "queryChunks" in (arg as Record<string, unknown>)) {
        try {
          chunks.push(compileSql(arg as SQL));
        } catch {
          // ignore non-standard chunk wrappers in mock inspection
        }
      }
    };

    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        primaryTable = captureTable(t);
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
      groupBy: () => chain,
      orderBy: () => chain,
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

const api = router({
  reports: reportsRouter,
  zakatSadaqah: zakatSadaqahRouter,
});

function makeCaller(opts: {
  role: string;
  isOwner?: boolean;
  branchId?: number | null;
}) {
  return api.createCaller({
    req: { headers: {} },
    res: {},
    user: {
      id: opts.isOwner ? 1 : 77,
      role: opts.role,
      branchId: opts.branchId ?? 1,
      isActive: true,
      isOwner: opts.isOwner ?? false,
      operationPolicyEnabled: false,
      mustChangePassword: false,
      totpEnabledAt: new Date("2026-01-01T00:00:00.000Z"),
    },
  } as unknown as TrpcContext);
}

beforeEach(() => {
  mockState.db = null;
  vi.clearAllMocks();
});

describe("P&L vanished streams, retroactive WO COGS, and cogsBreakdown reconciliation", () => {
  it("reconciles all 6 previously vanished expense/loss streams and WO-RETRO-COGS in LEGACY_DERIVED plSnapshot", async () => {
    const executedQueries: string[] = [];

    mockState.db = {
      select: makeSelectChain(() => []),
      execute: vi.fn(async (query: SQL) => {
        const q = compileSql(query);
        executedQueries.push(q);

        if (q.includes("FROM doubleEntrySettings")) {
          return [[{ mode: "OFF", cycleId: null }]];
        }
        if (q.includes("workOrderMaterialsCogs") && q.includes("FROM accountingEntries ae")) {
          expect(q).toContain("WO-RETRO-COGS:%");
          expect(q).toContain("INTERNAL_USE");
          expect(q).toContain("WASTAGE");
          expect(q).toContain("WO-WIP-WASTE:%");
          expect(q).toContain("WO-REVERSE-WASTE:%");
          expect(q).toContain("COST_REVAL:%");
          expect(q).toContain("REVAL:%");
          return [
            [
              {
                revenue: "250000.00",
                cogs: "145000.00",
                workOrderMaterialsCogs: "45000.00",
                merchandiseCogs: "100000.00",
                stockLoss: "2000.00",
                woWaste: "12000.00",
                revalProfit: "-1500.00",
                purchRetLanded: "0",
                purchRetPriceVar: "0",
                assetDispPl: "0",
                depreciation: "0",
                deliveryCost: "0",
                exchangeFee: "0",
                exchangeFxDiff: "0",
                stocktakeProfit: "0",
                iqdRoundingProfit: "0",
                giftCost: "0",
                digitalWriteoff: "0",
                sadaqahCost: "0",
                aftercareQualityCost: "0",
                fulfillmentExternalCost: "0",
              },
            ],
          ];
        }
        if (q.includes("FROM expenses e")) {
          return [[{ category: "RENT", amount: "20000.00" }]];
        }
        if (q.includes("INNER JOIN receipts r ON r.id = ae.receiptId")) {
          return [[]];
        }
        if (q.includes("FROM payrollAccountingEvents pae")) {
          return [[{ amount: "10000.00" }]];
        }
        if (q.includes("FROM accrualObligationEvents aoe")) {
          return [
            [
              { kind: "PURCHASE_SHIPPING", amount: "8000.00" },
              { kind: "ASSET_MAINTENANCE", amount: "5000.00" },
            ],
          ];
        }
        if (q.includes("FROM purchaseCharges pc")) {
          return [
            [
              { role: "COGS", amount: "3000.00" },
              { role: "OTHER_EXPENSE", amount: "4000.00" },
            ],
          ];
        }
        if (q.includes("FROM cashVarianceCaseEvents cve")) {
          expect(q).toContain("cve.cashVarianceEventType = 'APPROVED'");
          expect(q).toContain("cve.cashVarianceCounterAccountRole = 'LOSSES'");
          return [[{ amount: "2500.00" }]];
        }
        if (q.includes("je.postingProfile = 'MANUAL_JOURNAL'")) {
          return [[{ role: "COGS", debit: "1000.00", credit: "0.00" }]];
        }
        if (q.includes("PURCHASE_CONSIGNMENT")) {
          return [
            [
              {
                id: 1,
                dedupeKey: "CONSIG:10:2",
                postingProfile: null,
                postingIntentJson: null,
                postingIntentHash: null,
                amount: "6000.00",
                cost: "6000.00",
                originalAmount: null,
                originalCost: null,
                originalNotes: null,
                originalGiftOnly: 0,
              },
            ],
          ];
        }
        return [[{ amount: "0" }]];
      }),
    };

    const snap = await plSnapshot("2026-11-01", "2026-11-30", 1);

    expect(snap.accountingBasis).toBe("LEGACY_DERIVED");
    expect(snap.revenue).toBe("250000.00");
    // 145000 (rc.cogs) + 3000 (purchaseCharge COGS) + 6000 (consignment) + 1000 (manual COGS) = 155000.00
    expect(snap.cogs).toBe("155000.00");
    expect(snap.cogsBreakdown).toEqual({
      merchandiseCogs: "103000.00",
      workOrderMaterialsCogs: "45000.00",
      consignmentCogs: "6000.00",
      manualJournalCogs: "1000.00",
      workOrderWaste: "12000.00",
    });

    const sumBreakdown = new Decimal(snap.cogsBreakdown.merchandiseCogs)
      .add(snap.cogsBreakdown.workOrderMaterialsCogs)
      .add(snap.cogsBreakdown.consignmentCogs)
      .add(snap.cogsBreakdown.manualJournalCogs);
    expect(sumBreakdown.toFixed(2)).toBe(snap.cogs);

    expect(snap.grossProfit).toBe("95000.00");

    const byKey = new Map(snap.expenseLines.map((l) => [l.key, l.amount]));
    expect(byKey.get("RENT")).toBe("20000.00");
    expect(byKey.get("ACCRUED_PURCHASE_SHIPPING")).toBe("8000.00");
    expect(byKey.get("ACCRUED_ASSET_MAINTENANCE")).toBe("5000.00");
    expect(byKey.get("PURCHASE_CHARGE:OTHER_EXPENSE")).toBe("4000.00");
    expect(byKey.get("PAYROLL")).toBe("10000.00");
    expect(byKey.get("STOCK_LOSS")).toBe("2000.00");
    expect(byKey.get("WORK_ORDER_WASTE")).toBe("12000.00");
    expect(byKey.get("CASH_VARIANCE_LOSS")).toBe("2500.00");
    expect(byKey.get("INVENTORY_REVALUATION")).toBe("1500.00");

    // 20000 + 8000 + 5000 + 4000 + 10000 + 2000 + 12000 + 2500 + 1500 = 65000.00
    expect(snap.totalExpenses).toBe("65000.00");
    expect(snap.netProfit).toBe("30000.00");
    const directAeScans = executedQueries.filter(
      (s) =>
        /FROM\s+accountingEntries\s+ae\b/i.test(s) &&
        !s.includes("CONSIGNMENT_COGS") &&
        !s.includes("postingProfile"),
    );
    expect(directAeScans).toHaveLength(1);
  });

  it("does not double-count COST_ONLY historical attestation (COGS debit + LOSSES credit) in LEGACY_DERIVED", async () => {
    mockState.db = {
      select: makeSelectChain(() => []),
      execute: vi.fn(async (query: SQL) => {
        const q = compileSql(query);
        if (q.includes("FROM doubleEntrySettings")) {
          return [[{ mode: "OFF", cycleId: null }]];
        }
        if (q.includes("workOrderMaterialsCogs") && q.includes("FROM accountingEntries ae")) {
          expect(q).toContain("WO-RETRO-COGS:%:LOSS");
          return [
            [
              {
                revenue: "100000.00",
                // 20,000 SALE COGS + 10,000 COST_ONLY WO-RETRO-COGS:<inv>:v1:LOSS
                cogs: "30000.00",
                workOrderMaterialsCogs: "10000.00",
                merchandiseCogs: "20000.00",
                // the stocktake had already expensed the same 10,000 of flex roll as a shortage
                stocktakeProfit: "-10000.00",
                woRetroLossOffset: "10000.00",
              },
            ],
          ];
        }
        return [[]];
      }),
    };

    const snap = await plSnapshot("2026-11-01", "2026-11-30", 1);
    expect(snap.cogs).toBe("30000.00");
    expect(snap.grossProfit).toBe("70000.00");
    const byKey = new Map(snap.expenseLines.map((l) => [l.key, l.amount]));
    expect(byKey.get("STOCKTAKE_ADJUST")).toBe("10000.00");
    expect(byKey.get("WO_RETRO_LOSS_RECLASS")).toBe("-10000.00");
    // Net profit equals the pre-attestation figure (100,000 − 20,000 − 10,000): the consumption is
    // reclassified from stocktake loss into work-order COGS, never expensed twice.
    expect(snap.totalExpenses).toBe("0.00");
    expect(snap.netProfit).toBe("70000.00");
  });

  it("populates matching cogsBreakdown in DOUBLE_ENTRY_ACTIVE mode across posting profiles", async () => {
    mockState.db = {
      select: makeSelectChain(() => []),
      execute: vi.fn(async (query: SQL) => {
        const q = compileSql(query);
        if (q.includes("FROM doubleEntrySettings")) {
          return [[{ mode: "ACTIVE", cycleId: "cycle-2026" }]];
        }
        if (q.includes("GROUP BY jl.role, je.postingProfile")) {
          return [
            [
              { role: "COGS", postingProfile: "SALE_POS", netDebit: "20000.00" },
              { role: "COGS", postingProfile: "SALE_SERVICE_FLEX", netDebit: "30000.00" },
              { role: "COGS", postingProfile: "ADJUST_WO_RETRO_COGS", netDebit: "15000.00" },
              { role: "COGS", postingProfile: "PURCHASE_CONSIGNMENT", netDebit: "5000.00" },
              { role: "COGS", postingProfile: "MANUAL_JOURNAL", netDebit: "2000.00" },
              { role: "LOSSES", postingProfile: "ADJUST_WIP_WASTE", netDebit: "4000.00" },
            ],
          ];
        }
        if (q.includes("GROUP BY jl.role")) {
          return [
            [
              { role: "SALES_FLEX", debit: "0.00", credit: "120000.00" },
              { role: "COGS", debit: "72000.00", credit: "0.00" },
              { role: "LOSSES", debit: "4000.00", credit: "0.00" },
            ],
          ];
        }
        return [[]];
      }),
    };

    const snap = await plSnapshot("2026-11-01", "2026-11-30", 1);
    expect(snap.accountingBasis).toBe("DOUBLE_ENTRY_ACTIVE");
    expect(snap.revenue).toBe("120000.00");
    expect(snap.cogs).toBe("72000.00");
    expect(snap.cogsBreakdown).toEqual({
      merchandiseCogs: "20000.00",
      workOrderMaterialsCogs: "45000.00",
      consignmentCogs: "5000.00",
      manualJournalCogs: "2000.00",
      workOrderWaste: "4000.00",
    });
    expect(snap.grossProfit).toBe("48000.00");
    expect(snap.totalExpenses).toBe("4000.00");
    expect(snap.netProfit).toBe("44000.00");
  });

  it("excludes PURCHASE_CHARGE_% and CASH_VARIANCE:% from readLegacyVoucherActivity to prevent SHADOW double-counting", () => {
    const activitySrc = readFileSync(
      new URL("../financialActivity.ts", import.meta.url),
      "utf8",
    );
    expect(activitySrc).toContain("ae.dedupeKey NOT LIKE 'PURCHASE_CHARGE_%'");
    expect(activitySrc).toContain("ae.dedupeKey NOT LIKE 'CASH_VARIANCE:%'");
  });
});

describe("TRAP-10 analytical SQL and Sadaqah retroactive COGS wiring", () => {
  it("wires WO-REVERSE-WASTE:% and WO-RETRO-COGS:% into reportWorkOrderCogsSql", () => {
    const compiled = compileSql(reportWorkOrderCogsSql());
    expect(compiled).toContain("WO-REVERSE-WASTE:%");
    expect(compiled).toContain("WO-RETRO-COGS:%");
    expect(compiled).toContain("entryType = 'ADJUST'");
  });

  it("reduces realizedProfit in buildInvoiceSadaqahFactsBatchTx when WO-RETRO-COGS:% is posted", async () => {
    let includeRetroAdjustment = false;
    let zeroProfitFallback = false;

    const mockTx = {
      select: makeSelectChain((table) => {
        if (table === "workOrders") {
          return [
            {
              invoiceId: 117921,
              status: "DELIVERED",
              deliveredAt: new Date("2026-11-18T10:00:00.000Z"),
            },
          ];
        }
        if (table === "deliveryConsignments") {
          return [];
        }
        if (table === "accountingEntries") {
          const rows: Array<Record<string, unknown>> = [
            {
              invoiceId: 117921,
              entryType: "SALE",
              supplierId: null,
              purchaseOrderId: null,
              dedupeKey: "WO-SALE:117921",
              profit: "72000.00",
              cost: "0.00",
            },
          ];
          if (includeRetroAdjustment) {
            rows.push({
              invoiceId: 117921,
              entryType: "ADJUST",
              supplierId: null,
              purchaseOrderId: null,
              dedupeKey: "WO-RETRO-COGS:117921:v1",
              profit: zeroProfitFallback ? "0.00" : "-45000.00",
              cost: "45000.00",
            });
          }
          return rows;
        }
        return [];
      }),
    } as unknown as Tx;

    const preloaded: ReadonlyMap<number, InvoiceHeaderForSadaqah> = new Map<
      number,
      InvoiceHeaderForSadaqah
    >([
      [
        117921,
        {
          id: 117921,
          invoiceNumber: "117921",
          branchId: 1,
          sourceType: "WORKORDER",
          status: "PAID",
          total: "72000.00",
          returnedTotal: "0.00",
          deliveryFee: "0.00",
          costTotal: "0.00",
          cashRoundingAdjustment: "0.00",
          invoiceDate: new Date("2026-11-18T09:00:00.000Z"),
          paymentDate: new Date("2026-11-18T09:05:00.000Z"),
        },
      ],
    ]);

    const beforeRetro = await buildInvoiceSadaqahFactsBatchTx(
      mockTx,
      [117921],
      preloaded,
    );
    expect(beforeRetro.get(117921)?.fact.realizedProfit).toBe("72000.00");

    includeRetroAdjustment = true;
    const afterRetro = await buildInvoiceSadaqahFactsBatchTx(
      mockTx,
      [117921],
      preloaded,
    );
    expect(afterRetro.get(117921)?.fact.realizedProfit).toBe("27000.00");

    zeroProfitFallback = true;
    const afterRetroCostFallback = await buildInvoiceSadaqahFactsBatchTx(
      mockTx,
      [117921],
      preloaded,
    );
    expect(afterRetroCostFallback.get(117921)?.fact.realizedProfit).toBe("27000.00");
  });

  it("enriches listSadaqahAllocations with invoiceCostTotal, materialsCost, workOrder metadata, and historicalCostStatus", async () => {
    mockState.db = {
      execute: vi.fn(async () => [[]]),
      select: makeSelectChain((table) => {
        if (table === "sadaqahInvoiceAllocations") {
          return [
            {
              id: 1,
              invoiceId: 117921,
              invoiceNumber: "117921",
              sourceType: "WORKORDER",
              invoiceStatus: "PAID",
              invoiceTotal: "72000.00",
              invoiceCostTotal: "0.00",
              branchId: 1,
              branchName: "الفرع الرئيسي",
              accrualMonth: "2026-11",
              netSaleAmount: "72000.00",
              realizedProfit: "72000.00",
              allocatedAmount: "3600.00",
              status: "ACCRUED",
              settledInRunId: null,
              reasonSnapshot: null,
              updatedAt: new Date("2026-11-18T10:00:00.000Z"),
              workOrderId: 501,
              workOrderNumber: "WO-117921",
              workOrderStatus: "DELIVERED",
              materialsCost: "0.00",
              baseVariantId: 91,
            },
            {
              id: 2,
              invoiceId: 117922,
              invoiceNumber: "117922",
              sourceType: "WORKORDER",
              invoiceStatus: "PAID",
              invoiceTotal: "72000.00",
              invoiceCostTotal: "45000.00",
              branchId: 1,
              branchName: "الفرع الرئيسي",
              accrualMonth: "2026-11",
              netSaleAmount: "72000.00",
              realizedProfit: "27000.00",
              allocatedAmount: "1350.00",
              status: "ACCRUED",
              settledInRunId: null,
              reasonSnapshot: null,
              updatedAt: new Date("2026-11-18T11:00:00.000Z"),
              workOrderId: 502,
              workOrderNumber: "WO-117922",
              workOrderStatus: "DELIVERED",
              materialsCost: "45000.00",
              baseVariantId: 91,
            },
            {
              id: 3,
              invoiceId: 117923,
              invoiceNumber: "117923",
              sourceType: "POS",
              invoiceStatus: "PAID",
              invoiceTotal: "15000.00",
              invoiceCostTotal: "10000.00",
              branchId: 1,
              branchName: "الفرع الرئيسي",
              accrualMonth: "2026-11",
              netSaleAmount: "15000.00",
              realizedProfit: "5000.00",
              allocatedAmount: "250.00",
              status: "ACCRUED",
              settledInRunId: null,
              reasonSnapshot: null,
              updatedAt: new Date("2026-11-18T12:00:00.000Z"),
              workOrderId: null,
              workOrderNumber: null,
              workOrderStatus: null,
              materialsCost: null,
              baseVariantId: null,
            },
          ];
        }
        if (table === "invoiceItems") {
          return [
            {
              invoiceId: 117921,
              lineCost: "0.00",
              serviceMaterialsSnapshotted: false,
              specSnapshotJson: null,
            },
            {
              invoiceId: 117922,
              lineCost: "45000.00",
              serviceMaterialsSnapshotted: true,
              specSnapshotJson: null,
            },
          ];
        }
        if (table === "workOrderMaterials") {
          return [{ workOrderId: 502, cnt: 2 }];
        }
        if (table === "productVariants") {
          return [{ variantId: 91, allowZero: false }];
        }
        return [];
      }),
    };

    const rows = await listSadaqahAllocations({});
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      invoiceId: 117921,
      invoiceCostTotal: "0.00",
      materialsCost: "0.00",
      workOrderId: 501,
      workOrderNumber: "WO-117921",
      historicalCostStatus: "UNATTESTED_ZERO_COST",
    });
    expect(rows[1]).toMatchObject({
      invoiceId: 117922,
      invoiceCostTotal: "45000.00",
      materialsCost: "45000.00",
      workOrderId: 502,
      workOrderNumber: "WO-117922",
      historicalCostStatus: "ATTESTED",
    });
    expect(rows[2]).toMatchObject({
      invoiceId: 117923,
      invoiceCostTotal: "10000.00",
      materialsCost: null,
      workOrderId: null,
      workOrderNumber: null,
      historicalCostStatus: "NOT_APPLICABLE",
    });
  });
});

describe("LEFT JOIN sweep on nullable invoiceItems.variantId, UTC boundaries, and WO reports", () => {
  it("eliminates INNER JOIN productVariants on invoiceItems across sales and anomaly reports and uses UTC boundaries", () => {
    const filesToAudit = [
      ["reportsSalesService.ts", new URL("../../reportsSalesService.ts", import.meta.url)],
      ["salesAnalytics.ts", new URL("../salesAnalytics.ts", import.meta.url)],
      ["anomalyWatch.ts", new URL("../anomalyWatch.ts", import.meta.url)],
      ["reportsProductionService.ts", new URL("../../reportsProductionService.ts", import.meta.url)],
      ["workOrderProfitability.ts", new URL("../workOrderProfitability.ts", import.meta.url)],
      ["reportsRouter.ts", new URL("../../../routers/reportsRouter.ts", import.meta.url)],
    ] as const;

    for (const [label, fileUrl] of filesToAudit) {
      const code = stripComments(readFileSync(fileUrl, "utf8"));
      expect(code, `${label} must not use localDayStart`).not.toContain("localDayStart");
      expect(code, `${label} must not use localNextDayStart`).not.toContain("localNextDayStart");
      expect(code, `${label} must not use 23:59:59 string boundary`).not.toContain("23:59:59");
      expect(code, `${label} must use utcDayStart`).toContain("utcDayStart");
      expect(code, `${label} must use utcNextDayStart`).toContain("utcNextDayStart");
    }

    for (const [label, fileUrl] of [
      ["reportsSalesService.ts", new URL("../../reportsSalesService.ts", import.meta.url)],
      ["salesAnalytics.ts", new URL("../salesAnalytics.ts", import.meta.url)],
      ["anomalyWatch.ts", new URL("../anomalyWatch.ts", import.meta.url)],
    ] as const) {
      const code = stripComments(readFileSync(fileUrl, "utf8"));
      expect(code, `${label} must not INNER JOIN productVariants`).not.toMatch(
        /INNER\s+JOIN\s+productVariants/i,
      );
      expect(code, `${label} must LEFT JOIN productVariants`).toMatch(
        /LEFT\s+JOIN\s+productVariants/i,
      );
      expect(code, `${label} must LEFT JOIN products`).toMatch(
        /LEFT\s+JOIN\s+products/i,
      );
    }
  });

  it("separates active pipeline from cancelled orders and excludes voided invoices in getWorkOrdersReport", async () => {
    mockState.db = {
      select: makeSelectChain(() => []),
      execute: vi.fn(async (query: SQL) => {
        const q = compileSql(query);
        if (q.includes("GROUP BY wo.workOrderStatus")) {
          return [
            [
              { status: "IN_PROGRESS", cnt: 2 },
              { status: "READY", cnt: 1 },
              { status: "CANCELLED", cnt: 1 },
              { status: "DELIVERED", cnt: 1 },
            ],
          ];
        }
        if (q.includes("GROUP BY COALESCE(wo.receptionChannel")) {
          return [[{ channel: "WALK_IN", cnt: 5 }]];
        }
        if (q.includes("wo.workOrderStatus = 'DELIVERED'")) {
          expect(q).toContain("'CANCELLED', 'SUPERSEDED'");
          return [
            [
              {
                cnt: 1,
                totalRevenue: "72000.00",
                totalMaterials: "45000.00",
                totalLabor: "5000.00",
              },
            ],
          ];
        }
        if (q.includes("wo.workOrderStatus IN ('RECEIVED', 'IN_PROGRESS', 'READY')")) {
          return [[{ cnt: 3, totalValue: "80000.00", materialsCommitted: "32000.00" }]];
        }
        return [[]];
      }),
    };

    const report = await getWorkOrdersReport({
      from: "2026-11-01",
      to: "2026-11-30",
      branchId: 1,
    });
    expect(report.delivered).toEqual({
      count: 1,
      totalRevenue: "72000.00",
      totalMaterials: "45000.00",
      totalLabor: "5000.00",
      grossProfit: "22000.00",
    });
    expect(report.pipeline).toEqual({
      count: 3,
      totalValue: "80000.00",
      materialsCommitted: "32000.00",
    });
  });

  it("exposes historicalCostStatus on workOrderProfitability while keeping laborCost null when rate is unset", async () => {
    mockState.db = {
      select: makeSelectChain(() => []),
      execute: vi.fn(async (query: SQL) => {
        const q = compileSql(query);
        if (q.includes("SELECT COUNT(*) AS count")) {
          return [
            [
              {
                count: 1,
                revenue: "72000.00",
                materials: "0.00",
                quotedLabor: "5000.00",
                hours: "2.00",
                labor: "0.00",
                profit: "72000.00",
              },
            ],
          ];
        }
        if (q.includes("FROM workOrders wo")) {
          return [
            [
              {
                id: 501,
                orderNumber: "WO-117921",
                title: "بوستر فلكس",
                customerName: "زبون نقدي",
                branchName: "الفرع الرئيسي",
                deliveredDate: "2026-11-18",
                invoiceId: 117921,
                invoiceNumber: "117921",
                invStatus: "PAID",
                salePrice: "72000.00",
                invTotal: "72000.00",
                invTax: "0.00",
                invReturnedTotal: "0.00",
                invCashRounding: "0.00",
                materialsCost: "0.00",
                quotedLaborCost: "5000.00",
                workSeconds: 7200,
                materialsCount: 0,
                serviceMaterialsSnapshotted: 0,
                allowZeroMaterials: 0,
              },
            ],
          ];
        }
        return [[]];
      }),
    };

    const res = await workOrderProfitability({
      from: "2026-11-01",
      to: "2026-11-30",
      branchId: 1,
    });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].historicalCostStatus).toBe("UNATTESTED_ZERO_COST");
    expect(res.rows[0].laborCost).toBeNull();
    expect(res.rows[0].quotedLaborCost).toBe("5000.00");
    expect(res.rows[0].profit).toBe("72000.00");
    expect(res.totals.laborCost).toBeNull();
  });
});

describe("RBAC-06 / RBAC-07 / RBAC-08 cost visibility enforcement", () => {
  it("blocks auditor (canSeeCostForUser === false) with FORBIDDEN across cost-exposing report and sadaqah procedures", async () => {
    const auditor = makeCaller({ role: "auditor" });

    const forbiddenCalls: Array<[string, () => Promise<unknown>]> = [
      ["reports.anomalyWatch", () => auditor.reports.anomalyWatch({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.deadStockValue", () => auditor.reports.deadStockValue({})],
      ["reports.negativeStock", () => auditor.reports.negativeStock({})],
      ["reports.stocktakeVariance", () => auditor.reports.stocktakeVariance({})],
      ["reports.wipReport", () => auditor.reports.wipReport({})],
      ["reports.topProducts", () => auditor.reports.topProducts({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.profitByCategory", () => auditor.reports.profitByCategory({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.profitAndLoss", () => auditor.reports.profitAndLoss({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.financialPosition", () => auditor.reports.financialPosition({})],
      ["reports.inventoryValuationAt", () => auditor.reports.inventoryValuationAt({ cutoffDate: "2026-11-30" })],
      ["reports.salesRegister", () => auditor.reports.salesRegister({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.salesByDimension", () => auditor.reports.salesByDimension({ from: "2026-11-01", to: "2026-11-30", dimension: "product" })],
      ["reports.monthlyClosePack", () => auditor.reports.monthlyClosePack({ month: "2026-11" })],
      ["reports.purchasesReport", () => auditor.reports.purchasesReport({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.purchaseRegister", () => auditor.reports.purchaseRegister({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.inventoryValuation", () => auditor.reports.inventoryValuation({})],
      ["reports.productionReport", () => auditor.reports.productionReport({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.workOrderProfitability", () => auditor.reports.workOrderProfitability({ from: "2026-11-01", to: "2026-11-30" })],
      ["reports.workOrdersReport", () => auditor.reports.workOrdersReport({ from: "2026-11-01", to: "2026-11-30" })],
      ["zakatSadaqah.overview", () => auditor.zakatSadaqah.overview({})],
      ["zakatSadaqah.getRule", () => auditor.zakatSadaqah.getRule()],
      ["zakatSadaqah.previewRule", () => auditor.zakatSadaqah.previewRule({ mode: "PROFIT_PERCENTAGE", minInvoiceAmount: "0", ratePercent: "5", fixedAmount: "0" })],
      ["zakatSadaqah.listAllocations", () => auditor.zakatSadaqah.listAllocations({})],
      ["zakatSadaqah.listMonthlyRuns", () => auditor.zakatSadaqah.listMonthlyRuns({})],
      ["zakatSadaqah.zakatPreview", () => auditor.zakatSadaqah.zakatPreview({ asOfDate: "2026-11-30", calendarType: "HIJRI", goldPrice24kIqd: "100000" })],
      ["zakatSadaqah.listZakatAssessments", () => auditor.zakatSadaqah.listZakatAssessments()],
    ];

    for (const [name, invoke] of forbiddenCalls) {
      await expect(invoke(), `${name} must reject auditor with FORBIDDEN`).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
  });

  it("allows auditor on salesReport while redacting costTotal, netCOGS, profit, historicalCostStatus, and totals margins", async () => {
    mockState.db = {
      execute: vi.fn(async (query: SQL) => {
        let q = "";
        try {
          q = compileSql(query);
        } catch {
          q = "totalsSubquery";
        }
        if (q.includes("AS netRevenue") && q.includes("AS netCOGS")) {
          return [[{ id: 117921, netRevenue: "72000.00", netCOGS: "45000.00" }]];
        }
        return [
          [
            {
              cnt: 1,
              netSales: "72000.00",
              netCOGS: "45000.00",
              paid: "72000.00",
              unpaid: "0.00",
            },
          ],
        ];
      }),
      select: makeSelectChain((table, selection, hints) => {
        if (table === "invoices") {
          if (selection && Object.keys(selection).length === 1 && "id" in selection) {
            expect(hints).toContain("not in");
            return [{ id: 117921 }];
          }
          return [
            {
              id: 117921,
              invoiceNumber: "117921",
              invoiceDate: new Date("2026-11-18T09:00:00.000Z"),
              customerId: null,
              customerName: "زبون نقدي",
              userId: 1,
              salespersonName: "كاشير",
              branchId: 1,
              branchName: "الفرع الرئيسي",
              subtotal: "72000.00",
              discountTotal: "0.00",
              taxTotal: "0.00",
              deliveryFee: "0.00",
              total: "72000.00",
              paidAmount: "72000.00",
              returnedTotal: "0.00",
              costTotal: "45000.00",
              paymentTerms: "CASH",
              status: "PAID",
              sourceType: "WORKORDER",
            },
          ];
        }
        if (table === "invoiceItems") {
          return [
            {
              id: 9001,
              invoiceId: 117921,
              productId: null,
              variantId: null,
              sku: null,
              productName: "بوستر فلكس",
              quantity: "1",
              unitName: "قطعة",
              unitPrice: "72000.00",
              discountAmount: "0.00",
              total: "72000.00",
              lineCost: "45000.00",
              serviceMaterialsSnapshotted: true,
              specSnapshotJson: null,
              isGift: false,
            },
          ];
        }
        if (table === "workOrders") {
          return [
            {
              woId: 501,
              invoiceId: 117921,
              woStatus: "DELIVERED",
              materialsCost: "45000.00",
              allowZero: false,
              materialsCount: 1,
            },
          ];
        }
        return [];
      }),
    };

    const auditorRes = await makeCaller({ role: "auditor" }).reports.salesReport({
      includeItems: true,
    });
    expect(auditorRes.rows).toHaveLength(1);
    expect(auditorRes.rows[0]).toMatchObject({
      invoiceNumber: "117921",
      netRevenue: "72000.00",
      costTotal: null,
      netCOGS: null,
      profit: null,
      historicalCostStatus: null,
    });
    expect(auditorRes.rows[0].items?.[0]).toMatchObject({
      variantId: null,
      productName: "بوستر فلكس",
    });
    expect(auditorRes.totals).toEqual({
      count: 1,
      total: "72000.00",
      netSales: "72000.00",
      netCOGS: null,
      profit: null,
      paid: "72000.00",
      unpaid: "0.00",
    });

    const ownerRes = await makeCaller({ role: "admin", isOwner: true }).reports.salesReport({
      includeItems: true,
    });
    expect(ownerRes.rows[0]).toMatchObject({
      invoiceNumber: "117921",
      netRevenue: "72000.00",
      costTotal: "45000.00",
      netCOGS: "45000.00",
      profit: "27000.00",
      historicalCostStatus: "ATTESTED",
    });
    expect(ownerRes.totals).toEqual({
      count: 1,
      total: "72000.00",
      netSales: "72000.00",
      netCOGS: "45000.00",
      profit: "27000.00",
      paid: "72000.00",
      unpaid: "0.00",
    });
  });
});
