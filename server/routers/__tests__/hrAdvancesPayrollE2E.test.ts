import Decimal from "decimal.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { appRouter } from "../../routers";
import { truncateTables } from "../../services/__tests__/__testUtils__";
import * as ledgerSvc from "../../services/ledgerService";
import { reconcileEmployeeAdvances } from "../../services/reconcileService";
import { syncAllAdvancesForDraftRunTx } from "../../services/payroll/syncAdvances";
import { withTx } from "../../services/tx";

const ALL_TABLES = [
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
  "hrFingerprintDevices",
  "hrAttendanceSettings",
  "attendance",
  "leaveRequests",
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
const OWNER_CHECKER_ID = 2;
const NON_OWNER_HR_ID = 3;
const CASHIER_ID = 4;
const LOW_CAP_HR_ID = 5;

const EMP_5_ID = 5;
const EMP_32_ID = 32;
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
    if (dow === 5) continue; // الجمعة عطلة أسبوعية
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

async function seedBase(opts?: {
  attendancePayEnabled?: boolean;
  seedEmployees?: boolean;
}) {
  const d = db();
  const attendancePayEnabled = opts?.attendancePayEnabled ?? true;
  await d.insert(s.monthCloseSequence).values({
    id: 1,
    status: "NEEDS_BOOTSTRAP",
    version: 0,
  });
  await d.insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "SHADOW",
    shadowCycleId: "e2e-adv-payroll-cycle",
  });
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
  ]);
  const fullLoanGrants = {
    version: 1 as const,
    grants: {
      "operation.payroll.advanceGrant": true,
      "operation.payroll.advancesList": true,
      "operation.payroll.advanceBalance": true,
      "operation.hrEnterprise.loans.request": true,
      "operation.hrEnterprise.loans.review": true,
      "operation.hrEnterprise.loans.disburse": true,
      "operation.hrEnterprise.loans.disburseReadiness": true,
      "operation.hrEnterprise.loans.cancel": true,
      "operation.hrEnterprise.loans.requestAndDisburse": true,
      "operation.hrEnterprise.loans.listExpired": true,
      "operation.hrEnterprise.loans.resolveExpired": true,
      "operation.hrRemediation.dryRunAudit": true,
      "operation.hrRemediation.resolveExpiredAdvance": true,
      "operation.promotions.createTermination": true,
      "operation.promotions.completeTermination": true,
    },
  };
  const userRows: Array<typeof s.users.$inferInsert> = [
    {
      id: OWNER_ID,
      openId: "e2e-owner-1",
      name: "احمد خالد الزبيدي",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
      operationPolicy: fullLoanGrants,
    },
    {
      id: OWNER_CHECKER_ID,
      openId: "e2e-owner-2",
      name: "مالك ثانٍ",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
      operationPolicy: fullLoanGrants,
    },
    {
      id: NON_OWNER_HR_ID,
      openId: "e2e-nonowner-hr",
      name: "مدير الموارد البشرية",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: fullLoanGrants,
    },
    {
      id: CASHIER_ID,
      openId: "e2e-cashier",
      name: "أمين الصندوق",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
      permissionsOverride: { hr: "FULL" },
      operationPolicy: fullLoanGrants,
    },
    {
      id: LOW_CAP_HR_ID,
      openId: "e2e-low-cap-hr",
      name: "مدير بسقف سند",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationalCaps: { maxPaymentVoucherAmountIqd: "10000.00" },
      operationPolicy: fullLoanGrants,
    },
  ];
  await d.insert(s.users).values(userRows);

  await d.insert(s.shifts).values({
    id: 101,
    branchId: 1,
    userId: CASHIER_ID,
    openingBalance: "5000000.00",
    status: "OPEN",
    shiftType: "RETAIL",
    openGuard: `${CASHIER_ID}:1:RETAIL`,
  });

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
    referenceNumber: "E2E-TREASURY-SEED",
    createdBy: OWNER_ID,
  });

  await d.insert(s.hrAttendanceSettings).values({
    id: 1,
    attendancePayEnabled,
    attendancePayFrom: "2026-01-01",
    maxDailyHours: "12.00",
  });

  if (opts?.seedEmployees !== false) {
    await d.insert(s.employees).values([
      {
        id: EMP_5_ID,
        branchId: 1,
        firstName: "علي",
        fatherName: "حامد",
        grandfatherName: "مدحت",
        lastName: "الطائي",
        payType: "monthly",
        salary: "358524.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: false,
      },
      {
        id: EMP_32_ID,
        branchId: 1,
        firstName: "سيف",
        fatherName: "علي",
        grandfatherName: "هندي",
        lastName: "الخالدي",
        payType: "monthly",
        salary: "350000.00",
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
        grandfatherName: "جعفر",
        lastName: "الزيرجاوي",
        payType: "monthly",
        salary: "731654.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: false,
      },
    ]);
    if (attendancePayEnabled) {
      await seedFullMonthAttendance(EMP_5_ID, "2026-11");
      await seedFullMonthAttendance(EMP_32_ID, "2026-11");
      await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-11");
    }
  }
}

