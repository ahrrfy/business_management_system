import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { materializeCommissionClawbacksTx } from "../commissions/clawbackPosting";
import * as loanSvc from "../employeeLoanService";
import { createEmployeePenalty } from "../employeePenaltyService";
import { remediateRetroactiveTerminationAndPayroll } from "../hr/hrRemediationService";
import { getLeaveEncashmentPreview } from "../leaveService";
import {
  approveAdvanceRepaymentRequest,
  createAdvanceRepaymentRequest,
} from "../payroll/advanceRepayment";
import {
  approveRun as approvePayrollRun,
  generatePayroll,
  payRun,
} from "../payrollService";
import {
  completeTermination,
  createTermination,
  reissueTerminationPayment,
  reverseTerminationPayment,
  reverseTerminationRecognition,
} from "../promotionService";
import {
  reconcileDoubleEntry,
  reconcileEmployeeAdvances,
} from "../reconcileService";
import { plSnapshot } from "../reportsFinancialService";
import { withTx } from "../tx";
import { truncateTables } from "./__testUtils__";

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set");
  return d;
}

const OWNER_A = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const OWNER_B = { userId: 4, branchId: 1, role: "admin", isOwner: true };
const OWNER_C = { userId: 5, branchId: 1, role: "admin", isOwner: true };
const HR_MAKER = { userId: 2, branchId: 1, role: "manager", isOwner: false };
const HR_CHECKER = { userId: 3, branchId: 1, role: "admin", isOwner: false };

const TABLES = [
  "terminationAdvanceAllocations",
  "payrollPenaltyAllocations",
  "employeePenalties",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "advanceSettlements",
  "employeeAdvanceRepaymentAllocations",
  "employeeAdvanceRepaymentRequests",
  "employeeAdvances",
  "employeeLoanRequests",
  "employeeSpotBonuses",
  "payrollItems",
  "payrollRuns",
  "payrollLegalSettings",
  "commissionRunApprovalRequests",
  "commissionRunLines",
  "commissionRuns",
  "leaveRequests",
  "hrAttendancePunches",
  "attendance",
  "hrDeviceUsers",
  "hrFingerprintDevices",
  "hrAttendanceSettings",
  "employeeTerminations",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "receipts",
  "cashDailyReconciliations",
  "shifts",
  "idempotencyKeys",
  "auditLogs",
  "financialPeriods",
  "doubleEntrySettings",
  "accounts",
  "employees",
  "branches",
  "users",
];

async function setDoubleEntryMode(mode: "OFF" | "SHADOW" | "ACTIVE") {
  const d = db();
  await d
    .insert(s.doubleEntrySettings)
    .values({
      id: 1,
      mode,
      shadowCycleId: mode === "OFF" ? null : "cycle_task11",
      shadowStartedAt: mode === "OFF" ? null : new Date("2026-01-01T00:00:00Z"),
    })
    .onDuplicateKeyUpdate({
      set: {
        mode,
        shadowCycleId: mode === "OFF" ? null : "cycle_task11",
        shadowStartedAt: mode === "OFF" ? null : new Date("2026-01-01T00:00:00Z"),
      },
    });
}

async function seedChartAndFunds(mode: "OFF" | "SHADOW" | "ACTIVE" = "SHADOW") {
  const d = db();
  const roles: Array<{
    code: string;
    name: string;
    type: "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE";
    role: string;
  }> = [
    { code: "1010", name: "درج النقد", type: "ASSET", role: "CASH" },
    { code: "1020", name: "خزينة الفرع", type: "ASSET", role: "TREASURY_CASH" },
    { code: "1030", name: "المصرف والبطاقات", type: "ASSET", role: "CARD_BANK" },
    { code: "1040", name: "المحفظة الإلكترونية", type: "ASSET", role: "PAYMENT_WALLET" },
    { code: "1310", name: "سلف وذمم الموظفين", type: "ASSET", role: "EMPLOYEE_ADVANCES" },
    { code: "1910", name: "جاري الفروع", type: "ASSET", role: "INTERBRANCH_CLEARING" },
    { code: "2210", name: "رواتب مستحقة", type: "LIABILITY", role: "ACCRUED_SALARY" },
    { code: "2220", name: "ضريبة استقطاع الرواتب", type: "LIABILITY", role: "PAYROLL_TAX_PAYABLE" },
    { code: "2230", name: "الضمان الاجتماعي المستحق", type: "LIABILITY", role: "SOCIAL_SECURITY_PAYABLE" },
    { code: "2240", name: "مخصص نهاية الخدمة", type: "LIABILITY", role: "EOS_PROVISION" },
    { code: "4010", name: "إيرادات المبيعات", type: "REVENUE", role: "SALES_STATIONERY" },
    { code: "4090", name: "إيرادات أخرى", type: "REVENUE", role: "OTHER_REVENUE" },
    { code: "5100", name: "الرواتب والأجور", type: "EXPENSE", role: "SALARIES" },
    { code: "5110", name: "حصة الشركة بالضمان", type: "EXPENSE", role: "SOCIAL_SECURITY_EXPENSE" },
    { code: "5120", name: "مصروف نهاية الخدمة", type: "EXPENSE", role: "EOS_EXPENSE" },
  ];
  for (const r of roles) {
    await d.insert(s.accounts).values({
      code: r.code,
      name: r.name,
      type: r.type,
      systemRole: r.role,
      isActive: true,
    });
  }
  await setDoubleEntryMode(mode);

  // Seed treasury cash in Branch 1 and open cashier drawer shift #901
  await d.insert(s.receipts).values({
    branchId: 1,
    cashBucket: "TREASURY",
    direction: "IN",
    amount: "20000000.00",
    paymentMethod: "CASH",
    partyType: "CUSTOMER",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TASK11-TREASURY-SEED",
    createdBy: 1,
  });
  await d.insert(s.shifts).values({
    id: 901,
    branchId: 1,
    userId: 1,
    openingBalance: "5000000.00",
    status: "OPEN",
    shiftType: "RETAIL",
    openGuard: "1:1:RETAIL",
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-29T10:00:00Z"));
  await truncateTables(TABLES);
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN", isActive: true },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES", isActive: true },
  ]);
  await d.insert(s.users).values([
    { id: 1, openId: "u-owner-a", name: "المالك أ", role: "admin", branchId: 1, isOwner: true, isActive: true },
    { id: 2, openId: "u-hr-maker", name: "مسؤول الموارد", role: "manager", branchId: 1, isOwner: false, isActive: true },
    { id: 3, openId: "u-hr-checker", name: "مراجع الموارد", role: "admin", branchId: 1, isOwner: false, isActive: true },
    { id: 4, openId: "u-owner-b", name: "المالك ب", role: "admin", branchId: 1, isOwner: true, isActive: true },
    { id: 5, openId: "u-owner-c", name: "المالك ج", role: "admin", branchId: 1, isOwner: true, isActive: true },
  ]);
});

