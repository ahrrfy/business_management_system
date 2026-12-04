import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { payrollRouter } from "../../routers/payrollRouter";
import * as spotBonusSvc from "../employeeSpotBonusService";
import * as penaltySvc from "../employeePenaltyService";
import { executeLeaveEncashment } from "../hr/leaveEncashmentPayout";
import * as loanSvc from "../employeeLoanService";
import { generatePayroll } from "../payroll/generate";
import { payrollBreakdown, payrollHash } from "../payroll/helpers";
import { approveRun } from "../payroll/lifecycle";
import {
  buildPayrollItemSnapshotHash,
  refreshPayrollRunApprovalSnapshotTx,
} from "../payroll/obligations";
import { readPenaltySnapshotsTx } from "../payroll/penaltyAllocations";
import { buildPayslipDtoTx } from "../payroll/payslipDto";
import { getRun } from "../payroll/queries";
import { payRun } from "../payroll/settlement";
import { type Actor, withTx } from "../tx";
import { CHART_ACCOUNTS } from "./helpers/operationalChartFixture";

const OWNER: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };

const TABLES = [
  "auditLogs",
  "appNotificationOutbox",
  "appNotifications",
  "payrollPenaltyAllocations",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollRemittanceRequests",
  "payrollObligations",
  "advanceSettlements",
  "employeeAdvanceRepaymentAllocations",
  "employeeAdvanceRepaymentRequests",
  "terminationAdvanceAllocations",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "doubleEntrySettings",
  "accounts",
  "idempotencyKeys",
  "voucherCategories",
  "receipts",
  "employeeDocuments",
  "employeeLoanRequests",
  "employeeSpotBonuses",
  "employeePenalties",
  "leaveRequests",
  "attendance",
  "hrAttendanceSettings",
  "employeeAdvances",
  "payrollItems",
  "payrollRuns",
  "payrollLegalSettings",
  "cashDailyReconciliations",
  "financialPeriods",
  "monthCloseSequence",
  "shifts",
  "employees",
  "branches",
  "users",
];

function db() {
  const conn = getDb();
  if (!conn) throw new Error("DATABASE_URL not set for tests");
  return conn;
}

async function resetAll() {
  const runner = db();
  await runner.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const table of TABLES) {
    await runner.execute(sql.raw(`TRUNCATE TABLE \`${table}\``));
  }
  await runner.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

function makeCaller(user: {
  id: number;
  name: string;
  role: string;
  branchId: number | null;
  isOwner: boolean;
}) {
  return payrollRouter.createCaller({
    req: { headers: {}, ip: "127.0.0.1" } as never,
    res: {} as never,
    sessionId: null,
    nativeClientId: null,
    user: {
      id: user.id,
      openId: `u-${user.id}`,
      name: user.name,
      email: `u${user.id}@alroya.local`,
      role: user.role as never,
      branchId: user.branchId,
      isOwner: user.isOwner,
      isActive: true,
    } as never,
  });
}

async function seedBase() {
  const runner = db();
  await runner.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
  ]);
  await runner.insert(s.users).values([
    {
      id: 1,
      openId: "t12-owner",
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 11,
      openId: "t12-emp-11",
      name: "أحمد محمد علي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 12,
      openId: "t12-emp-12",
      name: "مازن الصفري",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 13,
      openId: "t12-emp-13",
      name: "سارة البطاقة",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
  ]);
  await runner.insert(s.monthCloseSequence).values({
    id: 1,
    status: "NEEDS_BOOTSTRAP",
    version: 0,
  });
  await runner.insert(s.accounts).values(CHART_ACCOUNTS);
  await runner.insert(s.doubleEntrySettings).values({
    id: 1,
    mode: "SHADOW",
    shadowStartedAt: new Date("2026-01-01T00:00:00Z"),
    shadowCycleId: "t12-shadow-cycle",
  });
  await runner.insert(s.receipts).values([
    {
      branchId: 1,
      direction: "IN" as const,
      amount: "10000000.00",
      paymentMethod: "CASH" as const,
      cashBucket: "TREASURY" as const,
      status: "COMPLETED" as const,
      approvalStatus: "APPROVED" as const,
      referenceNumber: "TF-SEED-T12-B1",
      voucherDate: new Date("2025-12-31T00:00:00.000Z"),
      createdAt: new Date("2025-12-31T00:00:00.000Z"),
      executedAt: new Date("2025-12-31T00:00:00.000Z"),
      createdBy: 1,
      approvedBy: 1,
    },
  ]);
  await runner.insert(s.hrAttendanceSettings).values({
    id: 1,
    attendancePayEnabled: false,
    maxDailyHours: "12.00",
  });
  await runner.insert(s.payrollLegalSettings).values({
    id: 1,
    socialSecurityEnabled: false,
    socialSecurityEmployeeRate: "5.00",
    socialSecurityEmployerRate: "12.00",
    socialSecurityBase: "basic",
    incomeTaxEnabled: false,
    incomeTaxBrackets: [],
    incomeTaxExemption: "0.00",
    endOfServiceEnabled: true,
    endOfServiceDaysPerYear: "15.00",
    enforceTenPercentPenaltyCap: false,
  });
}

