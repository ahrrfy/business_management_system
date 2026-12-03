import { readFileSync } from "node:fs";
import path from "node:path";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getDbMock = vi.fn();
const withTxMock = vi.fn();

vi.mock("../../db", () => ({
  getDb: (...args: unknown[]) => getDbMock(...args),
}));

vi.mock("../tx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tx")>();
  return {
    ...actual,
    withTx: (...args: unknown[]) => withTxMock(...args),
  };
});

import { listVouchers } from "../voucher/queries";
import { internalCashMovementSql } from "../reports/financialCashMovement";
import { plSnapshot } from "../reportsFinancialService";
import { getRecentMovements } from "../treasury/movements";
import { getKpiTrends } from "../treasury/kpiTrends";
import { getDailyCashReconciliation } from "../cashDailyReconciliationService";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const dialect = new MySqlDialect();

describe("Track 1 schema, treasury, and SQL hot-path optimizations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("Migration 0439 & generated column invariants", () => {
    const migrationSql = readFileSync(
      path.join(
        REPO_ROOT,
        "drizzle/migrations/0439_hot_path_composite_indexes_and_receipt_generated_cols.sql",
      ),
      "utf8",
    );

    it("declares all 13 composite indexes with <= 64 char names and online DDL", () => {
      const expectedIndexes = [
        "idx_idem_op_ref_id",
        "idx_audit_entity_action_id",
        "idx_shift_branch_opened",
        "idx_shift_branch_status_closed",
        "idx_invoice_status_date",
        "idx_delivery_event_cn_type_id",
        "idx_move_branch_variant_delta",
        "idx_prod_img_prod_rev_prim_sort",
        "idx_product_active_id",
        "idx_unit_var_act_base_conv",
        "idx_receipt_custody_pair",
        "idx_receipt_event_timeline",
        "idx_receipt_bucket_event",
      ];

      for (const idxName of expectedIndexes) {
        expect(idxName.length).toBeLessThanOrEqual(64);
        expect(migrationSql).toContain(idxName);
      }

      const chunks = migrationSql.split("--> statement-breakpoint");
      const addColChunks = chunks.filter((c) => c.includes("GENERATED ALWAYS AS"));
      const addIdxChunks = chunks.filter((c) => c.includes("ADD INDEX"));

      expect(addColChunks.length).toBeGreaterThanOrEqual(1);
      for (const colChunk of addColChunks) {
        const nonCommentSql = colChunk.replace(/^\s*--.*$/gm, "");
        expect(nonCommentSql).not.toContain("ALGORITHM=INPLACE");
        expect(nonCommentSql).not.toContain("LOCK=NONE");
      }

      expect(addIdxChunks).toHaveLength(13);
      for (const idxChunk of addIdxChunks) {
        expect(idxChunk).toContain("ALGORITHM=INPLACE, LOCK=NONE");
      }
    });

    it("aligns receipts.cashEventAt generated expression with Owner self-approval contract", () => {
      expect(migrationSql).toContain(
        "CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END",
      );
      expect(migrationSql).not.toContain("approvedBy <> createdBy");
      expect(migrationSql).not.toContain("`approvedBy` <> `createdBy`");
    });
  });

  describe("RC-02: internalCashMovementSql SARGability", () => {
    it("splits internal movement lookup into SARGable receiptId and referenceNumber branches without correlated OR", () => {
      const rendered = dialect.sqlToQuery(internalCashMovementSql()).sql;
      expect(rendered).toContain("internalEntry.receiptId = r.id");
      expect(rendered).toContain("internalReceipt.paymentMethod = r.paymentMethod");
      expect(rendered).toContain("internalReceipt.referenceNumber = r.referenceNumber");
      expect(rendered).not.toContain("internalReceipt.id = r.id OR");
    });
  });

  describe("RC-03: listVouchers page-first pagination & single-query derived hydration", () => {
    it("short-circuits immediately when the derived page returns empty", async () => {
      let queryExecutions = 0;
      const fakeDb = {
        select: () => {
          const chain: Record<string, unknown> = {};
          chain.from = () => chain;
          chain.leftJoin = () => chain;
          chain.where = () => chain;
          chain.limit = () => chain;
          chain.offset = () => chain;
          chain.as = () => ({
            id: "id",
            voucherNumber: "voucherNumber",
            branchId: "branchId",
            branchName: "branchName",
            shiftId: "shiftId",
            direction: "direction",
            amount: "amount",
            paymentMethod: "paymentMethod",
            partyType: "partyType",
            partyId: "partyId",
            description: "description",
            referenceNumber: "referenceNumber",
            cardLastFour: "cardLastFour",
            checkNumber: "checkNumber",
            status: "status",
            createdAt: "createdAt",
            createdBy: "createdBy",
            createdByName: "createdByName",
            voucherCategoryId: "voucherCategoryId",
            counterpartyName: "counterpartyName",
            partyName: "partyName",
            voucherDate: "voucherDate",
            attachmentUrl: "attachmentUrl",
            approvalStatus: "approvalStatus",
            approvedBy: "approvedBy",
            approvedByName: "approvedByName",
            approvedAt: "approvedAt",
            signatureHash: "signatureHash",
            cashBucket: "cashBucket",
            invoiceId: "invoiceId",
            invoiceNumber: "invoiceNumber",
          });
          chain.orderBy = () => {
            const ordered: Record<string, unknown> = { ...chain };
            ordered.then = (resolve: (v: unknown) => unknown) => {
              queryExecutions += 1;
              return Promise.resolve([]).then(resolve);
            };
            return ordered;
          };
          return chain;
        },
      };
      getDbMock.mockReturnValue(fakeDb);

      const res = await listVouchers({ limit: 50, offset: 0 });
      expect(res).toEqual([]);
      expect(queryExecutions).toBe(1);
    });

    it("hydrates exchange house, balance snapshots, supplier receipt purpose, and resubmit lineage in 1 SQL round-trip", async () => {
      const hydratedPage = [
        {
          id: 101,
          voucherNumber: "RV-1-20261203-00001",
          branchId: 1,
          branchName: "Main",
          shiftId: null,
          direction: "IN" as const,
          amount: "250000.00",
          paymentMethod: "EXCHANGE" as const,
          partyType: "SUPPLIER" as const,
          partyId: 7,
          description: "Supplier refund",
          referenceNumber: "REF-101",
          cardLastFour: null,
          checkNumber: null,
          status: "COMPLETED" as const,
          createdAt: new Date("2026-12-03T08:00:00.000Z"),
          createdBy: 2,
          createdByName: "Ali",
          voucherCategoryId: 3,
          counterpartyName: null,
          partyName: "Al-Noor",
          voucherDate: new Date("2026-12-03T00:00:00.000Z"),
          attachmentUrl: "/api/media/att-101.webp",
          approvalStatus: "APPROVED" as const,
          approvedBy: 1,
          approvedByName: "Owner",
          approvedAt: new Date("2026-12-03T08:05:00.000Z"),
          signatureHash: "abc123",
          cashBucket: null,
          invoiceId: null,
          invoiceNumber: null,
          exchangeHouseId: 9,
          exchangeHouseName: "Baghdad FX",
          resubmitClientRequestId: null,
          resubmitLineageCount: 0,
          partyBalanceBefore: "1000000.00",
          partyBalanceAfter: "1250000.00",
          _advanceRefundMark: null,
          _storedReceiptPurpose: "CREDIT_OBLIGATION",
        },
        {
          id: 102,
          voucherNumber: "PV-1-20261203-00002",
          branchId: 1,
          branchName: "Main",
          shiftId: null,
          direction: "OUT" as const,
          amount: "50000.00",
          paymentMethod: "CASH" as const,
          partyType: "OTHER" as const,
          partyId: null,
          description: "Expense — المحاولة A1 بعد السند #90: تصحيح المبلغ المرفوض",
          referenceNumber: null,
          cardLastFour: null,
          checkNumber: null,
          status: "COMPLETED" as const,
          createdAt: new Date("2026-12-03T09:00:00.000Z"),
          createdBy: 2,
          createdByName: "Ali",
          voucherCategoryId: 4,
          counterpartyName: "Vendor",
          partyName: "Vendor",
          voucherDate: new Date("2026-12-03T00:00:00.000Z"),
          attachmentUrl: null,
          approvalStatus: "APPROVED" as const,
          approvedBy: 1,
          approvedByName: "Owner",
          approvedAt: new Date("2026-12-03T09:05:00.000Z"),
          signatureHash: "def456",
          cashBucket: "TREASURY" as const,
          invoiceId: null,
          invoiceNumber: null,
          exchangeHouseId: null,
          exchangeHouseName: null,
          resubmitClientRequestId: "system-expense-resubmit-90-A1",
          resubmitLineageCount: 1,
          partyBalanceBefore: null,
          partyBalanceAfter: null,
          _advanceRefundMark: null,
          _storedReceiptPurpose: null,
        },
        {
          id: 103,
          voucherNumber: "PV-1-20261203-00003",
          branchId: 1,
          branchName: "Main",
          shiftId: null,
          direction: "OUT" as const,
          amount: "15000.00",
          paymentMethod: "CASH" as const,
          partyType: "OTHER" as const,
          partyId: null,
          description: "Tampered key test",
          referenceNumber: null,
          cardLastFour: null,
          checkNumber: null,
          status: "COMPLETED" as const,
          createdAt: new Date("2026-12-03T09:10:00.000Z"),
          createdBy: 2,
          createdByName: "Ali",
          voucherCategoryId: 4,
          counterpartyName: "Vendor",
          partyName: "Vendor",
          voucherDate: new Date("2026-12-03T00:00:00.000Z"),
          attachmentUrl: null,
          approvalStatus: "APPROVED" as const,
          approvedBy: 1,
          approvedByName: "Owner",
          approvedAt: new Date("2026-12-03T09:15:00.000Z"),
          signatureHash: "ghi789",
          cashBucket: "TREASURY" as const,
          invoiceId: null,
          invoiceNumber: null,
          exchangeHouseId: null,
          exchangeHouseName: null,
          resubmitClientRequestId: "SYSTEM-expense-resubmit-90-a1",
          resubmitLineageCount: 1,
          partyBalanceBefore: null,
          partyBalanceAfter: null,
          _advanceRefundMark: null,
          _storedReceiptPurpose: null,
        },
      ];

      let queryExecutions = 0;
      const fakeDb = {
        select: () => {
          const chain: Record<string, unknown> = {};
          chain.from = () => chain;
          chain.leftJoin = () => chain;
          chain.where = () => chain;
          chain.limit = () => chain;
          chain.offset = () => chain;
          chain.as = () => ({
            id: "id",
            voucherNumber: "voucherNumber",
            branchId: "branchId",
            branchName: "branchName",
            shiftId: "shiftId",
            direction: "direction",
            amount: "amount",
            paymentMethod: "paymentMethod",
            partyType: "partyType",
            partyId: "partyId",
            description: "description",
            referenceNumber: "referenceNumber",
            cardLastFour: "cardLastFour",
            checkNumber: "checkNumber",
            status: "status",
            createdAt: "createdAt",
            createdBy: "createdBy",
            createdByName: "createdByName",
            voucherCategoryId: "voucherCategoryId",
            counterpartyName: "counterpartyName",
            partyName: "partyName",
            voucherDate: "voucherDate",
            attachmentUrl: "attachmentUrl",
            approvalStatus: "approvalStatus",
            approvedBy: "approvedBy",
            approvedByName: "approvedByName",
            approvedAt: "approvedAt",
            signatureHash: "signatureHash",
            cashBucket: "cashBucket",
            invoiceId: "invoiceId",
            invoiceNumber: "invoiceNumber",
          });
          chain.orderBy = () => {
            const ordered: Record<string, unknown> = { ...chain };
            ordered.then = (resolve: (v: unknown) => unknown) => {
              queryExecutions += 1;
              return Promise.resolve(hydratedPage).then(resolve);
            };
            return ordered;
          };
          return chain;
        },
      };
      getDbMock.mockReturnValue(fakeDb);

      const rows = await listVouchers({ limit: 50, offset: 0 });
      expect(queryExecutions).toBe(1);
      expect(rows).toHaveLength(3);

      expect(rows[0]).toMatchObject({
        id: 101,
        exchangeHouseId: 9,
        exchangeHouseName: "Baghdad FX",
        partyBalanceBefore: "1000000.00",
        partyBalanceAfter: "1250000.00",
        supplierReceiptPurpose: "CREDIT_OBLIGATION",
        resubmitLineageStatus: "NONE",
        attachmentUrl: "/api/media/att-101.webp",
      });

      expect(rows[1]).toMatchObject({
        id: 102,
        resubmitLineageStatus: "VALID",
        resubmitRootReceiptId: 90,
        resubmitAttempt: 1,
        resubmitPriorReceiptId: 90,
        resubmitReason: "تصحيح المبلغ المرفوض",
      });

      expect(rows[2]).toMatchObject({
        id: 103,
        resubmitLineageStatus: "BROKEN",
      });
    });
  });

  describe("RC-01: getDailyCashReconciliation single-pass evidence & correlated-EXISTS elimination", () => {
    it("computes currentEvidence and excluded evidence in one single pass without duplicate buildDailyCashEvidenceTx", async () => {
      const executedSqlStrings: string[] = [];
      let treasuryLoopCalls = 0;

      const fakeTx = {
        select: (fields?: Record<string, unknown>) => {
          const chain: Record<string, unknown> = {};
          chain.from = () => chain;
          chain.innerJoin = () => chain;
          chain.leftJoin = () => chain;
          chain.where = () => chain;
          chain.orderBy = () => chain;
          chain.limit = async (n: number) => {
            if (n === 1 && !fields) {
              // cashDailyReconciliations row
              return [
                {
                  id: 12,
                  branchId: 1,
                  businessDate: "2026-12-03",
                  status: "RESOLVED_WITH_ADJUSTMENT",
                  expectedTreasuryCash: "100000.00",
                  countedTreasuryCash: "95000.00",
                  variance: "-5000.00",
                  evidenceHash: "old-hash",
                  countedByUserId: 99,
                  closedByUserId: null,
                },
              ];
            }
            if (n === 1 && fields && "adjustmentReceiptId" in fields) {
              // findApprovedDailyResolutionTx
              return [
                {
                  caseId: 7,
                  adjustmentReceiptId: 502,
                  accountingEntryId: 801,
                  advanceId: null,
                  counterAccountRole: "LOSSES",
                  approvedAt: new Date("2026-12-03T10:00:00.000Z"),
                  adjustmentBranchId: 1,
                  adjustmentDirection: "OUT",
                  adjustmentAmount: "5000.00",
                  adjustmentPaymentMethod: "CASH",
                  adjustmentCashBucket: "TREASURY",
                  adjustmentStatus: "COMPLETED",
                  adjustmentApprovalStatus: "APPROVED",
                  adjustmentReference: "CV-7",
                  entryReceiptId: 502,
                  entryBranchId: 1,
                  entryDedupeKey: "CASH_VARIANCE:7",
                },
              ];
            }
            if (n === 500) {
              treasuryLoopCalls += 1;
              if (treasuryLoopCalls === 1) {
                return [
                  { id: 501, direction: "IN", amount: "100000.00", status: "COMPLETED" },
                  { id: 502, direction: "OUT", amount: "5000.00", status: "COMPLETED" },
                ];
              }
              return [];
            }
            return [];
          };
          // awaitable directly for queries without .limit() (dayShifts, count queries)
          chain.then = (resolve: (v: unknown) => unknown) => {
            if (fields && "count" in fields) {
              return Promise.resolve([{ count: 0 }]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          };
          return chain;
        },
        execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          const rendered = dialect.sqlToQuery(query).sql;
          executedSqlStrings.push(rendered);
          if (rendered.includes("AS sourceId")) {
            return [[]];
          }
          return [[{ count: 0 }]];
        },
      };

      withTxMock.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx));

      const result = await getDailyCashReconciliation(
        { branchId: 1, businessDate: "2026-12-03" },
        { userId: 1, role: "admin", branchId: 1 },
      );

      // Treasury page loop ran ONCE (page 1 -> 2 rows, page 2 -> 0 rows), NOT 4 times!
      expect(treasuryLoopCalls).toBe(2);
      // currentEvidence includes receipt 502 (-5000 -> 95000.00); evidence excludes receipt 502 (100000.00)
      expect(result.currentEvidence.expectedTreasuryCash).toBe("95000.00");
      expect(result.currentEvidence.treasuryReceiptCount).toBe(2);
      expect(result.evidence.expectedTreasuryCash).toBe("100000.00");
      expect(result.evidence.treasuryReceiptCount).toBe(1);
      expect(result.currentEvidence.evidenceHash).not.toBe(result.evidence.evidenceHash);

      const unpairedQuery = executedSqlStrings.find((s) =>
        s.includes("invalidCustodyContracts"),
      );
      expect(unpairedQuery).toBeDefined();
      expect(unpairedQuery).toContain("target.refNorm = source.refNorm");
      expect(unpairedQuery).toContain("source.cashEventAt <");
      expect(unpairedQuery).not.toContain("EXISTS");
    });
  });

  describe("RC-04: plSnapshot single-pass accountingEntries aggregation", () => {
    it("scans accountingEntries only once via SUM(CASE ...) and preserves exact Decimal P&L math", async () => {
      const executedSql: string[] = [];
      const fakeDb = {
        execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          const s = dialect.sqlToQuery(query).sql;
          executedSql.push(s);
          if (s.includes("FROM doubleEntrySettings")) {
            return [[{ mode: "OFF", cycleId: null }]];
          }
          if (s.includes("AS stocktakeProfit")) {
            return [
              [
                {
                  revenue: "500000.00",
                  cogs: "300000.00",
                  stockLoss: "10000.00",
                  purchRetLanded: "0",
                  purchRetPriceVar: "0",
                  assetDispPl: "0",
                  depreciation: "5000.00",
                  deliveryCost: "0",
                  exchangeFee: "0",
                  exchangeFxDiff: "0",
                  stocktakeProfit: "0",
                  iqdRoundingProfit: "0",
                  revalProfit: "0",
                  giftCost: "0",
                  digitalWriteoff: "0",
                  sadaqahCost: "2000.00",
                  aftercareQualityCost: "0",
                  fulfillmentExternalCost: "0",
                },
              ],
            ];
          }
          return [[]];
        },
      };
      getDbMock.mockReturnValue(fakeDb);

      const snap = await plSnapshot("2026-12-01", "2026-12-03", 1);
      expect(snap.revenue).toBe("500000.00");
      expect(snap.cogs).toBe("300000.00");
      expect(snap.grossProfit).toBe("200000.00");
      expect(snap.totalExpenses).toBe("17000.00");
      expect(snap.netProfit).toBe("183000.00");

      const directAeScans = executedSql.filter(
        (s) =>
          /FROM\s+accountingEntries\s+ae\b/i.test(s) &&
          !s.includes("CONSIGNMENT_COGS") &&
          !s.includes("postingProfile"),
      );
      expect(directAeScans).toHaveLength(1);
    });
  });

  describe("RC-12: getRecentMovements & getKpiTrends optimizations", () => {
    it("pushes ORDER BY ... DESC LIMIT inside both UNION ALL branches of getRecentMovements", async () => {
      const executedSql: string[] = [];
      const fakeDb = {
        execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          executedSql.push(dialect.sqlToQuery(query).sql);
          return [[]];
        },
      };
      getDbMock.mockReturnValue(fakeDb);

      const rows = await getRecentMovements(
        { branchId: 1, limit: 20, offset: 5 },
        { scopedBranchId: 1, role: "manager", userId: 10, actorBranchId: 1 },
      );
      expect(rows).toEqual([]);
      expect(executedSql).toHaveLength(1);
      expect(executedSql[0]).toContain("ORDER BY r.cashEventAt DESC, r.id DESC");
      expect(executedSql[0]).toContain(") top_r");
      expect(executedSql[0]).toContain("ORDER BY e.createdAt DESC, e.id DESC");
      expect(executedSql[0]).toContain(") top_e");
      expect(executedSql[0]).toContain("r.refNorm LIKE 'CH-%'");
    });

    it("executes getKpiTrends in parallel without duplicate getDashboard() queries and enforces cashier isolation", async () => {
      const executedSql: string[] = [];
      const fakeDb = {
        execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          const s = dialect.sqlToQuery(query).sql;
          executedSql.push(s);
          if (s.includes("AS todayAmount") && s.includes("FROM receipts r")) {
            return [[{ todayAmount: "120000.00", yesterdayAmount: "100000.00" }]];
          }
          if (s.includes("AS todayAmount") && s.includes("FROM expenses e")) {
            return [[{ todayAmount: "20000.00", yesterdayAmount: "25000.00" }]];
          }
          if (s.includes("openShiftsCount")) {
            return [
              [
                {
                  branchId: 1,
                  openShiftsCount: 1,
                  totalOpening: "50000.00",
                  cashIn: "30000.00",
                  cashOut: "10000.00",
                },
              ],
            ];
          }
          return [[]];
        },
      };
      getDbMock.mockReturnValue(fakeDb);

      const cashierKpi = await getKpiTrends(
        { branchId: 1 },
        { scopedBranchId: 1, role: "cashier", userId: 7 },
      );
      expect(cashierKpi.todayReceipts.current).toBe("120000.00");
      expect(cashierKpi.todayReceipts.previous).toBe("100000.00");
      expect(cashierKpi.todayReceipts.deltaPct).toBe(20);
      expect(cashierKpi.drawerTotal.current).toBe("70000.00");
      expect(cashierKpi.treasuryTotal.current).toBe("0.00");
      expect(cashierKpi.openShifts.current).toBe("1");
      // Cashier must NEVER query treasury bucket balances
      expect(executedSql.some((s) => s.includes("r.cashBucket = 'TREASURY'"))).toBe(
        false,
      );
      // Shift-funding exclusion must use materialized CTE + anti-join, never correlated NOT EXISTS
      expect(executedSql.some((s) => s.includes("WITH sf_out AS"))).toBe(true);
      expect(executedSql.some((s) => s.includes("AND sf_out.reqId IS NULL"))).toBe(true);
      expect(executedSql.some((s) => s.includes("AND NOT ("))).toBe(false);
    });

    it("enforces online ALGORITHM=INPLACE, LOCK=NONE and covering-index guards in 0440", () => {
      const sql0440 = readFileSync(
        "drizzle/migrations/0440_drop_redundant_prefix_indexes.sql",
        "utf8",
      );
      const blocks = sql0440
        .split(/-->\s*statement-breakpoint/g)
        .map((b) => b.trim())
        .filter(Boolean);
      expect(blocks.length).toBe(17);
      for (const block of blocks) {
        expect(block).toContain("ALGORITHM=INPLACE, LOCK=NONE");
        expect(block).toContain("AND EXISTS(SELECT 1 FROM information_schema.STATISTICS");
      }
    });
  });
});
