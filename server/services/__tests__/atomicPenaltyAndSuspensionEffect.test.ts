import { eq } from "drizzle-orm";
import { MySql2PreparedQuery } from "drizzle-orm/mysql2/session";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { hrEnterpriseRouter } from "../../routers/hrEnterpriseRouter";
import { recordAttendance } from "../attendanceService";
import { baghdadToday } from "../businessDay";
import * as penaltySvc from "../employeePenaltyService";
import {
  processPendingFolds,
  resetAttendanceFoldState,
} from "../hrDevices/attendanceFold";
import {
  getPayrollLegalSettings,
  updatePayrollLegalSettings,
} from "../payrollLegalService";
import {
  approveRun,
  generatePayroll,
  getRun,
  payRun,
} from "../payrollService";
import { lockPeriod } from "../periodLockService";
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

const SUSPENDED_USER = {
  userId: 3,
  branchId: BRANCH_MAIN,
  role: "cashier" as const,
  isOwner: false,
};

function db() {
  const runner = getDb();
  if (!runner) throw new Error("DATABASE_URL not set");
  return runner;
}

function createRouterCaller(actor: {
  userId: number;
  branchId: number;
  role: "admin" | "manager" | "cashier";
  isOwner: boolean;
}) {
  return hrEnterpriseRouter.createCaller({
    req: {} as never,
    res: {} as never,
    user: {
      id: actor.userId,
      openId: `user-${actor.userId}`,
      name: `User ${actor.userId}`,
      role: actor.role,
      branchId: actor.branchId,
      isOwner: actor.isOwner,
      isActive: true,
      permissionsOverride: actor.role === "manager" ? { hr: "FULL" } : null,
      totpEnabledAt: new Date(),
    } as never,
    scopedBranchId: actor.isOwner ? null : actor.branchId,
    scopedOwnerId: null,
  } as never);
}

async function seedBase() {
  await resetAttendanceFoldState();
  await truncateTables([
    "payrollPenaltyAllocations",
    "payrollAccountingEvents",
    "payrollObligations",
    "payrollItems",
    "payrollRuns",
    "payrollLegalSettings",
    "leaveRequests",
    "attendance",
    "hrAttendancePunches",
    "hrFingerprintDevices",
    "hrAttendanceSettings",
    "advanceSettlements",
    "employeeLoanRequests",
    "employeeSpotBonuses",
    "employeePenalties",
    "employeeAdvances",
    "cashDailyReconciliations",
    "accountingEntries",
    "idempotencyKeys",
    "receipts",
    "shifts",
    "monthCloseCertificates",
    "financialPeriods",
    "monthCloseSequence",
    "auditLogs",
    "employees",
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
      openId: "t9-owner",
      name: "المالك المعتمد",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
    },
    {
      id: HR_MANAGER.userId,
      openId: "t9-hr-mgr",
      name: "مدير الموارد البشرية",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      permissionsOverride: { hr: "FULL" },
    },
    {
      id: SUSPENDED_USER.userId,
      openId: "t9-cashier",
      name: "كاشير موظف",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
    },
  ]);

  await runner.insert(s.receipts).values({
    branchId: BRANCH_MAIN,
    direction: "IN",
    amount: "50000000.00",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "SEED-TREASURY-T9",
    createdBy: OWNER.userId,
  });

  await runner.insert(s.employees).values([
    {
      id: 101,
      branchId: BRANCH_MAIN,
      userId: SUSPENDED_USER.userId,
      firstName: "حيدر",
      lastName: "الربيعي",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
    },
    {
      id: 102,
      branchId: BRANCH_MAIN,
      userId: HR_MANAGER.userId,
      firstName: "سعد",
      lastName: "الكندي",
      payType: "monthly",
      salary: "1200000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
    },
  ]);
}

