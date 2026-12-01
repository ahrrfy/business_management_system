import Decimal from "decimal.js";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { appRouter } from "../../routers";
import { truncateTables } from "../../services/__tests__/__testUtils__";
import { getEmployeeStatement } from "../../services/hr/employeeStatement";
import { getMonthlyAttendanceReport } from "../../services/hr/monthlyAttendanceReport";
import * as ledgerSvc from "../../services/ledgerService";
import { reconcileEmployeeAdvances } from "../../services/reconcileService";

const ALL_TABLES = [
  "terminationAdvanceAllocations",
  "advanceSettlements",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "payrollPenaltyAllocations",
  "employeePenalties",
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
  "hrFingerprintDevices",
  "hrAttendanceSettings",
  "attendance",
  "leaveRequests",
  "fixedAssets",
  "financialPeriods",
  "shifts",
  "auditLogs",
  "employees",
  "doubleEntrySettings",
  "monthCloseSequence",
  "branches",
  "users",
];

const OWNER_ID = 1;
const NON_OWNER_HR_ID = 2;

const EMP_37_ID = 37;
const EMP_5_ID = 5;
const EMP_HUSSEIN_ID = 33;

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for Layer 2 E2E tests");
  return d;
}

function makeCaller(user: typeof s.users.$inferSelect) {
  return appRouter.createCaller({
    req: { headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
    sessionId: null,
    nativeClientId: null,
    user: {
      ...user,
      totpEnabledAt: new Date("2026-01-01T00:00:00Z"),
    } as unknown as TrpcContext["user"],
  });
}

async function userById(id: number): Promise<typeof s.users.$inferSelect> {
  const [row] = await db().select().from(s.users).where(eq(s.users.id, id)).limit(1);
  if (!row) throw new Error(`Missing seeded user ${id}`);
  return row;
}

async function seedFullMonthAttendance(
  employeeId: number,
  period: string,
  branchId = 1,
) {
  const [year, month] = period.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const rows: Array<typeof s.attendance.$inferInsert> = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    const ymd = `${period}-${String(day).padStart(2, "0")}`;
    const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
    if (dow === 5) continue;
    rows.push({
      employeeId,
      branchId,
      attendanceDate: ymd,
      status: "PRESENT",
      hours: "8.00",
      hourlyRate: "0.00",
      amount: "0.00",
      source: "fingerprint",
    });
  }
  if (rows.length > 0) {
    await db().insert(s.attendance).values(rows);
  }
}

async function assertAllJournalEntriesBalanced() {
  const d = db();
  const entries = await d.select().from(s.journalEntries);
  const lines = await d.select().from(s.journalLines);
  expect(entries.length).toBeGreaterThan(0);
  for (const je of entries) {
    const jeLines = lines.filter((l) => Number(l.journalId) === Number(je.id));
    expect(jeLines.length).toBeGreaterThan(0);
    const totalDr = jeLines.reduce(
      (sum, l) => sum.plus(new Decimal(l.debit ?? "0")),
      new Decimal(0),
    );
    const totalCr = jeLines.reduce(
      (sum, l) => sum.plus(new Decimal(l.credit ?? "0")),
      new Decimal(0),
    );
    expect(totalDr.toFixed(2)).toBe(totalCr.toFixed(2));
  }
}

async function seedBase() {
  const d = db();
  await d.insert(s.monthCloseSequence).values({
    id: 1,
    status: "NEEDS_BOOTSTRAP",
    version: 0,
  });
  await d.insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "SHADOW",
    shadowCycleId: "e2e-term-remediation-cycle",
  });
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
  ]);
  const grants = {
    version: 1 as const,
    grants: {
      "operation.payroll.advanceGrant": true,
      "operation.hrEnterprise.loans.requestAndDisburse": true,
      "operation.hrRemediation.dryRunAudit": true,
      "operation.hrRemediation.resolveExpiredAdvance": true,
      "operation.hrRemediation.reversePaidPayrollItem": true,
      "operation.hrRemediation.remediateRetroactiveTermination": true,
      "operation.promotions.createTermination": true,
      "operation.promotions.completeTermination": true,
    },
  };
  const userRows: Array<typeof s.users.$inferInsert> = [
    {
      id: OWNER_ID,
      openId: "e2e-term-owner",
      name: "احمد خالد الزبيدي",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
      operationPolicy: grants,
    },
    {
      id: NON_OWNER_HR_ID,
      openId: "e2e-term-hr",
      name: "مدير الموارد البشرية",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: grants,
    },
    {
      id: 37,
      openId: "e2e-emp37-user",
      name: "علي الباكستاني",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
  ];
  await d.insert(s.users).values(userRows);

  await d.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    cashBucket: "TREASURY",
    amount: "50000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: OWNER_ID,
    approvedAt: new Date(),
    referenceNumber: "E2E-TERM-TREASURY-SEED",
    createdBy: OWNER_ID,
  });

  await d.insert(s.hrAttendanceSettings).values({
    id: 1,
    attendancePayEnabled: true,
    attendancePayFrom: "2026-01-01",
    maxDailyHours: "12.00",
  });

  await d.insert(s.employees).values([
    {
      id: EMP_37_ID,
      userId: 37,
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
      id: EMP_5_ID,
      branchId: 1,
      firstName: "علي",
      fatherName: "حامد",
      lastName: "الطائي",
      payType: "monthly",
      salary: "358524.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: false,
    },
    {
      id: EMP_HUSSEIN_ID,
      branchId: 1,
      firstName: "حسين",
      fatherName: "علاء",
      lastName: "الزيرجاوي",
      payType: "monthly",
      salary: "731654.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: false,
    },
  ]);

  await d.insert(s.hrFingerprintDevices).values({
    id: 1,
    name: "جهاز الفرع الرئيسي",
    branchId: 1,
    deviceCode: "DEV-MAIN-1",
    migrated: true,
    status: "online",
  });
  await d.insert(s.hrDeviceUsers).values({
    id: 1,
    deviceId: 1,
    enrollId: 37,
    name: "Ali Pak",
    employeeId: EMP_37_ID,
    effectiveFrom: "2025-01-01",
    effectiveTo: null,
  });

  await seedFullMonthAttendance(EMP_5_ID, "2026-11");
  await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-11");
}