describe("Task 12 — buildPayslipDtoTx single source of truth & parity", () => {
  beforeEach(async () => {
    await resetAll();
    await seedBase();
  });

  afterEach(async () => {
    await resetAll();
  });

  it("1. snapshotVersion = 3: exact 100% parity between payroll.myPayslip, payroll.get, and payroll.employeePayslips with separate spotBonus, leaveEncashment, penalties, installment loans, 250 IQD cash rounding vs exact CARD, and below-the-line priorDirectPayouts", async () => {
    const runner = db();
    await runner.insert(s.employees).values([
      {
        id: 11,
        userId: 11,
        branchId: 1,
        firstName: "أحمد",
        fatherName: "محمد",
        grandfatherName: "علي",
        lastName: "الدليمي",
        position: "مسؤول مبيعات",
        department: "المبيعات والكاشير",
        payType: "monthly",
        salary: "800000.00",
        allowances: "100000.00",
        annualLeaveBalance: "10.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
        preferredPayoutMethod: "CASH",
      },
      {
        id: 13,
        userId: 13,
        branchId: 1,
        firstName: "سارة",
        fatherName: "جمال",
        lastName: "الكبيسي",
        position: "محاسبة",
        department: "المحاسبة",
        payType: "monthly",
        salary: "750130.00",
        allowances: "0.00",
        annualLeaveBalance: "5.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
        preferredPayoutMethod: "CARD",
      },
    ]);

    // Unpaid leave of 1 day for Employee 11 in 2026-08 (800,000 / 30 = 26,666.67)
    await runner.insert(s.leaveRequests).values({
      employeeId: 11,
      leaveType: "بدون راتب",
      paid: false,
      fromDate: "2026-08-12",
      toDate: "2026-08-12",
      days: 1,
      status: "approved",
      decidedBy: 1,
      decidedAt: new Date("2026-08-10T10:00:00Z"),
    });

    // PAYROLL_ADDITION spot bonus (50,000) + direct CASH_TREASURY spot bonus (25,000) during 2026-08
    const payrollBonus = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 11,
      amount: "50000.00",
      reason: "تميّز جرد القرطاسية",
      decisionNumber: "BON-202608-004",
      disbursementType: "PAYROLL_ADDITION",
      autoApprove: true,
    });
    await runner
      .update(s.employeeSpotBonuses)
      .set({ approvedAt: new Date("2026-08-20T10:00:00Z") })
      .where(eq(s.employeeSpotBonuses.id, payrollBonus.id));
    const directBonus = await spotBonusSvc.createSpotBonus(OWNER, {
      employeeId: 11,
      amount: "25000.00",
      reason: "مكافأة نقدية فورية خارج المسيّر",
      decisionNumber: "BON-202608-005",
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "t12-direct-bonus-1",
    });
    // Stamp direct bonus receipt date inside 2026-08
    if (directBonus.receiptId) {
      await runner
        .update(s.receipts)
        .set({
          voucherDate: new Date("2026-08-15T00:00:00.000Z"),
          executedAt: new Date("2026-08-15T10:00:00.000Z"),
        })
        .where(eq(s.receipts.id, directBonus.receiptId));
      await runner
        .update(s.employeeSpotBonuses)
        .set({ paidAt: new Date("2026-08-15T10:00:00.000Z") })
        .where(eq(s.employeeSpotBonuses.id, directBonus.id));
    }

    // Leave encashment PAYROLL_ADDITION (3 days * 30,000 = 90,000) + DIRECT_PAYOUT (2 days * 30,000 = 60,000)
    await executeLeaveEncashment(OWNER, {
      employeeId: 11,
      days: 3,
      disbursementType: "PAYROLL_ADDITION",
      payrollPeriod: "2026-08",
      reason: "بدل رصيد إجازة للمسيّر",
      clientRequestId: "t12-enc-payroll-1",
    });
    const directEnc = await executeLeaveEncashment(OWNER, {
      employeeId: 11,
      days: 2,
      disbursementType: "DIRECT_PAYOUT",
      reason: "بدل إجازة فوري",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "t12-enc-direct-1",
    });
    if (directEnc.receiptId) {
      await runner
        .update(s.receipts)
        .set({
          voucherDate: new Date("2026-08-18T00:00:00.000Z"),
          executedAt: new Date("2026-08-18T10:00:00.000Z"),
        })
        .where(eq(s.receipts.id, directEnc.receiptId));
    }

    // Installment loan of 450,000 over 3 months (150,000/month)
    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 11,
        branchId: 1,
        amount: "450000.00",
        installmentsCount: 3,
        reason: "قرض مقسّط",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t12-loan-450k",
      },
      "payroll.advanceGrant",
    );

    // Penalty SALARY_DEDUCTION of 25,000
    await penaltySvc.createEmployeePenalty(OWNER, {
      employeeId: 11,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-202608-002",
      decisionDate: "2026-08-10",
      reason: "تأخر تسليم عهدة",
      deductionDays: 0,
      deductionAmount: "25000.00",
      autoApprove: true,
      clientRequestId: "t12-pen-25k",
    });

    // Generate & approve 2026-08 payroll run (snapshotVersion = 3)
    const draftRun = await generatePayroll("2026-08", OWNER);
    const runId = Number(draftRun!.id);
    await approveRun(runId, OWNER);

    const runBeforePay = (await getRun(runId))!;
    const item11 = runBeforePay.items.find((it) => Number(it.employeeId) === 11)!;
    const item13 = runBeforePay.items.find((it) => Number(it.employeeId) === 13)!;

    // Pay Employee 11 via CASH (triggers 250 IQD rounding on 26,666.67 leave deduction -> net ends in .33)
    await payRun(runId, OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
      itemIds: [Number(item11.id)],
      clientRequestId: "t12-pay-cash-11",
    });
    // Pay Employee 13 via CARD (exact 750,130.00 without 250 IQD rounding)
    await payRun(runId, OWNER, {
      paymentMethod: "CARD",
      cardLastFour: "4455",
      referenceNumber: "CARD-REF-99",
      paymentDate: "2026-08-31",
      itemIds: [Number(item13.id)],
      clientRequestId: "t12-pay-card-13",
    });

    const emp11Caller = makeCaller({
      id: 11,
      name: "أحمد محمد علي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
    });
    const ownerCaller = makeCaller({
      id: 1,
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
    });

    const selfSlip11 = await emp11Caller.myPayslip({ runId });
    const adminRun = (await ownerCaller.get({ id: runId }))!;
    const adminItem11 = adminRun.items.find((it) => Number(it.employeeId) === 11)!;
    const adminItem13 = adminRun.items.find((it) => Number(it.employeeId) === 13)!;
    const hubSlips11 = await ownerCaller.employeePayslips({ employeeId: 11 });

    // 1) Exact 100% parity across self-service, admin payroll.get, and employee hub!
    expect(selfSlip11.payslip).toBeDefined();
    expect(adminItem11.payslip).toEqual(selfSlip11.payslip);
    expect(hubSlips11[0]).toEqual(selfSlip11.payslip);

    const dto11 = selfSlip11.payslip;
    expect(dto11.snapshotVersion).toBe(3);
    expect(dto11.baseEarned).toBe("800000.00");
    expect(dto11.allowancesEarned).toBe("100000.00");
    expect(dto11.spotBonusAmount).toBe("50000.00");
    expect(dto11.spotBonusLines).toEqual([
      expect.objectContaining({
        decisionRef: "BON-202608-004",
        reason: "تميّز جرد القرطاسية",
        amount: "50000.00",
      }),
    ]);
    expect(dto11.leaveEncashmentAmount).toBe("90000.00");
    expect(dto11.grossEarnedTotal).toBe("1040000.00"); // 800k + 100k + 50k + 90k — NO direct payouts inside gross!

    // Deductions & Advance settlement table
    expect(dto11.leaveDeductionAmount).toBe("26666.67");
    expect(dto11.penaltyLines).toEqual([
      expect.objectContaining({
        decisionNumber: "PEN-202608-002",
        reason: "تأخر تسليم عهدة",
        amount: "25000.00",
        remainingAfter: "0.00",
      }),
    ]);
    expect(dto11.advanceLines).toEqual([
      expect.objectContaining({
        sourceType: "INSTALLMENT_LOAN",
        previousBalance: "450000.00",
        deductedNow: "150000.00",
        remainingBalance: "300000.00",
      }),
    ]);
    expect(dto11.totalDeductionsAndAdvances).toBe("201666.67");
    expect(dto11.accountingNet).toBe("838333.33");
    // 838,333.33 rounded to nearest 250 IQD => 838,250.00 (diff = -83.33)
    expect(dto11.cashRoundingDiff).toBe("-83.33");
    expect(dto11.netPaidAmount).toBe("838250.00");
    expect(dto11.paymentMethod).toBe("CASH");
    expect(dto11.tafqitWords).toContain("دينار عراقي");

    // Below-the-line direct payouts strictly separated from net pay
    expect(dto11.priorDirectPayouts).toHaveLength(2);
    expect(dto11.priorDirectPayouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "SPOT_BONUS",
          amount: "25000.00",
          reason: "مكافأة نقدية فورية خارج المسيّر",
        }),
        expect.objectContaining({
          kind: "LEAVE_ENCASHMENT",
          amount: "60000.00",
          reason: "بدل إجازة فوري",
        }),
      ]),
    );

    // Visual purity: zero employer-only provisions on employee PayslipDto
    expect("socialSecurityEmployer" in dto11).toBe(false);
    expect("eosProvision" in dto11).toBe(false);
    expect("endOfServiceAccrual" in dto11).toBe(false);

    // Employee 13 CARD payout: exact 750,130.00 with 0.00 cash rounding diff
    const dto13 = adminItem13.payslip;
    expect(dto13.accountingNet).toBe("750130.00");
    expect(dto13.cashRoundingDiff).toBe("0.00");
    expect(dto13.netPaidAmount).toBe("750130.00");
    expect(dto13.paymentMethod).toBe("CARD");
    expect(dto13.paymentReference).toBe("CARD-REF-99");
  });

  it("2. snapshotVersion = 2 backward compatibility: subtracts linked PAYROLL_ADDITION spot bonuses from gross for display without double-counting grossEarnedTotal, and separates penaltyLines from wageReduction without double-counting deductions", async () => {
    const runner = db();
    await runner.insert(s.employees).values({
      id: 11,
      userId: 11,
      branchId: 1,
      firstName: "أحمد",
      fatherName: "محمد",
      lastName: "الدليمي",
      position: "مسؤول مبيعات",
      department: "المبيعات والكاشير",
      payType: "monthly",
      salary: "800000.00",
      allowances: "100000.00",
      hireDate: "2025-01-01",
      employmentStatus: "active",
      attendanceExempt: true,
    });

    // Seed a historical snapshotVersion = 2 run where 50,000 spot bonus was embedded inside gross (950,000)
    // and 30,000 penalty was embedded inside wageReduction (40,000 = 30,000 penalty + 10,000 manual)
    const [runIns] = await runner.insert(s.payrollRuns).values({
      period: "2026-07",
      branchId: 1,
      status: "approved",
      revisionNo: 0,
      snapshotVersion: 2,
      accrualDate: "2026-07-31",
      employeeCount: 1,
      totalGross: "950000.00",
      totalOvertime: "0.00",
      totalCommission: "0.00",
      totalDeductions: "40000.00",
      totalNet: "910000.00",
      createdBy: 1,
      approvedBy: 1,
      approvedAt: new Date("2026-07-31T12:00:00Z"),
    });
    const runId = Number((runIns as { insertId: number }).insertId);

    const itemDraft = {
      runId,
      employeeId: 11,
      branchIdSnapshot: 1,
      revisionNo: 0,
      snapshotVersion: 2,
      payType: "monthly",
      hours: null,
      gross: "950000.00", // 800k base + 100k allowances + 50k embedded v2 spot bonus
      spotBonus: "0.00",
      leaveEncashment: "0.00",
      leaveDeduction: "0.00",
      suspensionDeduction: "0.00",
      allowances: "100000.00",
      overtime: "0.00",
      commission: "0.00",
      deductions: "40000.00",
      wageReduction: "40000.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "910000.00",
      note: null,
    };
    const [itemIns] = await runner.insert(s.payrollItems).values(itemDraft);
    const itemId = Number((itemIns as { insertId: number }).insertId);

    // Linked PAYROLL_ADDITION spot bonus in v2
    await runner.insert(s.employeeSpotBonuses).values({
      employeeId: 11,
      branchId: 1,
      amount: "50000.00",
      reason: "مكافأة مدمجة في مسير تاريخي",
      decisionNumber: "BON-V2-01",
      disbursementType: "PAYROLL_ADDITION",
      payrollRunId: runId,
      status: "APPROVED",
      createdById: 1,
      approvedById: 1,
      approvedAt: new Date("2026-07-20T10:00:00Z"),
    });

    // Linked penalty allocation in v2
    const [penIns] = await runner.insert(s.employeePenalties).values({
      employeeId: 11,
      branchId: 1,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-V2-01",
      decisionDate: "2026-07-15",
      reason: "غياب بدون إذن",
      deductionDays: "1.00",
      deductionAmount: "30000.00",
      status: "APPROVED",
      createdById: 1,
      approvedById: 1,
      approvedAt: new Date("2026-07-15T10:00:00Z"),
    });
    const penaltyId = Number((penIns as { insertId: number }).insertId);
    await runner.insert(s.payrollPenaltyAllocations).values({
      penaltyId,
      runId,
      itemId,
      direction: "APPLY",
      amount: "30000.00",
      decisionNumberSnapshot: "PEN-V2-01",
      decisionDateSnapshot: "2026-07-15",
    });

    const [storedItem] = await runner
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.id, itemId));
    const penaltySnaps = await runner.transaction((tx) =>
      readPenaltySnapshotsTx(tx, [itemId]),
    );
    const itemSnapshotHash = buildPayrollItemSnapshotHash({
      item: storedItem!,
      branchId: 1,
      revisionNo: 0,
      breakdown: payrollBreakdown(storedItem!),
      penaltyAllocations: penaltySnaps.get(itemId) ?? [],
    });
    await runner
      .update(s.payrollItems)
      .set({ snapshotHash: itemSnapshotHash })
      .where(eq(s.payrollItems.id, itemId));

    const legalSnap = { version: 1, settings: { socialSecurityEmployeeRate: "5.00" } };
    const legalHash = payrollHash(legalSnap);
    await runner
      .update(s.payrollRuns)
      .set({
        legalPolicySnapshot: legalSnap,
        legalPolicyHash: legalHash,
        approvalSnapshotHash: "0".repeat(64),
      })
      .where(eq(s.payrollRuns.id, runId));
    await runner.transaction((tx) =>
      refreshPayrollRunApprovalSnapshotTx(tx, runId),
    );

    const empCaller = makeCaller({
      id: 11,
      name: "أحمد محمد علي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
    });
    const ownerCaller = makeCaller({
      id: 1,
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
    });

    const selfRes = await empCaller.myPayslip({ runId });
    const adminRun = (await ownerCaller.get({ id: runId }))!;
    expect(selfRes.payslip).toEqual(adminRun.items[0]!.payslip);

    const dto = selfRes.payslip;
    expect(dto.snapshotVersion).toBe(2);
    // Subtracted 50,000 linked bonus from 950,000 gross => 800k base + 100k allowances + 50k spotBonus = 950k!
    expect(dto.baseEarned).toBe("800000.00");
    expect(dto.allowancesEarned).toBe("100000.00");
    expect(dto.spotBonusAmount).toBe("50000.00");
    expect(dto.spotBonusLines).toHaveLength(1);
    expect(dto.grossEarnedTotal).toBe("950000.00"); // NOT 1,000,000!

    // Separated 30,000 penalty from 40,000 wageReduction => 10,000 manual + 30,000 penalty = 40,000!
    expect(dto.penaltyDeductionAmount).toBe("30000.00");
    expect(dto.manualWageReductionAmount).toBe("10000.00");
    expect(dto.totalDeductionsAndAdvances).toBe("40000.00"); // NOT 70,000!
    expect(dto.accountingNet).toBe("910000.00");
  });

  it("3. IL-08 zero-net advance-settled payslip & CARRYOVER_OUT statementNote: populates settledZeroNetAt, marks settledByAdvancesFully = true, and surfaces Owner carryover note", async () => {
    const runner = db();
    await runner.insert(s.employees).values([
      {
        id: 12,
        userId: 12,
        branchId: 1,
        firstName: "مازن",
        fatherName: "كريم",
        lastName: "الصفري",
        position: "فني طباعة",
        department: "الطباعة",
        payType: "monthly",
        salary: "500000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
      {
        id: 11,
        userId: 11,
        branchId: 1,
        firstName: "أحمد",
        fatherName: "محمد",
        lastName: "الدليمي",
        position: "كاشير",
        department: "المبيعات والكاشير",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        employmentStatus: "active",
        attendanceExempt: true,
      },
    ]);

    // Employee 12 has a 600,000 monthly SALARY_ADVANCE for 2026-09 while salary is 500,000:
    // 500,000 absorbed (net = 0.00) + 100,000 uncovered shortfall carried over with Owner statementNote!
    const [advIns] = await runner.insert(s.employeeAdvances).values({
      employeeId: 12,
      branchId: 1,
      amount: "600000.00",
      remaining: "600000.00",
      installmentsCount: 1,
      monthlyDeduction: "600000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-09",
      status: "ACTIVE",
      createdBy: 1,
    });
    const origAdvId = Number((advIns as { insertId: number }).insertId);

    const draft = await generatePayroll("2026-09", OWNER);
    const runId = Number(draft!.id);

    await approveRun(runId, OWNER, {
      carryOverUncoveredAdvances: [
        {
          advanceId: origAdvId,
          employeeId: 12,
          statementNote: "ترحيل متبقي سلفة أيلول للشهر القادم بموافقة المالك",
        },
      ],
    });

    await payRun(runId, OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-09-30",
      clientRequestId: "t12-pay-sep-all",
    });

    const emp12Caller = makeCaller({
      id: 12,
      name: "مازن الصفري",
      role: "cashier",
      branchId: 1,
      isOwner: false,
    });
    const myList = await emp12Caller.myPayslips();
    expect(myList).toHaveLength(1);
    expect(myList[0]!.net).toBe("0.00");
    // IL-08: myPayslips also knows the zero-net run is closed/settled (paidAt or settledZeroNetAt != null)
    expect(myList[0]!.paidAt ?? (myList[0] as { settledZeroNetAt?: unknown }).settledZeroNetAt).not.toBeNull();

    const dto12 = await withTx((tx) =>
      buildPayslipDtoTx(tx, { runId, employeeId: 12 }),
    );
    const selfSlip12 = await emp12Caller.myPayslip({ runId });
    expect(selfSlip12.payslip).toEqual(dto12);

    expect(dto12.accountingNet).toBe("0.00");
    expect(dto12.netPaidAmount).toBe("0.00");
    expect(dto12.settledZeroNetAt).not.toBeNull();
    expect(dto12.settledByAdvancesFully).toBe(true);
    expect(dto12.statusKey).toBe("settled_zero_net");
    expect(dto12.statusLabel).toContain("مسوّى بالكامل عبر السلف");
    expect(dto12.advanceLines).toEqual([
      expect.objectContaining({
        advanceId: origAdvId,
        previousBalance: "600000.00",
        deductedNow: "500000.00",
        remainingBalance: "100000.00",
        carryoverAmount: "100000.00",
        carryoverNote: "ترحيل متبقي سلفة أيلول للشهر القادم بموافقة المالك",
      }),
    ]);
  });
});
