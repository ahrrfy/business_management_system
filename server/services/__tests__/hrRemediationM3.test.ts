/**
 * اختبارات التكامل (DB) لمرحلة M3 — عكس بند راتب فردي مدفوع، إنهاء الخدمة بأثر رجعي، والتدقيق الجاف (F7، F8).
 */
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import type { Actor } from "../tx";
import {
  approveRun,
  generatePayroll,
  payRun,
} from "../payrollService";
import { reverseOrAdjustPaidPayrollItem } from "../payroll/itemRemediation";
import {
  dryRunAudit,
  remediateRetroactiveTerminationAndPayroll,
} from "../hr/hrRemediationService";
import {
  completeTermination,
  createTermination,
} from "../promotionService";
import { requestAndDisburseEmployeeLoan } from "../employeeLoanService";
import { reconcileEmployeeAdvances } from "../reconcileService";

const TABLES = [
  "terminationAdvanceAllocations",
  "advanceSettlements",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "payrollPenaltyAllocations",
  "payrollItems",
  "payrollRuns",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "idempotencyKeys",
  "receipts",
  "employeeAdvances",
  "employeeLoanRequests",
  "employeeTerminations",
  "hrDeviceUsers",
  "hrAttendanceSettings",
  "attendance",
  "leaveRequests",
  "shifts",
  "auditLogs",
  "employees",
  "accounts",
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
      openId: "m3-owner",
      name: "مالك النظام",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 2,
      openId: "m3-manager",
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
  // Seed treasury balance so cash payroll and advance disbursements succeed
  await d.insert(s.receipts).values({
    id: 1,
    branchId: 1,
    cashBucket: "TREASURY",
    direction: "IN",
    amount: "50000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: 1,
    approvedAt: new Date(),
    partyType: "OTHER",
    description: "رصيد افتتاحي للاختبار",
    createdBy: 1,
  });
}

describe("M3 HR & Payroll Remediation Integration (DB)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    await resetDb();
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reverses a single paid employee via CONVERT_TO_RECEIVABLE while keeping co-workers paid and zero advance drift", async () => {
    const d = db();
    await d.insert(s.employees).values([
      {
        id: 10,
        firstName: "موظف",
        lastName: "أول",
        branchId: 1,
        payType: "monthly",
        salary: "600000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 11,
        firstName: "موظف",
        lastName: "ثان",
        branchId: 1,
        payType: "monthly",
        salary: "600000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    vi.setSystemTime(new Date("2026-11-28T10:00:00.000Z"));
    await requestAndDisburseEmployeeLoan(
      ownerActor,
      {
        employeeId: 10,
        amount: "100000.00",
        reason: "سلفة شهر 11",
        cashBucket: "TREASURY",
        clientRequestId: "m3-adv-10-001",
      },
    );

    const gen = await generatePayroll("2026-11", ownerActor);
    const runId = Number(gen!.id);
    await approveRun(runId, ownerActor, {
      confirmedZeroAttendanceEmployeeIds: [10, 11],
    });
    await payRun(runId, ownerActor, { paymentMethod: "CASH", cashBucket: "TREASURY" });

    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    const items = await d
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.runId, runId));
    const item10 = items.find((i) => Number(i.employeeId) === 10)!;

    const rev = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId,
      itemId: Number(item10.id),
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "عكس بند الموظف 10 وتحويل الصافي إلى ذمة",
      clientRequestId: "m3-rev-item-10-001",
    });

    expect(rev.mode).toBe("CONVERT_TO_RECEIVABLE");
    expect(rev.runStatusAfter).toBe("paid");
    expect(rev.receivableAdvanceId).not.toBeNull();

    const activeAdvances10 = await d
      .select()
      .from(s.employeeAdvances)
      .where(
        and(
          eq(s.employeeAdvances.employeeId, 10),
          eq(s.employeeAdvances.status, "ACTIVE"),
        ),
      );
    expect(activeAdvances10.length).toBe(2);

    const advRec = await reconcileEmployeeAdvances();
    expect(advRec).toHaveLength(0);
  });

  it("executes atomic retroactive termination in month M + reversal of month M+1 paid payroll and reflects in read-only dryRunAudit", async () => {
    const d = db();
    await d.insert(s.employees).values([
      {
        id: 20,
        firstName: "موظف",
        lastName: "رجعي",
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    const gen = await generatePayroll("2026-11", ownerActor);
    const runId = Number(gen!.id);
    await approveRun(runId, ownerActor, {
      confirmedZeroAttendanceEmployeeIds: [20],
    });
    await payRun(runId, ownerActor, { paymentMethod: "CASH", cashBucket: "TREASURY" });

    await createTermination(
      {
        employeeId: 20,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        breakdown: { earnedGrossWages: "0.00" },
        settlementEvidenceNote: "وثيقة إنهاء خدمة موقعة نهاية شهر 10",
        zeroAmountsAttested: true,
      },
      managerActor,
    );

    const terms = await d
      .select()
      .from(s.employeeTerminations)
      .where(eq(s.employeeTerminations.employeeId, 20));
    expect(terms.length).toBe(1);

    await expect(completeTermination(Number(terms[0].id), ownerActor)).rejects.toThrow();

    const preAudit = await dryRunAudit(ownerActor, { period: "2026-11" });
    expect(preAudit.pendingTerminations.length).toBe(1);
    expect(preAudit.postTerminationPayrollItems.length).toBe(1);

    const res = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 20,
      existingTerminationId: Number(terms[0].id),
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إكمال إنهاء خدمة الشهر السابق وعكس الراتب المصروف نقداً",
      clientRequestId: "m3-retro-term-20-001",
    });

    expect(res.reversedItems.length).toBe(1);
    const [emp20] = await d
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, 20));
    expect(emp20.employmentStatus).toBe("terminated");
    expect(String(emp20.terminationDate).slice(0, 10)).toBe("2026-10-31");

    const postAudit = await dryRunAudit(ownerActor, { period: "2026-11" });
    expect(postAudit.summary.pendingTerminationCount).toBe(0);
    expect(postAudit.summary.postTerminationPayrollCount).toBe(0);
  });
});