describe("HR Termination & Post-Operation Remediation E2E (Layer 2)", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    await truncateTables(ALL_TABLES);
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Tier 1: F6 Service Termination & Exempt-Attendance Guards ───────────

  it("T1-F6-01: completed termination with lastDay=2026-10-31 excludes employee from 2026-11 payroll while preserving 2026-10 history", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "إنهاء خدمة نهاية شهر 10 موثق",
      zeroAmountsAttested: true,
    });
    await ownerCaller.promotions.completeTermination({ id: Number(term!.id) });

    const novRun = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(novRun!.items!.some((i) => Number(i.employeeId) === EMP_37_ID)).toBe(false);

    const stmtOct = await getEmployeeStatement({
      employeeId: EMP_37_ID,
      period: "2026-10",
    });
    expect(stmtOct?.amountDue).toBe("540000.00");

    const stmtNov = await getEmployeeStatement({
      employeeId: EMP_37_ID,
      period: "2026-11",
    });
    expect(stmtNov?.amountDue).toBe("0.00");

    const reportNov = await getMonthlyAttendanceReport({ period: "2026-11" });
    expect(reportNov.rows.some((r) => Number(r.employeeId) === EMP_37_ID)).toBe(false);
  });

  it("T1-F6-02: pending termination with lastDay=2026-10-31 appears in preflightReadiness and blocks generatePayroll", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "طلب إنهاء معلق",
      zeroAmountsAttested: true,
    });
    expect(term?.status).toBe("pending");

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingTerminations).toHaveLength(1);
    expect(preflight.pendingTerminations[0].employeeId).toBe(EMP_37_ID);
    expect(preflight.hasBlockers).toBe(true);

    await expect(
      ownerCaller.payroll.generate({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T1-F6-03: active attendanceExempt=true employee with 0 punches in 2026-11 triggers preflight & approveRun Owner confirmation gate", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.zeroAttendanceExemptEmployees).toEqual([
      expect.objectContaining({
        employeeId: EMP_37_ID,
        absentDays: 26,
      }),
    ]);

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft?.status).toBe("draft");
    expect(draft?.readinessWarnings.zeroAttendanceExemptEmployees).toHaveLength(1);

    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const approved = await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    expect(approved?.status).toBe("approved");
  });

  it("T1-F6-04: completeTermination rejects with RETROACTIVE_PAYROLL_CONFLICT when 2026-11 payroll is already paid", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "إنهاء متأخر بعد دفع شهر 11",
      zeroAmountsAttested: true,
    });

    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(term!.id) }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      cause: expect.objectContaining({
        code: "RETROACTIVE_PAYROLL_CONFLICT",
        employeeId: EMP_37_ID,
        lastPeriod: "2026-10",
        hasLaterPeriodConflict: true,
      }),
    });
  });

  // ── Tier 1: F7 Single-Employee Post-Payroll Reversal & Retroactive Termination ─

  it("T1-F7-01: CASH_RETURNED single-employee reversal posts PAYMENT_IN_PAYROLL_NET_RETURN + ACCRUAL_REVERSAL while co-workers remain paid", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    const item37 = paid!.items!.find((i) => Number(i.employeeId) === EMP_37_ID)!;

    const rev = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item37.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع راتب الموظف 37 إلى الخزينة",
      clientRequestId: "t1-f7-01-cash-ret",
    });

    expect(rev.mode).toBe("CASH_RETURNED");
    expect(rev.runStatusAfter).toBe("paid");
    expect(rev.returnReceiptId).not.toBeNull();
    expect(rev.accrualReversalEventId).not.toBeNull();
    expect(rev.salaryReturnEventId).not.toBeNull();

    const obs = await db()
      .select()
      .from(s.payrollObligations)
      .where(eq(s.payrollObligations.runId, Number(paid!.id)));
    const ob37 = obs.find((o) => Number(o.employeeId) === EMP_37_ID && o.kind === "SALARY_NET")!;
    const ob5 = obs.find((o) => Number(o.employeeId) === EMP_5_ID && o.kind === "SALARY_NET")!;
    expect(ob37.status).toBe("REVERSED");
    expect(ob5.status).toBe("SETTLED");

    const entries = await db().select().from(s.accountingEntries);
    expect(entries.some((e) => e.postingProfile === "PAYMENT_IN_PAYROLL_NET_RETURN")).toBe(true);
    expect(entries.some((e) => e.postingProfile === "ADJUST_PAYROLL_ACCRUAL_REVERSAL")).toBe(true);
    await assertAllJournalEntriesBalanced();
  });

  it("T1-F7-02: CONVERT_TO_RECEIVABLE single-employee reversal creates OTHER_DEDUCTION advance (540,000.00, payrollPeriod=null), balanced GL, and auditLog", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    const item37 = paid!.items!.find((i) => Number(i.employeeId) === EMP_37_ID)!;

    const rev = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item37.id),
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل راتب شهر 11 المصروف إلى ذمة موظف",
      clientRequestId: "t1-f7-02-receivable",
    });

    expect(rev.mode).toBe("CONVERT_TO_RECEIVABLE");
    expect(rev.receivableAdvanceId).not.toBeNull();

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(rev.receivableAdvanceId)));
    expect(adv.sourceType).toBe("OTHER_DEDUCTION");
    expect(adv.payrollPeriod).toBeNull();
    expect(adv.amount).toBe("540000.00");
    expect(adv.remaining).toBe("540000.00");

    const audits = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "payroll.item.reverse"));
    expect(audits).toHaveLength(1);
    await assertAllJournalEntriesBalanced();
    expect(await reconcileEmployeeAdvances()).toHaveLength(0);
  });

  it("T1-F7-03: remediateRetroactiveTermination atomically reverses 2026-11 paid item, completes 2026-10-31 termination, disables user & hrDeviceUsers", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const res = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      terminationInput: {
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        earnedGrossWages: "0.00",
        settlementEvidenceNote: "وثيقة إنهاء الخدمة الصادرة بنهاية شهر 10",
        zeroAmountsAttested: true,
      },
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "معالجة ذرية لإنهاء خدمة بأثر رجعي وعكس راتب شهر 11",
      clientRequestId: "t1-f7-03-retro",
    });

    expect(res.reversedItems).toHaveLength(1);
    expect(res.userDisabled).toBe(true);
    expect(res.deviceLinksReleased).toBe(1);

    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("terminated");
    expect(String(emp37.terminationDate).slice(0, 10)).toBe("2026-10-31");

    const [term] = await db()
      .select()
      .from(s.employeeTerminations)
      .where(eq(s.employeeTerminations.id, res.terminationId));
    expect(term.status).toBe("completed");

    const [usr] = await db().select().from(s.users).where(eq(s.users.id, 37));
    expect(usr.isActive).toBe(false);

    const [devLink] = await db()
      .select()
      .from(s.hrDeviceUsers)
      .where(eq(s.hrDeviceUsers.employeeId, EMP_37_ID));
    expect(String(devLink.effectiveTo).slice(0, 10)).toBe("2026-10-31");
  });

  it("T1-F7-04: reversing a paid item that settled an advance appends REVERSE settlement and restores employeeAdvances.remaining", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "سلفة ستُستعاد بعكس البند",
      cashBucket: "TREASURY",
      clientRequestId: "t1-f7-04-adv",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const [advSettled] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(advSettled.status).toBe("SETTLED");
    expect(advSettled.remaining).toBe("0.00");

    const item5 = paid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item5.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس بند شامل لسلفة مسواة",
      clientRequestId: "t1-f7-04-rev",
    });

    const settlements = await db()
      .select()
      .from(s.advanceSettlements)
      .where(eq(s.advanceSettlements.advanceId, advSettled.id));
    expect(settlements.some((st) => st.direction === "APPLY")).toBe(true);
    expect(settlements.some((st) => st.direction === "REVERSE")).toBe(true);

    const [advRestored] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, advSettled.id));
    expect(advRestored.status).toBe("ACTIVE");
    expect(advRestored.remaining).toBe("50000.00");
  });

  // ── Tier 1: F8 Read-Only Dry-Run Audit ───────────────────────────────────

  it("T1-F8-01: dryRunAudit dynamically detects expired loans, pending termination, and 0h exempt paid item while ignoring clean employees", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Generate + pay 2026-11 including EMP_37 (0h exempt) and EMP_HUSSEIN (clean)
    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    // Seed expired loan for EMP_5 after payroll.pay so approveRun is not blocked by an unmaterialized request
    await db().insert(s.employeeLoanRequests).values({
      employeeId: EMP_5_ID,
      branchId: 1,
      amount: "114000.00",
      installmentsCount: 1,
      monthlyDeduction: "114000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "t1-f8-01-loan",
      reason: "سلفة لم تصرف",
      status: "PENDING",
      createdById: NON_OWNER_HR_ID,
    });

    // Create pending termination for EMP_37 with lastDay=2026-10-31
    await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "إنهاء معلق بعد دفع شهر 11",
      zeroAmountsAttested: true,
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });

    expect(audit.summary.undisbursedLoanCount).toBe(1);
    expect(audit.summary.pendingTerminationCount).toBe(1);
    expect(audit.summary.zeroAttendanceExemptCount).toBe(1);
    expect(audit.summary.postTerminationPayrollCount).toBe(1);
    expect(audit.zeroAttendanceExemptItems[0].employeeId).toBe(EMP_37_ID);
    expect(audit.postTerminationPayrollItems[0].employeeId).toBe(EMP_37_ID);
    // Clean EMP_HUSSEIN is NOT flagged anywhere
    expect(
      audit.zeroAttendanceExemptItems.some((i) => i.employeeId === EMP_HUSSEIN_ID),
    ).toBe(false);
    expect(
      audit.postTerminationPayrollItems.some((i) => i.employeeId === EMP_HUSSEIN_ID),
    ).toBe(false);
  });

  it("T1-F8-02: dryRunAudit performs ZERO writes across all HR/accounting/audit tables", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const beforeCounts = {
      loans: (await db().select().from(s.employeeLoanRequests)).length,
      advances: (await db().select().from(s.employeeAdvances)).length,
      runs: (await db().select().from(s.payrollRuns)).length,
      items: (await db().select().from(s.payrollItems)).length,
      entries: (await db().select().from(s.accountingEntries)).length,
      audits: (await db().select().from(s.auditLogs)).length,
    };

    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.summary.zeroAttendanceExemptCount).toBe(1);

    const afterCounts = {
      loans: (await db().select().from(s.employeeLoanRequests)).length,
      advances: (await db().select().from(s.employeeAdvances)).length,
      runs: (await db().select().from(s.payrollRuns)).length,
      items: (await db().select().from(s.payrollItems)).length,
      entries: (await db().select().from(s.accountingEntries)).length,
      audits: (await db().select().from(s.auditLogs)).length,
    };
    expect(afterCounts).toEqual(beforeCounts);
  });

  it("T1-F8-03: clean 2026-11 period returns zero anomalies and totalIssues === 0", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    // Give EMP_37 attendance or terminate cleanly before Nov
    await seedFullMonthAttendance(EMP_37_ID, "2026-11");

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.summary.totalIssues).toBe(0);
    expect(audit.undisbursedAdvances).toHaveLength(0);
    expect(audit.pendingTerminations).toHaveLength(0);
    expect(audit.zeroAttendanceExemptItems).toHaveLength(0);
    expect(audit.postTerminationPayrollItems).toHaveLength(0);
  });

  // ── Tier 2: F6 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F6-01: terminationDate month boundaries (2026-10-31 excluded vs 2026-11-01 1 day vs 2026-11-15 15 days prorated)", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    // Update EMP_37 with 2026-10-31, and add two exempt employees with 2026-11-01 & 2026-11-15
    await db()
      .update(s.employees)
      .set({ employmentStatus: "terminated", terminationDate: "2026-10-31" })
      .where(eq(s.employees.id, EMP_37_ID));

    await db().insert(s.employees).values([
      {
        id: 51,
        branchId: 1,
        firstName: "موظف",
        lastName: "أول الشهر",
        payType: "monthly",
        salary: "300000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        terminationDate: "2026-11-01",
        employmentStatus: "terminated",
        attendanceExempt: true,
      },
      {
        id: 52,
        branchId: 1,
        firstName: "موظف",
        lastName: "نصف الشهر",
        payType: "monthly",
        salary: "300000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        terminationDate: "2026-11-15",
        employmentStatus: "terminated",
        attendanceExempt: true,
      },
    ]);

    const run = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(run!.items!.some((i) => Number(i.employeeId) === EMP_37_ID)).toBe(false);
    const item51 = run!.items!.find((i) => Number(i.employeeId) === 51)!;
    const item52 = run!.items!.find((i) => Number(i.employeeId) === 52)!;
    expect(item51.gross).toBe("10000.00"); // 1 / 30 * 300,000
    expect(item52.gross).toBe("150000.00"); // 15 / 30 * 300,000
  });

  it("T2-F6-02: attendanceExempt with >=1 punch is NOT flagged, 0 punches IS flagged, and non-exempt 0 punches uses non-exempt guard", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Give EMP_37 1 attendance punch -> NOT flagged
    await db().insert(s.attendance).values({
      employeeId: EMP_37_ID,
      branchId: 1,
      attendanceDate: "2026-11-02",
      status: "PRESENT",
      hours: "8.00",
      hourlyRate: "0.00",
      amount: "0.00",
      source: "fingerprint",
    });

    const p1 = await ownerCaller.payroll.preflightReadiness({ period: "2026-11" });
    expect(p1.zeroAttendanceExemptEmployees).toHaveLength(0);

    // Add an exempt employee with 0 punches -> flagged
    await db().insert(s.employees).values({
      id: 53,
      branchId: 1,
      firstName: "معفى",
      lastName: "صفر بصمة",
      payType: "monthly",
      salary: "500000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: true,
    });
    const p2 = await ownerCaller.payroll.preflightReadiness({ period: "2026-11" });
    expect(p2.zeroAttendanceExemptEmployees.map((e) => e.employeeId)).toEqual([53]);

    // Add non-exempt employee with 0 punches -> generatePayroll throws non-exempt guard
    await db().insert(s.employees).values({
      id: 54,
      branchId: 1,
      firstName: "عادي",
      lastName: "بلا بصمة",
      payType: "monthly",
      salary: "400000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: false,
    });
    await expect(
      ownerCaller.payroll.generate({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T2-F6-03: future-month pending termination (lastDay=2026-12-15) does NOT block 2026-11 payroll", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await seedFullMonthAttendance(EMP_37_ID, "2026-11");

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-12-15",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "إنهاء مخطط للشهر القادم",
      zeroAmountsAttested: true,
    });
    expect(term?.status).toBe("pending");

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingTerminations).toHaveLength(0);

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft!.items!.some((i) => Number(i.employeeId) === EMP_37_ID)).toBe(true);
  });

  it("T2-F6-04: completeTermination blocked by ASSET_CUSTODY clearance until cleared", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await db().insert(s.fixedAssets).values({
      id: 91,
      code: "AST-9100",
      name: "حاسوب عمل",
      category: "computers",
      branchId: 1,
      custodianId: EMP_37_ID,
      purchaseDate: "2026-01-01",
      purchaseValue: "1000000.00",
      usefulLifeYears: 3,
    });

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "فحص تصفية العهدة قبل الإكمال",
      zeroAmountsAttested: true,
    });

    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(term!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Clear custody -> succeeds
    await db()
      .update(s.fixedAssets)
      .set({ custodianId: null })
      .where(eq(s.fixedAssets.id, 91));
    await ownerCaller.promotions.completeTermination({ id: Number(term!.id) });
    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("terminated");
  });

  it("T2-F6-05: completeTermination (lastDay=2026-10-31) allowed when 2026-11 run is cancelled, rejected with RETROACTIVE_PAYROLL_CONFLICT when approved or paid", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const approved = await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "اختبار حالات المسير المتداخل",
      zeroAmountsAttested: true,
    });

    // Approved run blocks completeTermination
    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(term!.id) }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      cause: expect.objectContaining({ code: "RETROACTIVE_PAYROLL_CONFLICT" }),
    });

    // Reopen/cancel run -> becomes draft (not approved/paid) -> completeTermination succeeds
    await ownerCaller.payroll.cancel({
      id: Number(approved!.id),
      reason: "إعادة فتح المسير",
    });
    await ownerCaller.promotions.completeTermination({ id: Number(term!.id) });
    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("terminated");
  });

  // ── Tier 2: F7 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F7-01: single-employee reversal / retroactive termination respects locked financialPeriods", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    // Lock period covering 2026-11-30
    await db().insert(s.financialPeriods).values({
      cutoffDate: "2026-11-30",
      status: "LOCKED",
      notes: "إقفال شهر 11",
      lockedBy: OWNER_ID,
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    await expect(
      ownerCaller.hrRemediation.remediateRetroactiveTermination({
        employeeId: EMP_37_ID,
        terminationInput: {
          terminationType: "استقالة",
          lastDay: "2026-10-31",
          earnedGrossWages: "0.00",
          settlementEvidenceNote: "اختبار قفل الفترة المالية",
          zeroAmountsAttested: true,
        },
        payrollReversalMode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "محاولة العكس في فترة مقفلة",
        clientRequestId: "t2-f7-01-locked",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Confirm no partial termination or reversal occurred
    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("active");
    expect(paid?.status).toBe("paid");
  });

  it("T2-F7-02: double-execution with same clientRequestId replays idempotently, and new clientRequestId rejects CONFLICT", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    const item37 = paid!.items!.find((i) => Number(i.employeeId) === EMP_37_ID)!;

    const first = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item37.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس أول صالح",
      clientRequestId: "t2-f7-02-same-key",
    });
    expect(first.replayed).toBe(false);

    const replay = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item37.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس أول صالح",
      clientRequestId: "t2-f7-02-same-key",
    });
    expect(replay.replayed).toBe(true);

    await expect(
      ownerCaller.hrRemediation.reversePaidPayrollItem({
        runId: Number(paid!.id),
        itemId: Number(item37.id),
        mode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "محاولة ثانية بمفتاح مختلف",
        clientRequestId: "t2-f7-02-diff-key",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const accrualRevs = await db()
      .select()
      .from(s.payrollAccountingEvents)
      .where(eq(s.payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"));
    expect(accrualRevs).toHaveLength(1);
  });

  it("T2-F7-03: CASH_RETURNED rejects missing/closed DRAWER shift cleanly and succeeds cleanly on TREASURY", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    const item37 = paid!.items!.find((i) => Number(i.employeeId) === EMP_37_ID)!;

    // Request DRAWER without shiftId -> rejected cleanly
    await expect(
      ownerCaller.hrRemediation.reversePaidPayrollItem({
        runId: Number(paid!.id),
        itemId: Number(item37.id),
        mode: "CASH_RETURNED",
        cashBucket: "DRAWER",
        reason: "إرجاع لدرج بدون تحديد وردية",
        clientRequestId: "t2-f7-03-no-shift",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Valid TREASURY return creates balanced IN receipt
    const ok = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(paid!.id),
      itemId: Number(item37.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع صحيح للخزينة",
      clientRequestId: "t2-f7-03-treasury",
    });
    const [rec] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(ok.returnReceiptId)));
    expect(rec.direction).toBe("IN");
    expect(rec.cashBucket).toBe("TREASURY");
    expect(rec.status).toBe("COMPLETED");
  });

  it("T2-F7-04: mid-transaction ledgerSvc.postEntry failure rolls back remediateRetroactiveTermination atomically", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    vi.spyOn(ledgerSvc, "postEntry").mockRejectedValueOnce(
      new Error("Injected GL failure"),
    );

    await expect(
      ownerCaller.hrRemediation.remediateRetroactiveTermination({
        employeeId: EMP_37_ID,
        terminationInput: {
          terminationType: "استقالة",
          lastDay: "2026-10-31",
          earnedGrossWages: "0.00",
          settlementEvidenceNote: "اختبار تراجع ذري كامل",
          zeroAmountsAttested: true,
        },
        payrollReversalMode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "اختبار فشل وسط المعاملة",
        clientRequestId: "t2-f7-04-rollback",
      }),
    ).rejects.toThrow("Injected GL failure");

    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("active");
    expect(await db().select().from(s.employeeTerminations)).toHaveLength(0);
    const refreshedRun = await ownerCaller.payroll.get({ id: Number(paid!.id) });
    expect(refreshedRun?.status).toBe("paid");
  });

  it("T2-F7-05: single-employee reversal on 1-employee run sets runStatusAfter=cancelled vs multi-employee run stays paid", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Multi-employee run (3 employees) -> reversing EMP_37 keeps run paid
    const multiDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(multiDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const multiPaid = await ownerCaller.payroll.pay({
      id: Number(multiDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    const item37 = multiPaid!.items!.find((i) => Number(i.employeeId) === EMP_37_ID)!;

    const multiRev = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(multiPaid!.id),
      itemId: Number(item37.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس موظف واحد من عدة موظفين",
      clientRequestId: "t2-f7-05-multi",
    });
    expect(multiRev.runStatusAfter).toBe("paid");

    // 1-employee run in 2026-12 -> reversing the only employee cancels the run
    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await db()
      .update(s.employees)
      .set({ employmentStatus: "terminated", terminationDate: "2026-11-30" })
      .where(and(eq(s.employees.branchId, 1), eq(s.employees.attendanceExempt, false)));

    const singleDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    expect(singleDraft!.items).toHaveLength(1);
    await ownerCaller.payroll.approve({
      id: Number(singleDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const singlePaid = await ownerCaller.payroll.pay({
      id: Number(singleDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const singleRev = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(singlePaid!.id),
      itemId: Number(singlePaid!.items![0].id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس الموظف الوحيد في مسير شهر 12",
      clientRequestId: "t2-f7-05-single",
    });
    expect(singleRev.runStatusAfter).toBe("cancelled");
    await assertAllJournalEntriesBalanced();
  });

  // ── Tier 2: F8 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F8-01: dryRunAudit rejects invalid period formats (2026-13, bad, empty) with BAD_REQUEST", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    for (const badPeriod of ["2026-13", "bad", ""]) {
      await expect(
        ownerCaller.hrRemediation.dryRunAudit({ period: badPeriod }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("T2-F8-02: dryRunAudit does NOT falsely flag already-terminated employee with 0 punches and no payroll item", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db()
      .update(s.employees)
      .set({ employmentStatus: "terminated", terminationDate: "2026-10-31" })
      .where(eq(s.employees.id, EMP_37_ID));

    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.zeroAttendanceExemptItems).toHaveLength(0);
    expect(audit.postTerminationPayrollItems).toHaveLength(0);
    expect(audit.summary.totalIssues).toBe(0);
  });

  it("T2-F8-03: dryRunAudit does NOT falsely flag cancelled payrollRun containing 0h attendanceExempt item", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.payrollRuns).values({
      id: 901,
      period: "2026-11",
      branchId: 1,
      status: "cancelled",
      revisionNo: 0,
      employeeCount: 1,
      totalGross: "540000.00",
      totalNet: "540000.00",
      createdBy: OWNER_ID,
    });
    await db().insert(s.payrollItems).values({
      id: 9011,
      runId: 901,
      employeeId: EMP_37_ID,
      branchIdSnapshot: 1,
      revisionNo: 0,
      payType: "monthly",
      gross: "540000.00",
      overtime: "0.00",
      commission: "0.00",
      net: "540000.00",
    });

    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.zeroAttendanceExemptItems).toHaveLength(0);
    expect(audit.postTerminationPayrollItems).toHaveLength(0);
  });

  // ── Tier 3: Cross-Feature Pairwise Combinations ─────────────────────────

  it("T3-05: F3 x F6 — 0-hour attendanceExempt flagged in draft, Owner removes via termination or attests explicitly before approveRun", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft?.status).toBe("draft");
    expect(draft?.readinessWarnings.zeroAttendanceExemptEmployees).toHaveLength(1);

    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const approved = await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    expect(approved?.status).toBe("approved");
  });

  it("T3-06: F5 x F7 — employee with settled advance in paid 2026-11 item -> reversal restores advance -> retroactive termination settles via terminationAdvanceAllocations", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_37_ID,
      amount: "100000.00",
      reason: "سلفة قبل العكس والإنهاء",
      cashBucket: "TREASURY",
      clientRequestId: "t3-06-adv",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    // Atomic retroactive termination reverses 2026-11 item (restoring 100k advance) and settles advance in termination
    const retro = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      terminationInput: {
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        earnedGrossWages: "100000.00",
        advanceRecovery: "100000.00",
        settlementEvidenceNote: "تسوية استرداد السلفة ضمن مستحقات نهاية الخدمة",
        zeroAmountsAttested: true,
      },
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس راتب شهر 11 واستعادة السلفة لتسويتها في نهاية الخدمة",
      clientRequestId: "t3-06-retro",
    });
    expect(retro.reversedItems).toHaveLength(1);

    const allocs = await db()
      .select()
      .from(s.terminationAdvanceAllocations)
      .where(eq(s.terminationAdvanceAllocations.terminationId, retro.terminationId));
    expect(allocs).toHaveLength(1);
    expect(allocs[0].amount).toBe("100000.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_37_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");
    await assertAllJournalEntriesBalanced();
  });

  it("T3-07: F6 x F7 — pending termination blocker -> RETROACTIVE_PAYROLL_CONFLICT -> atomic remediateRetroactiveTermination succeeds", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "طلب إنهاء خدمة معلق قبل المعالجة الذرية",
      zeroAmountsAttested: true,
    });

    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(term!.id) }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      cause: expect.objectContaining({ code: "RETROACTIVE_PAYROLL_CONFLICT" }),
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const retro = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      existingTerminationId: Number(term!.id),
      payrollReversalMode: "CONVERT_TO_RECEIVABLE",
      reason: "إكمال الطلب المعلق بأثر رجعي وتحويل الصافي لذمة",
      clientRequestId: "t3-07-retro",
    });
    expect(retro.terminationId).toBe(Number(term!.id));
    expect(retro.reversedItems).toHaveLength(1);
    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("terminated");
  });

  it("T3-08: F7 x F8 — dryRunAudit detects EMP-37 anomaly -> remediate -> re-run dryRunAudit reports totalIssues === 0", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "توثيق إنهاء الشهر السابق",
      zeroAmountsAttested: true,
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const auditBefore = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(auditBefore.summary.totalIssues).toBeGreaterThan(0);

    await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      existingTerminationId: Number(term!.id),
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "معالجة كاملة لحالة الموظف 37",
      clientRequestId: "t3-08-retro",
    });

    const auditAfter = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(auditAfter.summary.totalIssues).toBe(0);
  });

  // ── Tier 4: Real-World Production Incident Workloads ─────────────────────

  it("T4-03: EMP-37 month-10 termination & 0-hour attendanceExempt prevention in Nov 2026", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Subcase B: Active EMP-37 (540k, attendanceExempt=true, 0 punches = 26 absent days)
    // stays draft & flags 0-hour exempt warning requiring explicit Owner review
    const draftB = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draftB?.status).toBe("draft");
    expect(draftB?.readinessWarnings.zeroAttendanceExemptEmployees).toEqual([
      expect.objectContaining({ employeeId: EMP_37_ID, absentDays: 26 }),
    ]);
    await expect(
      ownerCaller.payroll.approve({ id: Number(draftB!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await ownerCaller.payroll.cancel({ id: Number(draftB!.id) });

    // Subcase A: createTermination(lastDay="2026-10-31") pending -> preflight & generatePayroll block before paying 540k
    const term = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "وثيقة استقالة EMP-37 نهاية شهر 10",
      zeroAmountsAttested: true,
    });
    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingTerminations).toHaveLength(1);
    await expect(
      ownerCaller.payroll.generate({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Complete termination -> Nov payroll excludes EMP-37 completely
    await ownerCaller.promotions.completeTermination({ id: Number(term!.id) });
    const novClean = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(novClean!.items!.some((i) => Number(i.employeeId) === EMP_37_ID)).toBe(false);
  });

  it("T4-04: EMP-37 post-incident retroactive termination & single-employee 540,000 recovery (CASH_RETURNED + CONVERT_TO_RECEIVABLE)", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Seed Hussein (-150k) & paid Nov 2026 payroll including EMP-37 (540k), EMP-5, Hussein
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_HUSSEIN_ID,
      amount: "150000.00",
      reason: "سلفة حسين",
      cashBucket: "TREASURY",
      clientRequestId: "t4-04-hussein-adv",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(draft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(paid?.status).toBe("paid");

    vi.setSystemTime(new Date("2026-12-01T09:34:25Z"));
    const auditBefore = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(auditBefore.zeroAttendanceExemptItems).toHaveLength(1);
    expect(auditBefore.zeroAttendanceExemptItems[0].employeeId).toBe(EMP_37_ID);

    // Direct completeTermination rejects with RETROACTIVE_PAYROLL_CONFLICT
    const pendingTerm = await hrCaller.promotions.createTermination({
      employeeId: EMP_37_ID,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "إنهاء خدمة EMP-37 بتاريخ 2026-10-31",
      zeroAmountsAttested: true,
    });
    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(pendingTerm!.id) }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      cause: expect.objectContaining({ code: "RETROACTIVE_PAYROLL_CONFLICT" }),
    });

    // Variant 1: CASH_RETURNED atomic remediation
    const retro = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      existingTerminationId: Number(pendingTerm!.id),
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "عكس راتب EMP-37 واستكمال إنهاء الخدمة بتاريخ 2026-10-31",
      clientRequestId: "t4-04-cash-ret",
    });
    expect(retro.reversedItems[0].reversedAmount).toBe("540000.00");
    expect(retro.userDisabled).toBe(true);
    expect(retro.deviceLinksReleased).toBe(1);

    const [emp37] = await db()
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, EMP_37_ID));
    expect(emp37.employmentStatus).toBe("terminated");
    expect(String(emp37.terminationDate).slice(0, 10)).toBe("2026-10-31");

    // Other employees remain paid
    const obs = await db()
      .select()
      .from(s.payrollObligations)
      .where(eq(s.payrollObligations.runId, Number(paid!.id)));
    expect(
      obs.find((o) => Number(o.employeeId) === EMP_5_ID && o.kind === "SALARY_NET")?.status,
    ).toBe("SETTLED");
    expect(
      obs.find((o) => Number(o.employeeId) === EMP_HUSSEIN_ID && o.kind === "SALARY_NET")?.status,
    ).toBe("SETTLED");

    // Dec 2026 payroll excludes EMP-37
    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");
    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    expect(decDraft!.items!.some((i) => Number(i.employeeId) === EMP_37_ID)).toBe(false);

    // Variant 2: CONVERT_TO_RECEIVABLE on a second retroactive employee in Dec
    await db().insert(s.employees).values({
      id: 39,
      branchId: 1,
      firstName: "موظف",
      lastName: "ذمة",
      payType: "monthly",
      salary: "400000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: true,
    });
    // Regenerate Dec? Better: generate 2026-12 after cancelling decDraft, pay it, then convert emp 39 to receivable
    await ownerCaller.payroll.cancel({ id: Number(decDraft!.id) });
    const decDraft2 = await ownerCaller.payroll.generate({ period: "2026-12" });
    await ownerCaller.payroll.approve({
      id: Number(decDraft2!.id),
      confirmedZeroAttendanceEmployeeIds: [39],
    });
    await ownerCaller.payroll.pay({
      id: Number(decDraft2!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const retroRec = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: 39,
      terminationInput: {
        terminationType: "استقالة",
        lastDay: "2026-11-30",
        earnedGrossWages: "0.00",
        settlementEvidenceNote: "تحويل الراتب المصروف لذمة عند الإنهاء بأثر رجعي",
        zeroAmountsAttested: true,
      },
      payrollReversalMode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل راتب ديسمبر المصروف إلى ذمة وإكمال إنهاء شهر 11",
      clientRequestId: "t4-04-receivable",
    });
    expect(retroRec.reversedItems[0].mode).toBe("CONVERT_TO_RECEIVABLE");
    expect(retroRec.reversedItems[0].receivableAdvanceId).not.toBeNull();

    await assertAllJournalEntriesBalanced();
    expect(await reconcileEmployeeAdvances()).toHaveLength(0);
  });

  it("T5-01: reversing a paid payroll item releases its disciplinary penalty allocation for full collection in 2026-12", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const [penRes] = await db().insert(s.employeePenalties).values({
      employeeId: EMP_37_ID,
      branchId: 1,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-T5-01-E2E",
      decisionDate: "2026-11-05",
      reason: "عقوبة اختبار تحرير التخصيص عند عكس بند فردي",
      deductionAmount: "50000.00",
      status: "APPROVED",
      createdById: OWNER_ID,
      approvedById: OWNER_ID,
    });
    const penaltyId = Number(penRes.insertId);

    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp37NovItem = novDraft!.items!.find(
      (i) => Number(i.employeeId) === EMP_37_ID,
    )!;
    expect(emp37NovItem.penaltyDeduction).toBe("50000.00");

    await ownerCaller.payroll.approve({
      id: Number(novDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const novPaid = await ownerCaller.payroll.pay({
      id: Number(novDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(novPaid?.status).toBe("paid");

    const [penAfterNov] = await db()
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, penaltyId));
    expect(penAfterNov.status).toBe("APPLIED");

    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
    await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(novPaid!.id),
      itemId: Number(emp37NovItem.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-05",
      reason: "عكس بند EMP-37 لتحرير العقوبة للشهر اللاحق",
      clientRequestId: "t5-01-rev-emp37",
    });

    const [penAfterRev] = await db()
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, penaltyId));
    expect(penAfterRev.status).toBe("APPROVED");
    expect(penAfterRev.payrollRunId).toBeNull();

    // Immutable allocation audit row from Nov remains preserved
    const novAllocs = await db()
      .select()
      .from(s.payrollPenaltyAllocations)
      .where(eq(s.payrollPenaltyAllocations.penaltyId, penaltyId));
    expect(novAllocs).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");
    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    const emp37DecItem = decDraft!.items!.find(
      (i) => Number(i.employeeId) === EMP_37_ID,
    )!;
    expect(emp37DecItem.penaltyDeduction).toBe("50000.00");

    await ownerCaller.payroll.approve({
      id: Number(decDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const decPaid = await ownerCaller.payroll.pay({
      id: Number(decDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(decPaid?.status).toBe("paid");

    const [penAfterDec] = await db()
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, penaltyId));
    expect(penAfterDec.status).toBe("APPLIED");
    expect(Number(penAfterDec.payrollRunId)).toBe(Number(decPaid!.id));

    await assertAllJournalEntriesBalanced();
  });

  it("T5-02: global lock order paths complete cleanly for DISBURSE_LATE (DRAWER) and retroactive termination with linked user", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await db().insert(s.shifts).values({
      id: 952,
      branchId: 1,
      userId: OWNER_ID,
      status: "OPEN",
      openingBalance: "250000.00",
    });
    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({
      id: Number(novDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    await ownerCaller.payroll.pay({
      id: Number(novDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    // Seed expired 2026-11 loan after 2026-11 payroll.pay so approveRun is not blocked by an un-disbursed request
    const [loanRes] = await db().insert(s.employeeLoanRequests).values({
      employeeId: EMP_5_ID,
      branchId: 1,
      amount: "20000.00",
      installmentsCount: 1,
      monthlyDeduction: "20000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "t5-02-expired-loan-drawer",
      reason: "سلفة متأخرة من الدرج",
      status: "APPROVED",
      createdById: NON_OWNER_HR_ID,
    });

    vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));
    const lateDrawer = await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: Number(loanRes.insertId),
      action: "DISBURSE_LATE",
      cashBucket: "DRAWER",
      targetMode: "OTHER_DEDUCTION",
      reason: "صرف متأخر من الدرج بترتيب الأقفال الصحيح",
      clientRequestId: "t5-02-late-drawer",
    });
    expect(lateDrawer.status).toBe("DISBURSED");

    const retro = await ownerCaller.hrRemediation.remediateRetroactiveTermination({
      employeeId: EMP_37_ID,
      terminationInput: {
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        earnedGrossWages: "0.00",
        settlementEvidenceNote: "اختبار ترتيب الأقفال للإنهاء بأثر رجعي",
        zeroAmountsAttested: true,
      },
      payrollReversalMode: "CONVERT_TO_RECEIVABLE",
      reason: "عكس راتب EMP-37 وإكمال إنهاء شهر 10",
      clientRequestId: "t5-02-retro-37",
    });
    expect(retro.userDisabled).toBe(true);

    const [disabledUser] = await db()
      .select({ isActive: s.users.isActive })
      .from(s.users)
      .where(eq(s.users.id, 37));
    expect(disabledUser.isActive).toBe(false);

    await assertAllJournalEntriesBalanced();
    expect(await reconcileEmployeeAdvances()).toHaveLength(0);
  });

  it("T5-03: payroll.cancel rejects reopening a partially item-reversed approved run while remaining items stay payable", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp37Item = novDraft!.items!.find(
      (i) => Number(i.employeeId) === EMP_37_ID,
    )!;
    await ownerCaller.payroll.approve({
      id: Number(novDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });

    const rev = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(novDraft!.id),
      itemId: Number(emp37Item.id),
      mode: "CASH_RETURNED",
      reason: "عكس بند EMP-37 قبل الصرف من مسير معتمد",
      clientRequestId: "t5-03-unpaid-rev-37",
    });
    expect(rev.mode).toBe("UNPAID_ACCRUAL_REVERSAL");
    expect(rev.runStatusAfter).toBe("approved");

    await expect(
      ownerCaller.payroll.cancel({
        id: Number(novDraft!.id),
        reason: "محاولة إعادة فتح مسير بعد عكس أحد بنوده",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Remaining employees can still be paid without bricking the run
    const paid = await ownerCaller.payroll.pay({
      id: Number(novDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(paid?.status).toBe("paid");
    await assertAllJournalEntriesBalanced();
  });

  it("T5-04: reversePaidPayrollItem replays idempotently across Baghdad midnight when returnedAt is omitted", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp37Item = novDraft!.items!.find(
      (i) => Number(i.employeeId) === EMP_37_ID,
    )!;
    await ownerCaller.payroll.approve({
      id: Number(novDraft!.id),
      confirmedZeroAttendanceEmployeeIds: [EMP_37_ID],
    });
    const novPaid = await ownerCaller.payroll.pay({
      id: Number(novDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    // 2026-11-30T20:59:59Z == 2026-11-30 23:59:59 Asia/Baghdad
    vi.setSystemTime(new Date("2026-11-30T20:59:59Z"));
    const first = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(novPaid!.id),
      itemId: Number(emp37Item.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع نقدي قبل منتصف ليل بغداد بدون تمرير التاريخ",
      clientRequestId: "t5-04-baghdad-midnight",
    });
    expect(first.replayed).toBe(false);

    // 2026-11-30T21:00:00Z == 2026-12-01 00:00:00 Asia/Baghdad
    vi.setSystemTime(new Date("2026-11-30T21:00:00Z"));
    const replay = await ownerCaller.hrRemediation.reversePaidPayrollItem({
      runId: Number(novPaid!.id),
      itemId: Number(emp37Item.id),
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع نقدي قبل منتصف ليل بغداد بدون تمرير التاريخ",
      clientRequestId: "t5-04-baghdad-midnight",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.itemId).toBe(Number(emp37Item.id));

    await assertAllJournalEntriesBalanced();
  });
});
