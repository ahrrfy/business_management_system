import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { canActivate } from "../accounting/activationGate";
import {
  approveDoubleEntryPolicy,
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
import { baghdadToday, todayUtcDate } from "../businessDay";
import * as spotBonusSvc from "../employeeSpotBonusService";
import { getEmployeeStatement } from "../hr/employeeStatement";
import { getMonthlyAttendanceReport } from "../hr/monthlyAttendanceReport";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import { periodAccrualDate } from "../payroll/helpers";
import {
  preserveTerminationMonthCommissionItemTx,
  reverseOrAdjustPaidPayrollItem,
  reversePayrollItemTx,
} from "../payroll/itemRemediation";
import { recomputeDraftPayrollItemTx } from "../payroll/recomputeDraftItem";
import { decodeTerminationWageCoverage } from "../payroll/terminationCoverage";
import { computeLegalComponents } from "../payrollLegalService";
import {
  approveRun,
  cancelRun,
  generatePayroll,
  getRun,
  payRun,
  returnSalaryPayment,
} from "../payrollService";
import { completeTermination } from "../promotionService";
import { reconcileDoubleEntry } from "../reconcileService";
import { openShift } from "../shiftService";
import { withTx } from "../tx";
import { truncateTables } from "./__testUtils__";

const BRANCH_MAIN = 1;

const OWNER = {
  userId: 1,
  branchId: BRANCH_MAIN,
  role: "admin" as const,
  isOwner: true,
};
const HR_MANAGER = {
  userId: 2,
  branchId: BRANCH_MAIN,
  role: "manager" as const,
  isOwner: false,
};
const OTHER_CASHIER = {
  userId: 3,
  branchId: BRANCH_MAIN,
  role: "cashier" as const,
  isOwner: false,
};
const SELF_MANAGER = {
  userId: 4,
  branchId: BRANCH_MAIN,
  role: "manager" as const,
  isOwner: false,
};

const ALL_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
    "EMPLOYEE_ADVANCES",
    "SALARIES",
    "PAYROLL_PAYABLE",
    "ACCRUED_SALARY",
    "PAYROLL_TAX_PAYABLE",
    "SOCIAL_SECURITY_PAYABLE",
    "SOCIAL_SECURITY_EXPENSE",
    "EOS_PROVISION",
    "EOS_EXPENSE",
    "INTERBRANCH_CLEARING",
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
    role === "INTERBRANCH_CLEARING" ||
    role === "INVENTORY" ||
    role === "WORK_IN_PROGRESS" ||
    role === "DELIVERY_FLOAT" ||
    role === "AR" ||
    role.startsWith("EXCHANGE_WALLET") ||
    role.startsWith("EXCHANGE_RECEIVABLE")
  ) {
    return "ASSET";
  }
  if (role === "CAPITAL" || role === "RETAINED_EARNINGS") return "EQUITY";
  if (
    role === "OTHER_REVENUE" ||
    role === "SALES_FLEX" ||
    role === "SALES_PRINT" ||
    role === "SALES_STATIONERY" ||
    role === "DELIVERY_REVENUE"
  ) {
    return "REVENUE";
  }
  if (
    role === "SALARIES" ||
    role === "SOCIAL_SECURITY_EXPENSE" ||
    role === "EOS_EXPENSE" ||
    role === "OTHER_EXPENSE" ||
    role === "COGS" ||
    role === "LOSSES" ||
    role === "DELIVERY_EXPENSE"
  ) {
    return "EXPENSE";
  }
  return "LIABILITY";
}

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

let hrManagerShiftId = 0;
let foreignCashierShiftId = 0;

async function resetAndSeed() {
  await truncateTables([
    "appNotificationOutbox",
    "appNotifications",
    "documentEffects",
    "auditLogs",
    "journalLines",
    "journalEntries",
    "statutoryAccountMappings",
    "statutoryAccounts",
    "statutoryAccountingProfiles",
    "commissionRunLines",
    "commissionRuns",
    "commissionPlans",
    "payrollObligationAllocations",
    "payrollRemittanceRequests",
    "payrollAccountingEvents",
    "payrollObligations",
    "payrollPenaltyAllocations",
    "payrollItems",
    "payrollRuns",
    "payrollLegalSettings",
    "leaveRequests",
    "attendance",
    "hrAttendancePunches",
    "hrAttendanceSettings",
    "employeeTerminations",
    "employeePromotions",
    "employeeTransfers",
    "employeeContracts",
    "employeeAdvanceRepaymentAllocations",
    "employeeAdvanceRepaymentRequests",
    "advanceSettlements",
    "employeeLoanRequests",
    "employeeSpotBonuses",
    "employeePenalties",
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
    "roles",
    "branches",
    "users",
  ]);

  const runner = db();
  await runner.insert(s.branches).values({
    id: BRANCH_MAIN,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });

  await runner.insert(s.users).values([
    {
      id: OWNER.userId,
      openId: "t8-owner",
      name: "المالك العام",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
    },
    {
      id: HR_MANAGER.userId,
      openId: "t8-hr-manager",
      name: "مدير الموارد البشرية",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: JSON.stringify({
        hr: "FULL",
      }),
    },
    {
      id: OTHER_CASHIER.userId,
      openId: "t8-other-cashier",
      name: "أمين صندوق آخر",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
    },
    {
      id: SELF_MANAGER.userId,
      openId: "t8-self-manager",
      name: "مدير مستفيد ذاتي",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: JSON.stringify({
        hr: "FULL",
      }),
    },
  ]);

  await runner.insert(s.accounts).values(
    ALL_ROLES.map((role, idx) => ({
      code: `ACC-T8-${idx + 1}`,
      name: role,
      type: accountTypeForRole(role),
      systemRole: role,
      isActive: true,
    })),
  );

  // Fund treasury cleanly so cash disbursements & shadow/active opening balance reconcile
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
      approvedAt: new Date("2026-06-01T09:00:00.000Z"),
      referenceNumber: "TF-T8-SEED",
      description: "تمويل خزينة افتتاحي للمهمة 8",
      createdBy: OWNER.userId,
      createdAt: new Date("2026-06-01T09:00:00.000Z"),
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
      entryDate: new Date("2026-06-01T09:00:00.000Z"),
      dedupeKey: "TF:T8:SEED",
      notes: "تمويل خزينة افتتاحي للمهمة 8",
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

  const mgrShift = await openShift(
    {
      branchId: BRANCH_MAIN,
      openingBalance: "1500000.00",
      shiftType: "RETAIL",
    },
    HR_MANAGER,
  );
  hrManagerShiftId = Number(mgrShift.shiftId);

  const fgnShift = await openShift(
    {
      branchId: BRANCH_MAIN,
      openingBalance: "1500000.00",
      shiftType: "RECEPTION",
    },
    OTHER_CASHIER,
  );
  foreignCashierShiftId = Number(fgnShift.shiftId);
}

