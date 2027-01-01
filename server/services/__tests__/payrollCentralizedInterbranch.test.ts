import { and, eq, inArray, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import {
  ACTIVATION_REQUIRED_ACCOUNT_ROLES,
  createPostingIntent,
  signedPostingLines,
} from "../accounting/postingEngine";
import { baghdadToday } from "../businessDay";
import { postEntry } from "../ledgerService";
import { money } from "../money";
import { reverseOrAdjustPaidPayrollItem } from "../payroll/itemRemediation";
import {
  getMyPayslip,
  getRun,
  listMyPayslips,
} from "../payroll/queries";
import {
  PAYROLL_LEGAL_DEFAULTS,
  updatePayrollLegalSettings,
} from "../payrollLegalService";
import {
  approveRun,
  generatePayroll,
  payRun,
  returnSalaryPayment,
  updateItem,
} from "../payrollService";
import { getFinancialPosition } from "../reportsFinancialService";
import { withTx } from "../tx";
import { truncateTables } from "./__testUtils__";

process.env.JWT_SECRET ??= "payroll-centralized-ib-test-secret-32chars!!";

const BRANCH_MAIN = 1;
const BRANCH_SALES = 2;
const OWNER = {
  userId: 1,
  branchId: BRANCH_MAIN,
  role: "admin" as const,
  isOwner: true,
};

const CURRENT_PERIOD = baghdadToday().slice(0, 7);
const [TEST_YEAR, TEST_MONTH] = CURRENT_PERIOD.split("-").map(Number);
const TEST_MONTH_END = new Date(Date.UTC(TEST_YEAR, TEST_MONTH, 0, 12));

async function withMonthEndClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TEST_MONTH_END);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

const REQUIRED_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
    "INTERBRANCH_CLEARING",
    "EMPLOYEE_ADVANCES",
    "SALARIES",
    "SOCIAL_SECURITY_EXPENSE",
    "EOS_EXPENSE",
    "ACCRUED_SALARY",
    "PAYROLL_TAX_PAYABLE",
    "SOCIAL_SECURITY_PAYABLE",
    "EOS_PROVISION",
    "ROUNDING_DIFF",
    "OTHER_LIABILITY",
    "OTHER_EXPENSE",
    "OTHER_REVENUE",
    "CAPITAL",
    "RETAINED_EARNINGS",
    "AR",
    "AP",
  ]),
);

function roleType(
  role: string,
): "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE" {
  if (
    role === "CASH" ||
    role === "TREASURY_CASH" ||
    role === "CARD_BANK" ||
    role === "PAYMENT_WALLET" ||
    role === "EMPLOYEE_ADVANCES" ||
    role === "AR" ||
    role === "LOAN_RECEIVABLE"
  ) {
    return "ASSET";
  }
  if (role === "CAPITAL" || role === "RETAINED_EARNINGS") return "EQUITY";
  if (role === "OTHER_REVENUE") return "REVENUE";
  if (
    role === "SALARIES" ||
    role === "SOCIAL_SECURITY_EXPENSE" ||
    role === "EOS_EXPENSE" ||
    role === "ROUNDING_DIFF" ||
    role === "OTHER_EXPENSE"
  ) {
    return "EXPENSE";
  }
  return "LIABILITY";
}

