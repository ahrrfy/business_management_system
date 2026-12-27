import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { Tx } from "../../db";
import type { TrpcContext } from "../../context";
import {
  addQuantities,
  isQuantity,
  multiplyQuantities,
  subtractQuantities,
} from "@shared/quantity";
import { hasUncoveredGrniQuantity } from "../purchase/monthCloseBlockers";
import { nextCounterValue } from "../numbering";
import {
  ensureAndLockBranchStockRows,
  ensureBranchStockRows,
} from "../inventory/stockLock";

const state = vi.hoisted(() => ({
  rows: [] as unknown[][],
  period: vi.fn(),
  insertions: [] as Array<{ table: string; values: unknown }>,
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  postEntry: vi.fn(async () => 888),
  adjustCustomerBalance: vi.fn(async () => undefined),
  adjustSupplierBalance: vi.fn(async () => undefined),
  counterValue: 0,
}));

vi.mock("../tx", () => ({
  assertFinancialWriterGateHeld: () => {},
  withTx: async (run: (tx: unknown) => Promise<unknown>) => {
    const authorityRows = state.rows.filter((rows) =>
      rows.some(
        (row) =>
          typeof row === "object" && row != null && "customRoleId" in row,
      ),
    );
    const current = authorityRows
      .flat()
      .find(
        (row) => typeof row === "object" && row != null && "isActive" in row,
      );
    const domainRows = state.rows.filter(
      (rows) => !authorityRows.includes(rows),
    );
    let offset = 0;
    const tx = {
      select: () => {
        let rows: unknown[] = [];
        const query = {
          from: (table: Parameters<typeof getTableName>[0]) => {
            const name = getTableName(table);
            rows =
              name === "users"
                ? current
                  ? [current]
                  : []
                : name === "returnRequests" ||
                    name === "salesControlRequests" ||
                    name === "purchaseReturnRequests" ||
                    name === "accountingEntries"
                  ? []
                  : (domainRows[offset++] ?? []);
            return query;
          },
          innerJoin: () => query,
          leftJoin: () => query,
          where: () => query,
          orderBy: () => query,
          for: () => query,
          limit: () => query,
          then: (
            resolve: (v: unknown) => unknown,
            reject?: (e: unknown) => unknown,
          ) => Promise.resolve(rows).then(resolve, reject),
        };
        return query;
      },
      execute: async (query: SQL) => {
        const text = new MySqlDialect().sqlToQuery(query).sql;
        if (/INSERT\s+INTO\s+documentCounters/i.test(text)) state.counterValue++;
        if (/SELECT\s+LAST_INSERT_ID\(\)\s+AS\s+v/i.test(text)) {
          return [[{ v: state.counterValue }]];
        }
        return [[]];
      },
      insert: (table: Parameters<typeof getTableName>[0]) => {
        const tableName = getTableName(table);
        const ins = {
          values: (vals: unknown) => {
            state.insertions.push({ table: tableName, values: vals });
            return ins;
          },
          onDuplicateKeyUpdate: async () => [{ insertId: 901 }],
          then: (
            resolve: (v: unknown) => unknown,
            reject?: (e: unknown) => unknown,
          ) => Promise.resolve([{ insertId: 901 }]).then(resolve, reject),
        };
        return ins;
      },
      update: (table: Parameters<typeof getTableName>[0]) => {
        const tableName = getTableName(table);
        return {
          set: (values: Record<string, unknown>) => ({
            where: async () => {
              state.updates.push({ table: tableName, values });
            },
          }),
        };
      },
    };
    const { assertExecutionAuthoritiesTx } =
      await import("../authorization/operationExecutionScope");
    await assertExecutionAuthoritiesTx(tx as unknown as Tx);
    return run(tx);
  },
}));

vi.mock("../periodLockService", () => ({
  assertPeriodOpen: state.period,
}));

vi.mock("../ledgerService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../ledgerService")>();
  return {
    ...actual,
    postEntry: state.postEntry,
    adjustCustomerBalance: state.adjustCustomerBalance,
    adjustSupplierBalance: state.adjustSupplierBalance,
  };
});

vi.mock("../auditService", () => ({
  withMutationAuditScope: async (run: () => Promise<unknown>) => ({
    value: await run(),
    specializedAuditWritten: true,
  }),
  logAudit: vi.fn(),
  logAuditTx: vi.fn(),
  automaticActorForProcedure: vi.fn(),
  buildAutomaticAuditData: vi.fn(),
  auditMetadataFromContext: vi.fn(),
}));

vi.mock("../../realtime/financialRefresh", () => ({
  scheduleFinancialRefresh: vi.fn(),
  withFinancialRefreshScope: async <T>(work: () => Promise<T>) => ({
    value: await work(),
    scheduled: false,
  }),
}));

import { router } from "../../trpc";
import { returnRouter } from "../../routers/returnRouter";