describe("Task 9: Atomic Same-Month Penalty Deduction, Waiver, SP-05 Daily Rate & Real SUSPENSION", () => {
  beforeEach(async () => {
    await seedBase();
  });

  it("(1) issues 1-step APPROVED penalty with auto PEN-YYYYMM-XXXX, blocks closed financial period (M-02), syncs open draft payroll, and deducts >10% in full in the SAME month when enforceTenPercentPenaltyCap = false", async () => {
    // 1. Self-dealing blocked for non-owner manager
    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 102,
        penaltyType: "WARNING",
        decisionDate: "2026-08-05",
        reason: "محاولة إصدار قرار على الذات",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Closed period blocked via assertPeriodOpen (M-02)
    await withTx(async (tx) => {
      await lockPeriod(tx, {
        cutoffDate: "2026-07-31",
        lockedBy: OWNER.userId,
        notes: "إقفال شهر تموز 2026",
      });
    });

    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "SALARY_DEDUCTION",
        decisionDate: "2026-07-20",
        reason: "خصم رجعي داخل شهر مقفل محاسبياً",
        deductionAmount: "50000.00",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db().select().from(s.employeePenalties)).toHaveLength(0);

    // 3. Open draft payroll run in 2026-08 before penalty issuance
    const draft = await generatePayroll("2026-08", OWNER);
    expect(draft?.status).toBe("draft");
    const initialItem = (draft?.items ?? []).find((i) => Number(i.employeeId) === 101)!;
    expect(initialItem.net).toBe("1000000.00");

    // 4. 1-step atomic issuance by HR_MANAGER without decisionNumber (>10% = 250,000 IQD, 4 days > 3)
    const mgrCaller = createRouterCaller(HR_MANAGER);
    const created1 = await mgrCaller.penalties.create({
      employeeId: 101,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-08-10",
      reason: "إتلاف مطبوعات بقرار خصم كامل بالشهر نفسه",
      deductionDays: 4,
      deductionAmount: "250000.00",
    });
    expect(created1.status).toBe("APPROVED");
    expect(created1.decisionNumber).toBe("PEN-202608-0001");

    const created2 = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "ATTENTION",
      decisionDate: "2026-08-11",
      reason: "لفت نظر تنظيمي لاحق",
    });
    expect(created2.status).toBe("APPROVED");
    expect(created2.decisionNumber).toBe("PEN-202608-0002");

    // 5. Draft payroll item was immediately synced via recomputeDraftPayrollItemTx!
    const refreshedDraft = await getRun(Number(draft!.id));
    const syncedItem = refreshedDraft!.items.find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(syncedItem.penaltyDeduction).toBe("250000.00");
    expect(syncedItem.wageReduction).toBe("250000.00");
    expect(syncedItem.deductions).toBe("250000.00");
    expect(syncedItem.net).toBe("750000.00");

    // 6. Approve & pay the run in the SAME month -> full 250,000 settled, status -> APPLIED
    const approvedRun = await approveRun(Number(draft!.id), OWNER);
    expect(approvedRun?.status).toBe("approved");
    await payRun(Number(draft!.id), OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
    });

    const [storedPenalty] = await db()
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, created1.id));
    expect(storedPenalty.status).toBe("APPLIED");
    expect(Number(storedPenalty.payrollRunId)).toBe(Number(draft!.id));
  });

  it("(2) deducts up to remaining absorbableWage (net = 0) after Level 2 advance without blocking approveRun, carries excess to next month, and lets Owner waiveRemainingPenalty + sync draft", async () => {
    const runner = db();
    // Employee 101 has 1,000,000 salary and a 400,000 SALARY_ADVANCE in 2026-08 (remainingWage = 600,000)
    await runner.insert(s.employeeAdvances).values({
      employeeId: 101,
      branchId: BRANCH_MAIN,
      amount: "400000.00",
      remaining: "400000.00",
      monthlyDeduction: "400000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-08",
      status: "ACTIVE",
      createdBy: OWNER.userId,
    });

    // Issue 950,000 penalty (> remaining 600,000 absorbable wage!)
    const pen = await penaltySvc.createEmployeePenalty(OWNER, {
      employeeId: 101,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-08-05",
      reason: "عجز مخزني جسيم يتجاوز المتبقي من راتب الشهر",
      deductionAmount: "950000.00",
    });
    expect(pen.status).toBe("APPROVED");

    const augDraft = await generatePayroll("2026-08", OWNER);
    const augItem = (augDraft?.items ?? []).find((i) => Number(i.employeeId) === 101)!;
    // Level 2 takes 400,000; Level 4 takes all remaining 600,000 -> net = 0.00
    expect(augItem.advanceDeduction).toBe("400000.00");
    expect(augItem.penaltyDeduction).toBe("600000.00");
    expect(augItem.deductions).toBe("1000000.00");
    expect(augItem.net).toBe("0.00");

    // approveRun & payRun succeed without blocking; 350,000 stays APPROVED for next month
    await approveRun(Number(augDraft!.id), OWNER);
    await payRun(Number(augDraft!.id), OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
    });

    const [afterAug] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, pen.id));
    expect(afterAug.status).toBe("APPROVED");
    expect(afterAug.payrollRunId).toBeNull();

    // Generate 2026-09 draft: automatically reserves the remaining 350,000
    const sepDraft = await generatePayroll("2026-09", OWNER);
    const sepItemBefore = (sepDraft?.items ?? []).find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(sepItemBefore.penaltyDeduction).toBe("350000.00");
    expect(sepItemBefore.net).toBe("650000.00");

    // Non-owner manager CANNOT waive remaining penalty
    const mgrCaller = createRouterCaller(HR_MANAGER);
    await expect(
      mgrCaller.penalties.waiveRemaining({
        id: pen.id,
        reason: "محاولة إعفاء من غير المالك",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      penaltySvc.waiveRemainingPenalty(HR_MANAGER, {
        id: pen.id,
        reason: "محاولة إعفاء مباشرة من غير المالك",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Owner partial waiver (150,000) -> 200,000 left in 2026-09 draft
    const ownerCaller = createRouterCaller(OWNER);
    const partialWaive = await ownerCaller.penalties.waiveRemaining({
      id: pen.id,
      amount: "150000.00",
      reason: "تخفيف جزئي بقرار المالك للالتزام",
    });
    expect(partialWaive.waivedAmount).toBe("150000.00");
    expect(partialWaive.remainingAmount).toBe("200000.00");
    expect(partialWaive.status).toBe("APPROVED");

    const sepAfterPartial = await getRun(Number(sepDraft!.id));
    const sepItemMid = sepAfterPartial!.items.find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(sepItemMid.penaltyDeduction).toBe("200000.00");
    expect(sepItemMid.net).toBe("800000.00");

    // Owner waives full remaining balance (omitting amount waives remaining 200,000)
    const fullWaive = await ownerCaller.penalties.waiveRemaining({
      id: pen.id,
      reason: "إعفاء كامل للمتبقي من العقوبة بقرار المالك",
    });
    expect(fullWaive.waivedAmount).toBe("350000.00");
    expect(fullWaive.remainingAmount).toBe("0.00");
    expect(fullWaive.status).toBe("APPLIED");

    const sepAfterFull = await getRun(Number(sepDraft!.id));
    const sepItemFinal = sepAfterFull!.items.find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect((sepItemFinal.penaltyDeduction ?? "0.00")).toBe("0.00");
    expect(sepItemFinal.net).toBe("1000000.00");

    const [finalPen] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, pen.id));
    expect(finalPen.status).toBe("APPLIED");
    expect(finalPen.waivedAmount).toBe("350000.00");
    expect(finalPen.waivedById).toBe(OWNER.userId);
    expect(finalPen.waiverReason).toContain("إعفاء كامل");
  });

  it("(3) enforces 3-day single-penalty guard and 10% monthly payroll cap when enforceTenPercentPenaltyCap = true (H-10)", async () => {
    expect((await getPayrollLegalSettings()).enforceTenPercentPenaltyCap).toBe(
      false,
    );

    const updated = await updatePayrollLegalSettings(
      {
        socialSecurityEnabled: false,
        socialSecurityEmployeeRate: "0",
        socialSecurityEmployerRate: "0",
        socialSecurityBase: "basic",
        incomeTaxEnabled: false,
        incomeTaxBrackets: [],
        incomeTaxExemption: "0",
        endOfServiceEnabled: false,
        endOfServiceDaysPerYear: "0",
        enforceTenPercentPenaltyCap: true,
      },
      OWNER,
    );
    expect(updated.after.enforceTenPercentPenaltyCap).toBe(true);
    expect((await getPayrollLegalSettings()).enforceTenPercentPenaltyCap).toBe(
      true,
    );

    // Rejects > 3 days and > 10% single penalty
    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "SALARY_DEDUCTION",
        decisionDate: "2026-08-03",
        reason: "تجاوز حد 3 أيام عند تفعيل السقف القانوني",
        deductionDays: 4,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "SALARY_DEDUCTION",
        decisionDate: "2026-08-03",
        reason: "تجاوز سقف 10% لقرار واحد عند تفعيل السقف",
        deductionAmount: "150000.00",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Two compliant 70,000 penalties (each <= 10%, combined 140,000 > 10% of 1,000,000)
    await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-08-04",
      reason: "مخالفة أولى ضمن السقف",
      deductionAmount: "70000.00",
    });
    await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-08-12",
      reason: "مخالفة ثانية في الشهر نفسه",
      deductionAmount: "70000.00",
    });

    const draft = await generatePayroll("2026-08", OWNER);
    const item = (draft?.items ?? []).find((i) => Number(i.employeeId) === 101)!;
    expect(item.penaltyDeduction).toBe("100000.00");
    expect(item.net).toBe("900000.00");

    const approved = await approveRun(Number(draft!.id), OWNER);
    expect(approved?.status).toBe("approved");
  });

  it("(4) calculates accurate DAY_DEDUCTION daily rates for hourly employees (5,000 * 8h = 40,000) and monthly-with-allowances custom schedules (SP-05)", async () => {
    const runner = db();
    // Hourly employee: 5,000 IQD/hr, default 8h schedule -> 40,000 IQD/day
    await runner.insert(s.employees).values([
      {
        id: 201,
        branchId: BRANCH_MAIN,
        firstName: "منتظر",
        lastName: "الساعي",
        payType: "hourly",
        salary: "0.00",
        allowances: "0.00",
        dayRates: {
          الأحد: 5000,
          الاثنين: 5000,
          الثلاثاء: 5000,
          الأربعاء: 5000,
          الخميس: 5000,
          الجمعة: 0,
          السبت: 5000,
        },
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 202,
        branchId: BRANCH_MAIN,
        firstName: "سرمد",
        lastName: "الجدولي",
        payType: "monthly",
        salary: "1000000.00",
        allowances: "300000.00",
        // 2026-08 has 31 days: 5 Fridays (Aug 7, 14, 21, 28 -> 4 Fridays in Aug 2026! Wait: Aug 1 2026 is Saturday; Fridays are 7, 14, 21, 28 => 4 Fridays => 27 workdays; if Fri+Sat off => 5 Saturdays (1,8,15,22,29) + 4 Fridays = 9 off => 22 workdays! Let's check June 2026 (30 days): Fridays are Jun 5, 12, 19, 26 = 4 Fridays => 26 scheduled workdays!)
        workSchedule: {
          الأحد: { hours: 8 },
          الاثنين: { hours: 8 },
          الثلاثاء: { hours: 8 },
          الأربعاء: { hours: 8 },
          الخميس: { hours: 8 },
          الجمعة: { hours: 0 },
          السبت: { hours: 8 },
        },
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    const hourlyPen = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 201,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-06-10",
      reason: "خصم يومي عمل لموظف بالساعة",
      deductionDays: 2,
    });
    const [savedHourly] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, hourlyPen.id));
    expect(savedHourly.deductionAmount).toBe("80000.00");

    // June 2026 has 26 scheduled workdays -> (1,000,000 + 300,000) / 26 = 50,000 IQD/day * 2 days = 100,000.00
    const monthlySchedPen = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 202,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-06-10",
      reason: "خصم يومين لموظف شهري بجدول دوام وبدلات ثابتة",
      deductionDays: 2,
    });
    const [savedMonthly] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, monthlySchedPen.id));
    expect(savedMonthly.deductionAmount).toBe("100000.00");
  });

  it("(5) enforces real SUSPENSION (Level 0 pre-statutory deduction without Level 4 or leave double-deduction, blocks PRESENT attendance, device punch folding & openShift, restores cleanly when cancelled) and rejects new DISMISSAL with BAD_REQUEST (IL-01)", async () => {
    const runner = db();
    const mgrCaller = createRouterCaller(HR_MANAGER);

    // 1. New DISMISSAL rejected at both service and router layers
    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "DISMISSAL",
        decisionDate: "2026-08-05",
        reason: "فصل انضباطي يجب أن يمر عبر مسار إنهاء الخدمة الرسمي",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      mgrCaller.penalties.create({
        employeeId: 101,
        penaltyType: "DISMISSAL" as never,
        decisionDate: "2026-08-05",
        reason: "رفض الفصل عبر الراوتر",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 2. SUSPENSION requires valid suspensionFrom..suspensionTo
    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "SUSPENSION",
        decisionDate: "2026-08-05",
        reason: "إيقاف بلا تواريخ",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "SUSPENSION",
        decisionDate: "2026-08-05",
        suspensionFrom: "2026-08-15",
        suspensionTo: "2026-08-10",
        reason: "إيقاف بمدى مقلوب",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 3. Enable 5% employee SS so we prove Level 0 pre-statutory deduction!
    // Employee 101 salary = 900,000 + allowances = 300,000 => 1,200,000 gross (daily = 40,000; basic daily = 30,000)
    await runner
      .update(s.employees)
      .set({ salary: "900000.00", allowances: "300000.00" })
      .where(eq(s.employees.id, 101));

    await updatePayrollLegalSettings(
      {
        socialSecurityEnabled: true,
        socialSecurityEmployeeRate: "5",
        socialSecurityEmployerRate: "12",
        socialSecurityBase: "gross",
        incomeTaxEnabled: false,
        incomeTaxBrackets: [],
        incomeTaxExemption: "0",
        endOfServiceEnabled: false,
        endOfServiceDaysPerYear: "0",
        enforceTenPercentPenaltyCap: false,
      },
      OWNER,
    );

    // Approved unpaid leave on 2026-08-10 (1 day -> leaveDeduction = 900,000 / 30 = 30,000)
    await runner.insert(s.leaveRequests).values({
      employeeId: 101,
      leaveType: "بدون راتب",
      paid: false,
      fromDate: "2026-08-10",
      toDate: "2026-08-10",
      days: 1,
      status: "approved",
    });

    // Generate draft payroll first, then issue SUSPENSION covering 2026-08-10..2026-08-13 (4 calendar days, 1 overlaps unpaid leave -> 3 net suspension days = 3 * 40,000 = 120,000!)
    const draft = await generatePayroll("2026-08", OWNER);
    const susp = await mgrCaller.penalties.create({
      employeeId: 101,
      penaltyType: "SUSPENSION",
      decisionDate: "2026-08-09",
      suspensionFrom: "2026-08-10",
      suspensionTo: "2026-08-13",
      reason: "إيقاف مؤقت عن العمل للتحقيق الإداري",
    });
    expect(susp.status).toBe("APPROVED");

    const syncedRun = await getRun(Number(draft!.id));
    const syncedItem = syncedRun!.items.find(
      (i) => Number(i.employeeId) === 101,
    )!;
    // leaveDeduction = 30,000 (2026-08-10), suspensionDeduction = 120,000 (2026-08-11..13, deduplicated!)
    // Level 0 wageReduction = 150,000; earnedGross = 1,200,000 - 150,000 = 1,050,000 -> 5% SS = 52,500
    expect(syncedItem.leaveDeduction).toBe("30000.00");
    expect(syncedItem.suspensionDeduction).toBe("120000.00");
    expect(syncedItem.wageReduction).toBe("150000.00");
    expect((syncedItem.penaltyDeduction ?? "0.00")).toBe("0.00");
    expect(syncedItem.socialSecurityEmployee).toBe("52500.00");
    expect(syncedItem.net).toBe("997500.00");
    expect(
      await runner
        .select()
        .from(s.payrollPenaltyAllocations)
        .where(eq(s.payrollPenaltyAllocations.penaltyId, susp.id)),
    ).toHaveLength(0);

    // Cancel draft so attendance & shift guards can be tested on 2026-08 without payroll-draft freeze
    await runner.delete(s.payrollItems).where(eq(s.payrollItems.runId, Number(draft!.id)));
    await runner.delete(s.payrollRuns).where(eq(s.payrollRuns.id, Number(draft!.id)));

    // 4. Blocks manual PRESENT attendance during suspension dates
    await expect(
      recordAttendance({
        employeeId: 101,
        attendanceDate: "2026-08-11",
        hours: 8,
        checkIn: "08:00",
        checkOut: "16:00",
        status: "PRESENT",
        actor: HR_MANAGER,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 5. Device punches during suspension are parked without folding payable PRESENT rows
    await runner.insert(s.hrFingerprintDevices).values({
      id: 1,
      name: "جهاز البصمة الرئيسي",
      serialNumber: "SN-T9-1",
      branchId: BRANCH_MAIN,
    });
    await runner.insert(s.hrAttendancePunches).values([
      {
        deviceId: 1,
        serialNumber: "SN-T9-1",
        enrollId: 101,
        employeeId: 101,
        punchAt: "2026-08-12 08:00:00",
      },
      {
        deviceId: 1,
        serialNumber: "SN-T9-1",
        enrollId: 101,
        employeeId: 101,
        punchAt: "2026-08-12 16:00:00",
      },
    ]);
    const foldRes = await processPendingFolds();
    expect(foldRes.parked).toBeGreaterThanOrEqual(1);
    expect(
      await runner
        .select()
        .from(s.attendance)
        .where(eq(s.attendance.employeeId, 101)),
    ).toHaveLength(0);

    // 6. Blocks openShift when employee has active APPROVED SUSPENSION covering baghdadToday()
    const today = baghdadToday();
    const todaySusp = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "SUSPENSION",
      decisionDate: today,
      suspensionFrom: today,
      suspensionTo: today,
      reason: "إيقاف سارٍ اليوم يمنع فتح الوردية",
    });
    await expect(
      openShift(
        { branchId: BRANCH_MAIN, openingBalance: "0", shiftType: "RETAIL" },
        SUSPENDED_USER,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 7. Re-generate 2026-08 draft (proves generatePayroll also computes suspensionDeduction = 120,000),
    // then cancel both suspensions -> draft restores to suspensionDeduction = 0.00 and openShift succeeds!
    const regenDraft = await generatePayroll("2026-08", OWNER);
    const regenItem = (regenDraft?.items ?? []).find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(regenItem.suspensionDeduction).toBe("120000.00");
    expect(regenItem.socialSecurityEmployee).toBe("52500.00");
    expect(regenItem.net).toBe("997500.00");

    await penaltySvc.cancelEmployeePenalty(
      OWNER,
      susp.id,
      "رفع الإيقاف بعد انتهاء التحقيق ببراءة الموظف",
    );
    await penaltySvc.cancelEmployeePenalty(
      OWNER,
      todaySusp.id,
      "رفع إيقاف اليوم والسماح بفتح الوردية",
    );

    const restoredRun = await getRun(Number(regenDraft!.id));
    const restoredItem = restoredRun!.items.find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(restoredItem.suspensionDeduction).toBe("0.00");
    expect(restoredItem.leaveDeduction).toBe("30000.00");
    expect(restoredItem.wageReduction).toBe("30000.00");
    // 1,200,000 - 30,000 = 1,170,000 -> 5% SS = 58,500 -> net = 1,111,500
    expect(restoredItem.socialSecurityEmployee).toBe("58500.00");
    expect(restoredItem.net).toBe("1111500.00");

    const openedShift = await openShift(
      { branchId: BRANCH_MAIN, openingBalance: "0", shiftType: "RETAIL" },
      SUSPENDED_USER,
    );
    expect(openedShift.shiftId).toBeGreaterThan(0);
  });

  it("(6) [Important 1] cancelEmployeePenalty blocks closed financial periods and prelocks draft payroll runs BEFORE employeePenalties FOR UPDATE even on ATTENTION/WARNING penalties", async () => {
    // 1. Issue APPROVED ATTENTION penalty in 2026-06 while period is open, then close 2026-06 -> cancel must fail
    const junPenalty = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "ATTENTION",
      decisionDate: "2026-06-15",
      reason: "لفت نظر في شهر سيُقفل محاسبياً",
    });
    await withTx(async (tx) => {
      await lockPeriod(tx, {
        cutoffDate: "2026-06-30",
        lockedBy: OWNER.userId,
        notes: "إقفال حزيران 2026",
      });
    });
    await expect(
      penaltySvc.cancelEmployeePenalty(
        OWNER,
        junPenalty.id,
        "محاولة إلغاء قرار داخل فترة مقفلة",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Open draft payroll run in 2026-08 and issue APPROVED ATTENTION penalty (deductionAmount = 0.00)
    await generatePayroll("2026-08", OWNER);
    const augAttention = await penaltySvc.createEmployeePenalty(HR_MANAGER, {
      employeeId: 101,
      penaltyType: "ATTENTION",
      decisionDate: "2026-08-15",
      reason: "لفت نظر مع وجود مسودة راتب مفتوحة",
    });

    const lockEvents: string[] = [];
    const origExecute = MySql2PreparedQuery.prototype.execute;
    const spy = vi
      .spyOn(MySql2PreparedQuery.prototype, "execute")
      .mockImplementation(async function (
        this: typeof MySql2PreparedQuery.prototype,
        values,
      ) {
        const q = (
          this as unknown as { query: { sql: string } }
        ).query.sql.toLowerCase();
        if (q.includes("for update")) {
          if (q.includes("from `employees`")) lockEvents.push("employees");
          else if (q.includes("from `payrollruns`"))
            lockEvents.push("payrollRuns");
          else if (q.includes("from `payrollitems`"))
            lockEvents.push("payrollItems");
          else if (q.includes("from `employeepenalties`"))
            lockEvents.push("employeePenalties");
        }
        return origExecute.call(this, values);
      });
    try {
      await penaltySvc.cancelEmployeePenalty(
        OWNER,
        augAttention.id,
        "إلغاء مع فحص ترتيب الأقفال الصارم",
      );
    } finally {
      spy.mockRestore();
    }

    const runIdx = lockEvents.indexOf("payrollRuns");
    const itemIdx = lockEvents.indexOf("payrollItems");
    const penIdx = lockEvents.indexOf("employeePenalties");
    expect(runIdx).toBeGreaterThan(-1);
    expect(itemIdx).toBeGreaterThan(runIdx);
    expect(penIdx).toBeGreaterThan(itemIdx);
  });

  it("(7) [Important 2] waiveRemainingPenalty keeps unpaid approved zero-net run allocation in frozenApprovedPayroll (status stays APPROVED) until payRun settles zero-net evidence", async () => {
    const runner = db();
    // Employee 101 has 1,000,000 salary and 900,000 SALARY_ADVANCE in 2026-08 -> remainingWage = 100,000
    await runner.insert(s.employeeAdvances).values({
      employeeId: 101,
      branchId: BRANCH_MAIN,
      amount: "900000.00",
      remaining: "900000.00",
      monthlyDeduction: "900000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-08",
      status: "ACTIVE",
      createdBy: OWNER.userId,
    });

    // Issue 250,000 penalty -> 100,000 allocated in 2026-08 (net = 0.00), 150,000 unallocated remainder
    const pen = await penaltySvc.createEmployeePenalty(OWNER, {
      employeeId: 101,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-08-05",
      reason: "عقوبة جزئية على مسير صافي صفر معتمد غير مصروف بعد",
      deductionAmount: "250000.00",
    });

    const augDraft = await generatePayroll("2026-08", OWNER);
    const augItem = (augDraft?.items ?? []).find(
      (i) => Number(i.employeeId) === 101,
    )!;
    expect(augItem.net).toBe("0.00");
    expect(augItem.penaltyDeduction).toBe("100000.00");

    // Approve 2026-08 WITHOUT calling payRun yet!
    await approveRun(Number(augDraft!.id), OWNER);

    // Owner waives the 150,000 unallocated carried-over remainder while 2026-08 is still UNPAID approved!
    const waived = await penaltySvc.waiveRemainingPenalty(OWNER, {
      id: pen.id,
      reason: "إعفاء الفائض المرحّل قبل صرف مسير آب",
    });
    expect(waived).toMatchObject({
      id: pen.id,
      waivedAmount: "150000.00",
      remainingAmount: "0.00",
      status: "APPROVED",
    });

    const [beforePay] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, pen.id));
    expect(beforePay.status).toBe("APPROVED");
    expect(beforePay.payrollRunId).toBeNull();

    // Trying to waive again while the remaining 100,000 is frozen in the unpaid approved run rejects cleanly
    await expect(
      penaltySvc.waiveRemainingPenalty(OWNER, {
        id: pen.id,
        reason: "محاولة إعفاء مبلغ محجوز بمسير معتمد",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Now payRun closes 2026-08 and records zero-net settlement evidence -> status transitions to APPLIED!
    await payRun(Number(augDraft!.id), OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
    });
    const [afterPay] = await runner
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, pen.id));
    expect(afterPay.status).toBe("APPLIED");
    expect(Number(afterPay.payrollRunId)).toBe(Number(augDraft!.id));
  });

  it("(8) [Important 4] serializes concurrent auto-generated PEN-YYYYMM-XXXX decision numbers via Step 5 lock without duplicates", async () => {
    const results = await Promise.all([
      penaltySvc.createEmployeePenalty(HR_MANAGER, {
        employeeId: 101,
        penaltyType: "ATTENTION",
        decisionDate: "2026-08-15",
        reason: "قرار متزامن أول بدون رقم يدوي",
      }),
      penaltySvc.createEmployeePenalty(OWNER, {
        employeeId: 102,
        penaltyType: "WARNING",
        decisionDate: "2026-08-16",
        reason: "قرار متزامن ثانٍ بدون رقم يدوي",
      }),
      penaltySvc.createEmployeePenalty(OWNER, {
        employeeId: 101,
        penaltyType: "SALARY_DEDUCTION",
        decisionDate: "2026-08-17",
        reason: "قرار متزامن ثالث بدون رقم يدوي",
        deductionAmount: "25000.00",
      }),
    ]);

    expect(results.map((r) => r.decisionNumber).sort()).toEqual([
      "PEN-202608-0001",
      "PEN-202608-0002",
      "PEN-202608-0003",
    ]);
  });
});
