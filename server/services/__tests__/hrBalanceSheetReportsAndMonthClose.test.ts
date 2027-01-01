import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import {
  prepareDoubleEntryShadowOpening,
  startDoubleEntryShadow,
} from "../accounting/doubleEntrySettings";
import {
  ACTIVATION_REQUIRED_ACCOUNT_ROLES,
  POSTING_POLICY_HASH,
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import {
  approveStatutoryProfile,
  createStatutoryProfile,
  replaceStatutoryAccounts,
  replaceStatutoryMappings,
} from "../accounting/statutoryAccounting";
import { cancelAdvance } from "../advances";
import { requestAndDisburseEmployeeLoan } from "../employeeLoanService";
import { baghdadToday } from "../businessDay";
import {
  assignEmployeeCustody,
  returnEmployeeCustody,
} from "../employeeCustodyService";
import { postEntry } from "../ledgerService";
import { money, toDateStr } from "../money";
import { notifyUpcomingPayrollDue } from "../morningPushScheduler";
import {
  reverseOrAdjustPaidPayrollItem,
  reversePayrollItemTx,
} from "../payroll/itemRemediation";
import {
  getPayrollFinancialLedger,
  getRun,
  listRuns,
} from "../payroll/queries";
import {
  PAYROLL_LEGAL_DEFAULTS,
  updatePayrollLegalSettings,
} from "../payrollLegalService";
import { approveRun, generatePayroll, payRun } from "../payrollService";
import { reconcileDoubleEntry } from "../reconcileService";
import { getMonthCloseReadiness } from "../reports/monthCloseReadiness";
import {
  getFinancialPosition,
  plSnapshot,
} from "../reportsFinancialService";
import { getHrChanges, getLeaveBalances, getPayrollSummary } from "../reportsHrService";
import { openShift } from "../shiftService";
import { withTx } from "../tx";
import { previewZakatWorksheet } from "../zakatSadaqah/zakatService";
import { truncateTables } from "./__testUtils__";

process.env.JWT_SECRET ??= "hr-task-2-test-secret-minimum-32-chars-ok!!";

const BRANCH_MAIN = 1;
const BRANCH_SALES = 2;
const OWNER = {
  userId: 1,
  branchId: BRANCH_MAIN,
  role: "admin" as const,
  isOwner: true,
};
const MAKER = {
  userId: 2,
  branchId: BRANCH_MAIN,
  role: "manager" as const,
  isOwner: false,
};
const SALES_MANAGER = {
  userId: 3,
  branchId: BRANCH_SALES,
  role: "manager" as const,
  isOwner: false,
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

const ALL_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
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

function accountTypeForRole(
  role: string,
): "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE" {
  if (
    role === "CASH" ||
    role === "TREASURY_CASH" ||
    role === "CARD_BANK" ||
    role === "PAYMENT_WALLET" ||
    role === "EMPLOYEE_ADVANCES" ||
    role === "AR" ||
    role === "LOAN_RECEIVABLE" ||
    role.startsWith("EXCHANGE_WALLET") ||
    role.startsWith("EXCHANGE_RECEIVABLE")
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

async function seedStatutoryProfile() {
  const observedRoles = await db()
    .selectDistinct({ role: s.journalLines.role })
    .from(s.journalLines);
  const current = await db().select().from(s.accounts);
  const existingRoles = new Set(
    current
      .map((row) => row.systemRole)
      .filter((role): role is string => Boolean(role)),
  );
  const missingRoles = observedRoles
    .map((row) => row.role)
    .filter((role) => !existingRoles.has(role));
  if (missingRoles.length > 0) {
    await db().insert(s.accounts).values(
      missingRoles.map((role, idx) => ({
        code: `ACC-OBS-${idx + 1}`,
        name: role,
        type: accountTypeForRole(role),
        systemRole: role,
        isActive: true,
      })),
    );
  }
  const internal = await db()
    .select()
    .from(s.accounts)
    .where(eq(s.accounts.isActive, true));
  await withTx(async (tx) => {
    const { id: profileId } = await createStatutoryProfile(
      tx,
      {
        profileKey: "HR_TASK2_STAT",
        version: 1,
        name: "دليل اختبار الميزانية والتقارير",
        authorityReference: "REF-HR-T2",
        effectiveFrom: "2026-01-01",
      },
      OWNER.userId,
    );
    await replaceStatutoryAccounts(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        code: `ST-${idx + 1}`,
        name: `نظامي ${acc.name}`,
        type: acc.type,
        normalBalance:
          acc.type === "ASSET" || acc.type === "EXPENSE"
            ? ("DEBIT" as const)
            : ("CREDIT" as const),
      })),
    );
    const statRows = await tx
      .select()
      .from(s.statutoryAccounts)
      .where(eq(s.statutoryAccounts.profileId, profileId));
    await replaceStatutoryMappings(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        internalAccountId: Number(acc.id),
        statutoryAccountId: Number(statRows[idx]!.id),
      })),
      OWNER.userId,
    );
    await approveStatutoryProfile(
      tx,
      {
        profileId,
        accountantName: "محاسب قانوني",
        approvalReference: "STAT-T2-001",
      },
      OWNER.userId,
    );
  });
}