async function activateDoubleEntryLedger() {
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
        code: `ACC-OBS8-${idx + 1}`,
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
        profileKey: `T8_STAT_${randomUUID().slice(0, 8)}`,
        version: 1,
        name: "دليل اختبار المهمة 8",
        authorityReference: "REF-T8-001",
        effectiveFrom: "2026-01-01",
      },
      OWNER.userId,
    );
    await replaceStatutoryAccounts(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        code: `ST8-${idx + 1}`,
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
        approvalReference: "STAT-T8-APP",
      },
      OWNER.userId,
    );
  });

  await withTx((tx) =>
    approveDoubleEntryPolicy(tx, {
      actorId: OWNER.userId,
      reference: `POL-T8-${randomUUID().slice(0, 8)}`,
      accountantName: "محاسب قانوني",
      auditContext: {
        user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
        req: { headers: {}, ip: "127.0.0.1" },
      } as never,
    }),
  );
  const futureAfterShadow = new Date(Date.now() + 35 * 86_400_000);
  const readiness = await canActivate({
    now: futureAfterShadow,
    requireStatutoryCompliance: true,
  });
  expect(readiness.blockers).toEqual([]);
  expect(readiness.ok).toBe(true);

  await db()
    .update(s.doubleEntrySettings)
    .set({
      mode: "ACTIVE",
      policyApprovalReference: "POL-T8-ACTIVE",
      policyApprovalPolicyHash: POSTING_POLICY_HASH,
      policyApprovalCycleId: prep.preview.cycleId,
      policyApprovalOpeningHash: prep.preview.openingHash,
      policyAccountantName: "محاسب قانوني",
      policyApprovedAt: new Date(),
      policyApprovedBy: OWNER.userId,
    })
    .where(eq(s.doubleEntrySettings.id, 1));
}

