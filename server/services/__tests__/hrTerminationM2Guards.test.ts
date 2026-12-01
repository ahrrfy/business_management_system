/**
 * اختبارات تكامل (DB) لمرحلة M2 — حراسة إنهاء الخدمة المعلّق، إقرار المعفيين بصفر بصمات، والفحص الرجعي (F6).
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import type { Actor } from "../tx";
import { getEmployee } from "../employeeService";
import { getEmployeeStatement } from "../hr/employeeStatement";
import { getMonthlyAttendanceReport } from "../hr/monthlyAttendanceReport";
import {
  approveRun,
  generatePayroll,
  getPayrollPreflightReadiness,
} from "../payrollService";
import {
  completeTermination,
  createTermination,
  listTerminations,
} from "../promotionService";

const TABLES = [
  "terminationAdvanceAllocations",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "payrollPenaltyAllocations",
  "payrollItems",
  "payrollRuns",
  "employeeTerminations",
  "hrDeviceUsers",
  "hrAttendanceSettings",
  "attendance",
  "leaveRequests",
  "auditLogs",
  "employees",
  "branches",
  "users",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function resetDb() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of TABLES) {
    await d.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

const ownerActor: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const managerActor: Actor = { userId: 2, branchId: 1, role: "manager", isOwner: false };

async function seedBase() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
  ]);
  await d.insert(s.users).values([
    {
      id: 1,
      openId: "m2-owner",
      name: "مالك النظام",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 2,
      openId: "m2-manager",
      name: "مدير الفرع",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
  ]);
  await d.insert(s.hrAttendanceSettings).values({
    id: 1,
    attendancePayEnabled: true,
    attendancePayFrom: "2026-01-01",
    maxDailyHours: "12.00",
  });
  await d.insert(s.employees).values([
    {
      id: 37,
      branchId: 1,
      firstName: "علي",
      lastName: "الباكستاني",
      payType: "monthly",
      salary: "540000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: true,
    },
    {
      id: 38,
      branchId: 1,
      firstName: "حسن",
      lastName: "سالم",
      payType: "monthly",
      salary: "600000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: false,
    },
  ]);
}

describe("M2 HR Termination & Zero-Attendance Exempt Guards (F6)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    await resetDb();
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("F6.1 & F6.2: exposes pendingTermination on getEmployee/listTerminations, blocks generatePayroll & approveRun, and excludes employee after completeTermination", async () => {
    const d = db();
    // Give employee 38 an approved unpaid leave so only employee 37 triggers zeroAttendanceExempt
    await d.insert(s.leaveRequests).values({
      employeeId: 38,
      leaveType: "unpaid",
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      days: 30,
      paid: false,
      status: "approved",
      decidedBy: 1,
    });

    const term = await createTermination(
      {
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        breakdown: { earnedGrossWages: "0.00" },
        settlementEvidenceNote: "تسوية نهائية موثقة للاختبار",
        zeroAmountsAttested: true,
      },
      managerActor,
    );
    expect(term?.status).toBe("pending");

    const empDetail = await getEmployee(37, { branchId: 1 });
    expect(empDetail?.pendingTermination).toEqual({
      id: Number(term!.id),
      lastDay: "2026-10-31",
      terminationType: "استقالة",
    });

    const filteredTerms = await listTerminations(
      { userId: 1, branchId: 1, role: "admin", isOwner: true },
      37,
    );
    expect(filteredTerms).toHaveLength(1);

    const preflight = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflight.pendingTerminations).toHaveLength(1);
    expect(preflight.zeroAttendanceExemptEmployees).toHaveLength(1);
    expect(preflight.hasBlockers).toBe(true);

    await expect(generatePayroll("2026-11", ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    await completeTermination(Number(term!.id), ownerActor);

    // After completion for 2026-10-31, employee 37 is excluded from 2026-11 payroll & statement
    const run = await generatePayroll("2026-11", ownerActor);
    expect(run.items?.some((it) => Number(it.employeeId) === 37)).toBe(false);

    const stmtNov = await getEmployeeStatement({ employeeId: 37, period: "2026-11" });
    expect(stmtNov?.amountDue).toBe("0.00");
    expect(stmtNov?.employee.employmentStatus).toBe("terminated");
    expect(stmtNov?.employee.terminationDate).toBe("2026-10-31");

    const reportNov = await getMonthlyAttendanceReport({ period: "2026-11" });
    expect(reportNov.rows.some((r) => Number(r.employeeId) === 37)).toBe(false);

    // Historical month (2026-10) preserves active statement window
    const stmtOct = await getEmployeeStatement({ employeeId: 37, period: "2026-10" });
    expect(stmtOct?.amountDue).toBe("540000.00");
  });

  it("F6.3: generatePayroll warns for zeroAttendanceExempt and approveRun requires Owner confirmation + audit log", async () => {
    const d = db();
    await d.insert(s.leaveRequests).values({
      employeeId: 38,
      leaveType: "unpaid",
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      days: 30,
      paid: false,
      status: "approved",
      decidedBy: 1,
    });

    const draft = await generatePayroll("2026-11", ownerActor);
    expect(draft.status).toBe("draft");
    expect(draft.readinessWarnings.zeroAttendanceExemptEmployees).toEqual([
      expect.objectContaining({
        employeeId: 37,
        absentDays: 26,
      }),
    ]);

    await expect(approveRun(Number(draft.id), ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    const approved = await approveRun(Number(draft.id), ownerActor, {
      confirmedZeroAttendanceEmployeeIds: [37],
    });
    expect(approved.status).toBe("approved");

    const audits = await d
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "payroll.zeroAttendanceExempt.confirmed"));
    expect(audits).toHaveLength(1);
  });

  it("F6.4: completeTermination rejects retroactive later-month payroll with RETROACTIVE_PAYROLL_CONFLICT", async () => {
    const d = db();
    await d.insert(s.payrollRuns).values({
      id: 95,
      period: "2026-11",
      status: "paid",
      revisionNo: 0,
      approvedBy: 1,
      approvedAt: new Date("2026-11-28T12:00:00Z"),
      paidAt: new Date("2026-11-29T12:00:00Z"),
    });
    await d.insert(s.payrollItems).values({
      id: 951,
      runId: 95,
      employeeId: 37,
      branchIdSnapshot: 1,
      revisionNo: 0,
      payType: "monthly",
      gross: "540000.00",
      overtime: "0.00",
      commission: "0.00",
      net: "540000.00",
    });

    const term = await createTermination(
      {
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        breakdown: { earnedGrossWages: "0.00" },
        settlementEvidenceNote: "إنهاء خدمة متأخر بعد صرف شهر ١١",
        zeroAmountsAttested: true,
      },
      managerActor,
    );

    await expect(
      completeTermination(Number(term!.id), ownerActor),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      cause: {
        code: "RETROACTIVE_PAYROLL_CONFLICT",
        employeeId: 37,
        lastDay: "2026-10-31",
        lastPeriod: "2026-10",
        hasLaterPeriodConflict: true,
      },
    });
  });

  it("F6.2 (stale draft): completing month-M termination after M+1 draft exists flags preflightReadiness and blocks approveRun", async () => {
    const d = db();
    await d.insert(s.leaveRequests).values({
      employeeId: 38,
      leaveType: "unpaid",
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      days: 30,
      paid: false,
      status: "approved",
      decidedBy: 1,
    });

    const draft = await generatePayroll("2026-11", ownerActor);
    expect(draft.status).toBe("draft");
    expect(draft.items?.some((it) => Number(it.employeeId) === 37)).toBe(true);

    const term = await createTermination(
      {
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        breakdown: { earnedGrossWages: "0.00" },
        settlementEvidenceNote: "إنهاء خدمة بعد توليد مسودة شهر ١١",
        zeroAmountsAttested: true,
      },
      managerActor,
    );
    await completeTermination(Number(term!.id), ownerActor);

    const preflight = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflight.terminatedInDraftEmployees).toEqual([
      expect.objectContaining({
        employeeId: 37,
        terminationDate: "2026-10-31",
      }),
    ]);
    expect(preflight.hasBlockers).toBe(true);

    await expect(
      approveRun(Number(draft.id), ownerActor, {
        confirmedZeroAttendanceEmployeeIds: [37],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});
