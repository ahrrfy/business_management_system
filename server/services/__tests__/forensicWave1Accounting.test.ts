import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { DB, Tx } from "../../db";
import type { StoredOperationSnapshot } from "../authorization/operationAuthority";
import { money } from "../money";

const state = vi.hoisted(() => ({
  db: null as DB | null,
  tx: null as Tx | null,
  operationUser: null as StoredOperationSnapshot | null,
  approverUserRow: null as {
    id: number;
    branchId: number | null;
    accessExpiresAt: Date | null;
    customRoleId: number | null;
    isActive: boolean;
    isOwner: boolean;
    operationalCaps: unknown;
    permissionsOverride: unknown;
    role: string;
  } | null,
  charge: {
    id: 42,
    branchId: 1,
    requestId: null,
    customerId: 9,
    category: "SERVICE" as const,
    status: "APPROVED" as const,
    description: "خدمة استعانة خارجية",
    amount: "50000.00",
    externalCost: "30000.00",
    paidAmount: "50000.00",
    refundedAmount: "0.00",
    payeePaidAmount: "0.00",
    payeeSupplierId: 5,
    payeePartyId: null,
    payeeUserId: null,
    payeeName: null,
    payeePhone: null,
    approvedBy: 4,
    createdBy: 4,
    legacyPostedAt: null,
    version: 2,
    clientRequestId: "fc-owner-create",
    sourceHash: "src-hash",
    createdAt: new Date("2026-08-10T10:00:00.000Z"),
    updatedAt: new Date("2026-08-10T10:00:00.000Z"),
  },
  insertedReceipts: [] as Array<Record<string, unknown>>,
  executedSqlQueries: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock("../../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db")>()),
  getDb: () => state.db,
}));

vi.mock("../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tx")>()),
  requireDb: () => state.db!,
  withTx: async (fn: (tx: Tx) => Promise<unknown>) => fn(state.tx!),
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

vi.mock("../fulfillment/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fulfillment/core")>()),
  loadFulfillmentChargeTx: vi.fn(async () => ({ ...state.charge })),
  findFulfillmentReplayTx: vi.fn(async () => null),
  recordFulfillmentMutationTx: vi.fn(async () => undefined),
}));

vi.mock("../ledgerService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ledgerService")>()),
  postEntry: vi.fn(async () => ({ id: 901 })),
  adjustSupplierBalance: vi.fn(async () => undefined),
  adjustCustomerBalance: vi.fn(async () => undefined),
}));

vi.mock("../auditService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auditService")>()),
  logAuditTx: vi.fn(async () => undefined),
}));

vi.mock("../installment/receiptAllocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../installment/receiptAllocations")>()),
  adoptProvenLegacyPlanTx: vi.fn(async () => undefined),
  assertInstallmentScopeTx: vi.fn(async () => undefined),
  lockInstallmentPlanTx: vi.fn(async () => ({
    plan: {
      id: 11,
      invoiceId: 88,
      customerId: 7,
      branchId: 1,
      status: "ACTIVE",
    },
    lines: [
      {
        id: 55,
        seq: 2,
        kind: "CHECK",
        status: "PAID",
        paid: money("50000.00"),
        remaining: money("0.00"),
        receiptId: 301,
        pendingAllocationClaimId: null,
        note: null,
        allocations: [{ id: 1, sourceReceiptId: 301, reversesAllocationId: null, amount: "50000.00" }],
      },
    ],
  })),
}));

vi.mock("../voucher/invoiceAllocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voucher/invoiceAllocation")>()),
  allocateVoucherToInvoiceTx: vi.fn(async () => undefined),
}));

import { storedOperationUser } from "../authorization/operationAuthority";
import { listTransfers } from "../cashTransferService";
import {
  BRANCH_OPERATIONAL_ROLES,
  CONFIRMED_OPERATIONAL_ROLES,
} from "../accounting/shadowOpening";
import { settleFulfillmentChargePayee } from "../fulfillment/charges";
import { getGeneralLedger } from "../reportsFinancialService";
import { bounceCheck } from "../installment/bounce";
import { reconcileExchange } from "../exchange/reconcile";

const mysqlDialect = new MySqlDialect();