async function seedMultiBranchPayroll() {
  await truncateTables([
    "auditLogs",
    "appNotifications",
    "webPushOutbox",
    "pushDailyClaim",
    "journalLines",
    "journalEntries",
    "payrollObligationAllocations",
    "payrollRemittanceRequests",
    "payrollAccountingEvents",
    "payrollObligations",
    "payrollPenaltyAllocations",
    "employeePenalties",
    "payrollItems",
    "payrollRuns",
    "payrollLegalSettings",
    "commissionRunLines",
    "commissionRuns",
    "commissionPlans",
    "advanceSettlements",
    "employeeSpotBonuses",
    "employeeAdvances",
    "cashDailyReconciliations",
    "accountingEntries",
    "idempotencyKeys",
    "doubleEntrySettings",
    "receipts",
    "shifts",
    "financialPeriods",
    "monthCloseSequence",
    "employees",
    "accounts",
    "branches",
    "users",
  ]);

  const runner = db();
  await runner.insert(s.branches).values([
    { id: BRANCH_MAIN, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN", isActive: true },
    { id: BRANCH_SALES, name: "فرع المبيعات", code: "SALES", type: "SALES", isActive: true },
  ]);

  await runner.insert(s.users).values([
    {
      id: 1,
      openId: "ib-owner-1",
      name: "المالك",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 11,
      openId: "ib-emp-11",
      name: "موظف الرئيسي",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 12,
      openId: "ib-emp-12",
      name: "موظف المبيعات",
      role: "cashier",
      branchId: BRANCH_SALES,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 13,
      openId: "ib-emp-13",
      name: "موظف الكسر",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
  ]);

  await runner.insert(s.accounts).values(
    REQUIRED_ROLES.map((role, i) => ({
      code: `IB-${i + 1}`,
      name: role,
      type: roleType(role),
      systemRole: role,
      isActive: true,
    })),
  );

  await runner.insert(s.employees).values([
    {
      id: 101,
      userId: 11,
      branchId: BRANCH_MAIN,
      firstName: "ناجي",
      lastName: "الرئيسي",
      payType: "monthly",
      salary: "500000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 102,
      userId: 12,
      branchId: BRANCH_SALES,
      firstName: "سالم",
      lastName: "المبيعات",
      payType: "monthly",
      salary: "1500000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 103,
      userId: 13,
      branchId: BRANCH_MAIN,
      firstName: "حسين",
      lastName: "الكسر",
      payType: "monthly",
      salary: "1000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
  ]);

  // Fund ONLY Branch 1 treasury (10,000,000 IQD); leave Branch 2 treasury at 0.00
  await withTx(async (tx) => {
    const [res] = await tx.insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      cashBucket: "TREASURY",
      direction: "IN",
      amount: "10000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: OWNER.userId,
      approvedAt: new Date(),
      partyType: "OTHER",
      counterpartyName: "تمويل خزينة",
      voucherDate: TEST_MONTH_END,
      description: "تمويل خزينة الفرع الرئيسي",
      createdBy: OWNER.userId,
    });
    const receiptId = Number((res as { insertId: number }).insertId);
    const src = {
      roleDebits: { TREASURY_CASH: "10000000.00" },
      roleCredits: { CAPITAL: "10000000.00" },
    };
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      branchId: BRANCH_MAIN,
      receiptId,
      amount: money("10000000.00"),
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      entryDate: TEST_MONTH_END,
      dedupeKey: "TEST:FUND:MAIN:1",
      notes: "تمويل افتتاحي",
      createdBy: OWNER.userId,
      paymentMethod: "CASH",
      postingIntent: createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        signedPostingLines("TREASURY_CASH", "CAPITAL", "10000000.00"),
        src,
      ),
      postingSourceComponents: src,
    });
  });

  await updatePayrollLegalSettings(
    {
      ...PAYROLL_LEGAL_DEFAULTS,
      socialSecurityEnabled: false,
      incomeTaxEnabled: false,
      endOfServiceEnabled: false,
    },
    OWNER,
  );
}