async function resetAndSeed() {
  await truncateTables([
    "auditLogs",
    "appNotifications",
    "webPushOutbox",
    "pushDailyClaim",
    "journalLines",
    "journalEntries",
    "statutoryAccountMappings",
    "statutoryAccounts",
    "statutoryAccountingProfiles",
    "terminationAdvanceAllocations",
    "employeeTerminations",
    "employeePromotions",
    "leaveRequests",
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
    "employeeAdvanceHistoricalRecoveries",
    "employeeAdvanceRepaymentAllocations",
    "employeeAdvanceRepaymentRequests",
    "advanceSettlements",
    "employeeLoanRequests",
    "employeeSpotBonuses",
    "employeeCustody",
    "employeeAdvances",
    "cashCustodyCounts",
    "cashDailyReconciliations",
    "accountingEntries",
    "idempotencyKeys",
    "doubleEntrySettings",
    "expenses",
    "receipts",
    "voucherCategories",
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
    {
      id: BRANCH_MAIN,
      name: "الفرع الرئيسي",
      code: "MAIN",
      type: "MAIN",
      isActive: true,
    },
    {
      id: BRANCH_SALES,
      name: "فرع المبيعات",
      code: "SALES",
      type: "SALES",
      isActive: true,
    },
  ]);

  await runner.insert(s.users).values([
    {
      id: OWNER.userId,
      openId: "t2-owner-1",
      name: "المالك العام",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: MAKER.userId,
      openId: "t2-maker-2",
      name: "مدير الفرع الرئيسي",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: SALES_MANAGER.userId,
      openId: "t2-sales-mgr-3",
      name: "مدير فرع المبيعات",
      role: "manager",
      branchId: BRANCH_SALES,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 4,
      openId: "t2-emp-active-4",
      name: "أحمد الموظف النشط",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 5,
      openId: "t2-emp-rev-5",
      name: "زيد الموظف المعكوس",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: 6,
      openId: "t2-emp-inactive-6",
      name: "سالم المعطل",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: false,
      loginMethod: "local",
    },
  ]);

  await runner.insert(s.accounts).values(
    ALL_ROLES.map((role, index) => ({
      code: `ACC-${index + 1}`,
      name: role,
      type: accountTypeForRole(role),
      systemRole: role,
      isActive: true,
    })),
  );

  await runner.insert(s.voucherCategories).values([
    {
      id: 11,
      name: "إيراد متنوع",
      direction: "IN",
      postingRole: "OTHER_REVENUE",
      isActive: true,
    },
    {
      id: 12,
      name: "قروض حسنة للغير",
      direction: "OUT",
      postingRole: "LOAN_RECEIVABLE",
      isActive: true,
    },
  ]);

  await runner.insert(s.employees).values([
    {
      id: 10,
      userId: 4,
      branchId: BRANCH_MAIN,
      firstName: "أحمد",
      lastName: "النشط",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 11,
      userId: 5,
      branchId: BRANCH_MAIN,
      firstName: "زيد",
      lastName: "المعكوس",
      payType: "monthly",
      salary: "666680.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
  ]);

  await updatePayrollLegalSettings(
    {
      ...PAYROLL_LEGAL_DEFAULTS,
      socialSecurityEnabled: true,
      socialSecurityEmployeeRate: "5",
      socialSecurityEmployerRate: "12",
      incomeTaxEnabled: true,
      incomeTaxBrackets: [{ upTo: null, rate: "2" }],
      incomeTaxExemption: "0",
      endOfServiceEnabled: true,
      endOfServiceDaysPerYear: "30",
    },
    OWNER as never,
  );

  // Fund treasury cleanly
  await withTx(async (tx) => {
    const [res] = await tx.insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      direction: "IN",
      amount: "20000000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: OWNER.userId,
      approvedAt: new Date("2026-07-01T09:00:00.000Z"),
      referenceNumber: "TF-T2-SEED-1",
      description: "تمويل خزينة افتتاحي",
      createdBy: OWNER.userId,
      createdAt: new Date("2026-07-01T09:00:00.000Z"),
    });
    const source: PostingSourceComponents = {
      roleDebits: { TREASURY_CASH: "20000000.00" },
      roleCredits: { CAPITAL: "20000000.00" },
    };
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      branchId: BRANCH_MAIN,
      receiptId: res.insertId,
      amount: money("20000000.00"),
      entryDate: new Date("2026-07-01T09:00:00.000Z"),
      dedupeKey: "TF:T2:SEED:1",
      notes: "تمويل خزينة افتتاحي",
      createdBy: OWNER.userId,
      postingIntent: createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        [
          debitLine("TREASURY_CASH", "20000000.00"),
          creditLine("CAPITAL", "20000000.00"),
        ],
        source,
      ),
      postingSourceComponents: source,
    });
  });
}