describe("Task 11 — المقاصة الشاملة في مخالصة نهاية الخدمة وإنقاص رصيد الإجازات وحوار الإنهاء الرجعي", () => {
  it("(1) المقاصة الشاملة تتجاوز الأجر المكتسب وتُمتص من نهاية الخدمة والإجازات والإشعار مع توجيه فائض العقوبات فوق shortTermExpense إلى Cr OTHER_REVENUE وتطابق P&L (OFF/SHADOW/ACTIVE)", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values({
      id: 10,
      firstName: "حيدر",
      lastName: "العبيدي",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      annualLeaveBalance: "10.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2024-01-01",
    });

    // 1. Leave encashment preview provides default leaveCompensation (10 days * 30,000 = 300,000.00)
    const leavePreview = await getLeaveEncashmentPreview(10, 1);
    expect(leavePreview).toEqual({
      dailyWage: "30000.00",
      unusedDays: 10,
      encashmentAmount: "300000.00",
    });

    // 2. Grant & disburse a regular SALARY_ADVANCE of 250,000.00 in 2026-08
    const disbursedAdv = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 10,
        branchId: 1,
        amount: "250000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "سلفة شهر آب",
        clientRequestId: "task11-adv-10",
      },
      "payroll.advanceGrant",
    );
    expect(disbursedAdv.advanceId).toBeGreaterThan(0);

    // 3. Materialize an approved COMMISSION_CLAWBACK advance of 100,000.00
    await withTx(async (tx) => {
      await materializeCommissionClawbacksTx(tx, {
        runId: 77,
        period: "2026-08",
        negativeLines: [
          {
            id: 501,
            employeeId: 10,
            branchId: 1,
            commissionAmount: "-100000.00",
          },
        ],
        empBranchById: new Map([[10, 1]]),
        actorUserId: OWNER_A.userId,
      });
    });

    // 4. Create & approve an employee penalty of 550,000.00 (exceeds shortTermExpense = 500,000.00 by 50,000.00!)
    const pen = await createEmployeePenalty(OWNER_A, {
      employeeId: 10,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-0810",
      decisionDate: "2026-08-10",
      reason: "مخالفة تشغيلية جسيمة موثقة بمحضر تحقيق",
      deductionAmount: "550000.00",
      autoApprove: true,
    });
    expect(pen?.status).toBe("APPROVED");

    // 5. Create & complete EOS termination:
    //    earnedGrossWages = 150,000, leave = 300,000, notice = 50,000 => shortTermExpense = 500,000
    //    eosBenefit = 600,000 => netAbsorbableEntitlements = 1,100,000
    //    Offsets: advanceRecovery = 250,000 + commissionClawbackRecovery = 100,000 + penaltyRecovery = 550,000 = 900,000 (> earnedGrossWages = 150,000!)
    //    Net settlement = 1,100,000 - 900,000 = 200,000.00
    //    penaltyRecovery (550,000) > shortTermExpense (500,000) => Dr SALARIES = 0.00, Cr OTHER_REVENUE = 50,000.00!
    const created = await createTermination(
      {
        employeeId: 10,
        terminationType: "استقالة",
        lastDay: "2026-08-20",
        breakdown: {
          earnedGrossWages: "150000.00",
          wageReductions: "0.00",
          advanceRecovery: "250000.00",
          penaltyRecovery: "550000.00",
          commissionClawbackRecovery: "100000.00",
          incomeTax: "0.00",
          employeeSocialSecurity: "0.00",
          employerSocialSecurity: "0.00",
          leaveCompensation: leavePreview.encashmentAmount,
          noticeCompensation: "50000.00",
          eosBenefit: "600000.00",
          otherSettlement: "0.00",
        },
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        settlementEvidenceNote: "كشف مخالصة نهاية الخدمة المعتمد #T11-01",
        zeroAmountsAttested: true,
        wageDivergenceReason: "أجر مقطوع متفق عليه في محضر التسوية",
      } as never,
      HR_MAKER,
    );
    expect(created?.settlement).toBe("200000.00");

    const completed = await completeTermination(Number(created!.id), OWNER_A);
    expect(completed.settlementVoucher).not.toBeNull();

    // Verify ADJUST_EOS_SETTLEMENT journal lines: Dr SALARIES = 0, Dr EOS_EXPENSE = 600k, Cr ACCRUED_SALARY = 200k, Cr EMPLOYEE_ADVANCES = 350k, Cr OTHER_REVENUE = 50k
    const [accrualJe] = await d
      .select()
      .from(s.journalEntries)
      .where(eq(s.journalEntries.postingProfile, "ADJUST_EOS_SETTLEMENT"));
    expect(accrualJe).toBeDefined();
    const jeLines = await d
      .select()
      .from(s.journalLines)
      .where(eq(s.journalLines.journalId, Number(accrualJe.id)))
      .orderBy(asc(s.journalLines.id));

    expect(jeLines.find((l) => l.role === "SALARIES")).toBeUndefined();
    expect(jeLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "EOS_EXPENSE", debit: "600000.00", credit: "0.00" }),
        expect.objectContaining({ role: "ACCRUED_SALARY", debit: "0.00", credit: "200000.00" }),
        expect.objectContaining({ role: "EMPLOYEE_ADVANCES", debit: "0.00", credit: "350000.00" }),
        expect.objectContaining({ role: "OTHER_REVENUE", debit: "0.00", credit: "50000.00" }),
      ]),
    );

    // Verify penalty allocation recorded on terminationId & penalty marked APPLIED
    const penAllocs = await d
      .select()
      .from(s.payrollPenaltyAllocations)
      .where(eq(s.payrollPenaltyAllocations.terminationId, Number(created!.id)));
    expect(penAllocs).toHaveLength(1);
    expect(penAllocs[0]).toMatchObject({
      penaltyId: Number(pen!.id),
      runId: null,
      itemId: null,
      terminationId: Number(created!.id),
      direction: "APPLY",
      amount: "550000.00",
    });
    const [updatedPen] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen!.id)));
    expect(updatedPen.status).toBe("APPLIED");

    // Verify annualLeaveBalance decremented from 10.00 -> 0.00
    const [updatedEmp] = await d
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, 10));
    expect(updatedEmp.annualLeaveBalance).toBe("0.00");

    // Verify both advances (regular + COMMISSION_CLAWBACK) are SETTLED and reconcileEmployeeAdvances = 0.00 drift
    const empAdvances = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, 10));
    expect(empAdvances).toHaveLength(2);
    expect(empAdvances.every((a) => a.status === "SETTLED" && a.remaining === "0.00")).toBe(true);
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    const doubleEntryRecon = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(doubleEntryRecon.ok).toBe(true);
    expect(doubleEntryRecon.drift).toBe("0.00");
    expect(doubleEntryRecon.journalImbalance).toBe("0.00");

    // Verify exact P&L parity across OFF, SHADOW, and ACTIVE modes!
    const plShadow = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("OFF");
    const plOff = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("ACTIVE");
    const plActive = await plSnapshot("2026-08-01", "2026-08-31", 1);

    expect(plShadow.revenue).toBe("50000.00");
    expect(plOff.revenue).toBe(plActive.revenue);
    expect(plShadow.revenue).toBe(plActive.revenue);
    expect(plOff.totalExpenses).toBe(plActive.totalExpenses);
    expect(plShadow.totalExpenses).toBe(plActive.totalExpenses);
    expect(plOff.netProfit).toBe(plActive.netProfit);
    expect(plShadow.netProfit).toBe(plActive.netProfit);
  });

  it("(2) معالجة تجاوز الديون لإجمالي المستحقات (قرار ٥): رفض غير المالك أو غياب القرار، والتحقق من KEEP_AS_CLAIMABLE_RECEIVABLE (تحصيل السلفة عبر advanceRepayment) وWRITE_OFF_WITH_WAIVER (قيد PAYROLL_RECEIVABLE_WAIVER وتصفير انحراف السلف)", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    // Employee 20 (KEEP_AS_CLAIMABLE_RECEIVABLE) & Employee 21 (WRITE_OFF_WITH_WAIVER)
    await d.insert(s.employees).values([
      {
        id: 20,
        firstName: "كرار",
        lastName: "الموسوي",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2024-06-01",
      },
      {
        id: 21,
        firstName: "مصطفى",
        lastName: "التميمي",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2024-06-01",
      },
    ]);

    // Each employee has 550,000 advance + 100,000 penalty = 650,000 total debts > 500,000 entitlements (200k wages + 300k EOS)
    const adv20 = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 20,
        branchId: 1,
        amount: "550000.00",
        installmentsCount: 2,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "قرض موظف 20",
        clientRequestId: "task11-loan-20",
      },
      "payroll.advanceGrant",
    );
    const pen20 = await createEmployeePenalty(OWNER_A, {
      employeeId: 20,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-20",
      decisionDate: "2026-08-05",
      reason: "جزاء إداري موظف 20",
      deductionAmount: "100000.00",
      autoApprove: true,
    });

    const adv21 = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 21,
        branchId: 1,
        amount: "550000.00",
        installmentsCount: 2,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "قرض موظف 21",
        clientRequestId: "task11-loan-21",
      },
      "payroll.advanceGrant",
    );
    const pen21 = await createEmployeePenalty(OWNER_A, {
      employeeId: 21,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-21",
      decisionDate: "2026-08-05",
      reason: "جزاء إداري موظف 21",
      deductionAmount: "100000.00",
      autoApprove: true,
    });

    // 2a. Missing excessDebtHandling is rejected with PRECONDITION_FAILED
    await expect(
      createTermination(
        {
          employeeId: 20,
          terminationType: "استقالة",
          lastDay: "2026-08-25",
          breakdown: {
            earnedGrossWages: "200000.00",
            eosBenefit: "300000.00",
            advanceRecovery: "500000.00",
          },
          settlementEvidenceNote: "مخالصة موظف 20 بدون قرار فائض الدين",
          zeroAmountsAttested: true,
        } as never,
        OWNER_A,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 2b. Non-owner is rejected with FORBIDDEN even when excessDebtHandling is provided
    await expect(
      createTermination(
        {
          employeeId: 20,
          terminationType: "استقالة",
          lastDay: "2026-08-25",
          breakdown: {
            earnedGrossWages: "200000.00",
            eosBenefit: "300000.00",
            advanceRecovery: "500000.00",
          },
          excessDebtHandling: "KEEP_AS_CLAIMABLE_RECEIVABLE",
          settlementEvidenceNote: "محاولة غير مالك لتمرير فائض الدين",
          zeroAmountsAttested: true,
        } as never,
        HR_MAKER,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2c. Owner KEEP_AS_CLAIMABLE_RECEIVABLE: absorbs 100% (500,000 -> settlement = 0.00), leaves 50,000 advance ACTIVE & 100,000 penalty APPROVED
    const keptTerm = await createTermination(
      {
        employeeId: 20,
        terminationType: "استقالة",
        lastDay: "2026-08-25",
        breakdown: {
          earnedGrossWages: "200000.00",
          eosBenefit: "300000.00",
          advanceRecovery: "500000.00",
        },
        excessDebtHandling: "KEEP_AS_CLAIMABLE_RECEIVABLE",
        settlementEvidenceNote: "مخالصة موظف 20 مع إبقاء فائض الدين ذمة قابلة للمطالبة",
        zeroAmountsAttested: true,
      } as never,
      OWNER_A,
    );
    expect(keptTerm).toMatchObject({
      status: "completed",
      settlement: "0.00",
      excessDebtHandling: "KEEP_AS_CLAIMABLE_RECEIVABLE",
      excessDebtWaivedAmount: "0.00",
    });

    const [adv20AfterTerm] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv20.advanceId)));
    expect(adv20AfterTerm).toMatchObject({
      status: "ACTIVE",
      remaining: "50000.00",
    });
    const [pen20AfterTerm] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen20!.id)));
    expect(pen20AfterTerm.status).toBe("APPROVED");

    // Verify remaining 50,000 advance is collectible post-termination via advanceRepayment!
    const repayReq = await createAdvanceRepaymentRequest(
      {
        employeeId: 20,
        targetAdvanceId: Number(adv20.advanceId),
        amount: "50000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        transactionDate: "2026-08-29",
        evidenceNote: "تحصيل باقي ذمة موظف 20 بعد المخالصة",
        clientRequestId: "task11-repay-20",
      },
      HR_MAKER,
    );
    await approveAdvanceRepaymentRequest(Number(repayReq.id), OWNER_B);
    const [adv20Settled] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv20.advanceId)));
    expect(adv20Settled).toMatchObject({
      status: "SETTLED",
      remaining: "0.00",
    });
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // 2d. Owner WRITE_OFF_WITH_WAIVER requires waiverReason >= 5 chars
    await expect(
      createTermination(
        {
          employeeId: 21,
          terminationType: "فصل",
          lastDay: "2026-08-25",
          breakdown: {
            earnedGrossWages: "200000.00",
            eosBenefit: "300000.00",
            advanceRecovery: "500000.00",
          },
          excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
          excessDebtWaiverReason: "قصير",
          settlementEvidenceNote: "مخالصة موظف 21 مع إعفاء فائض الدين",
          zeroAmountsAttested: true,
        } as never,
        OWNER_A,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Owner WRITE_OFF_WITH_WAIVER with valid waiverReason waives 50,000 advance + 100,000 penalty = 150,000.00
    const waivedTerm = await createTermination(
      {
        employeeId: 21,
        terminationType: "فصل",
        lastDay: "2026-08-25",
        breakdown: {
          earnedGrossWages: "200000.00",
          eosBenefit: "300000.00",
          advanceRecovery: "500000.00",
        },
        excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
        excessDebtWaiverReason: "إعفاء نهائي معتمد من المالك لعدم ملاءة الموظف",
        settlementEvidenceNote: "مخالصة موظف 21 مع إعفاء فائض الدين بقرار مالك",
        zeroAmountsAttested: true,
      } as never,
      OWNER_A,
    );
    expect(waivedTerm).toMatchObject({
      status: "completed",
      settlement: "0.00",
      excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
      excessDebtWaivedAmount: "150000.00",
    });

    const [adv21AfterWaive] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv21.advanceId)));
    expect(adv21AfterWaive.status).toBe("CANCELLED");
    expect(adv21AfterWaive.remaining).toBe("0.00");
    expect(adv21AfterWaive.cancelledAt).not.toBeNull();

    const [waiverEntry] = await d
      .select()
      .from(s.accountingEntries)
      .where(
        eq(
          s.accountingEntries.dedupeKey,
          `PAYROLL_RECEIVABLE_WAIVER:TERM:${waivedTerm!.id}:${adv21.advanceId}`,
        ),
      );
    expect(waiverEntry).toBeDefined();
    expect(waiverEntry.amount).toBe("50000.00");

    const [pen21AfterWaive] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen21!.id)));
    expect(pen21AfterWaive.waivedAmount).toBe("100000.00");
    expect(pen21AfterWaive.status).toBe("CANCELLED");

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const recon = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(recon.ok).toBe(true);

    const plShadow = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("OFF");
    const plOff = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("ACTIVE");
    const plActive = await plSnapshot("2026-08-01", "2026-08-31", 1);
    expect(plOff.netProfit).toBe(plActive.netProfit);
    expect(plShadow.netProfit).toBe(plActive.netProfit);
  });

  it("(3) صرف وإعادة تسوية نهاية الخدمة عبر CASH (TREASURY وDRAWER + shiftId) وCARD وTRANSFER وWALLET، والعكس المتماثل للاستحقاق الذي يستعيد السلف والعقوبات ورصيد الإجازات", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values([
      {
        id: 30,
        firstName: "عمر",
        lastName: "الدليمي",
        payType: "monthly",
        salary: "600000.00",
        annualLeaveBalance: "6.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 31,
        firstName: "بلال",
        lastName: "الشمري",
        payType: "monthly",
        salary: "600000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 32,
        firstName: "وسام",
        lastName: "العاني",
        payType: "monthly",
        salary: "600000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
    ]);

    const adv30 = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 30,
        branchId: 1,
        amount: "100000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "سلفة موظف 30",
        clientRequestId: "task11-adv-30",
      },
      "payroll.advanceGrant",
    );
    const pen30 = await createEmployeePenalty(OWNER_A, {
      employeeId: 30,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-30",
      decisionDate: "2026-08-05",
      reason: "عقوبة موظف 30",
      deductionAmount: "50000.00",
      autoApprove: true,
    });

    // 3a. CASH via DRAWER + shiftId = 901 -> return via DRAWER + shiftId = 901 -> reissue -> return via WALLET -> symmetric recognition reversal!
    const drawerTerm = await createTermination(
      {
        employeeId: 30,
        terminationType: "استقالة",
        lastDay: "2026-08-20",
        breakdown: {
          earnedGrossWages: "100000.00",
          advanceRecovery: "100000.00",
          penaltyRecovery: "50000.00",
          leaveCompensation: "120000.00", // 6 days * 20,000 daily wage
          eosBenefit: "180000.00",
        },
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 901,
        settlementEvidenceNote: "تسوية نقدية من درج الوردية #901",
        zeroAmountsAttested: true,
      } as never,
      HR_MAKER,
    );
    const drawerCompleted = await completeTermination(Number(drawerTerm!.id), OWNER_A);
    expect(drawerCompleted.settlementVoucher).not.toBeNull();

    const [drawerOutReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(drawerCompleted.settlementVoucher!.receiptId)));
    expect(drawerOutReceipt).toMatchObject({
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 901,
      amount: "250000.00",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });

    const [emp30AfterComplete] = await d
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, 30));
    expect(emp30AfterComplete.annualLeaveBalance).toBe("0.00");

    // Return payout into DRAWER shift 901 by independent owner B
    const drawerReturn = await reverseTerminationPayment(Number(drawerTerm!.id), OWNER_B, {
      reason: "إعادة النقد إلى درج الوردية لتصحيح البيان",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 901,
      reversalDate: "2026-08-29",
    } as never);
    const [drawerInReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, drawerReturn.receiptId));
    expect(drawerInReceipt).toMatchObject({
      direction: "IN",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 901,
      amount: "250000.00",
    });

    // Symmetric recognition reversal by independent owner C restores advance, penalty, and annualLeaveBalance!
    await reverseTerminationRecognition(
      Number(drawerTerm!.id),
      OWNER_C,
      "عكس استحقاق نهاية الخدمة بالكامل للمراجعة",
    );

    const [adv30Restored] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv30.advanceId)));
    expect(adv30Restored).toMatchObject({
      status: "ACTIVE",
      remaining: "100000.00",
    });
    const [pen30Restored] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen30!.id)));
    expect(pen30Restored.status).toBe("APPROVED");

    const pen30Allocs = await d
      .select()
      .from(s.payrollPenaltyAllocations)
      .where(eq(s.payrollPenaltyAllocations.terminationId, Number(drawerTerm!.id)));
    expect(pen30Allocs.map((a) => a.direction).sort()).toEqual(["APPLY", "REVERSE"]);

    const [emp30Restored] = await d
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, 30));
    expect(emp30Restored.annualLeaveBalance).toBe("6.00");

    // 3b. CARD (cardLastFour = "4242", cashBucket = null) & WALLET (referenceNumber, cashBucket = null) + TRANSFER return
    const cardTerm = await createTermination(
      {
        employeeId: 31,
        terminationType: "انتهاء عقد",
        lastDay: "2026-08-20",
        breakdown: { eosBenefit: "150000.00" },
        paymentMethod: "CARD",
        paymentReference: "4242",
        settlementEvidenceNote: "تسوية عبر البطاقة المصرفية 4242",
        zeroAmountsAttested: true,
      } as never,
      HR_MAKER,
    );
    const cardCompleted = await completeTermination(Number(cardTerm!.id), OWNER_A);
    const [cardOutReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(cardCompleted.settlementVoucher!.receiptId)));
    expect(cardOutReceipt).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      shiftId: null,
      cardLastFour: "4242",
    });
    const cardReturn = await reverseTerminationPayment(Number(cardTerm!.id), OWNER_B, {
      reason: "استرداد التسوية عبر حوالة مصرفية موثقة",
      paymentMethod: "TRANSFER",
      referenceNumber: "TRX-RET-31",
      reversalDate: "2026-08-29",
    });
    const [transferInReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, cardReturn.receiptId));
    expect(transferInReceipt).toMatchObject({
      paymentMethod: "TRANSFER",
      cashBucket: null,
      shiftId: null,
      referenceNumber: "TRX-RET-31",
    });

    const walletTerm = await createTermination(
      {
        employeeId: 32,
        terminationType: "انتهاء عقد",
        lastDay: "2026-08-20",
        breakdown: { eosBenefit: "125000.00" },
        paymentMethod: "WALLET",
        paymentReference: "ZAIN-32001",
        settlementEvidenceNote: "تسوية عبر المحفظة الإلكترونية",
        zeroAmountsAttested: true,
      } as never,
      HR_MAKER,
    );
    const walletCompleted = await completeTermination(Number(walletTerm!.id), OWNER_A);
    const [walletOutReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(walletCompleted.settlementVoucher!.receiptId)));
    expect(walletOutReceipt).toMatchObject({
      paymentMethod: "WALLET",
      cashBucket: null,
      shiftId: null,
    });
    const walletReturn = await reverseTerminationPayment(Number(walletTerm!.id), OWNER_B, {
      reason: "استرداد مبلغ المحفظة الإلكترونية",
      paymentMethod: "WALLET",
      referenceNumber: "ZAIN-RET-32001",
      reversalDate: "2026-08-29",
    });
    const [walletInReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, walletReturn.receiptId));
    expect(walletInReceipt).toMatchObject({
      paymentMethod: "WALLET",
      cashBucket: null,
      shiftId: null,
    });
    const reissued = await reissueTerminationPayment(
      Number(walletTerm!.id),
      OWNER_C,
      "إعادة إصدار الصرف بعد تصحيح بيانات المحفظة",
    );
    expect(reissued.receiptId).toBeGreaterThan(0);

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const recon = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(recon.ok).toBe(true);
  });

  it("(4) المعالجة التصحيحية للإنهاء الرجعي (remediateRetroactiveTerminationAndPayroll) تحفظ وتنفذ كافة حقول التفكيك والمقاصة وسكة الصرف", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values({
      id: 40,
      firstName: "ياسر",
      lastName: "الجنابي",
      payType: "monthly",
      salary: "600000.00",
      allowances: "0.00",
      annualLeaveBalance: "5.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2024-01-01",
    });

    vi.setSystemTime(new Date("2026-08-31T10:00:00Z"));
    // Seed an active advance (120,000), a COMMISSION_CLAWBACK advance (30,000), and an APPROVED penalty (40,000) before 2026-08 payroll or with installments
    const run = await generatePayroll("2026-08", HR_MAKER);
    await approvePayrollRun(Number(run!.id), OWNER_A, {
      confirmedZeroAttendanceEmployeeIds: [40],
    });
    await payRun(Number(run!.id), OWNER_A, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
    });

    // Seed an active advance (120,000), a COMMISSION_CLAWBACK advance (30,000), and an APPROVED penalty (40,000)
    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 40,
        branchId: 1,
        amount: "120000.00",
        installmentsCount: 2,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "قرض موظف 40",
        clientRequestId: "task11-loan-40",
      },
      "payroll.advanceGrant",
    );
    await withTx(async (tx) => {
      await materializeCommissionClawbacksTx(tx, {
        runId: 88,
        period: "2026-07",
        negativeLines: [
          {
            id: 601,
            employeeId: 40,
            branchId: 1,
            commissionAmount: "-30000.00",
          },
        ],
        empBranchById: new Map([[40, 1]]),
        actorUserId: OWNER_A.userId,
      });
    });
    const pen40 = await createEmployeePenalty(OWNER_A, {
      employeeId: 40,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-40",
      decisionDate: "2026-07-20",
      reason: "خصم إداري موظف 40",
      deductionAmount: "40000.00",
      autoApprove: true,
    });

    // Execute atomic retroactive termination with ALL breakdown + offset fields + DRAWER payout
    // Entitlements: earnedGrossWages 200,000 - wageReductions 10,000 - incomeTax 5,000 - employeeSS 10,000 + leave 100,000 + notice 25,000 + eos 250,000 + other 40,000 = 590,000
    // Offsets: advanceRecovery 120,000 + penaltyRecovery 40,000 + commissionClawbackRecovery 30,000 = 190,000
    // Net settlement = 590,000 - 190,000 = 400,000.00
    const retro = await remediateRetroactiveTerminationAndPayroll(OWNER_A, {
      employeeId: 40,
      terminationInput: {
        terminationType: "استقالة",
        lastDay: "2026-07-31",
        earnedGrossWages: "200000.00",
        wageReductions: "10000.00",
        advanceRecovery: "120000.00",
        penaltyRecovery: "40000.00",
        commissionClawbackRecovery: "30000.00",
        incomeTax: "5000.00",
        employeeSocialSecurity: "10000.00",
        employerSocialSecurity: "24000.00",
        leaveCompensation: "100000.00",
        noticeCompensation: "25000.00",
        eosBenefit: "250000.00",
        otherSettlement: "40000.00",
        otherSettlementLabel: "بدل تصفية مستحقات تعاقدية",
        settlementEvidenceNote: "مخالصة إنهاء خدمة بأثر رجعي شاملة كافة البنود",
        zeroAmountsAttested: true,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 901,
      } as never,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-08-31",
      reason: "استكمال إنهاء خدمة شهر تموز بأثر رجعي وعكس راتب آب",
      clientRequestId: "task11-retro-full-40",
    });

    expect(retro.reversedItems).toHaveLength(1);
    expect(retro.settlementVoucher).not.toBeNull();

    const [term40] = await d
      .select()
      .from(s.employeeTerminations)
      .where(eq(s.employeeTerminations.id, retro.terminationId));
    expect(term40).toMatchObject({
      status: "completed",
      settlement: "400000.00",
      wageReductions: "10000.00",
      advanceRecovery: "120000.00",
      penaltyRecovery: "40000.00",
      commissionClawbackRecovery: "30000.00",
      incomeTax: "5000.00",
      employeeSocialSecurity: "10000.00",
      employerSocialSecurity: "24000.00",
      leaveCompensation: "100000.00",
      noticeCompensation: "25000.00",
      eosBenefit: "250000.00",
      otherSettlement: "40000.00",
      otherSettlementLabel: "بدل تصفية مستحقات تعاقدية",
      settlementPaymentMethod: "CASH",
      settlementCashBucket: "DRAWER",
      settlementShiftId: 901,
    });

    const [emp40After] = await d
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, 40));
    expect(emp40After.annualLeaveBalance).toBe("0.00");

    const [pen40After] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen40!.id)));
    expect(pen40After.status).toBe("APPLIED");

    const [retroVoucher] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(retro.settlementVoucher!.receiptId)));
    expect(retroVoucher).toMatchObject({
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 901,
      amount: "400000.00",
    });

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const reconJuly = await reconcileDoubleEntry({ month: "2026-07", branchId: 1 });
    const reconAug = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(reconJuly.ok).toBe(true);
    expect(reconAug.ok).toBe(true);
  });

  it("(5a) جولة المراجعة ١ [Important 1]: سكة CARD تقبل رقم مرجع فقط أو (cardLastFour + referenceNumber) معاً دون إسقاط أي منهما في الصرف والإعادة وإعادة الإصدار", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values([
      {
        id: 51,
        firstName: "مرتضى",
        lastName: "العبيدي",
        payType: "monthly",
        salary: "500000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 52,
        firstName: "حسام",
        lastName: "الجنابي",
        payType: "monthly",
        salary: "500000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
    ]);

    // Case A: Reference-only CARD payout (no cardLastFour) + CARD return with BOTH cardLastFour & referenceNumber
    const refOnlyTerm = await createTermination(
      {
        employeeId: 51,
        terminationType: "استقالة",
        lastDay: "2026-08-25",
        breakdown: { eosBenefit: "140000.00" },
        paymentMethod: "CARD",
        paymentReference: "POS-SLIP-9988",
        settlementEvidenceNote: "تسوية عبر جهاز نقاط البيع بمرجع خارجي فقط",
        zeroAmountsAttested: true,
      },
      HR_MAKER,
    );
    const refOnlyCompleted = await completeTermination(Number(refOnlyTerm!.id), OWNER_A);
    const [refOnlyOutReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(refOnlyCompleted.settlementVoucher!.receiptId)));
    expect(refOnlyOutReceipt).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      cardLastFour: null,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });

    const bothCardReturn = await reverseTerminationPayment(
      Number(refOnlyTerm!.id),
      OWNER_B,
      {
        reason: "إعادة مبلغ البطاقة بإيصال يحمل المرجع وآخر 4 أرقام معاً",
        paymentMethod: "CARD",
        cardLastFour: "7788",
        referenceNumber: "pos-ret-7788",
        reversalDate: "2026-08-29",
      },
    );
    const [bothCardInReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, bothCardReturn.receiptId));
    expect(bothCardInReceipt).toMatchObject({
      direction: "IN",
      paymentMethod: "CARD",
      cashBucket: null,
      cardLastFour: "7788",
      referenceNumber: "POS-RET-7788",
    });

    // Case B: CARD payout with BOTH cardLastFour AND paymentReference -> preserves both & reissues cleanly
    const bothOutTerm = await createTermination(
      {
        employeeId: 52,
        terminationType: "انتهاء عقد",
        lastDay: "2026-08-25",
        breakdown: { eosBenefit: "160000.00" },
        paymentMethod: "CARD",
        cardLastFour: "5544",
        paymentReference: "POS-OUT-5544",
        settlementEvidenceNote: "تسوية بطاقة مع آخر 4 أرقام ورقم مرجع العملية معاً",
        zeroAmountsAttested: true,
      },
      HR_MAKER,
    );
    expect(bothOutTerm?.settlementPaymentReference).toContain("POS-OUT-5544");
    expect(bothOutTerm?.settlementPaymentReference).toContain("5544");

    const bothOutCompleted = await completeTermination(Number(bothOutTerm!.id), OWNER_A);
    const [bothOutReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(bothOutCompleted.settlementVoucher!.receiptId)));
    expect(bothOutReceipt).toMatchObject({
      paymentMethod: "CARD",
      cardLastFour: "5544",
      status: "COMPLETED",
    });

    // Return via reference-only CARD, then reissue original CARD payout
    const refOnlyReturn = await reverseTerminationPayment(
      Number(bothOutTerm!.id),
      OWNER_B,
      {
        reason: "إعادة عبر إيصال بطاقة بمرجع العملية فقط",
        paymentMethod: "CARD",
        referenceNumber: "POS-RET-ONLY-55",
        reversalDate: "2026-08-29",
      },
    );
    const [refOnlyInReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, refOnlyReturn.receiptId));
    expect(refOnlyInReceipt).toMatchObject({
      paymentMethod: "CARD",
      cardLastFour: null,
      referenceNumber: "POS-RET-ONLY-55",
    });

    const reissued = await reissueTerminationPayment(
      Number(bothOutTerm!.id),
      OWNER_C,
      "إعادة إصدار صرف البطاقة المحفوظ",
    );
    const [reissuedReceipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, reissued.receiptId));
    expect(reissuedReceipt).toMatchObject({
      paymentMethod: "CARD",
      cardLastFour: "5544",
      status: "COMPLETED",
    });
  });

  it("(5b) جولة المراجعة ١ [Important 2]: عكس مخالصة صفرية المستحقات مع WRITE_OFF_WITH_WAIVER يستعيد السلف والعقوبات المعفاة ويطابق الدفتر", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values({
      id: 53,
      firstName: "مهند",
      lastName: "السعدي",
      payType: "monthly",
      salary: "600000.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-05-01",
    });

    const adv53 = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 53,
        branchId: 1,
        amount: "120000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "سلفة موظف 53",
        clientRequestId: "task11-adv-53",
      },
      "payroll.advanceGrant",
    );
    const pen53 = await createEmployeePenalty(OWNER_A, {
      employeeId: 53,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-53",
      decisionDate: "2026-08-05",
      reason: "عقوبة موظف 53",
      deductionAmount: "30000.00",
      autoApprove: true,
    });

    // Zero entitlements (0 wages, 0 EOS) + 150,000 open debts -> WRITE_OFF_WITH_WAIVER
    const zeroTerm = await createTermination(
      {
        employeeId: 53,
        terminationType: "استقالة",
        lastDay: "2026-08-25",
        breakdown: {},
        excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
        excessDebtWaiverReason: "إعفاء كامل الرصيد لمخالصة صفرية المستحقات",
        settlementEvidenceNote: "مخالصة صفرية المستحقات مع إعفاء ذمة موثق",
        zeroAmountsAttested: true,
        wageDivergenceReason: "انقطاع بدون أجر مكتسب لشهر الإنهاء",
      },
      OWNER_A,
    );
    expect(zeroTerm).toMatchObject({
      status: "completed",
      settlement: "0.00",
      excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
      excessDebtWaivedAmount: "150000.00",
    });
    expect(Number(zeroTerm?.recognitionEventId)).toBeGreaterThan(0);

    // Reverse recognition by independent Owner B on zero-entitlement WRITE_OFF_WITH_WAIVER!
    const reversed = await reverseTerminationRecognition(
      Number(zeroTerm!.id),
      OWNER_B,
      "عكس إعفاء الذمة على المخالصة الصفرية بعد ظهور مستجدات",
    );
    expect(reversed.replayed).toBe(false);
    expect(Number(reversed.eventId)).toBeGreaterThan(0);

    const [adv53AfterRev] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(adv53.advanceId)));
    expect(adv53AfterRev).toMatchObject({
      status: "ACTIVE",
      remaining: "120000.00",
      cancelledAt: null,
    });

    const [pen53AfterRev] = await d
      .select()
      .from(s.employeePenalties)
      .where(eq(s.employeePenalties.id, Number(pen53!.id)));
    expect(pen53AfterRev).toMatchObject({
      status: "APPROVED",
      waivedAmount: "0.00",
    });

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const recon = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(recon.ok).toBe(true);

    const plShadow = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("OFF");
    const plOff = await plSnapshot("2026-08-01", "2026-08-31", 1);
    await setDoubleEntryMode("ACTIVE");
    const plActive = await plSnapshot("2026-08-01", "2026-08-31", 1);
    expect(plOff.netProfit).toBe(plActive.netProfit);
    expect(plShadow.netProfit).toBe(plActive.netProfit);
  });

  it("(5c) جولة المراجعة ١ [Important 3]: رفض تمرير excessDebtHandling عندما لا تتجاوز الديون إجمالي المستحقات لمنع شطب ذمم بالخطأ", async () => {
    await seedChartAndFunds("SHADOW");
    const d = db();

    await d.insert(s.employees).values({
      id: 54,
      firstName: "رامي",
      lastName: "البياتي",
      payType: "monthly",
      salary: "600000.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER_A,
      {
        employeeId: 54,
        branchId: 1,
        amount: "100000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "سلفة موظف 54",
        clientRequestId: "task11-adv-54",
      },
      "payroll.advanceGrant",
    );

    // Debts = 100,000 <= Entitlements = 300,000 -> stale excessDebtHandling must be rejected!
    await expect(
      createTermination(
        {
          employeeId: 54,
          terminationType: "استقالة",
          lastDay: "2026-08-25",
          breakdown: {
            eosBenefit: "300000.00",
            advanceRecovery: "0.00",
          },
          excessDebtHandling: "WRITE_OFF_WITH_WAIVER",
          excessDebtWaiverReason: "قرار فائض دين متبقٍ بالخطأ بعد رفع المستحقات",
          settlementEvidenceNote: "مخالصة مستحقاتها تغطي كامل الدين",
          zeroAmountsAttested: true,
          wageDivergenceReason: "أجر صفري متفق عليه",
        },
        OWNER_A,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