describe("multi-branch payroll centralized treasury disbursement & interbranch clearing (DB integration)", () => {
  beforeEach(async () => {
    await seedMultiBranchPayroll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names short branch on per-branch fail, pays centrally with balanced INTERBRANCH_CLEARING, preserves paidAt, and reverses cleanly", async () => {
    await withMonthEndClock(async () => {
      const gen = await generatePayroll(CURRENT_PERIOD, OWNER);
      expect(gen).toBeTruthy();
      const runId = Number(gen!.id);

      // Make employee 103 have net = 0.35 (sub-1 IQD fractional remainder -> 0.00 cash after 250-IQD rounding)
      const emp103Item = gen!.items!.find((it) => Number(it.employeeId) === 103)!;
      await updateItem(Number(emp103Item.id), { deductions: "999.65" }, OWNER);

      await approveRun(runId, OWNER);

      // 1) Default per-branch pay fails closed naming Branch 2 and revealing 0.00 vs 1500000.00
      await expect(
        payRun(runId, OWNER, { paymentMethod: "CASH", cashBucket: "TREASURY" }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringMatching(/فرع «فرع المبيعات» \(#2\).*0\.00 د\.ع.*1500000\.00 د\.ع/),
      });

      // 2) Centralized pay from Main Branch (payingBranchId: 1) succeeds atomically
      const paid = await payRun(runId, OWNER, {
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        payingBranchId: BRANCH_MAIN,
        clientRequestId: "central-batch-001",
      });
      expect(paid.status).toBe("paid");
      expect(paid.replayed).toBe(false);
      // 2 physical cash receipts (emp 101: 500k, emp 102: 1.5M); emp 103 (0.35 -> 0 cash) has no receipt,
      // while paidEventIds tracks all 3 settled events for accurate batch printing.
      expect(paid.paidReceiptIds).toHaveLength(2);
      expect(paid.paidEventIds).toHaveLength(3);

      // Both created cash receipts belong to Branch 1 (payingBranchId)
      const createdReceiptIds: number[] = paid.paidReceiptIds.map(Number);
      const createdReceipts = await db()
        .select()
        .from(s.receipts)
        .where(inArray(s.receipts.id, createdReceiptIds));
      expect(createdReceipts.every((r) => Number(r.branchId) === BRANCH_MAIN)).toBe(true);

      // Symmetric INTERBRANCH_CLEARING entries exist on Branch 2 (OUT) and Branch 1 (IN) for 1,500,000.00
      const ibEntries = await db()
        .select()
        .from(s.accountingEntries)
        .where(like(s.accountingEntries.dedupeKey, "PAYROLL:IB-SAL-%"));
      expect(ibEntries).toHaveLength(2);
      const outEntry = ibEntries.find((e) => e.dedupeKey?.startsWith("PAYROLL:IB-SAL-OUT:"))!;
      const inEntry = ibEntries.find((e) => e.dedupeKey?.startsWith("PAYROLL:IB-SAL-IN:"))!;
      expect(Number(outEntry.branchId)).toBe(BRANCH_SALES);
      expect(Number(inEntry.branchId)).toBe(BRANCH_MAIN);
      expect(money(outEntry.amount).toFixed(2)).toBe("1500000.00");
      expect(money(inEntry.amount).toFixed(2)).toBe("1500000.00");

      // OFF-mode branch balance sheet must reflect interbranch dueFrom/dueTo symmetrically
      const mainPosAfterPay = await getFinancialPosition({ branchId: BRANCH_MAIN });
      const salesPosAfterPay = await getFinancialPosition({ branchId: BRANCH_SALES });
      expect(money(mainPosAfterPay.dueFromBranches).toFixed(2)).toBe("1500000.00");
      expect(money(mainPosAfterPay.dueToBranches).toFixed(2)).toBe("0.00");
      expect(money(salesPosAfterPay.dueFromBranches).toFixed(2)).toBe("0.00");
      expect(money(salesPosAfterPay.dueToBranches).toFixed(2)).toBe("1500000.00");

      // Employee payment snapshots expose employeeBranchId=2 and payingBranchId=1 for emp 102
      const runDetail = await getRun(runId);
      expect(runDetail).not.toBeNull();
      const emp102Snap = runDetail!.employeePaymentSnapshots.find((sn) => sn.employeeId === 102)!;
      expect(emp102Snap.employeeBranchId).toBe(BRANCH_SALES);
      expect(emp102Snap.payingBranchId).toBe(BRANCH_MAIN);
      expect(emp102Snap.active).toBe(true);

      // Payslips (getMyPayslip + listMyPayslips) report non-null paidAt for BOTH centralized emp 102 AND zero-rounded emp 103
      const slip102 = await getMyPayslip(12, runId);
      expect(slip102.item.paidAt).not.toBeNull();
      const list102 = await listMyPayslips(12);
      expect(list102[0]?.paidAt).not.toBeNull();

      const slip103 = await getMyPayslip(13, runId);
      expect(slip103.item.paidAt).not.toBeNull();
      const list103 = await listMyPayslips(13);
      expect(list103[0]?.paidAt).not.toBeNull();

      // 3) Return emp 102's centralized payment -> cash returns IN to Branch 1 & reverses INTERBRANCH_CLEARING
      const retRes = await returnSalaryPayment(
        {
          accountingEventId: emp102Snap.eventId,
          reason: "إعادة اختبار لصرف مركزي بين الفروع",
          cashBucket: "TREASURY",
        },
        OWNER,
      );
      expect(retRes.replayed).toBe(false);
      expect(retRes.receiptId).not.toBeNull();

      const [returnReceipt] = await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, retRes.receiptId!));
      expect(Number(returnReceipt!.branchId)).toBe(BRANCH_MAIN);
      expect(returnReceipt!.direction).toBe("IN");
      expect(money(returnReceipt!.amount).toFixed(2)).toBe("1500000.00");

      // Reversal INTERBRANCH_CLEARING entries: total 4 (2 forward + 2 reversal)
      const allIbEntries = await db()
        .select()
        .from(s.accountingEntries)
        .where(like(s.accountingEntries.dedupeKey, "PAYROLL:IB-SAL-%"));
      expect(allIbEntries).toHaveLength(4);

      // OFF-mode branch balance sheet interbranch balances return to 0.00 after reversal
      const mainPosAfterReturn = await getFinancialPosition({ branchId: BRANCH_MAIN });
      const salesPosAfterReturn = await getFinancialPosition({ branchId: BRANCH_SALES });
      expect(money(mainPosAfterReturn.dueFromBranches).toFixed(2)).toBe("0.00");
      expect(money(mainPosAfterReturn.dueToBranches).toFixed(2)).toBe("0.00");
      expect(money(salesPosAfterReturn.dueFromBranches).toFixed(2)).toBe("0.00");
      expect(money(salesPosAfterReturn.dueToBranches).toFixed(2)).toBe("0.00");

      // Obligation on Branch 2 is restored to OPEN with 1,500,000.00 and run reopens to approved
      const reopenedRun = await getRun(runId);
      expect(reopenedRun).not.toBeNull();
      expect(reopenedRun!.status).toBe("approved");
      const emp102Ob = reopenedRun!.obligations.find(
        (o) => Number(o.employeeId) === 102 && o.kind === "SALARY_NET",
      )!;
      expect(emp102Ob.status).toBe("OPEN");
      expect(money(emp102Ob.remainingAmount).toFixed(2)).toBe("1500000.00");

      // 4) Re-pay emp 102 centrally, then exercise itemRemediation CASH_RETURNED on centralized payment
      const emp102Item = reopenedRun!.items.find((it) => Number(it.employeeId) === 102)!;
      const repaid = await payRun(runId, OWNER, {
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        payingBranchId: BRANCH_MAIN,
        itemIds: [Number(emp102Item.id)],
        clientRequestId: "central-repay-002",
      });
      expect(repaid.status).toBe("paid");
      expect(repaid.paidReceiptIds).toHaveLength(1);

      const remRes = await reverseOrAdjustPaidPayrollItem(
        OWNER,
        {
          runId,
          itemId: Number(emp102Item.id),
          mode: "CASH_RETURNED",
          reason: "معالجة تصحيحية لبند مصروف مركزياً",
          cashBucket: "TREASURY",
          clientRequestId: "remediate-central-003",
        },
      );
      expect(remRes.replayed).toBe(false);
      expect(remRes.returnReceiptId).not.toBeNull();
      const [remReceipt] = await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, remRes.returnReceiptId!));
      expect(Number(remReceipt!.branchId)).toBe(BRANCH_MAIN);
      expect(remReceipt!.direction).toBe("IN");

      // Verify obligation on Branch 2 is now REVERSED
      const [revOb] = await db()
        .select()
        .from(s.payrollObligations)
        .where(
          and(
            eq(s.payrollObligations.runId, runId),
            eq(s.payrollObligations.employeeId, 102),
            eq(s.payrollObligations.kind, "SALARY_NET"),
          ),
        );
      expect(revOb?.status).toBe("REVERSED");
    });
  });
});