describe("HR Advances & Payroll Full-Transaction E2E (Layer 2)", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    await truncateTables(ALL_TABLES);
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Tier 1: F2 Advances Lifecycle & Treasury/Drawer Disbursement ──────────

  it("T1-F2-01: non-owner HR requests loan, Owner approves, Cashier disburses via DRAWER", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const cashierCaller = makeCaller(await userById(CASHIER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "سلفة شهر 11 عبر الدرج",
      clientRequestId: "t1-f2-01-drawer-req",
    });
    expect(req.status).toBe("PENDING");

    const reviewed = await ownerCaller.hrEnterprise.loans.review({
      id: req.id,
      action: "APPROVE",
    });
    expect(reviewed.status).toBe("APPROVED");

    const disbursed = await cashierCaller.hrEnterprise.loans.disburse({
      id: req.id,
      cashBucket: "DRAWER",
    });
    expect(disbursed.status).toBe("DISBURSED");

    const [lr] = await db()
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, req.id));
    expect(lr.status).toBe("DISBURSED");
    expect(lr.advanceId).not.toBeNull();
    expect(lr.receiptId).not.toBeNull();

    const [rec] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(lr.receiptId)));
    expect(rec.status).toBe("COMPLETED");
    expect(rec.direction).toBe("OUT");
    expect(rec.cashBucket).toBe("DRAWER");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(lr.advanceId)));
    expect(adv.sourceType).toBe("SALARY_ADVANCE");
    expect(adv.status).toBe("ACTIVE");
    expect(adv.payrollPeriod).toBe("2026-11");
  });

  it("T1-F2-02: Owner self-approves and disburses via TREASURY without an open POS shift and posts balanced GL", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const req = await ownerCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "صرف من الخزينة بدون وردية",
      clientRequestId: "t1-f2-02-treasury",
    });
    await ownerCaller.hrEnterprise.loans.review({
      id: req.id,
      action: "APPROVE",
    });
    const disbursed = await ownerCaller.hrEnterprise.loans.disburse({
      id: req.id,
      cashBucket: "TREASURY",
    });
    expect(disbursed.status).toBe("DISBURSED");

    const [rec] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(disbursed.receiptId)));
    expect(rec.cashBucket).toBe("TREASURY");
    expect(rec.shiftId).toBeNull();

    const [entry] = await db()
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.receiptId, rec.id));
    expect(entry.postingProfile).toBe("PAYMENT_OUT_EMPLOYEE_ADVANCE");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(disbursed.advanceId)));
    expect(adv.status).toBe("ACTIVE");
    await assertAllJournalEntriesBalanced();
  });

  it("T1-F2-03: Owner 1-step requestAndDisburse atomically creates DISBURSED request, ACTIVE advance, and COMPLETED receipt", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const res = await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "صرف فوري بخطوة واحدة",
      cashBucket: "TREASURY",
      clientRequestId: "t1-f2-03-one-step",
    });
    expect(res.status).toBe("DISBURSED");
    expect(res.advanceId).toBeGreaterThan(0);
    expect(res.receiptId).toBeGreaterThan(0);

    const [lr] = await db()
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, res.id));
    expect(lr.status).toBe("DISBURSED");

    const [rec] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(res.receiptId)));
    expect(rec.status).toBe("COMPLETED");
    expect(rec.cashBucket).toBe("TREASURY");
  });

  // ── Tier 1: F3 Payroll Draft Review & Advance Settlement ──────────────────

  it("T1-F3-01: Owner payroll.generate returns draft status (no silent D10-F03 auto-approve)", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const run = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(run?.status).toBe("draft");
    await ownerCaller.payroll.updateItem({
      itemId: Number(run!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.id),
      overtime: "15751.00",
    });
    const refreshed = await ownerCaller.payroll.get({ id: Number(run!.id) });
    expect(refreshed?.status).toBe("draft");
    const emp5Item = refreshed!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(emp5Item.net).toBe("374275.00");
  });

  it("T1-F3-02: disbursed SALARY_ADVANCE (114,000) settles completely to 0.00 on generate -> approve -> pay", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "114000.00",
      reason: "سلفة شهر 11",
      cashBucket: "TREASURY",
      clientRequestId: "t1-f3-02-adv",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp5Draft = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    await ownerCaller.payroll.updateItem({
      itemId: Number(emp5Draft.id),
      overtime: "15751.00",
    });

    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "TRANSFER",
      referenceNumber: "TXN-F3-02",
    });
    expect(paid?.status).toBe("paid");

    const emp5Paid = paid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(emp5Paid.advanceDeduction).toBe("114000.00");
    expect(emp5Paid.net).toBe("260275.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");

    const settlements = await db()
      .select()
      .from(s.advanceSettlements)
      .where(eq(s.advanceSettlements.employeeId, EMP_5_ID));
    expect(settlements.some((st) => st.direction === "APPLY" && st.amount === "114000.00")).toBe(true);
  });

  it("T1-F3-03: OTHER_DEDUCTION (payrollPeriod: null, 50,000.00) settles completely and reduces net pay", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_32_ID,
      branchId: 1,
      amount: "50000.00",
      remaining: "50000.00",
      monthlyDeduction: "50000.00",
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      note: "استقطاع آخر",
      createdBy: OWNER_ID,
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp32Item = paid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(emp32Item.advanceDeduction).toBe("50000.00");
    expect(emp32Item.net).toBe("300000.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_32_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");
  });

  it("T1-F3-04: multiple disbursed SALARY_ADVANCE rows (4k+5k+5k+50k+50k = 114k) all settle to 0.00", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const amounts = ["4000.00", "5000.00", "5000.00", "50000.00", "50000.00"];
    for (let i = 0; i < amounts.length; i += 1) {
      await ownerCaller.hrEnterprise.loans.requestAndDisburse({
        employeeId: EMP_5_ID,
        amount: amounts[i],
        reason: `سلفة رقم ${i + 1}`,
        cashBucket: "TREASURY",
        clientRequestId: `t1-f3-04-multi-${i}`,
      });
    }

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp5Advs = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(emp5Advs).toHaveLength(5);
    expect(emp5Advs.every((a) => a.status === "SETTLED" && a.remaining === "0.00")).toBe(true);

    const settlements = await db()
      .select()
      .from(s.advanceSettlements)
      .where(
        and(
          eq(s.advanceSettlements.employeeId, EMP_5_ID),
          eq(s.advanceSettlements.direction, "APPLY"),
        ),
      );
    const totalSettled = settlements.reduce(
      (sum, row) => sum.plus(new Decimal(row.amount)),
      new Decimal(0),
    );
    expect(totalSettled.toFixed(2)).toBe("114000.00");
  });

  it("T1-F3-05: multi-employee run settles 150,000 advance for Hussein while leaving zero-advance employee untouched", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_HUSSEIN_ID,
      branchId: 1,
      amount: "150000.00",
      remaining: "150000.00",
      monthlyDeduction: "150000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-11",
      status: "ACTIVE",
      note: "سلفة حسين",
      createdBy: OWNER_ID,
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const husseinItem = draft!.items!.find((i) => Number(i.employeeId) === EMP_HUSSEIN_ID)!;
    await ownerCaller.payroll.updateItem({
      itemId: Number(husseinItem.id),
      overtime: "42536.00",
    });

    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "TRANSFER",
      referenceNumber: "TXN-F3-05",
    });

    const husseinPaid = paid!.items!.find((i) => Number(i.employeeId) === EMP_HUSSEIN_ID)!;
    const emp32Paid = paid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(husseinPaid.advanceDeduction).toBe("150000.00");
    expect(husseinPaid.net).toBe("624190.00");
    expect(emp32Paid.advanceDeduction).toBe("0.00");
    expect(emp32Paid.net).toBe("350000.00");
  });

  // ── Tier 1: F4 Pre-Payroll & Month-End Advance Guards ────────────────────

  it("T1-F4-01: preflightReadiness surfaces PENDING employeeLoanRequests in 2026-11", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "طلب معلق",
      clientRequestId: "t1-f4-01-pending",
    });

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.hasBlockers).toBe(true);
    expect(preflight.pendingLoanRequests).toEqual([
      expect.objectContaining({
        requestId: req.id,
        employeeId: EMP_5_ID,
        amount: "50000.00",
        status: "PENDING",
      }),
    ]);
  });

  it("T1-F4-02: approveRun throws PRECONDITION_FAILED when an APPROVED (undisbursed) loan request exists in 2026-11", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "معتمد غير مصروف",
      clientRequestId: "t1-f4-02-approved",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const stillDraft = await ownerCaller.payroll.get({ id: Number(draft!.id) });
    expect(stillDraft?.status).toBe("draft");
  });

  it("T1-F4-03: preflightReadiness surfaces PENDING_APPROVAL EMP-ADV-* voucher and approveRun blocks until voucher approved", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const lowCapCaller = makeCaller(await userById(LOW_CAP_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Give lowCapHr an open shift to create a PENDING_APPROVAL EMP-ADV-* voucher above its 10k cap
    await db().insert(s.shifts).values({
      id: 102,
      branchId: 1,
      userId: LOW_CAP_HR_ID,
      openingBalance: "500000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: `${LOW_CAP_HR_ID}:1:RETAIL`,
    });

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "فوق سقف السند",
      clientRequestId: "t1-f4-03-voucher",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });
    const disburseRes = await lowCapCaller.hrEnterprise.loans.disburse({
      id: req.id,
      cashBucket: "DRAWER",
    });
    expect(disburseRes.status).toBe("PENDING_APPROVAL");
    await db()
      .update(s.receipts)
      .set({ createdAt: new Date("2026-11-28T10:00:00Z") })
      .where(eq(s.receipts.id, Number(disburseRes.receiptId)));

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingLoanRequests).toHaveLength(1);

    // Also test an orphan PENDING_APPROVAL EMP-ADV-* receipt without an unmaterialized loan request
    // by inserting a grantAdvance receipt via payroll.advanceGrant? No, advanceGrant uses loanSvc now,
    // so let's approve the loan's voucher after unlinking or create a standalone EMP-ADV receipt
    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Owner needs an open shift in branch 1 to disburse EMPLOYEE_ADVANCE from drawer upon voucher approval
    await db().insert(s.shifts).values({
      id: 104,
      branchId: 1,
      userId: OWNER_ID,
      openingBalance: "500000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: `${OWNER_ID}:1:RETAIL`,
    });

    // Owner approves the pending EMP-ADV voucher -> unlocks approveRun
    await ownerCaller.vouchers.approve({
      receiptId: Number(disburseRes.receiptId),
    });

    const preflightAfter = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflightAfter.pendingLoanRequests).toHaveLength(0);
    expect(preflightAfter.pendingAdvanceReceipts).toHaveLength(0);

    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
  });

  it("T1-F4-04: cancelling PENDING request and disbursing APPROVED request clears preflight and allows approveRun", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const r1 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "سيُلغى",
      clientRequestId: "t1-f4-04-cancel",
    });
    const r2 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "سيُصرف",
      clientRequestId: "t1-f4-04-disburse",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: r2.id, action: "APPROVE" });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.hrEnterprise.loans.cancel({
      id: r1.id,
      reason: "لم يحتجها الموظف",
    });
    await ownerCaller.hrEnterprise.loans.disburse({
      id: r2.id,
      cashBucket: "TREASURY",
    });

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingLoanRequests).toHaveLength(0);
    expect(preflight.hasBlockers).toBe(false);

    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
    const emp32Item = approved!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(emp32Item.advanceDeduction).toBe("10000.00");
  });

  // ── Tier 1: F5 Stuck / Expired Advance Remedial Workflow ─────────────────

  it("T1-F5-01: at 2026-12-01, advancesList dynamically projects Nov PENDING request as EXPIRED with financiallyDisbursed=false", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "سلفة نوفمبر",
      clientRequestId: "t1-f5-01-exp",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const rows = await ownerCaller.payroll.advancesList({
      employeeId: EMP_5_ID,
      status: "EXPIRED",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].workflowStatus).toBe("EXPIRED");
    expect(rows[0].financiallyDisbursed).toBe(false);
  });

  it("T1-F5-02: CANCEL remediation on expired undisbursed request marks CANCELLED with 0 advances, 0 accounting entries, and auditLog", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "لم يُسلم نقداً",
      clientRequestId: "t1-f5-02-cancel",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const res = await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: req.id,
      action: "CANCEL",
      reason: "لم يستلم الموظف النقد",
      clientRequestId: "t1-f5-02-rem-cancel",
    });
    expect(res.status).toBe("CANCELLED");

    const [lr] = await db()
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, req.id));
    expect(lr.status).toBe("CANCELLED");

    expect(await db().select().from(s.employeeAdvances)).toHaveLength(0);
    expect(await db().select().from(s.accountingEntries)).toHaveLength(0);

    const audits = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "employeeLoan.expired.cancel"));
    expect(audits).toHaveLength(1);
  });

  it("T1-F5-03: RECOVER_HANDED_CASH remediation creates OTHER_DEDUCTION (payrollPeriod=null), balanced GL, and auditLog", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "114000.00",
      reason: "سلمت نقداً في شهر 11",
      clientRequestId: "t1-f5-03-recover-src",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const res = await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: req.id,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم 114,000 نقداً في نوفمبر دون إثبات صرف",
      clientRequestId: "t1-f5-03-recover-exec",
    });
    expect(res.status).toBe("DISBURSED");

    const [lr] = await db()
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, req.id));
    expect(lr.status).toBe("DISBURSED");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(lr.advanceId)));
    expect(adv.sourceType).toBe("OTHER_DEDUCTION");
    expect(adv.payrollPeriod).toBeNull();
    expect(adv.remaining).toBe("114000.00");

    await assertAllJournalEntriesBalanced();
    const diffs = await reconcileEmployeeAdvances();
    expect(diffs).toHaveLength(0);

    const audits = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "employeeLoan.expired.recoverHandedCash"));
    expect(audits).toHaveLength(1);
  });

  it("T1-F5-04: recovered expired advance (114,000) settles once in 2026-12 payroll with zero duplicate deduction", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "114000.00",
      reason: "استرداد ديسمبر",
      clientRequestId: "t1-f5-04-src",
    });

    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_32_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");

    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: req.id,
      action: "RECOVER_HANDED_CASH",
      reason: "إثبات تسليم نقدي لاستقطاعه في مسير ديسمبر",
      clientRequestId: "t1-f5-04-recover",
    });

    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    await ownerCaller.payroll.approve({ id: Number(decDraft!.id) });
    const decPaid = await ownerCaller.payroll.pay({
      id: Number(decDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp5Dec = decPaid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(emp5Dec.advanceDeduction).toBe("114000.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");

    const settlements = await db()
      .select()
      .from(s.advanceSettlements)
      .where(eq(s.advanceSettlements.advanceId, adv.id));
    expect(settlements).toHaveLength(1);
  });

  // ── Tier 2: F2 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F2-01: non-owner HR attempting disburse with cashBucket=TREASURY is rejected FORBIDDEN", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "طلب خزينة",
      clientRequestId: "t2-f2-01-req",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });

    await expect(
      hrCaller.hrEnterprise.loans.disburse({
        id: req.id,
        cashBucket: "TREASURY",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("T2-F2-02: disburse with cashBucket=DRAWER when actor has no OPEN shift rejects PRECONDITION_FAILED", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "طلب بدون وردية",
      clientRequestId: "t2-f2-02-req",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });

    await expect(
      ownerCaller.hrEnterprise.loans.disburse({
        id: req.id,
        cashBucket: "DRAWER",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T2-F2-03: non-owner creator attempting self-approval on PENDING loan is rejected FORBIDDEN (Maker-Checker)", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "محاولة اعتماد ذاتي",
      clientRequestId: "t2-f2-03-req",
    });

    await expect(
      hrCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("T2-F2-04: duplicate clientRequestId and duplicate disburse are idempotent (exactly 1 advance & 1 GL entry)", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const first = await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "25000.00",
      reason: "صرف مكرر",
      cashBucket: "TREASURY",
      clientRequestId: "t2-f2-04-idempotent",
    });
    const replay = await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "25000.00",
      reason: "صرف مكرر",
      cashBucket: "TREASURY",
      clientRequestId: "t2-f2-04-idempotent",
    });
    const replayDisburse = await ownerCaller.hrEnterprise.loans.disburse({
      id: first.id,
      cashBucket: "TREASURY",
    });

    expect(replay.replayed).toBe(true);
    expect(replayDisburse.advanceId).toBe(first.advanceId);
    expect(await db().select().from(s.employeeAdvances)).toHaveLength(1);
    expect(await db().select().from(s.accountingEntries)).toHaveLength(1);
  });

  it("T2-F2-05: rejects 0.00, -100.00, and over-capacity amounts while accepting 0.01 minimum", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await expect(
      ownerCaller.hrEnterprise.loans.request({
        employeeId: EMP_5_ID,
        amount: "0.00",
        reason: "صفر",
        clientRequestId: "t2-f2-05-zero",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      ownerCaller.hrEnterprise.loans.request({
        employeeId: EMP_5_ID,
        amount: "-100.00",
        reason: "سالب",
        clientRequestId: "t2-f2-05-neg",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      ownerCaller.hrEnterprise.loans.request({
        employeeId: EMP_5_ID,
        amount: "999999.00",
        reason: "أعلى من السعة",
        clientRequestId: "t2-f2-05-overcap",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(await db().select().from(s.employeeLoanRequests)).toHaveLength(0);

    const minOk = await ownerCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "0.01",
      reason: "حد أدنى",
      clientRequestId: "t2-f2-05-min",
    });
    expect(minOk.status).toBe("PENDING");
  });

  // ── Tier 2: F3 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F3-01: OTHER_DEDUCTION exceeding gross salary caps deduction at gross (net=0.00, never negative) and leaves remainder ACTIVE, while unpayable SALARY_ADVANCE blocks approveRun", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().update(s.employees).set({ salary: "100000.00" }).where(eq(s.employees.id, EMP_32_ID));
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_32_ID,
      branchId: 1,
      amount: "150000.00",
      remaining: "150000.00",
      monthlyDeduction: "150000.00",
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      note: "استقطاع يفوق الراتب",
      createdBy: OWNER_ID,
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp32Item = paid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(emp32Item.advanceDeduction).toBe("100000.00");
    expect(emp32Item.net).toBe("0.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_32_ID));
    expect(adv.remaining).toBe("50000.00");
    expect(adv.status).toBe("ACTIVE");

    // Verify an unpayable SALARY_ADVANCE (> net) IS blocked by approveRun with PRECONDITION_FAILED
    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_32_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_5_ID,
      branchId: 1,
      amount: "500000.00",
      remaining: "500000.00",
      monthlyDeduction: "500000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-12",
      status: "ACTIVE",
      note: "سلفة شهرية تتجاوز صافي الراتب",
      createdBy: OWNER_ID,
    });
    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(decDraft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T2-F3-02: exact-equality boundary (gross=150,000, advance=150,000) settles to 0.00 with zero-net clean pay", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().update(s.employees).set({ salary: "150000.00" }).where(eq(s.employees.id, EMP_32_ID));
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_32_ID,
      branchId: 1,
      amount: "150000.00",
      remaining: "150000.00",
      monthlyDeduction: "150000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-11",
      status: "ACTIVE",
      note: "تطابق تام",
      createdBy: OWNER_ID,
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp32Item = paid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(emp32Item.advanceDeduction).toBe("150000.00");
    expect(emp32Item.net).toBe("0.00");

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_32_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");
  });

  it("T2-F3-03: future-period SALARY_ADVANCE (2026-12) is NOT deducted in 2026-11 payroll", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_5_ID,
      branchId: 1,
      amount: "40000.00",
      remaining: "40000.00",
      monthlyDeduction: "40000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-12",
      status: "ACTIVE",
      note: "سلفة شهر قادم",
      createdBy: OWNER_ID,
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    const item = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(item.advanceDeduction).toBe("0.00");
  });

  it("T2-F3-04: CANCELLED advance is never deducted and LEGACY_UNCLASSIFIED blocks approveRun", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.employeeAdvances).values([
      {
        employeeId: EMP_5_ID,
        branchId: 1,
        amount: "30000.00",
        remaining: "0.00",
        monthlyDeduction: "30000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-11",
        status: "CANCELLED",
        note: "سلفة ملغاة",
        createdBy: OWNER_ID,
      },
      {
        employeeId: EMP_32_ID,
        branchId: 1,
        amount: "20000.00",
        remaining: "20000.00",
        monthlyDeduction: "20000.00",
        sourceType: "LEGACY_UNCLASSIFIED",
        payrollPeriod: null,
        status: "ACTIVE",
        note: "ذمة تاريخية غير مصنفة",
        createdBy: OWNER_ID,
      },
    ]);

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp5Item = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(emp5Item.advanceDeduction).toBe("0.00");

    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T2-F3-05: 250 IQD cash rounding on net salary settles exact 114,000.00 advance without rounding drift", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "114000.00",
      reason: "اختبار تقريب 250 دينار",
      cashBucket: "TREASURY",
      clientRequestId: "t2-f3-05-rounding",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const emp5Draft = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    await ownerCaller.payroll.updateItem({
      itemId: Number(emp5Draft.id),
      overtime: "15751.00",
    });

    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");
    await assertAllJournalEntriesBalanced();
  });

  // ── Tier 2: F4 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F4-01: Baghdad timezone month boundary 20:59:59Z (2026-11) vs 21:00:00Z (2026-12) under TZ=UTC", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    vi.setSystemTime(new Date("2026-11-30T20:59:59Z")); // 23:59:59 Baghdad
    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "15000.00",
      reason: "حدود توقيت بغداد",
      clientRequestId: "t2-f4-01-tz",
    });
    expect(req.payrollPeriod).toBe("2026-11");

    const beforeRollover = await ownerCaller.payroll.advancesList({
      employeeId: EMP_5_ID,
    });
    expect(beforeRollover[0].workflowStatus).toBe("PENDING");

    vi.setSystemTime(new Date("2026-11-30T21:00:00Z")); // 2026-12-01 00:00:00 Baghdad
    const afterRollover = await ownerCaller.payroll.advancesList({
      employeeId: EMP_5_ID,
      status: "EXPIRED",
    });
    expect(afterRollover).toHaveLength(1);
    expect(afterRollover[0].workflowStatus).toBe("EXPIRED");
  });

  it("T2-F4-02: REJECTED and CANCELLED loan requests in 2026-11 do not trigger false-positive payroll blocks", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const r1 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "10000.00",
      reason: "سيُرفض",
      clientRequestId: "t2-f4-02-rej",
    });
    const r2 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "سيُلغى",
      clientRequestId: "t2-f4-02-can",
    });
    await ownerCaller.hrEnterprise.loans.review({
      id: r1.id,
      action: "REJECT",
      rejectionReason: "رفض إداري",
    });
    await ownerCaller.hrEnterprise.loans.cancel({
      id: r2.id,
      reason: "إلغاء",
    });

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.pendingLoanRequests).toHaveLength(0);
    expect(preflight.hasBlockers).toBe(false);

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
  });

  it("T2-F4-03: prior-period PENDING request (2026-10) does not block 2026-11 preflightReadiness", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await db().insert(s.employeeLoanRequests).values({
      employeeId: EMP_5_ID,
      branchId: 1,
      amount: "12000.00",
      installmentsCount: 1,
      monthlyDeduction: "12000.00",
      payrollPeriod: "2026-10",
      clientRequestId: "t2-f4-03-oct-req",
      reason: "طلب شهر 10 منتهي",
      status: "PENDING",
      createdById: NON_OWNER_HR_ID,
    });

    const preflightNov = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflightNov.pendingLoanRequests).toHaveLength(0);

    const expired = await ownerCaller.hrEnterprise.loans.listExpired({
      period: "2026-10",
    });
    expect(expired).toHaveLength(1);
  });

  it("T2-F4-04: approveRun aggregates both APPROVED loan blocker and PENDING_APPROVAL EMP-ADV-* receipt blocker in one message", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const r1 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "معتمد لم يُصرف",
      clientRequestId: "t2-f4-04-loan",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: r1.id, action: "APPROVE" });

    // Standalone pending EMP-ADV receipt for EMP-32 in 2026-11
    await db().insert(s.receipts).values({
      branchId: 1,
      direction: "OUT",
      cashBucket: "DRAWER",
      shiftId: 101,
      amount: "15000.00",
      paymentMethod: "CASH",
      referenceNumber: `EMP-ADV-${EMP_32_ID}-abcdef0123456789`,
      voucherNumber: "PV-1-777",
      status: "PENDING",
      approvalStatus: "PENDING_APPROVAL",
      createdBy: CASHIER_ID,
      createdAt: new Date("2026-11-20T10:00:00Z"),
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    try {
      await ownerCaller.payroll.approve({ id: Number(draft!.id) });
      throw new Error("Expected approve to fail");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("طلب سلفة غير مصروف");
      expect(msg).toContain("سند صرف سلفة معلق");
    }
  });

  it("T2-F4-05: DISBURSED request with ACTIVE employeeAdvances row causes zero false-positive preflight block", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "45000.00",
      reason: "مصروف فعلياً",
      cashBucket: "TREASURY",
      clientRequestId: "t2-f4-05-disbursed",
    });

    const preflight = await ownerCaller.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.hasBlockers).toBe(false);

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
    expect(approved!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("45000.00");
  });

  // ── Tier 2: F5 Boundary & Corner Cases ──────────────────────────────────

  it("T2-F5-01: resolving an already-CANCELLED or already-DISBURSED request with new clientRequestId rejects cleanly", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const r1 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "10000.00",
      reason: "مرتين",
      clientRequestId: "t2-f5-01-src",
    });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));

    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: r1.id,
      action: "RECOVER_HANDED_CASH",
      reason: "تسوية أولى سليمة وموثقة",
      clientRequestId: "t2-f5-01-exec-1",
    });

    await expect(
      ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: r1.id,
        action: "RECOVER_HANDED_CASH",
        reason: "محاولة تكرار ثانية بمفتاح مختلف",
        clientRequestId: "t2-f5-01-exec-2",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(await db().select().from(s.employeeAdvances)).toHaveLength(1);
    expect(await db().select().from(s.accountingEntries)).toHaveLength(1);
  });

  it("T2-F5-02: attempting resolveExpiredAdvance on a current-month PENDING request rejects PRECONDITION_FAILED", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "10000.00",
      reason: "طلب الشهر الجاري",
      clientRequestId: "t2-f5-02-current",
    });

    await expect(
      ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: req.id,
        action: "CANCEL",
        reason: "محاولة إلغاء عبر مسار المنتهي",
        clientRequestId: "t2-f5-02-rem",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("T2-F5-03: RECOVER_HANDED_CASH fails closed when financialPeriods locks current period", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "فحص قفل الفترة",
      clientRequestId: "t2-f5-03-src",
    });

    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
    await db().insert(s.financialPeriods).values({
      cutoffDate: "2026-12-31",
      status: "LOCKED",
      notes: "إقفال مالي",
      lockedBy: OWNER_ID,
    });

    await expect(
      ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: req.id,
        action: "RECOVER_HANDED_CASH",
        reason: "محاولة الترحيل داخل فترة مقفلة",
        clientRequestId: "t2-f5-03-exec",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(await db().select().from(s.employeeAdvances)).toHaveLength(0);
  });

  it("T2-F5-04: multi-request batch for EMP-5 (4k, 5k, 5k, 50k, 50k): 3 recovered (105k) + 2 cancelled (0 rows)", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    const amounts = ["4000.00", "5000.00", "5000.00", "50000.00", "50000.00"];
    const reqIds: number[] = [];
    for (let i = 0; i < amounts.length; i += 1) {
      const r = await hrCaller.hrEnterprise.loans.request({
        employeeId: EMP_5_ID,
        amount: amounts[i],
        reason: `طلب ${i + 1}`,
        clientRequestId: `t2-f5-04-req-${i}`,
      });
      reqIds.push(r.id);
    }

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    // Cancel 4k and 5k (#0, #1) and recover 5k, 50k, 50k (#2, #3, #4) = 105k
    // Or cancel 0k? Wait: 4k + 5k + 50k + 50k = 109k -> cancel #1 (5k) & wait: 4+5+50+50 = 109k (that's 4 requests);
    // spec says "Remediate 3 as recovery, cancel 2 as unissued -> exact materialized 3 rows & 2 cancelled"
    // With 4k, 5k, 5k, 50k, 50k: recovering #2(5k), #3(50k), #4(50k) = 105,000.00 (3 rows, 2 cancelled)
    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: reqIds[0],
      action: "CANCEL",
      reason: "لم يُسلم نقداً",
      clientRequestId: "t2-f5-04-can-0",
    });
    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: reqIds[1],
      action: "CANCEL",
      reason: "لم يُسلم نقداً",
      clientRequestId: "t2-f5-04-can-1",
    });
    for (const idx of [2, 3, 4]) {
      await ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: reqIds[idx],
        action: "RECOVER_HANDED_CASH",
        reason: "إثبات التسليم النقدي المسبق للموظف",
        clientRequestId: `t2-f5-04-rec-${idx}`,
      });
    }

    const advs = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(advs).toHaveLength(3);
    const totalRemaining = advs.reduce(
      (sum, a) => sum.plus(new Decimal(a.remaining)),
      new Decimal(0),
    );
    expect(totalRemaining.toFixed(2)).toBe("105000.00");
  });

  it("T2-F5-05: mid-transaction ledgerSvc.postEntry failure rolls back expired advance recovery atomically", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "30000.00",
      reason: "اختبار تراجع المعاملة",
      clientRequestId: "t2-f5-05-src",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    vi.spyOn(ledgerSvc, "postEntry").mockRejectedValueOnce(
      new Error("Simulated GL failure"),
    );

    await expect(
      ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: req.id,
        action: "DISBURSE_LATE",
        cashBucket: "TREASURY",
        reason: "صرف متأخر مع حقن خطأ قيد محاسبي",
        clientRequestId: "t2-f5-05-fail",
      }),
    ).rejects.toThrow("Simulated GL failure");

    const [lr] = await db()
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, req.id));
    expect(lr.status).toBe("PENDING");
    expect(lr.advanceId).toBeNull();
    expect(await db().select().from(s.employeeAdvances)).toHaveLength(0);
    // Only the initial TREASURY funding receipt exists
    expect(await db().select().from(s.receipts)).toHaveLength(1);
  });

  // ── Tier 3: Cross-Feature Pairwise Combinations ─────────────────────────

  it("T3-01: F2 x F3 — Treasury disbursement -> draft payroll edit -> approve -> pay settles advance to 0.00", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "سلفة خزينة",
      cashBucket: "TREASURY",
      clientRequestId: "t3-01-adv",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft?.status).toBe("draft");
    const item5 = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    await ownerCaller.payroll.updateItem({
      itemId: Number(item5.id),
      overtime: "15751.00",
      deductions: "55000.00", // 50,000 advance + 5,000 manual deduction
    });

    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "TRANSFER",
      referenceNumber: "TXN-T3-01",
    });

    const paid5 = paid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    expect(paid5.advanceDeduction).toBe("50000.00");
    expect(paid5.deductions).toBe("55000.00");
    expect(paid5.net).toBe("319275.00"); // 358524 + 15751 - 55000

    const [adv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, EMP_5_ID));
    expect(adv.remaining).toBe("0.00");
    expect(adv.status).toBe("SETTLED");
    await assertAllJournalEntriesBalanced();
  });

  it("T3-02: F2 x F4 — PENDING_APPROVAL EMP-ADV-* voucher blocks preflight/approveRun until Owner approves voucher", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const lowCapCaller = makeCaller(await userById(LOW_CAP_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await db().insert(s.shifts).values({
      id: 103,
      branchId: 1,
      userId: LOW_CAP_HR_ID,
      openingBalance: "500000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: `${LOW_CAP_HR_ID}:1:RETAIL`,
    });

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "40000.00",
      reason: "فوق السقف",
      clientRequestId: "t3-02-req",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });
    const disb = await lowCapCaller.hrEnterprise.loans.disburse({
      id: req.id,
      cashBucket: "DRAWER",
    });
    expect(disb.status).toBe("PENDING_APPROVAL");
    await db()
      .update(s.receipts)
      .set({ createdAt: new Date("2026-11-28T10:00:00Z") })
      .where(eq(s.receipts.id, Number(disb.receiptId)));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(draft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Owner needs an open shift in branch 1 to disburse EMPLOYEE_ADVANCE from drawer upon voucher approval
    await db().insert(s.shifts).values({
      id: 105,
      branchId: 1,
      userId: OWNER_ID,
      openingBalance: "500000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: `${OWNER_ID}:1:RETAIL`,
    });

    await ownerCaller.vouchers.approve({ receiptId: Number(disb.receiptId) });
    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
    expect(approved!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("40000.00");
  });

  it("T3-03: F3 x F4 — advance approved & disbursed while payroll is draft auto-syncs into draft & settles on approve", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("0.00");

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "30000.00",
      reason: "سلفة أثناء المسودة",
      clientRequestId: "t3-03-mid-draft",
    });
    await ownerCaller.hrEnterprise.loans.review({ id: req.id, action: "APPROVE" });
    await ownerCaller.hrEnterprise.loans.disburse({
      id: req.id,
      cashBucket: "TREASURY",
    });

    await withTx(async (tx) => {
      await syncAllAdvancesForDraftRunTx(tx, Number(draft!.id));
    });

    const synced = await ownerCaller.payroll.get({ id: Number(draft!.id) });
    expect(synced!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("30000.00");

    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("30000.00");
  });

  it("T3-04: F4 x F5 — Nov pending blocks Nov payroll -> rolls to Dec -> OTHER_DEDUCTION recovery settles in Dec payroll", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "طلب نوفمبر",
      clientRequestId: "t3-04-nov",
    });

    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(novDraft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await ownerCaller.payroll.cancel({ id: Number(novDraft!.id) });

    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_32_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");

    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: req.id,
      action: "RECOVER_HANDED_CASH",
      reason: "تسليم نقدي في نوفمبر واسترداد في ديسمبر",
      clientRequestId: "t3-04-recover",
    });

    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    await ownerCaller.payroll.approve({ id: Number(decDraft!.id) });
    const decPaid = await ownerCaller.payroll.pay({
      id: Number(decDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(decPaid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!.advanceDeduction).toBe("50000.00");
    await assertAllJournalEntriesBalanced();
  });

  it("T3-09: F5 x F8 — dryRunAudit surfaces Nov expired loans -> resolve all -> re-run dryRunAudit drops expired count to 0", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    const r1 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "50000.00",
      reason: "EMP-5 منتهية",
      clientRequestId: "t3-09-emp5",
    });
    const r2 = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "EMP-32 منتهية",
      clientRequestId: "t3-09-emp32",
    });

    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const auditBefore = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(auditBefore.summary.undisbursedLoanCount).toBe(2);
    expect(auditBefore.summary.undisbursedLoanAmount).toBe("60000.00");

    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: r2.id,
      action: "CANCEL",
      reason: "لم يُصرف للموظف",
      clientRequestId: "t3-09-cancel-32",
    });
    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: r1.id,
      action: "RECOVER_HANDED_CASH",
      reason: "تم التسليم نقداً في شهر 11",
      clientRequestId: "t3-09-recover-5",
    });

    const auditAfter = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(auditAfter.summary.undisbursedLoanCount).toBe(0);
    expect(auditAfter.summary.undisbursedLoanAmount).toBe("0.00");
  });

  // ── Tier 4: Real-World Production Incident Workloads ─────────────────────

  it("T4-01: EMP-5 (114k, 5 requests) & EMP-32 (10k) vs Hussein (-150k) full Nov 2026 prevention cycle", async () => {
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Seed Hussein's existing 150,000 ACTIVE advance
    await db().insert(s.employeeAdvances).values({
      employeeId: EMP_HUSSEIN_ID,
      branchId: 1,
      amount: "150000.00",
      remaining: "150000.00",
      monthlyDeduction: "150000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-11",
      status: "ACTIVE",
      note: "سلفة حسين",
      createdBy: OWNER_ID,
    });

    // Owner enters + disburses 5 advances for EMP-5 (4k, 5k, 5k, 50k, 50k = 114k) & 1 for EMP-32 (10k)
    const emp5Amounts = ["4000.00", "5000.00", "5000.00", "50000.00", "50000.00"];
    for (let i = 0; i < emp5Amounts.length; i += 1) {
      await ownerCaller.hrEnterprise.loans.requestAndDisburse({
        employeeId: EMP_5_ID,
        amount: emp5Amounts[i],
        reason: `سلفة EMP-5 #${i + 1}`,
        cashBucket: "TREASURY",
        clientRequestId: `t4-01-emp5-${i}`,
      });
    }
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "سلفة EMP-32",
      cashBucket: "TREASURY",
      clientRequestId: "t4-01-emp32",
    });

    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft?.status).toBe("draft");

    const emp5Draft = draft!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    const husseinDraft = draft!.items!.find((i) => Number(i.employeeId) === EMP_HUSSEIN_ID)!;
    await ownerCaller.payroll.updateItem({
      itemId: Number(emp5Draft.id),
      overtime: "15751.00",
    });
    await ownerCaller.payroll.updateItem({
      itemId: Number(husseinDraft.id),
      overtime: "42536.00",
    });

    const approved = await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    expect(approved?.status).toBe("approved");
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "TRANSFER",
      referenceNumber: "TXN-NOV-2026",
    });
    expect(paid?.status).toBe("paid");

    const emp5Paid = paid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    const emp32Paid = paid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    const husseinPaid = paid!.items!.find((i) => Number(i.employeeId) === EMP_HUSSEIN_ID)!;

    expect(emp5Paid.advanceDeduction).toBe("114000.00");
    expect(emp5Paid.net).toBe("260275.00");
    expect(emp32Paid.advanceDeduction).toBe("10000.00");
    expect(emp32Paid.net).toBe("340000.00");
    expect(husseinPaid.advanceDeduction).toBe("150000.00");
    expect(husseinPaid.net).toBe("624190.00");
    expect(paid!.totalDeductions).toBe("274000.00");

    const allAdvs = await db().select().from(s.employeeAdvances);
    expect(allAdvs).toHaveLength(7);
    expect(allAdvs.every((a) => a.status === "SETTLED" && a.remaining === "0.00")).toBe(true);
    await assertAllJournalEntriesBalanced();
  });

  it("T4-02: Nov -> Dec rollover incident & recovery (EMP-5 114k recovered, EMP-32 10k cancelled, clean Dec deduction)", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_HUSSEIN_ID,
      amount: "150000.00",
      reason: "سلفة حسين",
      cashBucket: "TREASURY",
      clientRequestId: "t4-02-hussein-150k",
    });

    const emp5Reqs: number[] = [];
    const emp5Amounts = ["4000.00", "5000.00", "5000.00", "50000.00", "50000.00"];
    for (let i = 0; i < emp5Amounts.length; i += 1) {
      const r = await hrCaller.hrEnterprise.loans.request({
        employeeId: EMP_5_ID,
        amount: emp5Amounts[i],
        reason: `سلفة EMP-5 غير مصروفة #${i + 1}`,
        clientRequestId: `t4-02-emp5-${i}`,
      });
      emp5Reqs.push(r.id);
    }
    const emp32Req = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "سلفة EMP-32 غير مصروفة",
      clientRequestId: "t4-02-emp32",
    });

    // Guard blocks Nov payroll approval while requests remain undisbursed
    const novDraft = await ownerCaller.payroll.generate({ period: "2026-11" });
    await expect(
      ownerCaller.payroll.approve({ id: Number(novDraft!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await ownerCaller.payroll.cancel({ id: Number(novDraft!.id) });

    // Rollover to exact screenshot timestamp: 2026-12-01 12:34:25+03:00 (09:34:25Z)
    vi.setSystemTime(new Date("2026-12-01T09:34:25Z"));
    const audit = await ownerCaller.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.summary.undisbursedLoanCount).toBe(6);
    expect(audit.summary.undisbursedLoanAmount).toBe("124000.00");

    // Cancel EMP-32 (never handed cash) and recover all 5 EMP-5 requests (handed cash in Nov)
    await ownerCaller.hrRemediation.resolveExpiredAdvance({
      loanRequestId: emp32Req.id,
      action: "CANCEL",
      reason: "لم يستلم EMP-32 أي مبلغ",
      clientRequestId: "t4-02-can-32",
    });
    for (let i = 0; i < emp5Reqs.length; i += 1) {
      await ownerCaller.hrRemediation.resolveExpiredAdvance({
        loanRequestId: emp5Reqs[i],
        action: "RECOVER_HANDED_CASH",
        reason: "إقرار المالك بتسليم نقدي مسبق في نوفمبر",
        clientRequestId: `t4-02-rec-5-${i}`,
      });
    }

    // Move to end of Dec for full Dec payroll execution
    vi.setSystemTime(new Date("2026-12-31T10:00:00Z"));
    await seedFullMonthAttendance(EMP_5_ID, "2026-12");
    await seedFullMonthAttendance(EMP_32_ID, "2026-12");
    await seedFullMonthAttendance(EMP_HUSSEIN_ID, "2026-12");

    const decDraft = await ownerCaller.payroll.generate({ period: "2026-12" });
    await ownerCaller.payroll.approve({ id: Number(decDraft!.id) });
    const decPaid = await ownerCaller.payroll.pay({
      id: Number(decDraft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });

    const emp5Dec = decPaid!.items!.find((i) => Number(i.employeeId) === EMP_5_ID)!;
    const emp32Dec = decPaid!.items!.find((i) => Number(i.employeeId) === EMP_32_ID)!;
    expect(emp5Dec.advanceDeduction).toBe("114000.00");
    expect(emp32Dec.advanceDeduction).toBe("0.00");
    await assertAllJournalEntriesBalanced();
    expect(await reconcileEmployeeAdvances()).toHaveLength(0);
  });

  it("T4-05: multi-actor governance cycle (HR maker, Cashier DRAWER, Owner TREASURY, OPEN_SHIFT termination block, clean audit)", async () => {
    const hrCaller = makeCaller(await userById(NON_OWNER_HR_ID));
    const cashierCaller = makeCaller(await userById(CASHIER_ID));
    const ownerCaller = makeCaller(await userById(OWNER_ID));

    // Link CASHIER_ID to an employee to test OPEN_SHIFT clearance block
    const [cashierEmpRes] = await db().insert(s.employees).values({
      id: 40,
      userId: CASHIER_ID,
      branchId: 1,
      firstName: "كاشير",
      lastName: "الوردية",
      payType: "monthly",
      salary: "400000.00",
      allowances: "0.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: false,
    });
    const cashierEmpId = 40;
    expect(cashierEmpRes).toBeDefined();
    await seedFullMonthAttendance(cashierEmpId, "2026-11");

    // 1. HR requests advance for EMP-5 -> non-owner cannot disburse TREASURY or self-approve
    const hrReq = await hrCaller.hrEnterprise.loans.request({
      employeeId: EMP_5_ID,
      amount: "20000.00",
      reason: "صرف عبر الدرج",
      clientRequestId: "t4-05-hr-req",
    });
    await expect(
      hrCaller.hrEnterprise.loans.review({ id: hrReq.id, action: "APPROVE" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await ownerCaller.hrEnterprise.loans.review({ id: hrReq.id, action: "APPROVE" });
    await expect(
      hrCaller.hrEnterprise.loans.disburse({ id: hrReq.id, cashBucket: "TREASURY" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Cashier disburses hrReq from OPEN DRAWER shift
    const drawerDisb = await cashierCaller.hrEnterprise.loans.disburse({
      id: hrReq.id,
      cashBucket: "DRAWER",
    });
    expect(drawerDisb.status).toBe("DISBURSED");

    // 3. Owner disburses EMP-32 advance from TREASURY
    await ownerCaller.hrEnterprise.loans.requestAndDisburse({
      employeeId: EMP_32_ID,
      amount: "10000.00",
      reason: "صرف خزينة",
      cashBucket: "TREASURY",
      clientRequestId: "t4-05-owner-treasury",
    });

    // 4. Termination for cashierEmpId is blocked while OPEN shift exists, succeeds after shift closes
    const term = await hrCaller.promotions.createTermination({
      employeeId: cashierEmpId,
      terminationType: "استقالة",
      lastDay: "2026-11-28",
      breakdown: { earnedGrossWages: "0.00" },
      settlementEvidenceNote: "وثيقة استقالة مكتملة الفحص",
      zeroAmountsAttested: true,
      wageDivergenceReason: "تسوية نهائية موثقة بين الإدارة والموظف عند إغلاق الوردية",
    });
    await expect(
      ownerCaller.promotions.completeTermination({ id: Number(term!.id) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Close shift -> completeTermination succeeds (month M commission-only/zero gross doesn't conflict before payroll)
    await db()
      .update(s.shifts)
      .set({ status: "CLOSED", openGuard: null, closedAt: new Date() })
      .where(eq(s.shifts.id, 101));
    const completedTerm = await ownerCaller.promotions.completeTermination({
      id: Number(term!.id),
    });
    expect(completedTerm.userDisabled).toBe(true);

    // 5. Generate draft -> clear preflight -> approve -> pay -> dryRunAudit clean
    const draft = await ownerCaller.payroll.generate({ period: "2026-11" });
    expect(draft?.status).toBe("draft");
    const preflight = await ownerCaller.payroll.preflightReadiness({ period: "2026-11" });
    expect(preflight.hasBlockers).toBe(false);

    await ownerCaller.payroll.approve({ id: Number(draft!.id) });
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const paid = await ownerCaller.payroll.pay({
      id: Number(draft!.id),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(paid?.status).toBe("paid");

    const audit = await ownerCaller.hrRemediation.dryRunAudit({ period: "2026-11" });
    expect(audit.summary.totalIssues).toBe(0);
    await assertAllJournalEntriesBalanced();
  });
});