function makeChainQuery(resolver: (table: string) => unknown[]) {
  return vi.fn(() => {
    let table = "";
    const query: Record<string, unknown> = {
      from: (target: Table) => {
        table = getTableName(target);
        return query;
      },
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      offset: () => query,
      for: () => query,
      then: (
        onFulfilled: (rows: unknown[]) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => Promise.resolve(resolver(table)).then(onFulfilled, onRejected),
    };
    return query;
  });
}

beforeEach(() => {
  state.insertedReceipts = [];
  state.executedSqlQueries = [];
  state.operationUser = storedOperationUser({
    id: 4,
    role: "admin",
    isActive: true,
    isOwner: true,
    customRoleId: null,
    branchId: 1,
    permissionsOverride: null,
    operationPolicy: null,
  });
  state.approverUserRow = {
    id: 4,
    branchId: 1,
    accessExpiresAt: null,
    customRoleId: null,
    isActive: true,
    isOwner: true,
    operationalCaps: null,
    permissionsOverride: null,
    role: "admin",
  };
});

describe("Forensic Wave 1 — Cash Treasury & Financial Integrity Fixes", () => {
  describe("A-01: Unmaterialized pre-approval interbranch cash transfers & GRNI roles", () => {
    it("listTransfers omits REVERSAL_RECEIPT_MISSING when sent receipt never materialized out of TREASURY, while still flagging materialized cancellations missing a reversal", async () => {
      const sentAt = new Date("2026-08-10T09:00:00.000Z");
      const cancelledAt = new Date("2026-08-10T10:00:00.000Z");
      const select = makeChainQuery((table) => {
        if (table === "cashTransfers") {
          return [
            {
              id: 1,
              transferNumber: "CT-1-20260810-00001",
              fromBranchId: 1,
              toBranchId: 2,
              amount: "5000000.00",
              status: "CANCELLED",
              sentBy: 10,
              receivedBy: null,
              cancelledBy: 4,
              sentAt,
              receivedAt: null,
              cancelledAt,
              sentReceiptId: 101,
              receivedReceiptId: null,
              reversalReceiptId: null,
              notes: "فوق سقف المدير",
              cancellationReason: "رفض المالك قبل التنفيذ",
            },
            {
              id: 2,
              transferNumber: "CT-1-20260810-00002",
              fromBranchId: 1,
              toBranchId: 2,
              amount: "250000.00",
              status: "CANCELLED",
              sentBy: 4,
              receivedBy: null,
              cancelledBy: 4,
              sentAt,
              receivedAt: null,
              cancelledAt,
              sentReceiptId: 102,
              receivedReceiptId: null,
              reversalReceiptId: null,
              notes: null,
              cancellationReason: "إلغاء بعد خروج النقد",
            },
          ];
        }
        if (table === "branches") {
          return [
            { id: 1, name: "الفرع الرئيسي" },
            { id: 2, name: "فرع الكرادة" },
          ];
        }
        if (table === "users") {
          return [
            { id: 4, name: "المالك" },
            { id: 10, name: "مدير الفرع" },
          ];
        }
        if (table === "receipts") {
          return [
            {
              id: 101,
              cashBucket: null,
              status: "FAILED",
              approvalStatus: "REJECTED",
            },
            {
              id: 102,
              cashBucket: "TREASURY",
              status: "COMPLETED",
              approvalStatus: "APPROVED",
            },
          ];
        }
        return [];
      });
      state.db = { select } as unknown as DB;

      const rows = await listTransfers({}, null);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.transferNumber).toBe("CT-1-20260810-00001");
      expect(rows[0]!.integrityWarnings).not.toContain(
        "REVERSAL_RECEIPT_MISSING",
      );
      expect(rows[0]!.integrityWarnings).toEqual([]);

      expect(rows[1]!.transferNumber).toBe("CT-1-20260810-00002");
      expect(rows[1]!.integrityWarnings).toContain("REVERSAL_RECEIPT_MISSING");
    });

    it("shadowOpening deduplicates GRNI in CONFIRMED_OPERATIONAL_ROLES and includes GRNI in BRANCH_OPERATIONAL_ROLES", () => {
      const grniOccurrences = CONFIRMED_OPERATIONAL_ROLES.filter(
        (role) => role === "GRNI",
      );
      expect(grniOccurrences).toHaveLength(1);
      expect(new Set(CONFIRMED_OPERATIONAL_ROLES).size).toBe(
        CONFIRMED_OPERATIONAL_ROLES.length,
      );
      expect(BRANCH_OPERATIONAL_ROLES.has("GRNI")).toBe(true);
    });

    it("excludes unmaterialized interbranch transfers from daily reconciliation, day-close invalidation, Zakat CASH_IN_TRANSIT, and shadowOpening CASH_IN_TRANSIT", () => {
      const dailyRecSrc = readFileSync(
        new URL("../cashDailyReconciliationService.ts", import.meta.url),
        "utf8",
      );
      expect(dailyRecSrc).toContain("unmaterializedTransferAtCutoff");
      expect(dailyRecSrc).toContain("sent.cashBucket IS NULL");
      expect(dailyRecSrc).toContain(
        "sent.receiptStatus IN ('PENDING', 'FAILED', 'CANCELLED')",
      );
      expect(dailyRecSrc).toContain(
        "sent.receiptApprovalStatus IN ('PENDING_APPROVAL', 'REJECTED')",
      );
      expect(dailyRecSrc).toContain("t.receivedReceiptId IS NULL");
      expect(dailyRecSrc).toContain("t.reversalReceiptId IS NULL");

      const dayCloseSrc = readFileSync(
        new URL("../reportsDayCloseService.ts", import.meta.url),
        "utf8",
      );
      expect(dayCloseSrc).toContain("unmaterializedSentTransfer");
      expect(dayCloseSrc).toContain("isNull(sentReceipt.cashBucket)");
      expect(dayCloseSrc).toContain(
        'inArray(sentReceipt.approvalStatus, ["PENDING_APPROVAL", "REJECTED"])',
      );

      const zakatSrc = readFileSync(
        new URL("../zakatSadaqah/zakatService.ts", import.meta.url),
        "utf8",
      );
      expect(zakatSrc).toContain(
        "LEFT JOIN receipts sent ON sent.id = t.sentReceiptId",
      );
      expect(zakatSrc).toContain("sent.cashBucket = 'TREASURY'");
      expect(zakatSrc).toContain("sent.receiptApprovalStatus = 'APPROVED'");

      const shadowSrc = readFileSync(
        new URL("../accounting/shadowOpening.ts", import.meta.url),
        "utf8",
      );
      expect(shadowSrc).toContain(
        ".leftJoin(receipts, eq(receipts.id, cashTransfers.sentReceiptId))",
      );
      expect(shadowSrc).toContain("${receipts.cashBucket} = 'TREASURY'");
      expect(shadowSrc).toContain("${receipts.approvalStatus} = 'APPROVED'");
    });
  });

  describe("A-04 (F8): Owner self-approved fulfillment charge payee settlement", () => {
    function buildFulfillmentTx() {
      const select = makeChainQuery((table) => {
        if (table === "users") {
          return state.approverUserRow ? [state.approverUserRow] : [];
        }
        return [];
      });
      const insert = vi.fn((target: Table) => ({
        values: async (payload: Record<string, unknown>) => {
          if (getTableName(target) === "receipts") {
            state.insertedReceipts.push(payload);
            return [{ insertId: 777 }];
          }
          return [{ insertId: 888 }];
        },
      }));
      const update = vi.fn(() => ({
        set: () => ({
          where: async () => [{ affectedRows: 1 }],
        }),
      }));
      state.tx = { select, insert, update } as unknown as Tx;
      return { insert, update };
    }

    it("allows settleFulfillmentChargePayee when createdBy === approvedBy and approver is an active Owner", async () => {
      const { insert } = buildFulfillmentTx();
      const res = await settleFulfillmentChargePayee(
        {
          id: 42,
          expectedVersion: 2,
          amount: "30000",
          clientRequestId: "fc-payee-owner-ok",
          tender: { method: "TRANSFER", reference: "BANK-OWNER-PAY-1" },
        },
        { userId: 4, branchId: 1, role: "admin" },
      );

      expect(res).toEqual({ receiptId: 777 });
      expect(insert).toHaveBeenCalled();
      expect(state.insertedReceipts[0]).toMatchObject({
        direction: "OUT",
        amount: "30000.00",
        paymentMethod: "TRANSFER",
        cashBucket: null,
        approvedBy: 4,
      });
    });

    it("keeps non-owner self-approval blocked with the exact existing error message", async () => {
      const { insert } = buildFulfillmentTx();
      state.approverUserRow = {
        ...state.approverUserRow!,
        isOwner: false,
        role: "manager",
      };

      await expect(
        settleFulfillmentChargePayee(
          {
            id: 42,
            expectedVersion: 2,
            amount: "30000",
            clientRequestId: "fc-payee-non-owner-blocked",
            tender: { method: "TRANSFER", reference: "BANK-MGR-PAY-1" },
          },
          { userId: 4, branchId: 1, role: "admin" },
        ),
      ).rejects.toThrow(
        "سداد الجهة يحتاج استحقاقاً معتمداً من مسؤول مستقل عن منشئه",
      );
      expect(insert).not.toHaveBeenCalled();
    });

    it("keeps deactivated owner self-approval blocked with the exact existing error message", async () => {
      const { insert } = buildFulfillmentTx();
      state.approverUserRow = {
        ...state.approverUserRow!,
        isActive: false,
        isOwner: true,
      };

      await expect(
        settleFulfillmentChargePayee(
          {
            id: 42,
            expectedVersion: 2,
            amount: "30000",
            clientRequestId: "fc-payee-inactive-owner-blocked",
            tender: { method: "TRANSFER", reference: "BANK-INACTIVE-PAY-1" },
          },
          { userId: 4, branchId: 1, role: "admin" },
        ),
      ).rejects.toThrow(
        "سداد الجهة يحتاج استحقاقاً معتمداً من مسؤول مستقل عن منشئه",
      );
      expect(insert).not.toHaveBeenCalled();
    });
  });

  describe("F14.2: DELIVERY_FEE_HELD in General Ledger entryTypes allowlist", () => {
    it("retains DELIVERY_FEE_HELD in SQL entryType filter instead of dropping it to an unfiltered query", async () => {
      const execute = vi.fn(async (query: SQL) => {
        const compiled = mysqlDialect.sqlToQuery(query);
        state.executedSqlQueries.push(compiled);
        if (compiled.sql.includes("COUNT(*)")) {
          return [[{ c: 0, rev: "0", cost: "0", prof: "0", amt: "0" }]];
        }
        return [[]];
      });
      state.db = { execute } as unknown as DB;

      await getGeneralLedger({
        from: "2026-08-01",
        to: "2026-08-31",
        entryTypes: ["DELIVERY_FEE_HELD"],
      });

      expect(state.executedSqlQueries.length).toBeGreaterThanOrEqual(2);
      for (const compiled of state.executedSqlQueries) {
        expect(compiled.sql).toContain("ae.entryType IN");
        expect(compiled.params).toContain("DELIVERY_FEE_HELD");
      }
    });
  });

  describe("F14.3: Pillar 1 cashBucket: null on bounced CHECK receipt", () => {
    it("inserts bounced CHECK compensating OUT receipt with cashBucket: null instead of TREASURY", async () => {
      const selectDb = makeChainQuery(() => [{ planId: 11, invoiceId: 88 }]);
      state.db = { select: selectDb } as unknown as DB;

      const selectTx = makeChainQuery((table) => {
        if (table === "invoices") {
          return [
            {
              id: 88,
              customerId: 7,
              branchId: 1,
              status: "PARTIAL",
              total: "100000.00",
              returnedTotal: "0.00",
              paidAmount: "50000.00",
            },
          ];
        }
        if (table === "receipts") {
          return [
            {
              id: 301,
              invoiceId: 88,
              branchId: 1,
              direction: "IN",
              amount: "50000.00",
              paymentMethod: "CHECK",
              cashBucket: null,
              status: "COMPLETED",
              approvalStatus: "APPROVED",
              partyType: "CUSTOMER",
              partyId: 7,
            },
          ];
        }
        return [];
      });
      const insertTx = vi.fn((target: Table) => ({
        values: async (payload: Record<string, unknown>) => {
          if (getTableName(target) === "receipts") {
            state.insertedReceipts.push(payload);
            return [{ insertId: 905 }];
          }
          return [{ insertId: 1 }];
        },
      }));
      const updateTx = vi.fn(() => ({
        set: () => ({
          where: async () => [{ affectedRows: 1 }],
        }),
      }));
      state.tx = {
        select: selectTx,
        insert: insertTx,
        update: updateTx,
      } as unknown as Tx;

      const res = await bounceCheck(
        { lineId: 55, note: "ارتدّ الشيك من المصرف" },
        { userId: 4, branchId: 1, role: "admin" },
      );

      expect(res).toEqual({ lineId: 55, reversed: true });
      expect(state.insertedReceipts).toHaveLength(1);
      expect(state.insertedReceipts[0]).toMatchObject({
        paymentMethod: "CHECK",
        cashBucket: null,
        shiftId: null,
        direction: "OUT",
        amount: "50000.00",
        referenceNumber: "BOUNCE-CHK-55",
      });
    });
  });

  describe("F13.1: Exchange asOfDate reconciliation sums ACTIVE transactions instead of stale balanceAfter", () => {
    it("computes expectedIqd and expectedUsd at asOfDate cutoff by summing ACTIVE transactions even when prior reversed txns left stale balanceIqdAfter/balanceUsdAfter", async () => {
      let exchangeTxnCall = 0;
      const select = vi.fn(() => {
        let table = "";
        const query: Record<string, unknown> = {
          from: (target: Table) => {
            table = getTableName(target);
            return query;
          },
          where: () => query,
          orderBy: () => query,
          limit: () => query,
          then: (
            onFulfilled: (rows: unknown[]) => unknown,
            onRejected?: (err: unknown) => unknown,
          ) => {
            let rows: unknown[] = [];
            if (table === "exchangeHouses") {
              rows = [
                {
                  id: 1,
                  name: "صيرفة بغداد",
                  balanceIqd: "598000.00",
                  balanceUsd: "150.00",
                },
              ];
            } else if (table === "exchangeTransactions") {
              exchangeTxnCall += 1;
              if (exchangeTxnCall === 1) {
                // Active transactions <= 2026-08-10T23:59:59.999+03:00
                // Note: stale balanceIqdAfter / balanceUsdAfter from before an earlier 1,000,000 IQD deposit & 200 USD FX_BUY were reversed!
                rows = [
                  {
                    type: "OPENING",
                    currency: "IQD",
                    iqdAmount: "100000.00",
                    usdAmount: "50.00",
                    commission: "0.00",
                    commissionIqd: "0.00",
                    balanceIqdAfter: "1100000.00",
                    balanceUsdAfter: "-150.00",
                  },
                  {
                    type: "DEPOSIT",
                    currency: "IQD",
                    iqdAmount: "500000.00",
                    usdAmount: "0.00",
                    commission: "0.00",
                    commissionIqd: "0.00",
                    balanceIqdAfter: "1600000.00",
                    balanceUsdAfter: "-150.00",
                  },
                  {
                    type: "WITHDRAW",
                    currency: "IQD",
                    iqdAmount: "100000.00",
                    usdAmount: "0.00",
                    commission: "0.00",
                    commissionIqd: "0.00",
                    balanceIqdAfter: "1500000.00",
                    balanceUsdAfter: "-150.00",
                  },
                  {
                    type: "SETTLE",
                    currency: "IQD",
                    iqdAmount: "100000.00",
                    usdAmount: "0.00",
                    commission: "0.00",
                    commissionIqd: "2000.00",
                    balanceIqdAfter: "1398000.00",
                    balanceUsdAfter: "-150.00",
                  },
                  {
                    type: "DEPOSIT",
                    currency: "USD",
                    iqdAmount: "450000.00",
                    usdAmount: "300.00",
                    commission: "0.00",
                    commissionIqd: "0.00",
                    balanceIqdAfter: "1398000.00",
                    balanceUsdAfter: "150.00",
                  },
                  {
                    type: "FX_BUY",
                    currency: "USD",
                    iqdAmount: "145000.00",
                    usdAmount: "100.00",
                    commission: "0.00",
                    commissionIqd: "0.00",
                    balanceIqdAfter: "1398000.00",
                    balanceUsdAfter: "50.00", // stale snapshot! true USD is 50 + 300 - 100 = 250.00
                  },
                ];
              } else {
                // Pending transactions after cutoff
                rows = [
                  {
                    txnNumber: "EX-1-20260811-00001",
                    type: "DEPOSIT",
                    currency: "IQD",
                    iqdAmount: "200000.00",
                    usdAmount: "0.00",
                    executedAt: new Date("2026-08-11T08:00:00.000Z"),
                    createdAt: new Date("2026-08-11T08:00:00.000Z"),
                  },
                ];
              }
            }
            return Promise.resolve(rows).then(onFulfilled, onRejected);
          },
        };
        return query;
      });
      state.db = { select } as unknown as DB;

      // True IQD up to cutoff: 100,000 + 500,000 - 100,000 - (100,000 + 2,000) = 398,000.00
      // True USD up to cutoff: 50 + 300 - 100 = 250.00
      const rec = await reconcileExchange({
        exchangeHouseId: 1,
        statedBalanceIqd: "398000",
        statedBalanceUsd: "250",
        asOfDate: "2026-08-10",
      });

      expect(rec).toMatchObject({
        asOfDate: "2026-08-10",
        ourBalanceIqd: "398000.00",
        ourBalanceUsd: "250.00",
        statedBalanceIqd: "398000.00",
        statedBalanceUsd: "250.00",
        diffIqd: "0.00",
        diffUsd: "0.00",
        matched: true,
      });
      expect(rec?.pending).toHaveLength(1);
    });
  });
});