describe("Task 2: Historical Balance Sheet (asOf), Waiver/Custody/Rounding P&L, shadowOpening, monthCloseReadiness, Zakat, HR Reports & Push", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("(a) reversing 1 employee's payroll item in a 2-employee run preserves the 2nd employee's obligations on getFinancialPosition({ asOf }) and before shadowStartedAt", async () => {
    const run = await generatePayroll("2026-07", MAKER as never);
    const approved = await approveRun(Number(run.id), OWNER as never);
    const itemEmp10 = approved!.items!.find((i) => Number(i.employeeId) === 10)!;
    const itemEmp11 = approved!.items!.find((i) => Number(i.employeeId) === 11)!;

    // Reverse ONLY employee 11's unpaid item
    await withTx((tx) =>
      reversePayrollItemTx(
        tx,
        {
          runId: Number(run.id),
          itemId: Number(itemEmp11.id),
          mode: "CASH_RETURNED",
          reason: "عكس استحقاق موظف واحد للاختبار",
          returnedAt: "2026-07-31",
          clientRequestId: "rev-emp-11-only",
        },
        OWNER,
      ),
    );

    const bsOff = await getFinancialPosition({
      branchId: BRANCH_MAIN,
      asOf: "2026-07-31",
      verify: false,
    });
    // Employee 10 (salary 1,000,000: SS emp 50,000, SS empr 120,000, tax 20,000, EOS 83,300, net 930,000) MUST remain intact!
    expect(bsOff.accruedSalaryLiability).toBe(money(itemEmp10.net).toFixed(2));
    expect(bsOff.payrollTaxPayable).toBe(money(itemEmp10.incomeTax).toFixed(2));
    expect(bsOff.socialSecurityPayable).toBe(
      money(itemEmp10.socialSecurityEmployee)
        .plus(money(itemEmp10.socialSecurityEmployer))
        .toFixed(2),
    );
    expect(bsOff.eosProvision).toBe(
      money(itemEmp10.endOfServiceAccrual).toFixed(2),
    );
    expect(Number(bsOff.accruedSalaryLiability)).toBeGreaterThan(0);
    expect(Number(bsOff.payrollTaxPayable)).toBeGreaterThan(0);
    expect(Number(bsOff.socialSecurityPayable)).toBeGreaterThan(0);
    expect(Number(bsOff.eosProvision)).toBeGreaterThan(0);

    // Now simulate SHADOW mode started AFTER 2026-07-31 (e.g. 2026-09-01):
    // querying historical asOf="2026-07-31" prior to shadowStartedAt MUST NOT zero out historical balances!
    await db()
      .insert(s.doubleEntrySettings)
      .values({
        id: 1,
        mode: "SHADOW",
        shadowCycleId: "shadow-later-cycle-2026-09",
        shadowStartedAt: new Date("2026-09-01T00:00:00.000Z"),
      })
      .onDuplicateKeyUpdate({
        set: {
          mode: "SHADOW",
          shadowCycleId: "shadow-later-cycle-2026-09",
          shadowStartedAt: new Date("2026-09-01T00:00:00.000Z"),
        },
      });

    const bsShadowHistorical = await getFinancialPosition({
      branchId: BRANCH_MAIN,
      asOf: "2026-07-31",
      verify: false,
    });
    expect(bsShadowHistorical.accruedSalaryLiability).toBe(
      bsOff.accruedSalaryLiability,
    );
    expect(bsShadowHistorical.payrollTaxPayable).toBe(bsOff.payrollTaxPayable);
    expect(bsShadowHistorical.socialSecurityPayable).toBe(
      bsOff.socialSecurityPayable,
    );
    expect(bsShadowHistorical.eosProvision).toBe(bsOff.eosProvision);
  });

  it("(b) cancelling an advance sets cancelledAt (historical asOf respects cancelledAt over mutated updatedAt), prevents silent postEntry skip on missing source entry, and shadowOpening ignores CANCELLED/PENDING receipts", async () => {
    await openShift(
      { branchId: BRANCH_MAIN, openingBalance: "1000000.00", shiftType: "RETAIL" },
      OWNER as never,
    );
    // 1. Grant an advance on 2026-07-05, reverse its voucher, and cancel it on 2026-07-20
    const disbursed = await withMonthEndClock(() =>
      requestAndDisburseEmployeeLoan(
        OWNER as never,
        {
          employeeId: 10,
          branchId: BRANCH_MAIN,
          amount: "80000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          clientRequestId: "t2-adv-cancel-test-1",
        },
        "payroll.advanceGrant",
      ),
    );
    const adv = {
      id: Number(disbursed.advanceId),
      receiptId: Number(disbursed.receiptId),
    };
    const [advReceipt] = await db()
      .select({ shiftId: s.receipts.shiftId })
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(adv.receiptId)));
    const activeShiftId = Number(advReceipt.shiftId);
    await db()
      .update(s.employeeAdvances)
      .set({ grantedAt: new Date("2026-07-05T10:00:00.000Z") })
      .where(eq(s.employeeAdvances.id, Number(adv.id)));
    await db()
      .update(s.receipts)
      .set({ status: "REVERSED" })
      .where(eq(s.receipts.id, Number(adv.receiptId)));
    await db().insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      shiftId: activeShiftId,
      direction: "IN",
      amount: "80000.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "ADV-REV-COUNTER-1",
      createdBy: OWNER.userId,
      createdAt: new Date("2026-07-20T11:55:00.000Z"),
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-20T12:00:00.000Z"));
    await cancelAdvance(
      { advanceId: Number(adv.id), reason: "إلغاء سلفة بعد عكس السند" },
      OWNER as never,
    );
    vi.useRealTimers();

    const [cancelledRow] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv.id)));
    expect(cancelledRow.status).toBe("CANCELLED");
    expect(cancelledRow.cancelledAt).toBeInstanceOf(Date);
    expect(cancelledRow.cancelledAt?.toISOString().slice(0, 10)).toBe(
      "2026-07-20",
    );

    // Mutate updatedAt to an EARLIER date (2026-07-06) to prove cancelledAt is authoritative over updatedAt!
    await db().execute(
      sql`UPDATE employeeAdvances SET updatedAt = '2026-07-06 08:00:00' WHERE id = ${Number(adv.id)}`,
    );

    const beforeCancel = await getFinancialPosition({
      branchId: BRANCH_MAIN,
      asOf: "2026-07-15",
      verify: false,
    });
    expect(beforeCancel.employeeAdvanceReceivable).toBe("80000.00");

    const afterCancel = await getFinancialPosition({
      branchId: BRANCH_MAIN,
      asOf: "2026-07-20",
      verify: false,
    });
    expect(afterCancel.employeeAdvanceReceivable).toBe("0.00");

    // 2. Non-cash custody advance whose source accountingEntry is missing MUST NOT silently skip postEntry!
    const [orphanAdv] = await db()
      .insert(s.employeeAdvances)
      .values({
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "80000.00",
        remaining: "80000.00",
        sourceType: "OTHER_DEDUCTION",
        payrollPeriod: null,
        status: "ACTIVE",
        receiptId: null,
        note: "استقطاع تعويض عهدة مفقودة: جهاز اختبار (#999999)",
        createdBy: OWNER.userId,
      })
      .$returningId();

    await expect(
      cancelAdvance(
        { advanceId: Number(orphanAdv.id), reason: "محاولة إعفاء بلا قيد مصدر" },
        OWNER as never,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 3. shadowOpening ignores FAILED, PENDING, and REJECTED receipts even when approvalStatus='APPROVED'
    await db().insert(s.receipts).values([
      {
        branchId: BRANCH_MAIN,
        direction: "IN",
        amount: "555000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "FAILED",
        approvalStatus: "APPROVED",
        referenceNumber: "GHOST-FAILED-1",
        createdBy: OWNER.userId,
        createdAt: new Date("2026-07-10T10:00:00.000Z"),
      },
      {
        branchId: BRANCH_MAIN,
        direction: "IN",
        amount: "444000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "PENDING",
        approvalStatus: "APPROVED",
        referenceNumber: "GHOST-PENDING-1",
        createdBy: OWNER.userId,
        createdAt: new Date("2026-07-10T10:00:00.000Z"),
      },
      {
        branchId: BRANCH_MAIN,
        direction: "IN",
        amount: "333000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        status: "COMPLETED",
        approvalStatus: "REJECTED",
        referenceNumber: "GHOST-REJECTED-1",
        createdBy: OWNER.userId,
        createdAt: new Date("2026-07-10T10:00:00.000Z"),
      },
      {
        branchId: BRANCH_MAIN,
        shiftId: activeShiftId,
        direction: "IN",
        amount: "222000.00",
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        status: "PENDING",
        approvalStatus: "APPROVED",
        referenceNumber: "GHOST-DRAWER-PENDING-1",
        createdBy: OWNER.userId,
        createdAt: new Date("2026-07-10T10:00:00.000Z"),
      },
    ]);

    const prep = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: [],
      now: new Date("2026-07-25T10:00:00.000Z"),
    });
    const treasuryLine = prep.preview.lines.find(
      (l) => l.role === "TREASURY_CASH" && l.branchId === BRANCH_MAIN,
    );
    const drawerLine = prep.preview.lines.find(
      (l) => l.role === "CASH" && l.branchId === BRANCH_MAIN,
    );
    // 20,000,000 seed - 1,000,000 shift opening float = 19,000,000 treasury + 1,000,000 drawer (never 555k/444k/333k!)
    expect(treasuryLine?.debit).toBe("19000000.00");
    expect(drawerLine?.debit).toBe("1000000.00");
  });

  it("(c) CUSTODY_LOSS, CUSTODY_LOSS_WAIVER, PAYROLL_RECEIVABLE_WAIVER, and 250 IQD payroll cash rounding appear in ProfitLoss (OFF & SHADOW) with 0.00 reconcileDoubleEntry & ACTIVE parity", async () => {
    const todayYmd = baghdadToday();
    const currentPeriod = todayYmd.slice(0, 7);
    const [yr, mo] = currentPeriod.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yr!, mo!, 0)).getUTCDate();
    const monthStart = `${currentPeriod}-01`;
    const monthEnd = `${currentPeriod}-${String(lastDay).padStart(2, "0")}`;
    const prevDate = new Date(Date.UTC(yr!, mo! - 2, 1));
    const prevPeriod = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, "0")}`;
    const reportFrom = `${prevPeriod}-01`;

    // Start SHADOW cleanly so every transaction writes both accountingEntries and journalEntries
    await seedStatutoryProfile();
    const prep0 = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: [],
    });
    const prep = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: prep0.preview.branchTotals
        .filter((bt) => !money(bt.difference).isZero())
        .map((bt) => ({
          branchId: bt.branchId,
          role: "CAPITAL" as const,
          debit: money(bt.difference).lt(0)
            ? money(bt.difference).abs().toFixed(2)
            : "0.00",
          credit: money(bt.difference).gt(0)
            ? money(bt.difference).toFixed(2)
            : "0.00",
        })),
    });
    await withTx((tx) =>
      startDoubleEntryShadow(tx, {
        actorId: OWNER.userId,
        preparationToken: prep.preparationToken,
        expectedOpeningHash: prep.preview.openingHash,
        allocations: prep.preview.manualAllocations,
        auditContext: {
          user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
          req: { headers: {}, ip: "127.0.0.1" },
        } as never,
      }),
    );

    // 1. CUSTODY_LOSS (100,000) + full CUSTODY_LOSS_WAIVER on a second custody (40,000 -> net +100,000 revenue)
    const cust1 = await assignEmployeeCustody(MAKER, {
      employeeId: 10,
      itemType: "DEVICE",
      itemName: "جهاز لوحي أول",
      handoverDate: monthStart,
    });
    await returnEmployeeCustody(MAKER, {
      id: Number(cust1.id),
      actualReturnDate: todayYmd,
      status: "LOST",
      damageAmount: "100000.00",
    });

    const cust2 = await assignEmployeeCustody(MAKER, {
      employeeId: 10,
      itemType: "TOOL",
      itemName: "أداة قياس ثانية",
      handoverDate: monthStart,
    });
    const loss2 = await returnEmployeeCustody(MAKER, {
      id: Number(cust2.id),
      actualReturnDate: todayYmd,
      status: "DAMAGED",
      damageAmount: "40000.00",
    });
    await cancelAdvance(
      {
        advanceId: Number(loss2.advanceId),
        reason: "إعفاء تلف غير متعمد معتمد",
      },
      OWNER as never,
    );

    // 2. Payroll Run with 250 IQD cash rounding + CONVERT_TO_RECEIVABLE + PAYROLL_RECEIVABLE_WAIVER
    // Employee 11 has salary 666,680 -> SS 5% = 33,334, Tax 2% = 13,333.60, Net = 620,012.40 -> Cash rounded to 620,000.00 (-12.40 rounding diff!)
    const run = await generatePayroll(prevPeriod, MAKER as never);
    await approveRun(Number(run.id), OWNER as never);
    const paid = await payRun(Number(run.id), OWNER as never, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: todayYmd,
    });
    const item11 = paid!.items!.find((i) => Number(i.employeeId) === 11)!;

    // Convert Employee 11's paid item to receivable, then waive that receivable!
    const rev11 = await reverseOrAdjustPaidPayrollItem(OWNER, {
      runId: Number(run.id),
      itemId: Number(item11.id),
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل راتب مدفوع إلى ذمة موظف للاختبار",
      returnedAt: todayYmd,
      clientRequestId: "conv-rec-emp11",
    });
    expect(rev11.receivableAdvanceId).toBeGreaterThan(0);

    await cancelAdvance(
      {
        advanceId: Number(rev11.receivableAdvanceId),
        reason: "إعفاء مالك من ذمة استرداد الراتب",
      },
      OWNER as never,
    );

    // Check SHADOW LEGACY_DERIVED P&L across [reportFrom, monthEnd]
    const expectedRounding = (paid!.employeePaymentSnapshots ?? []).reduce(
      (sum, snap) => sum.plus(money(snap.signedDifference ?? 0)),
      money(0),
    );
    expect(expectedRounding.isZero()).toBe(false);

    const plShadow = await plSnapshot(reportFrom, monthEnd, BRANCH_MAIN);
    expect(plShadow.accountingBasis).toBe("LEGACY_DERIVED");
    // Revenue = +100,000 (cust1) + 40,000 (cust2) - 40,000 (cust2 waiver) = 100,000.00
    expect(money(plShadow.revenue).toFixed(2)).toBe("100000.00");
    expect(
      plShadow.expenseLines.find((l) => l.key === "PAYROLL_RECEIVABLE_WAIVER")
        ?.amount,
    ).toBe(money(item11.net).toFixed(2));
    expect(
      plShadow.expenseLines.find((l) => l.key === "CASH_ROUNDING_DIFF")?.amount,
    ).toBe(expectedRounding.toFixed(2));

    // Verify 0.00 reconcileDoubleEntry drift across ALL roles in BOTH prevPeriod & currentPeriod!
    for (const m of [prevPeriod, currentPeriod]) {
      const recon = await reconcileDoubleEntry({
        month: m,
        branchId: BRANCH_MAIN,
      });
      expect(recon.ok).toBe(true);
      expect(recon.drift).toBe("0.00");
      expect(recon.gapCount).toBe(0);
      expect(recon.missingCount).toBe(0);
      expect(recon.sourceMismatchCount).toBe(0);
    }

    // Switch to OFF and verify identical P&L
    const [deBefore] = await db()
      .select()
      .from(s.doubleEntrySettings)
      .where(eq(s.doubleEntrySettings.id, 1));
    await db()
      .update(s.doubleEntrySettings)
      .set({ mode: "OFF" })
      .where(eq(s.doubleEntrySettings.id, 1));
    const plOff = await plSnapshot(reportFrom, monthEnd, BRANCH_MAIN);
    expect(plOff.revenue).toBe(plShadow.revenue);
    expect(plOff.totalExpenses).toBe(plShadow.totalExpenses);
    expect(plOff.netProfit).toBe(plShadow.netProfit);

    // Switch to ACTIVE and verify 0.00 P&L parity with OFF & SHADOW!
    await db()
      .update(s.doubleEntrySettings)
      .set({
        mode: "ACTIVE",
        shadowCycleId: deBefore.shadowCycleId,
        policyApprovalReference: "POL-T2-ACTIVE",
        policyApprovalPolicyHash: POSTING_POLICY_HASH,
        policyApprovalCycleId: deBefore.shadowCycleId,
        policyApprovalOpeningHash: prep.preview.openingHash,
        policyAccountantName: "محاسب",
        policyApprovedAt: new Date(),
        policyApprovedBy: OWNER.userId,
      })
      .where(eq(s.doubleEntrySettings.id, 1));
    const plActive = await plSnapshot(reportFrom, monthEnd, BRANCH_MAIN);
    expect(plActive.accountingBasis).toBe("DOUBLE_ENTRY_ACTIVE");
    expect(money(plActive.revenue).toFixed(2)).toBe(
      money(plShadow.revenue).toFixed(2),
    );
    expect(money(plActive.totalExpenses).toFixed(2)).toBe(
      money(plShadow.totalExpenses).toFixed(2),
    );
    expect(money(plActive.netProfit).toFixed(2)).toBe(
      money(plShadow.netProfit).toFixed(2),
    );
  });

  it("(d) marks reversed items in getRun/listRuns, excludes reversed/cancelled from getPayrollSummary & notifyPayrollUsers, fixes financialLedger period filter, monthCloseReadiness HR blockers, Zakat HR working capital, branch push isolation, and UI money/ledger guards", async () => {
    await openShift(
      { branchId: BRANCH_MAIN, openingBalance: "1000000.00", shiftType: "RETAIL" },
      OWNER as never,
    );
    // 1. Create August 2026 payroll run, approve, pay in September 2026, and reverse employee 11
    await withMonthEndClock(() =>
      requestAndDisburseEmployeeLoan(
        OWNER as never,
        {
          employeeId: 11,
          branchId: BRANCH_MAIN,
          amount: "50000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          clientRequestId: "t2-adv-aug-emp11-1",
        },
        "payroll.advanceGrant",
      ),
    );
    await db()
      .update(s.employeeAdvances)
      .set({ sourceType: "SALARY_ADVANCE", payrollPeriod: "2026-08" });

    const augRun = await generatePayroll("2026-08", MAKER as never);
    const augApproved = await approveRun(Number(augRun.id), OWNER as never);
    const paidAug = await payRun(Number(augRun.id), OWNER as never, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-09-02",
    });
    const augItem10 = paidAug!.items!.find((i) => Number(i.employeeId) === 10)!;
    const augItem11 = paidAug!.items!.find((i) => Number(i.employeeId) === 11)!;

    await reverseOrAdjustPaidPayrollItem(OWNER, {
      runId: Number(augRun.id),
      itemId: Number(augItem11.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس راتب زيد بعد إرجاع النقد",
      returnedAt: "2026-09-03",
      clientRequestId: "rev-aug-emp11-cash",
    });

    const runView = (await getRun(Number(augRun.id)))!;
    const viewItem10 = runView.items.find((i) => Number(i.id) === Number(augItem10.id))!;
    const viewItem11 = runView.items.find((i) => Number(i.id) === Number(augItem11.id))!;
    expect((viewItem10 as { isReversed?: boolean }).isReversed).toBe(false);
    expect((viewItem11 as { isReversed?: boolean }).isReversed).toBe(true);

    const listedRuns = await listRuns();
    const listedAug = listedRuns.find((r) => Number(r.id) === Number(augRun.id))!;
    expect(
      (listedAug as { activeEmployeeCount?: number }).activeEmployeeCount,
    ).toBe(1);
    expect((listedAug as { activeTotalNet?: string }).activeTotalNet).toBe(
      money(augItem10.net).toFixed(2),
    );

    // getPayrollSummary excludes reversed item's gross, net, and advanceDeduction
    const summary = await getPayrollSummary({ period: "2026-08" });
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]?.employees).toBe(1);
    expect(summary.rows[0]?.net).toBe(money(augItem10.net).toFixed(2));
    expect(summary.rows[0]?.totalAdvanceDeduction).toBe("0.00");

    // getPayrollFinancialLedger({ period: "2026-08" }) includes August run paid in September!
    const augLedger = await getPayrollFinancialLedger({ period: "2026-08" });
    expect(
      augLedger.some((row) => Number(row.runId) === Number(augRun.id)),
    ).toBe(true);

    // getLeaveBalances & getHrChanges support branchId isolation
    await db().insert(s.employees).values({
      id: 25,
      userId: 6,
      branchId: BRANCH_SALES,
      firstName: "موظف",
      lastName: "المبيعات",
      payType: "monthly",
      salary: "500000.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    });
    await db().insert(s.employeePromotions).values([
      {
        employeeId: 10,
        fromTitle: "موظف",
        toTitle: "مشرف",
        effectiveDate: "2026-08-10",
        status: "approved",
      },
      {
        employeeId: 25,
        fromTitle: "بائع",
        toTitle: "بائع أول",
        effectiveDate: "2026-08-12",
        status: "approved",
      },
    ]);
    const mainChanges = await getHrChanges({ branchId: BRANCH_MAIN });
    expect(mainChanges.promotions).toHaveLength(1);
    const mainLeaves = await getLeaveBalances({ branchId: BRANCH_MAIN });
    expect(mainLeaves.rows.every((r) => r.employeeId !== 25)).toBe(true);

    // 2. notifyPayrollUsers recipients exclude reversed items, terminated employees, and inactive users
    const { listActivePayrollNotificationRecipients } = await import(
      "../payroll/queries"
    );
    const recipients = await listActivePayrollNotificationRecipients(
      Number(augRun.id),
      "paid",
    );
    expect(recipients.map((r: { employeeId: number }) => r.employeeId)).toEqual(
      [10],
    );

    // 3. monthCloseReadiness flags pending terminations, unapplied spot bonuses, unapplied penalties, pending loan requests, and unsettled statutory remittances
    await db().insert(s.employeeTerminations).values({
      employeeId: 25,
      terminationType: "RESIGNATION",
      lastDay: "2026-08-25",
      settlement: "0.00",
      settlementEvidenceNote: "مسودة مخالصة معلقة للاختبار قبل الإقفال",
      zeroAmountsAttested: true,
      status: "pending",
      createdBy: OWNER.userId,
    });
    await db().insert(s.employeeSpotBonuses).values({
      employeeId: 10,
      branchId: BRANCH_MAIN,
      amount: "75000.00",
      reason: "مكافأة معتمدة غير مطبقة",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      approvedById: OWNER.userId,
      approvedAt: new Date("2026-08-15T10:00:00.000Z"),
      createdById: MAKER.userId,
    });
    await db().insert(s.employeePenalties).values({
      employeeId: 10,
      branchId: BRANCH_MAIN,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-AUG-1",
      decisionDate: "2026-08-18",
      reason: "جزاء معتمد غير مطبق",
      deductionDays: "1.00",
      deductionAmount: "30000.00",
      status: "APPROVED",
      approvedById: OWNER.userId,
      approvedAt: new Date("2026-08-18T10:00:00.000Z"),
      createdById: MAKER.userId,
    });
    await db().insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: BRANCH_MAIN,
      amount: "150000.00",
      monthlyDeduction: "150000.00",
      payrollPeriod: "2026-08",
      status: "PENDING",
      createdById: 4,
      createdAt: new Date("2026-08-10T10:00:00.000Z"),
    });

    const readiness = await getMonthCloseReadiness({ month: "2026-08" });
    expect(readiness.blocked).toBe(true);
    const readinessKeys = readiness.items.map((i) => i.key);
    expect(readinessKeys).toEqual(
      expect.arrayContaining([
        "pendingTerminations",
        "unappliedSpotBonuses",
        "unappliedPenalties",
        "pendingLoanRequests",
        "unsettledStatutoryRemittances",
      ]),
    );

    // 4. Zakat working-capital calculation includes active employee advances + payroll statutory liabilities + unaccrued approved spot bonuses, and excludes EOS_PROVISION
    const zakatPreview = await previewZakatWorksheet({
      asOfDate: toDateStr(),
      calendarType: "HIJRI",
      goldPrice24kIqd: "100000.00",
    });
    // Employee 11's 50,000 advance was restored when item 11 was reversed!
    expect(zakatPreview.snapshot.supplierAndEmployeeAdvances).toBe("50000.00");
    // Employee 10's open Tax + SS (emp + empr) + unaccrued APPROVED spot bonus (75,000)
    const expectedHrZakatLiab = money(augItem10.incomeTax)
      .plus(money(augItem10.socialSecurityEmployee))
      .plus(money(augItem10.socialSecurityEmployer))
      .plus(money("75000.00"))
      .toFixed(2);
    expect(zakatPreview.snapshot.accruedSalariesAndPayrollTaxes).toBe(
      expectedHrZakatLiab,
    );
    expect(
      Number(zakatPreview.snapshot.excludedLongTermEosProvision),
    ).toBeGreaterThan(0);
    expect(zakatPreview.snapshot.excludedLongTermEosProvision).toBe(
      money(augItem10.endOfServiceAccrual).toFixed(2),
    );

    // 5. morningPushScheduler branch isolation: obligation in BRANCH_SALES due tomorrow notifies OWNER (admin) & SALES_MANAGER, NEVER MAKER (BRANCH_MAIN manager)!
    await db().delete(s.appNotifications);
    await db().insert(s.payrollObligations).values({
      branchIdSnapshot: BRANCH_SALES,
      kind: "SALARY_NET",
      originalAmount: "500000.00",
      remainingAmount: "500000.00",
      dueDate: "2026-10-02",
      status: "OPEN",
      sourceType: "OPENING_CERTIFICATE",
      sourceKey: "sales-branch-due-only",
    });
    await notifyUpcomingPayrollDue(new Date("2026-10-01T05:00:00.000Z"));
    const pushRows = await db().select().from(s.appNotifications);
    const notifiedUserIds = pushRows.map((n) => Number(n.userId)).sort();
    // OWNER (userId 1) + SALES_MANAGER (userId 3) ONLY — MAKER (userId 2, branch 1) is NOT notified!
    expect(notifiedUserIds).toEqual([OWNER.userId, SALES_MANAGER.userId]);
    const salesManagerNotice = pushRows.find(
      (n) => Number(n.userId) === SALES_MANAGER.userId,
    )!;
    expect(salesManagerNotice.route).not.toBe("/hr/payroll");

    // 6. UI source contracts: HrChangesReport.tsx has zero Number() on settlement/amount, PayrollReport.tsx filters active !== false in printFinancialLedger
    const hrChangesSrc = readFileSync(
      new URL("../../../client/src/pages/HrChangesReport.tsx", import.meta.url),
      "utf8",
    );
    expect(hrChangesSrc).not.toContain("Number(t.settlement)");
    expect(hrChangesSrc).not.toContain("Number(r.amount)");
    expect(hrChangesSrc).not.toContain("parseFloat(");

    const payrollReportSrc = readFileSync(
      new URL("../../../client/src/pages/PayrollReport.tsx", import.meta.url),
      "utf8",
    );
    expect(payrollReportSrc).toContain("row.active !== false");
  });

  it("(e) monthCloseReadiness pendingLoanRequests blocks backdated payrollPeriod < month and null-period createdAt < upperExclusive while ignoring future payrollPeriod > month", async () => {
    await db().insert(s.employeeLoanRequests).values([
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "120000.00",
        monthlyDeduction: "120000.00",
        payrollPeriod: "2026-07",
        status: "PENDING",
        createdById: 4,
        createdAt: new Date("2026-07-15T10:00:00.000Z"),
      },
      {
        employeeId: 11,
        branchId: BRANCH_MAIN,
        amount: "90000.00",
        monthlyDeduction: "90000.00",
        payrollPeriod: "2026-09",
        status: "APPROVED",
        createdById: 4,
        createdAt: new Date("2026-08-25T10:00:00.000Z"),
      },
    ]);

    const readinessBackdated = await getMonthCloseReadiness({ month: "2026-08" });
    const backdatedLoanItem = readinessBackdated.items.find(
      (i) => i.key === "pendingLoanRequests",
    );
    expect(backdatedLoanItem?.status).toBe("BLOCK");
    expect(backdatedLoanItem?.count).toBe(1);

    await db().insert(s.employeeLoanRequests).values([
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "180000.00",
        installmentsCount: 3,
        monthlyDeduction: "60000.00",
        payrollPeriod: null,
        status: "APPROVED",
        createdById: 4,
        createdAt: new Date("2026-08-20T10:00:00.000Z"),
      },
      {
        employeeId: 11,
        branchId: BRANCH_MAIN,
        amount: "150000.00",
        installmentsCount: 3,
        monthlyDeduction: "50000.00",
        payrollPeriod: null,
        status: "PENDING",
        createdById: 4,
        createdAt: new Date("2026-09-05T10:00:00.000Z"),
      },
    ]);

    const readinessCombined = await getMonthCloseReadiness({ month: "2026-08" });
    const combinedLoanItem = readinessCombined.items.find(
      (i) => i.key === "pendingLoanRequests",
    );
    expect(combinedLoanItem?.status).toBe("BLOCK");
    expect(combinedLoanItem?.count).toBe(2);
  });
});