const dialect = new MySqlDialect();
const api = router({ returns: returnRouter });

describe("Forensic Wave 1 — Quantity Precision, GRNI Blockers, O(1) Counters & Zero-Burn Stock Locks", () => {
  beforeEach(() => {
    state.period.mockReset();
    state.postEntry.mockClear();
    state.adjustCustomerBalance.mockClear();
    state.adjustSupplierBalance.mockClear();
    state.insertions = [];
    state.updates = [];
    state.counterValue = 0;
    delete process.env.ALROYA_NODE_ID;
  });

  describe("1. Fractional DECIMAL(15,4) arithmetic & cart BUNDLE historical valuation", () => {
    it("keeps 0.1 * 3, 0.1 + 0.2, and 0.6 - 0.2 - 0.1 exact within isQuantity()", () => {
      // Raw JS floats fail isQuantity because 0.1 * 3 === 0.30000000000000004 (> 4 decimals).
      expect(isQuantity(0.1 * 3)).toBe(false);
      expect(multiplyQuantities(0.1, 3)).toBe(0.3);
      expect(isQuantity(multiplyQuantities(0.1, 3))).toBe(true);
      expect(addQuantities(0.1, 0.2)).toBe(0.3);
      expect(subtractQuantities(0.3, 0.1)).toBe(0.2);
    });

    it("executes cart BUNDLE return with fractional base quantity (0.1 * 3 = 0.3) and blends historical component cost into WAVG", async () => {
      const managerUserRow = {
        id: 4,
        role: "manager",
        branchId: 2,
        isActive: true,
        isOwner: false,
        customRoleId: null,
        permissionsOverride: null,
        operationPolicy: {
          version: 1 as const,
          grants: {
            "operation.returns.create": true,
            "operation.returns.executeSalesReturnCart": true,
            "operation.salesControl.approve": true,
          },
        },
      };
      const managerCtx = {
        req: {},
        res: {},
        sessionId: null,
        user: {
          ...managerUserRow,
          totpEnabledAt: new Date(),
          operationPolicyEnabled: true,
          resolvedOperationPolicy: managerUserRow.operationPolicy,
        },
      } as unknown as TrpcContext;

      const originalInvoiceDate = new Date("2026-11-01T00:00:00.000Z");
      // Bundle variant 10 has fractional component variant 21 (componentBaseQuantity: "0.1000").
      // Sold 6 bundles when component 21 cost 10.00/base (0.6 total component qty => issueLineCost = 6.00).
      // Live WAVG of component 21 is now 100.00 (10 units on shelf = 1000.00).
      // Returning 3 bundles (effectiveBaseQty = 3) => compBaseQty = 0.1 * 3 = 0.3 exact (not 0.30000000000000004!), historicalValue = 3.00!
      state.rows = [
        [{ customRoleId: null }],
        [managerUserRow],
        [{ customRoleId: null }],
        [managerUserRow],
        [{ customRoleId: null }],
        [managerUserRow],
        [], // digitalProductRows
        [{ id: 120, branchId: 2, status: "UNPAID", sourceType: "POS" }], // invPreview
        [], // deliveryPreview
        [], // deliveryConsignments gap lock
        [
          {
            id: 120,
            invoiceNumber: "INV-120",
            branchId: 2,
            customerId: 7,
            status: "UNPAID",
            sourceType: "POS",
            invoiceDate: originalInvoiceDate,
            subtotal: "120.00",
            discountAmount: "0.00",
            taxAmount: "0.00",
            total: "120.00",
            paidAmount: "0.00",
            returnedTotal: "0.00",
          },
        ], // locked invoice
        [], // installmentPlans
        [
          {
            id: 701,
            invoiceId: 120,
            variantId: 10,
            productUnitId: 7,
            quantity: "6",
            baseQuantity: 6,
            returnedBaseQuantity: 0,
            returnedRestockedBaseQuantity: 0,
            unitPrice: "20.00",
            total: "120.00",
            unitCost: "1.00",
            lineCost: "6.00",
            isGift: false,
          },
        ], // invoiceItems
        [], // digitalSaleDetails
        [
          {
            id: 7,
            variantId: 10,
            unitName: "بكج",
            conversionFactor: "1",
            factor: "1",
          },
        ], // resolveReturnBaseQuantity productUnits
        [{ variantId: 10, isService: false, isBundle: true }], // classifyVariants
        [], // consignByVariant
        [
          {
            bundleVariantId: 10,
            componentVariantId: 21,
            componentBaseQuantity: "0.1000",
          },
        ], // getBundleDefinitions
        [
          {
            invoiceItemId: 701,
            componentVariantId: 21,
            componentBaseQuantity: "0.1000",
            issueUnitCost: "10.00",
            issueLineCost: "6.00",
          },
        ], // invoiceItemBundleComponents snapshot
        [
          { id: 10, costPrice: "0.00" },
          { id: 21, costPrice: "100.00" },
        ], // variantCostRows (live cost 100.00 != historical 10.00 => triggers valued restock!)
        [{ id: 1, readyVersion: 1 }], // lockEconomicInventoryScope: inventoryProjectionState
        [{ id: 21, productId: 201 }], // lockEconomicInventoryScope: productVariants refs
        [
          {
            id: 201,
            name: "مكوّن مملوك",
            isActive: true,
            isService: false,
            isBundle: false,
            isConsignment: false,
            consignorId: null,
            productType: "STANDARD",
          },
        ], // lockEconomicInventoryScope: products #201
        [{ id: 21 }], // lockInventoryVariants #21
        [
          {
            id: 21,
            productId: 201,
            costPrice: "100.00",
            transitBaseBySourceBranch: {},
          },
        ], // lockEconomicInventoryScope: productVariants #21 for update
        [
          {
            id: 21,
            productId: 201,
            costPrice: "100.00",
            transitBaseBySourceBranch: {},
          },
        ], // readEconomicOwnedPositions -> readEconomicVariant
        [{ branchId: 2, quantity: 10 }], // readEconomicOwnedPositions -> branchStock (10 * 100 = 1000)
        [
          {
            id: 21,
            productId: 201,
            costPrice: "100.00",
            transitBaseBySourceBranch: {},
          },
        ], // applyMovement -> readEconomicVariant
        [{ id: 21 }], // applyMovement -> lockInventoryVariants
        [{ id: 33, variantId: 21, branchId: 2, quantity: 10 }], // applyMovement -> branchStock lock
        [], // reconcileDeliveryOnReturnTx
      ];

      const result = await api
        .createCaller(managerCtx)
        .returns.executeSalesReturnCart({
          invoiceNumber: "INV-120",
          disposition: "RESTOCK",
          customer: { customerId: 7, name: "عميل" },
          items: [
            {
              variantId: 10,
              invoiceItemId: 701,
              productUnitId: 7,
              productName: "بكج مجزأ",
              quantity: 3,
              unitPrice: "20.00",
            },
          ],
          settlement: {
            method: "CREDIT_OFFSET",
            totalAmount: "60.00",
          },
        });

      expect(result.ok).toBe(true);
      const movementInsert = state.insertions.find(
        (ins) => ins.table === "inventoryMovements",
      );
      expect(movementInsert).toBeDefined();
      // Exact 0.3 instead of 0.30000000000000004!
      expect((movementInsert!.values as any).quantity).toBe(0.3);

      // Historical value 3.00 blended with 10 * 100.00 = 1003.00 / 10.3 = 97.38 WAVG!
      const wavgUpdate = state.updates.find(
        (u) => u.table === "productVariants" && "costPrice" in u.values,
      );
      expect(wavgUpdate?.values).toEqual({ costPrice: "97.38" });

      // GL RETURN entry reverses exact historical cost 3.00
      const [, returnPayload] = state.postEntry.mock.calls[0] as unknown as [
        unknown,
        Record<string, any>,
      ];
      expect(returnPayload.cost.toFixed(2)).toBe("-3.00");
    });
  });

  describe("2. Month-close GRNI blocker exact Decimal arithmetic", () => {
    it("eliminates phantom 5.55e-17 float remainders on fractional received/returned/matched quantities", () => {
      // In IEEE-754 float: 0.8 - 0.4 - 0.1 === 0.30000000000000004 > 0.3 and 0.4 - 0.1 > 0.3!
      expect(0.8 - 0.4 - 0.1 > 0.3).toBe(true);
      expect(0.4 - 0.1 > 0.3).toBe(true);
      expect(hasUncoveredGrniQuantity(0.8, 0.4, 0.1, 0.3)).toBe(false);
      expect(hasUncoveredGrniQuantity(0.4, 0.1, 0, 0.3)).toBe(false);
      expect(hasUncoveredGrniQuantity(0.3, 0.1, 0.2, 0)).toBe(false);
      expect(
        hasUncoveredGrniQuantity("0.3000", "0.1000", "0.2000", "0.0000"),
      ).toBe(false);
      expect(hasUncoveredGrniQuantity(0.8, 0.4, 0.1, 0.2999)).toBe(true);
    });
  });

  describe("3. O(1) document counter floor resolution", () => {
    it("skips full-table invoices REGEXP scan when documentCounters already holds an invoice counter > 0", async () => {
      let invoiceTableScans = 0;
      const tx: any = {
        execute: async (query: SQL) => {
          const rendered = dialect.sqlToQuery(query);
          if (rendered.sql.includes("AS maxExisting")) {
            return [[{ maxExisting: 10850 }]];
          }
          if (rendered.sql.includes("SELECT LAST_INSERT_ID()")) {
            return [[{ v: 10851 }]];
          }
          return [[]];
        },
        select: () => ({
          from: () => ({
            where: async () => {
              invoiceTableScans += 1;
              return [{ maxSeq: 10850 }];
            },
          }),
        }),
      };

      expect(await nextCounterValue(tx, "invoice")).toBe(10851);
      expect(invoiceTableScans).toBe(0);
    });

    it("pushes prefix counter floor resolution into a single SQL MAX aggregate while preserving stale-counter recovery", async () => {
      const selectedQueries: string[] = [];
      const upsertedParams: unknown[][] = [];
      const tx: any = {
        execute: async (query: SQL) => {
          const rendered = dialect.sqlToQuery(query);
          if (rendered.sql.includes("INSERT INTO documentCounters")) {
            upsertedParams.push(rendered.params);
          }
          if (rendered.sql.includes("SELECT LAST_INSERT_ID()")) {
            return [[{ v: 10 }]];
          }
          return [[]];
        },
        select: (fields: Record<string, SQL>) => ({
          from: () => ({
            where: async (cond: SQL) => {
              selectedQueries.push(
                `${dialect.sqlToQuery(fields.maxSeq).sql} WHERE ${dialect.sqlToQuery(cond).sql}`,
              );
              return [{ maxSeq: 9 }];
            },
          }),
        }),
      };

      const next = await nextCounterValue(tx, "consignment_1_20261210");
      expect(next).toBe(10);
      expect(selectedQueries).toHaveLength(1);
      expect(selectedQueries[0]).toContain("COALESCE(MAX(");
      expect(selectedQueries[0]).toContain("SUBSTRING_INDEX(");
      expect(upsertedParams[0]).toContain(10);
    });
  });

  describe("4. Zero-AUTO_INCREMENT-burn branchStock locking", () => {
    it("performs zero INSERTs in ensureBranchStockRows and ensureAndLockBranchStockRows when rows already exist", async () => {
      let inserts = 0;
      const lockedVariants: number[] = [];
      const tx: any = {
        select: (projection: Record<string, unknown>) => ({
          from: (table: Parameters<typeof getTableName>[0]) => {
            const name = getTableName(table);
            return {
              where: () => {
                if (name === "productVariants") {
                  return {
                    for: async () => {
                      lockedVariants.push(1);
                      return [{ id: 1 }];
                    },
                  };
                }
                const existing = [
                  { id: 101, variantId: 10 },
                  { id: 102, variantId: 20 },
                ];
                if ("id" in projection) {
                  return {
                    orderBy: () => ({
                      for: async () => existing,
                    }),
                  };
                }
                return Promise.resolve(existing);
              },
            };
          },
        }),
        insert: () => {
          inserts += 1;
          return {
            values: () => ({
              onDuplicateKeyUpdate: async () => undefined,
            }),
          };
        },
      };

      expect(await ensureBranchStockRows(tx, [20, 10, 20], 1)).toEqual([
        10, 20,
      ]);
      expect(inserts).toBe(0);

      expect(await ensureAndLockBranchStockRows(tx, [20, 10], 1)).toEqual([
        10, 20,
      ]);
      expect(inserts).toBe(0);
      expect(lockedVariants).toHaveLength(2);
    });

    it("inserts ONLY missing (variantId, branchId) pairs and re-locks in canonical ascending order when partially missing", async () => {
      const insertedBatches: Array<
        Array<{ variantId: number; branchId: number; quantity: number }>
      > = [];
      let branchStockLockCalls = 0;
      const present = new Set<number>([10, 30]);

      const tx: any = {
        select: () => ({
          from: (table: Parameters<typeof getTableName>[0]) => {
            const name = getTableName(table);
            return {
              where: () => {
                if (name === "productVariants") {
                  return {
                    for: async () => [{ id: 1 }],
                  };
                }
                return {
                  orderBy: () => ({
                    for: async () => {
                      branchStockLockCalls += 1;
                      return Array.from(present)
                        .sort((a, b) => a - b)
                        .map((variantId) => ({ id: variantId * 10, variantId }));
                    },
                  }),
                };
              },
            };
          },
        }),
        insert: () => ({
          values: (
            vals: Array<{
              variantId: number;
              branchId: number;
              quantity: number;
            }>,
          ) => {
            insertedBatches.push(vals);
            for (const row of vals) present.add(row.variantId);
            return {
              onDuplicateKeyUpdate: async () => undefined,
            };
          },
        }),
      };

      const ordered = await ensureAndLockBranchStockRows(tx, [30, 10, 20], 5);
      expect(ordered).toEqual([10, 20, 30]);
      expect(insertedBatches).toEqual([
        [{ variantId: 20, branchId: 5, quantity: 0 }],
      ]);
      expect(branchStockLockCalls).toBe(2);
    });
  });
});