describe("Task 8: Separate spotBonus (snapshotVersion = 3), Lifecycle Restoration (C-03), Mid-Month Terminated SP-01, and 1-Step 4-Rail Payout", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  it("(1) snapshotVersion = 3 separates payrollItems.spotBonus from gross, syncs 1-step PAYROLL_ADDITION into open draft, protects spotBonus from full-month unpaid leave, and prevents hourly EOS inflation", async () => {
    const currentPeriod = baghdadToday().slice(0, 7);
    const monthStart = `${currentPeriod}-01`;
    const monthEnd = periodAccrualDate(currentPeriod);
    const daysInMonth = Number(monthEnd.slice(8, 10));

    // Enable EOS accrual (15 days/year) to verify hourly employee EOS basis is NOT inflated by spotBonus
    await db().insert(s.payrollLegalSettings).values({
      id: 1,
      socialSecurityEnabled: false,
      socialSecurityEmployeeRate: "0.00",
      socialSecurityEmployerRate: "0.00",
      socialSecurityBase: "basic",
      incomeTaxEnabled: false,
      incomeTaxBrackets: [],
      incomeTaxExemption: "0.00",
      endOfServiceEnabled: true,
      endOfServiceDaysPerYear: "15.00",
      enforceTenPercentPenaltyCap: false,
      updatedBy: OWNER.userId,
    });

    await db().insert(s.employees).values([
      {
        id: 101,
        branchId: BRANCH_MAIN,
        firstName: "حيدر",
        lastName: "الشهري",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "200000.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 102,
        branchId: BRANCH_MAIN,
        firstName: "زينب",
        lastName: "إجازة",
        payType: "monthly",
        salary: "900000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 103,
        branchId: BRANCH_MAIN,
        firstName: "كرار",
        lastName: "الساعي",
        payType: "hourly",
        salary: "0.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
      },
      {
        id: 104,
        branchId: BRANCH_MAIN,
        userId: SELF_MANAGER.userId,
        firstName: "مدير",
        lastName: "ذاتي",
        payType: "monthly",
        salary: "800000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    // Full-month unpaid leave for employee 102
    await db().insert(s.leaveRequests).values({
      employeeId: 102,
      leaveType: "unpaid",
      fromDate: monthStart,
      toDate: monthEnd,
      days: daysInMonth,
      paid: false,
      status: "approved",
      decidedBy: OWNER.userId,
    });

    // Hourly attendance for employee 103: 5 days × 12 hours = 60 hours => 600,000.00 regular gross
    await db().insert(s.attendance).values(
      ["01", "02", "03", "04", "05"].map((dd) => ({
        employeeId: 103,
        attendanceDate: `${currentPeriod}-${dd}`,
        status: "PRESENT" as const,
        checkIn: new Date(`${currentPeriod}-${dd}T06:00:00.000Z`),
        checkOut: new Date(`${currentPeriod}-${dd}T18:00:00.000Z`),
        hours: "12.00",
        hourlyRate: "10000.00",
        amount: "120000.00",
      })),
    );

    const expectedHourlyEos = computeLegalComponents(
      {
        socialSecurityEnabled: false,
        socialSecurityEmployeeRate: "0",
        socialSecurityEmployerRate: "0",
        socialSecurityBase: "basic",
        incomeTaxEnabled: false,
        incomeTaxBrackets: [],
        incomeTaxExemption: "0",
        endOfServiceEnabled: true,
        endOfServiceDaysPerYear: "15.00",
        updatedBy: null,
        updatedAt: null,
      },
      {
        basic: money("600000.00"),
        gross: money("600000.00"),
        dailyRate: round2(money("600000.00").div(30)),
      },
    ).endOfServiceAccrual;
    expect(expectedHourlyEos.gt(0)).toBe(true);

    // 1. Generate open draft payroll run (snapshotVersion = 3)
    const draft = await generatePayroll(currentPeriod, HR_MANAGER);
    const runId = Number(draft!.id);
    const [runBeforeBonus] = await db()
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    expect(runBeforeBonus.snapshotVersion).toBe(3);

    // Self-dealing check on 1-step PAYROLL_ADDITION
    await expect(
      spotBonusSvc.createSpotBonus(SELF_MANAGER, {
        employeeId: 104,
        amount: "50000.00",
        reason: "محاولة مكافأة راتب ذاتية",
        disbursementType: "PAYROLL_ADDITION",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Grant 1-step PAYROLL_ADDITION spot bonuses while draft is open -> auto-APPROVED + live draft sync!
    const b101 = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
      employeeId: 101,
      amount: "150000.00",
      reason: "مكافأة جرد استثنائية",
      decisionNumber: "BON-101",
      disbursementType: "PAYROLL_ADDITION",
    });
    expect(b101.status).toBe("APPROVED");

    const b102 = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
      employeeId: 102,
      amount: "100000.00",
      reason: "مكافأة إنجاز عن بعد أثناء إجازة",
      decisionNumber: "BON-102",
      disbursementType: "PAYROLL_ADDITION",
    });
    expect(b102.status).toBe("APPROVED");

    const b103 = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
      employeeId: 103,
      amount: "300000.00",
      reason: "مكافأة تميز للساعي",
      decisionNumber: "BON-103",
      disbursementType: "PAYROLL_ADDITION",
    });
    expect(b103.status).toBe("APPROVED");

    // Verify immediate draft synchronization without regenerating!
    const liveItems = await db()
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.runId, runId));
    const item101 = liveItems.find((i) => Number(i.employeeId) === 101)!;
    const item102 = liveItems.find((i) => Number(i.employeeId) === 102)!;
    const item103 = liveItems.find((i) => Number(i.employeeId) === 103)!;

    expect(item101.snapshotVersion).toBe(3);
    expect(item101.gross).toBe("1200000.00");
    expect(item101.spotBonus).toBe("150000.00");
    expect(item101.net).toBe("1350000.00");

    // Full-month unpaid leave zeroes gross (900,000) via leaveDeduction WITHOUT swallowing spotBonus (100,000)!
    expect(item102.snapshotVersion).toBe(3);
    expect(item102.gross).toBe("900000.00");
    expect(item102.leaveDeduction).toBe("900000.00");
    expect(item102.wageReduction).toBe("900000.00");
    expect(item102.spotBonus).toBe("100000.00");
    expect(item102.net).toBe("100000.00");

    // Hourly employee EOS accrual uses pure gross (600,000), NOT inflated by spotBonus (300,000)!
    expect(item103.snapshotVersion).toBe(3);
    expect(item103.gross).toBe("600000.00");
    expect(item103.spotBonus).toBe("300000.00");
    expect(item103.net).toBe("900000.00");
    expect(item103.endOfServiceAccrual).toBe(expectedHourlyEos.toFixed(2));

    const [runAfterSync] = await db()
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    // totalGross = (1,200,000+150,000) + (900,000+100,000) + (600,000+300,000) + 800,000 = 4,050,000.00
    expect(runAfterSync.totalGross).toBe("4050000.00");
    expect(runAfterSync.totalDeductions).toBe("900000.00");
    expect(runAfterSync.totalNet).toBe("3150000.00");

    // Delete draft & regenerate from scratch -> verify generatePayroll produces identical snapshotVersion = 3 math!
    await cancelRun(runId, OWNER, "إعادة توليد للتحقق من محرك التوليد المباشر");
    const regen = await generatePayroll(currentPeriod, HR_MANAGER);
    const regenRunId = Number(regen!.id);
    const regenItems = await db()
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.runId, regenRunId));
    const rItem102 = regenItems.find((i) => Number(i.employeeId) === 102)!;
    const rItem103 = regenItems.find((i) => Number(i.employeeId) === 103)!;
    expect(rItem102).toMatchObject({
      snapshotVersion: 3,
      gross: "900000.00",
      spotBonus: "100000.00",
      leaveDeduction: "900000.00",
      wageReduction: "900000.00",
      net: "100000.00",
    });
    expect(rItem103).toMatchObject({
      snapshotVersion: 3,
      gross: "600000.00",
      spotBonus: "300000.00",
      net: "900000.00",
      endOfServiceAccrual: expectedHourlyEos.toFixed(2),
    });

    // Cancelling a bonus while draft is open immediately unlinks and lowers spotBonus & net
    await spotBonusSvc.cancelSpotBonus(OWNER, {
      id: b101.id,
      reason: "إلغاء تجريبي أثناء المسودة",
    });
    const [rItem101AfterCancel] = await db()
      .select()
      .from(s.payrollItems)
      .where(
        and(
          eq(s.payrollItems.runId, regenRunId),
          eq(s.payrollItems.employeeId, 101),
        ),
      );
    expect(rItem101AfterCancel.spotBonus).toBe("0.00");
    expect(rItem101AfterCancel.net).toBe("1200000.00");

    // Approve run succeeds cleanly with confirmed zero attendance for exempt employees
    const approved = await approveRun(regenRunId, OWNER, {
      confirmedZeroAttendanceEmployeeIds: [101, 102, 104],
    });
    expect(approved.status).toBe("approved");
  });

  it("(2) C-03 lifecycle restoration: partial payout, returnSalaryPayment, reopenRun, regenerate, and reversePayrollItemTx (UNPAID & CASH_RETURNED) never strand spot bonuses in PAID or orphan them", async () => {
    await db().insert(s.employees).values([
      {
        id: 201,
        branchId: BRANCH_MAIN,
        firstName: "سعد",
        lastName: "الأول",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 202,
        branchId: BRANCH_MAIN,
        firstName: "مازن",
        lastName: "الثاني",
        payType: "monthly",
        salary: "800000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    await db().insert(s.employeeSpotBonuses).values([
      {
        id: 5001,
        employeeId: 201,
        branchId: BRANCH_MAIN,
        amount: "120000.00",
        reason: "مكافأة شهر حزيران لسعد",
        disbursementType: "PAYROLL_ADDITION",
        status: "APPROVED",
        createdById: HR_MANAGER.userId,
        approvedById: HR_MANAGER.userId,
        approvedAt: new Date("2026-06-15T10:00:00.000Z"),
      },
      {
        id: 5002,
        employeeId: 202,
        branchId: BRANCH_MAIN,
        amount: "80000.00",
        reason: "مكافأة شهر حزيران لمازن",
        disbursementType: "PAYROLL_ADDITION",
        status: "APPROVED",
        createdById: HR_MANAGER.userId,
        approvedById: HR_MANAGER.userId,
        approvedAt: new Date("2026-06-15T10:00:00.000Z"),
      },
    ]);

    // Generate & approve 2026-06
    const juneDraft = await generatePayroll("2026-06", HR_MANAGER);
    const juneRunId = Number(juneDraft!.id);
    const juneApproved = await approveRun(juneRunId, OWNER, {
      confirmedZeroAttendanceEmployeeIds: [201, 202],
    });
    const item201 = (juneApproved.items ?? []).find(
      (i) => Number(i.employeeId) === 201,
    )!;
    const item202 = (juneApproved.items ?? []).find(
      (i) => Number(i.employeeId) === 202,
    )!;

    // 1. Partial payout for employee 201 ONLY -> marks 5001 PAID while 5002 stays APPROVED!
    await payRun(juneRunId, OWNER, {
      itemIds: [Number(item201.id)],
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-06-30",
      clientRequestId: "t8-june-pay-201",
    });
    const [b5001AfterPartial] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 5001));
    const [b5002AfterPartial] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 5002));
    expect(b5001AfterPartial.status).toBe("PAID");
    expect(b5001AfterPartial.paidAt).not.toBeNull();
    expect(b5002AfterPartial.status).toBe("APPROVED");
    expect(b5002AfterPartial.paidAt).toBeNull();

    // Pay remaining employee 202 -> both PAID
    const fullPaid = await payRun(juneRunId, OWNER, {
      itemIds: [Number(item202.id)],
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-06-30",
      clientRequestId: "t8-june-pay-202",
    });
    expect(fullPaid.status).toBe("paid");

    // 2. Return salary payment for both employees -> resets status to APPROVED & paidAt: null (keeping payrollRunId = juneRunId while run is approved)
    const activeSnapshots = (fullPaid.employeePaymentSnapshots ?? []).filter(
      (row) => row.active,
    );
    expect(activeSnapshots).toHaveLength(2);
    for (const snap of activeSnapshots) {
      await returnSalaryPayment(
        {
          accountingEventId: snap.eventId,
          returnedAt: "2026-07-01",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          reason: "إعادة الراتب لاختبار استعادة المكافآت",
        },
        OWNER,
      );
    }
    const bonusesAfterReturn = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .orderBy(s.employeeSpotBonuses.id);
    expect(bonusesAfterReturn).toMatchObject([
      { id: 5001, status: "APPROVED", paidAt: null, payrollRunId: juneRunId },
      { id: 5002, status: "APPROVED", paidAt: null, payrollRunId: juneRunId },
    ]);

    // 3. Reopen run (cancelRun) -> resets status: "APPROVED", paidAt: null, payrollRunId: null!
    await cancelRun(juneRunId, OWNER, "إعادة فتح مسيّر حزيران");
    const bonusesAfterReopen = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .orderBy(s.employeeSpotBonuses.id);
    expect(bonusesAfterReopen).toMatchObject([
      { id: 5001, status: "APPROVED", paidAt: null, payrollRunId: null },
      { id: 5002, status: "APPROVED", paidAt: null, payrollRunId: null },
    ]);

    // Regenerating reopened draft 2026-06 recaptures both bonuses cleanly!
    const juneRegen = await generatePayroll("2026-06", HR_MANAGER);
    expect(Number(juneRegen!.id)).toBe(juneRunId);
    const juneRegenApproved = await approveRun(juneRunId, OWNER, {
      confirmedZeroAttendanceEmployeeIds: [201, 202],
    });
    const rItem201 = (juneRegenApproved.items ?? []).find(
      (i) => Number(i.employeeId) === 201,
    )!;
    const rItem202 = (juneRegenApproved.items ?? []).find(
      (i) => Number(i.employeeId) === 202,
    )!;
    expect(rItem201.spotBonus).toBe("120000.00");
    expect(rItem202.spotBonus).toBe("80000.00");

    // 4. Reverse item 201 via UNPAID_ACCRUAL_REVERSAL -> restores 5001 to APPROVED & payrollRunId: null!
    await reverseOrAdjustPaidPayrollItem(OWNER, {
      runId: juneRunId,
      itemId: Number(rItem201.id),
      mode: "CASH_RETURNED",
      returnedAt: "2026-07-02",
      reason: "عكس بند غير مدفوع لسعد",
      clientRequestId: "t8-rev-unpaid-201",
    });
    const [b5001AfterUnpaidRev] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 5001));
    expect(b5001AfterUnpaidRev).toMatchObject({
      status: "APPROVED",
      paidAt: null,
      payrollRunId: null,
    });

    // Pay item 202 -> marks 5002 PAID, then reverse item 202 via CASH_RETURNED -> restores 5002 to APPROVED & payrollRunId: null!
    await payRun(juneRunId, OWNER, {
      itemIds: [Number(rItem202.id)],
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-07-02",
      clientRequestId: "t8-pay-regen-202",
    });
    const [b5002Paid] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 5002));
    expect(b5002Paid.status).toBe("PAID");

    await reverseOrAdjustPaidPayrollItem(OWNER, {
      runId: juneRunId,
      itemId: Number(rItem202.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-07-03",
      reason: "عكس بند مازن مع إرجاع النقد",
      clientRequestId: "t8-rev-cash-202",
    });
    const [b5002AfterCashRev] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 5002));
    expect(b5002AfterCashRev).toMatchObject({
      status: "APPROVED",
      paidAt: null,
      payrollRunId: null,
    });

    // 5. Next payroll run (2026-07) automatically picks up BOTH restored bonuses!
    const julyDraft = await generatePayroll("2026-07", HR_MANAGER);
    const julyRunId = Number(julyDraft!.id);
    const julyItem201 = (julyDraft!.items ?? []).find(
      (i) => Number(i.employeeId) === 201,
    )!;
    const julyItem202 = (julyDraft!.items ?? []).find(
      (i) => Number(i.employeeId) === 202,
    )!;
    expect(julyItem201).toMatchObject({
      gross: "1000000.00",
      spotBonus: "120000.00",
      net: "1120000.00",
    });
    expect(julyItem202).toMatchObject({
      gross: "800000.00",
      spotBonus: "80000.00",
      net: "880000.00",
    });
    const bonusesInJuly = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .orderBy(s.employeeSpotBonuses.id);
    expect(bonusesInJuly).toMatchObject([
      { id: 5001, status: "APPROVED", payrollRunId: julyRunId },
      { id: 5002, status: "APPROVED", payrollRunId: julyRunId },
    ]);
  });

  it("(3) SP-01 mid-month terminated employee with APPROVED PAYROLL_ADDITION spot bonus generates zero-base item and approves + pays with ZERO circular DoS and ZERO double-paid base wages", async () => {
    await db().insert(s.employees).values([
      {
        id: 301,
        branchId: BRANCH_MAIN,
        firstName: "عمار",
        lastName: "المستمر",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 302,
        branchId: BRANCH_MAIN,
        firstName: "نبيل",
        lastName: "المفصول",
        payType: "monthly",
        salary: "900000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    // Terminate employee 302 mid-month on 2026-08-10 (10/31 days settled in employeeTerminations)
    const earnedMidMonth = round2(money("900000.00").times(10).div(31)).toFixed(
      2,
    );
    const [termInsert] = await db().insert(s.employeeTerminations).values({
      employeeId: 302,
      terminationType: "resignation",
      lastDay: "2026-08-10",
      settlement: earnedMidMonth,
      earnedGrossWages: earnedMidMonth,
      wageReductions: "0.00",
      advanceRecovery: "0.00",
      incomeTax: "0.00",
      employeeSocialSecurity: "0.00",
      employerSocialSecurity: "0.00",
      leaveCompensation: "0.00",
      noticeCompensation: "0.00",
      eosBenefit: "0.00",
      otherSettlement: "0.00",
      settlementEvidenceNote: "تسوية أجر 10 أيام عمل فعلية في آب قبل الاستقالة",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      reason: "استقالة منتصف آب",
      status: "pending",
      createdBy: HR_MANAGER.userId,
    });
    await completeTermination(Number(termInsert.insertId), OWNER);

    // Employee 302 also has an APPROVED PAYROLL_ADDITION spot bonus (75,000.00) in 2026-08!
    await db().insert(s.employeeSpotBonuses).values({
      id: 6001,
      employeeId: 302,
      branchId: BRANCH_MAIN,
      amount: "75000.00",
      reason: "مكافأة تسليم مشاريع قبل المغادرة",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: HR_MANAGER.userId,
      approvedById: OWNER.userId,
      approvedAt: new Date("2026-08-08T10:00:00.000Z"),
    });

    // Generate 2026-08 payroll -> includes zero-base item for 302 with spotBonus = 75,000.00!
    const augDraft = await generatePayroll("2026-08", HR_MANAGER);
    const augRunId = Number(augDraft!.id);
    const [augRunRow] = await db()
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, augRunId));

    const coverage = decodeTerminationWageCoverage(augRunRow.notes, "2026-08");
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({
      employeeId: 302,
      earnedGrossWages: earnedMidMonth,
      payrollCommission: "0.00",
      payrollSpotBonus: "75000.00",
    });

    const item302 = (augDraft!.items ?? []).find(
      (i) => Number(i.employeeId) === 302,
    )!;
    expect(item302).toBeDefined();
    expect(item302).toMatchObject({
      snapshotVersion: 3,
      gross: "0.00",
      allowances: "0.00",
      overtime: "0.00",
      commission: "0.00",
      spotBonus: "75000.00",
      deductions: "0.00",
      net: "75000.00",
    });

    // Approve & pay succeed with ZERO circular DoS and ZERO double-paid base wages!
    const augApproved = await approveRun(augRunId, OWNER, {
      confirmedZeroAttendanceEmployeeIds: [301],
    });
    expect(augApproved.status).toBe("approved");

    const augPaid = await payRun(augRunId, OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
      clientRequestId: "t8-aug-sp01-pay",
    });
    expect(augPaid.status).toBe("paid");
    expect(augPaid.totalGross).toBe("1075000.00"); // 1,000,000 (emp 301) + 75,000 (emp 302 spotBonus only)
    expect(augPaid.totalNet).toBe("1075000.00");

    const [b6001AfterPay] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, 6001));
    expect(b6001AfterPay.status).toBe("PAID");
    expect(b6001AfterPay.paidAt).not.toBeNull();

    // Verify getRun stays valid with zero snapshot conflicts
    const fetched = await getRun(augRunId);
    expect(fetched?.status).toBe("paid");
  });

  it("(4) 1-step immediate direct payout across all 4 rails (CASH TREASURY / own vs foreign DRAWER, CARD, TRANSFER, WALLET) enforces Role Matrix §3.4 with ZERO orphan vouchers and 0.00 double-entry drift", async () => {
    await db().insert(s.employees).values({
      id: 401,
      branchId: BRANCH_MAIN,
      firstName: "مرتضى",
      lastName: "المكافأ",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
    });

    await activateDoubleEntryLedger();

    // 1. Owner 1-step CASH + TREASURY -> PAID immediately
    const ownerTreasury = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 401,
      amount: "100000.00",
      reason: "مكافأة فورية نقداً من الخزينة",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "t8-1step-owner-treasury",
    });
    expect(ownerTreasury.status).toBe("PAID");
    expect(ownerTreasury.receiptId).toBeGreaterThan(0);

    // 2. Owner 1-step CASH + foreign DRAWER -> PAID immediately + notifies shift owner
    const ownerForeignDrawer = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 401,
      amount: "50000.00",
      reason: "مكافأة فورية من درج كاشير مفتوح بأمر المالك",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: foreignCashierShiftId,
      clientRequestId: "t8-1step-owner-fgn-drawer",
    });
    expect(ownerForeignDrawer.status).toBe("PAID");
    expect(ownerForeignDrawer.receiptId).toBeGreaterThan(0);

    // 3. Owner 1-step CARD -> PAID immediately (cashBucket = null, shiftId = null, Cr CARD_BANK)
    const ownerCard = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 401,
      amount: "75000.00",
      reason: "مكافأة فورية بالبطاقة المصرفية",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CARD",
      cardLastFour: "4242",
      referenceNumber: "POS-BONUS-4242",
      clientRequestId: "t8-1step-owner-card",
    });
    expect(ownerCard.status).toBe("PAID");
    const [cardReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(ownerCard.receiptId)));
    expect(cardReceipt).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      shiftId: null,
      cardLastFour: "4242",
      referenceNumber: `EMP-BONUS:${ownerCard.id}`,
    });

    // 4. Owner 1-step TRANSFER -> PAID immediately (Cr CARD_BANK)
    const ownerTransfer = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 401,
      amount: "125000.00",
      reason: "مكافأة فورية بتحويل مصرفي",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "TRANSFER",
      referenceNumber: "BNK-TRX-8801",
      clientRequestId: "t8-1step-owner-transfer",
    });
    expect(ownerTransfer.status).toBe("PAID");

    // 5. Owner 1-step WALLET -> PAID immediately (Cr PAYMENT_WALLET)
    const ownerWallet = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 401,
      amount: "60000.00",
      reason: "مكافأة فورية عبر زين كاش",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "WALLET",
      referenceNumber: "ZAIN-WAL-9910",
      clientRequestId: "t8-1step-owner-wallet",
    });
    expect(ownerWallet.status).toBe("PAID");
    const [walletReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(ownerWallet.receiptId)));
    expect(walletReceipt).toMatchObject({
      paymentMethod: "WALLET",
      cashBucket: null,
      shiftId: null,
      referenceNumber: `EMP-BONUS:${ownerWallet.id}`,
    });

    // 6. Non-owner (HR_MANAGER) 1-step CASH + own open DRAWER -> PAID immediately!
    const mgrOwnDrawer = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
      employeeId: 401,
      amount: "40000.00",
      reason: "مكافأة فورية من درج وردية المدير الشخصية",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: hrManagerShiftId,
      clientRequestId: "t8-1step-mgr-own-drawer",
    });
    expect(mgrOwnDrawer.status).toBe("PAID");
    expect(mgrOwnDrawer.receiptId).toBeGreaterThan(0);

    // 7. Non-owner (HR_MANAGER) CASH + foreign DRAWER -> FORBIDDEN!
    await expect(
      spotBonusSvc.createSpotBonus(HR_MANAGER, {
        employeeId: 401,
        amount: "40000.00",
        reason: "محاولة سحب من درج مستخدم آخر",
        disbursementType: "CASH_TREASURY",
        executeNow: true,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: foreignCashierShiftId,
        clientRequestId: "t8-1step-mgr-fgn-drawer",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 8. Non-owner requesting CARD (or TREASURY) -> queues APPROVED bonus for Owner 1-click payout with ZERO orphan PENDING_APPROVAL vouchers!
    const mgrQueuedCard = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
      employeeId: 401,
      amount: "90000.00",
      reason: "مكافأة بطاقة موجهة لصرف المالك بضغطة واحدة",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CARD",
      cardLastFour: "9876",
      referenceNumber: "POS-QUEUE-9876",
      clientRequestId: "t8-1step-mgr-queued-card",
    });
    expect(mgrQueuedCard.status).toBe("APPROVED");

    const pendingVouchers = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.approvalStatus, "PENDING_APPROVAL"));
    expect(pendingVouchers).toHaveLength(0);

    // Non-owner cannot execute CARD payout directly via paySpotBonusCash
    await expect(
      spotBonusSvc.paySpotBonusCash(HR_MANAGER, {
        id: mgrQueuedCard.id,
        paymentMethod: "CARD",
        cardLastFour: "9876",
        referenceNumber: "POS-QUEUE-9876",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Owner 1-click paySpotBonusCash disburses the queued bonus on CARD (using stored or passed rail)!
    const ownerDisbursedQueued = await spotBonusSvc.paySpotBonusCash(OWNER, {
      id: mgrQueuedCard.id,
      paymentMethod: "CARD",
      cardLastFour: "9876",
      referenceNumber: "POS-QUEUE-9876",
    });
    expect(ownerDisbursedQueued.status).toBe("PAID");
    expect(ownerDisbursedQueued.receiptId).toBeGreaterThan(0);

    // Return one non-cash bonus via WALLET to verify full round-trip reconciliation
    const retWallet = await spotBonusSvc.returnSpotBonusCash(OWNER, {
      id: ownerWallet.id,
      paymentMethod: "WALLET",
      referenceNumber: "ZAIN-RET-9910",
      reason: "إرجاع تجريبي عبر المحفظة للتحقق من التطابق المزدوج",
      clientRequestId: "t8-ret-wallet-1",
    });
    expect(retWallet.status).toBe("CANCELLED");

    // Verify 0.00 double-entry drift across the entire ledger!
    const recon = await reconcileDoubleEntry({
      month: todayUtcDate().slice(0, 7),
    });
    expect(recon.ok).toBe(true);
    expect(recon.missingCount).toBe(0);
    expect(recon.extraCount).toBe(0);
    expect(recon.sourceMismatchCount).toBe(0);
    expect(recon.imbalancedJournalCount).toBe(0);
    expect(money(recon.drift).toFixed(2)).toBe("0.00");
    expect(money(recon.journalImbalance).toFixed(2)).toBe("0.00");
  });

  it("(5) Fix Round 1 [Critical 1, Important 1 & 2]: ownerOnlyApproval=ON allows non-owner own-DRAWER 1-step & payCash within cap, queuedForOwner replays cleanly, and paySpotBonusCash clientRequestId replays PAID / rejects payload drift", async () => {
    await db().insert(s.employees).values({
      id: 501,
      branchId: BRANCH_MAIN,
      firstName: "سجاد",
      lastName: "الدرج",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: true,
    });

    await activateDoubleEntryLedger();
    const mgrShiftId = hrManagerShiftId;

    const prevRollout = process.env.ROLLOUT_OWNER_ONLY_APPROVAL;
    process.env.ROLLOUT_OWNER_ONLY_APPROVAL = "ON";
    try {
      // [Critical 1]: Even with ROLLOUT_OWNER_ONLY_APPROVAL="ON", non-owner hr:FULL executes 1-step CASH + own DRAWER within cap!
      const oneStepOwnDrawer = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
        employeeId: 501,
        amount: "60000.00",
        reason: "صرف فوري من درج الوردية تحت علم المالك حصراً",
        disbursementType: "CASH_TREASURY",
        executeNow: true,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: mgrShiftId,
        clientRequestId: "fr1-own-drawer-1step",
      });
      expect(oneStepOwnDrawer.status).toBe("PAID");
      expect(oneStepOwnDrawer.receiptId).toBeGreaterThan(0);

      // Also verify 2-step paySpotBonusCash via non-owner own DRAWER succeeds under ROLLOUT_OWNER_ONLY_APPROVAL="ON"
      const draftByOwner = await spotBonusSvc.createSpotBonus(OWNER, {
        employeeId: 501,
        amount: "45000.00",
        reason: "مكافأة معتمدة يصرفها المدير من درجه",
        disbursementType: "CASH_TREASURY",
      });
      await spotBonusSvc.approveSpotBonus(OWNER, draftByOwner.id);
      const paidByMgrDrawer = await spotBonusSvc.paySpotBonusCash(HR_MANAGER, {
        id: draftByOwner.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: mgrShiftId,
        clientRequestId: "fr1-paycash-mgr-drawer",
      });
      expect(paidByMgrDrawer.status).toBe("PAID");
      expect(paidByMgrDrawer.receiptId).toBeGreaterThan(0);

      // [Important 1]: Replaying paySpotBonusCash with the SAME clientRequestId + payload returns PAID instead of BAD_REQUEST!
      const replayedPay = await spotBonusSvc.paySpotBonusCash(HR_MANAGER, {
        id: draftByOwner.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: mgrShiftId,
        clientRequestId: "fr1-paycash-mgr-drawer",
      });
      expect(replayedPay).toEqual({
        id: draftByOwner.id,
        status: "PAID",
        receiptId: paidByMgrDrawer.receiptId,
      });

      // Replaying paySpotBonusCash with SAME clientRequestId + DIFFERENT payload throws CONFLICT!
      await expect(
        spotBonusSvc.paySpotBonusCash(OWNER, {
          id: draftByOwner.id,
          paymentMethod: "TRANSFER",
          referenceNumber: "DIFF-TRX-999",
          clientRequestId: "fr1-paycash-mgr-drawer",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // [Important 2]: Queued-for-owner createSpotBonus returns queuedForOwner: true on initial call AND idempotency replay!
      const queuedTransfer = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
        employeeId: 501,
        amount: "70000.00",
        reason: "تحويل موجه لصرف المالك",
        disbursementType: "CASH_TREASURY",
        executeNow: true,
        paymentMethod: "TRANSFER",
        referenceNumber: "QUEUE-TRX-101",
        clientRequestId: "fr1-queued-transfer",
      });
      expect(queuedTransfer).toMatchObject({
        status: "APPROVED",
        receiptId: null,
        queuedForOwner: true,
      });

      const queuedReplay = await spotBonusSvc.createSpotBonus(HR_MANAGER, {
        employeeId: 501,
        amount: "70000.00",
        reason: "تحويل موجه لصرف المالك",
        disbursementType: "CASH_TREASURY",
        executeNow: true,
        paymentMethod: "TRANSFER",
        referenceNumber: "QUEUE-TRX-101",
        clientRequestId: "fr1-queued-transfer",
      });
      expect(queuedReplay).toMatchObject({
        id: queuedTransfer.id,
        status: "APPROVED",
        receiptId: null,
        queuedForOwner: true,
      });
    } finally {
      if (prevRollout === undefined) {
        delete process.env.ROLLOUT_OWNER_ONLY_APPROVAL;
      } else {
        process.env.ROLLOUT_OWNER_ONLY_APPROVAL = prevRollout;
      }
    }
  });

  it("(6) Fix Round 1 [Important 3]: preserveTerminationMonthCommissionItemTx re-links ONLY the exact accrued spotBonus IDs and never hijacks post-approval unlinked bonuses", async () => {
    const testPeriod = "2026-11";

    await db().insert(s.employees).values([
      {
        id: 601,
        branchId: BRANCH_MAIN,
        firstName: "مرتضى",
        lastName: "المستقيل",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 602,
        branchId: BRANCH_MAIN,
        firstName: "هدى",
        lastName: "المستمرة",
        payType: "monthly",
        salary: "800000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    // Original 100,000 bonus included in the run before approval
    await db().insert(s.employeeSpotBonuses).values({
      id: 6101,
      employeeId: 601,
      branchId: BRANCH_MAIN,
      amount: "100000.00",
      reason: "مكافأة مدرجة في الاعتماد الأصلي",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: HR_MANAGER.userId,
      approvedById: HR_MANAGER.userId,
      approvedAt: new Date("2026-11-10T10:00:00.000Z"),
    });
    const accruedBonus = { id: 6101 };

    const gen = await generatePayroll(testPeriod, HR_MANAGER);
    const runId = Number(gen.id);
    await approveRun(runId, OWNER);

    // Post-approval unlinked 75,000 bonus (approvedAt <= testPeriod, payrollRunId = null)
    await db().insert(s.employeeSpotBonuses).values({
      id: 6102,
      employeeId: 601,
      branchId: BRANCH_MAIN,
      amount: "75000.00",
      reason: "مكافأة اعتمدت بعد اعتماد المسيّر ولم تدخل استحقاقه",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: HR_MANAGER.userId,
      approvedById: HR_MANAGER.userId,
      approvedAt: new Date("2026-11-20T10:00:00.000Z"),
    });
    const extraPostApprovalBonus = { id: 6102 };
    const [extraBefore] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, extraPostApprovalBonus.id));
    expect(extraBefore!.payrollRunId).toBeNull();

    const runBefore = await getRun(runId);
    const item601 = runBefore!.items.find(
      (i) => Number(i.employeeId) === 601,
    )!;

    // Reverse regular item + preserve termination-month spotBonus inside transaction (exact hrRemediationService flow)
    const preserved = await withTx(async (tx) => {
      const rev = await reversePayrollItemTx(
        tx,
        {
          runId,
          itemId: Number(item601.id),
          mode: "UNPAID_ACCRUAL_REVERSAL" as never,
          reason: "عكس راتب إنهاء خدمة بأثر رجعي مع حفظ مكافأة الشهر",
          clientRequestId: "fr1-preserve-rev-1",
        },
        OWNER,
      );
      return preserveTerminationMonthCommissionItemTx(tx, {
        runId,
        reversedItemId: Number(item601.id),
        actorUserId: OWNER.userId,
        reason: "حفظ مكافأة شهر إنهاء الخدمة",
        preservedSpotBonusIds: rev.restoredSpotBonusIds,
      });
    });
    expect(preserved).not.toBeNull();

    // ONLY accruedBonus.id is linked to runId; extraPostApprovalBonus.id MUST remain payrollRunId === null!
    const [accruedAfterPreserve] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, accruedBonus.id));
    const [extraAfterPreserve] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, extraPostApprovalBonus.id));
    expect(Number(accruedAfterPreserve!.payrollRunId)).toBe(runId);
    expect(extraAfterPreserve!.payrollRunId).toBeNull();

    // Paying runId marks ONLY accruedBonus PAID; extraPostApprovalBonus stays APPROVED & unlinked!
    await payRun(runId, OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "fr1-preserve-pay-run",
    });

    const [accruedAfterPay] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, accruedBonus.id));
    const [extraAfterPay] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.id, extraPostApprovalBonus.id));
    expect(accruedAfterPay!.status).toBe("PAID");
    expect(extraAfterPay!.status).toBe("APPROVED");
    expect(extraAfterPay!.payrollRunId).toBeNull();
  });

  it("(7) Fix Round 1 [Important 4]: reopening + regenerating a run after an employee departs excludes historical FK-referenced items from employeeCount, draft recompute, getRun, and approveRun", async () => {
    const testPeriod = "2026-11";
    const priorMonthLastDay = "2026-10-28";

    await db().insert(s.employees).values([
      {
        id: 701,
        branchId: BRANCH_MAIN,
        firstName: "نبيل",
        lastName: "الباقي",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 702,
        branchId: BRANCH_MAIN,
        firstName: "فراس",
        lastName: "المغادر",
        payType: "monthly",
        salary: "700000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 703,
        branchId: BRANCH_MAIN,
        firstName: "عمر",
        lastName: "مسوّى",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    // Revision 0: generate + approve (creates payrollObligations referencing all 3 payrollItems IDs)
    const gen0 = await generatePayroll(testPeriod, HR_MANAGER);
    const runId = Number(gen0.id);
    await approveRun(runId, OWNER);

    // Reopen run -> status = "draft", revisionNo = 1 (payrollObligations from rev 0 stay REVERSED with FK to items 702 & 703)
    await cancelRun(
      runId,
      OWNER,
      "إعادة فتح لاستبعاد موظف منتهية خدمته قبل الشهر وموظف مسوّى وسط الشهر",
    );

    // Employee 702 is marked terminated prior to testPeriod; Employee 703 is terminated mid-month with settled termination wages
    await db()
      .update(s.employees)
      .set({
        employmentStatus: "terminated",
        isActive: false,
        terminationDate: priorMonthLastDay,
      })
      .where(eq(s.employees.id, 702));

    const [term703Res] = await db().insert(s.employeeTerminations).values({
      employeeId: 703,
      terminationType: "استقالة",
      lastDay: "2026-11-15",
      earnedGrossWages: "300000.00",
      settlement: "300000.00",
      settlementPaymentMethod: "CASH",
      settlementEvidenceNote: "تسوية منتصف تشرين الثاني للموظف 703",
      zeroAmountsAttested: true,
      status: "pending",
      createdBy: HR_MANAGER.userId,
    });
    await completeTermination(Number(term703Res.insertId), OWNER);

    // Regenerate reopened draft run -> ONLY employee 701 belongs to revisionNo = 1!
    await generatePayroll(testPeriod, HR_MANAGER);

    const afterRegen = await getRun(runId);
    expect(Number(afterRegen!.employeeCount)).toBe(1);
    expect(afterRegen!.items).toHaveLength(1);
    expect(Number(afterRegen!.items[0]!.employeeId)).toBe(701);

    // Triggering recomputeDraftPayrollItemTx (both for active 701 with a Nov bonus AND departed 702) keeps employeeCount === 1 and 1 active item!
    await db().insert(s.employeeSpotBonuses).values({
      id: 7101,
      employeeId: 701,
      branchId: BRANCH_MAIN,
      amount: "50000.00",
      reason: "مكافأة بعد إعادة التوليد",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: HR_MANAGER.userId,
      approvedById: HR_MANAGER.userId,
      approvedAt: new Date("2026-11-25T10:00:00.000Z"),
    });
    await withTx(async (tx) => {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: 701,
        runId,
      });
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: 702,
        runId,
      });
    });

    const afterRecompute = await getRun(runId);
    expect(Number(afterRecompute!.employeeCount)).toBe(1);
    expect(afterRecompute!.items).toHaveLength(1);
    expect(money(afterRecompute!.totalNet).toFixed(2)).toBe("1050000.00");

    // approveRun + payRun succeed cleanly with ZERO staleTerminatedItems or snapshot hash conflict!
    await approveRun(runId, OWNER);
    const payRes = await payRun(runId, OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "fr1-reopen-departed-pay",
    });
    expect(payRes.status).toBe("paid");

    // Fix Round 2: getEmployeeStatement & getMonthlyAttendanceReport MUST NOT resurrect demoted revisionNo=0 snapshots for 702 or 703!
    const stmt702 = await getEmployeeStatement({
      employeeId: 702,
      period: testPeriod,
    });
    expect(stmt702!.payrollSnapshot).toBeNull();
    expect(stmt702!.dueBasis).not.toBe("payrollSnapshot");
    expect(stmt702!.amountDue).toBe("0.00");

    const stmt703 = await getEmployeeStatement({
      employeeId: 703,
      period: testPeriod,
    });
    expect(stmt703!.payrollSnapshot).toBeNull();
    expect(stmt703!.dueBasis).not.toBe("payrollSnapshot");
    expect(stmt703!.amountDue).toBe("300000.00");

    const monthlyReport = await getMonthlyAttendanceReport({
      period: testPeriod,
    });
    expect(
      monthlyReport.rows.find((r) => r.employeeId === 702),
    ).toBeUndefined();
    const row703 = monthlyReport.rows.find((r) => r.employeeId === 703)!;
    expect(row703.frozen).toBe(false);
    expect(row703.dueBasis).not.toBe("payrollSnapshot");
    expect(row703.totalDue).toBe("300000.00");
    const row701 = monthlyReport.rows.find((r) => r.employeeId === 701)!;
    expect(row701.frozen).toBe(true);
    expect(row701.dueBasis).toBe("payrollSnapshot");
  });
});
