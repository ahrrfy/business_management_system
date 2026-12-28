import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import * as sessionCacheHooks from "../../auth/sessionCacheHooks";
import { getDb } from "../../db";
import { canActivate } from "../accounting/activationGate";
import { recomputeMonthRates, recordAttendance } from "../attendanceService";
import { computeCommissionRun } from "../commissions/engine";
import { assignPlan, createPlan, endAssignment } from "../commissions/plans";
import { approveRun as approveCommissionRun, getRun as getCommissionRun } from "../commissions/runs";
import { saveTargets } from "../commissions/targets";
import {
  approveEmployeeContract,
  createEmployeeContract,
  listEmployeeContracts,
  renewEmployeeContract,
} from "../employeeContractService";
import * as loanSvc from "../employeeLoanService";
import { createEmployeePenalty } from "../employeePenaltyService";
import { setEmploymentStatus } from "../employeeService";
import * as transferSvc from "../employeeTransferService";
import { getEmployeeStatement } from "../hr/employeeStatement";
import {
  encodeLeaveEncashmentEnvelope,
  LEAVE_ENCASHMENT_TYPE,
} from "../hr/leaveEncashmentEnvelope";
import { getMonthlyAttendanceReport } from "../hr/monthlyAttendanceReport";
import { processPendingFolds } from "../hrDevices/attendanceFold";
import * as leaveSvc from "../leaveService";
import { reverseOrAdjustPaidPayrollItem } from "../payroll/itemRemediation";
import { updatePayrollLegalSettings } from "../payrollLegalService";
import {
  approveRun as approvePayrollRun,
  generatePayroll,
  getRun as getPayrollRun,
  payRun,
  updateItem,
} from "../payrollService";
import * as promoSvc from "../promotionService";
import { reconcileDoubleEntry, reconcileEmployeeAdvances } from "../reconcileService";
import { plSnapshot } from "../reportsFinancialService";
import { truncateTables } from "./__testUtils__";

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set");
  return d;
}

const OWNER = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const MAKER = { userId: 2, branchId: 1, role: "manager", isOwner: false };
const CHECKER = { userId: 3, branchId: 1, role: "admin", isOwner: false };
const SELLER_USER = { userId: 4, branchId: 1, role: "cashier", isOwner: false };

const TABLES = [
  "payrollPenaltyAllocations",
  "employeePenalties",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "advanceSettlements",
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
  "commissionAssignments",
  "commissionPlanTiers",
  "commissionPlans",
  "salesTargets",
  "invoiceAttributions",
  "invoices",
  "leaveRequests",
  "hrAttendancePunches",
  "attendance",
  "hrDeviceUsers",
  "hrFingerprintDevices",
  "hrAttendanceSettings",
  "employeeContracts",
  "employeeTransfers",
  "employeePromotions",
  "employeeTerminations",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "receipts",
  "cashDailyReconciliations",
  "shifts",
  "idempotencyKeys",
  "auditLogs",
  "doubleEntrySettings",
  "accounts",
  "employees",
  "branches",
  "users",
];

async function seedAccountsAndTreasury(mode: "OFF" | "SHADOW" | "ACTIVE" = "OFF") {
  const d = db();
  const roles: Array<{ code: string; name: string; type: "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE"; role: string }> = [
    { code: "1010", name: "درج النقد", type: "ASSET", role: "CASH" },
    { code: "1020", name: "خزينة الفرع", type: "ASSET", role: "TREASURY_CASH" },
    { code: "1030", name: "المصرف والبطاقات", type: "ASSET", role: "CARD_BANK" },
    { code: "1040", name: "المحفظة الإلكترونية", type: "ASSET", role: "PAYMENT_WALLET" },
    { code: "1310", name: "سلف وذمم الموظفين", type: "ASSET", role: "EMPLOYEE_ADVANCES" },
    { code: "2210", name: "رواتب مستحقة", type: "LIABILITY", role: "ACCRUED_SALARY" },
    { code: "2220", name: "ضريبة استقطاع الرواتب", type: "LIABILITY", role: "PAYROLL_TAX_PAYABLE" },
    { code: "2230", name: "الضمان الاجتماعي المستحق", type: "LIABILITY", role: "SOCIAL_SECURITY_PAYABLE" },
    { code: "2240", name: "مخصص نهاية الخدمة", type: "LIABILITY", role: "EOS_PROVISION" },
    { code: "4010", name: "إيرادات المبيعات", type: "REVENUE", role: "SALES_REVENUE" },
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
  await d
    .insert(s.doubleEntrySettings)
    .values({
      id: 1,
      mode,
      shadowCycleId: mode === "OFF" ? null : "cycle_task10",
      shadowStartedAt: mode === "OFF" ? null : new Date("2026-01-01T00:00:00Z"),
    })
    .onDuplicateKeyUpdate({
      set: {
        mode,
        shadowCycleId: mode === "OFF" ? null : "cycle_task10",
        shadowStartedAt: mode === "OFF" ? null : new Date("2026-01-01T00:00:00Z"),
      },
    });
  await d.insert(s.receipts).values({
    branchId: 1,
    cashBucket: "TREASURY",
    direction: "IN",
    amount: "10000000.00",
    paymentMethod: "CASH",
    partyType: "CUSTOMER",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TASK10-TREASURY-SEED",
    createdBy: 1,
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await truncateTables(TABLES);
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN", isActive: true },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES", isActive: true },
  ]);
  await d.insert(s.users).values([
    { id: 1, openId: "u-owner", name: "المالك", role: "admin", branchId: 1, isOwner: true, isActive: true },
    { id: 2, openId: "u-maker", name: "مسؤول موارد أ", role: "manager", branchId: 1, isOwner: false, isActive: true },
    { id: 3, openId: "u-checker", name: "مدير مراجع ب", role: "admin", branchId: 1, isOwner: false, isActive: true },
    { id: 4, openId: "u-seller", name: "بائع المبيعات", role: "cashier", branchId: 1, isOwner: false, isActive: true },
  ]);
});

describe("Task 10 — إغلاق حلقات الإجازات وتعويض الإجازات والعقود والتنقلات وupdateItem واسترداد العمولة", () => {
  it("(1) الإجازات وتعويض الإجازات: مسودة المسيّر تحجب تعديل الإجازة، وحماية بصمة PRESENT، وأجر إجازة الساعي، وتنفيذ/إلغاء/عكس leaveEncashment", async () => {
    await seedAccountsAndTreasury("SHADOW");
    const d = db();

    await d.insert(s.employees).values([
      {
        id: 10,
        firstName: "سعد",
        lastName: "الشهري",
        payType: "monthly",
        salary: "900000.00",
        allowances: "0.00",
        annualLeaveBalance: "20.00",
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 11,
        firstName: "مازن",
        lastName: "الساعي",
        payType: "hourly",
        salary: "0.00",
        allowances: "0.00",
        annualLeaveBalance: "10.00",
        dayRates: { الأحد: 5000, الاثنين: 5000, الثلاثاء: 5000, الأربعاء: 5000, الخميس: 5000, الجمعة: 0, السبت: 5000 },
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
    ]);

    // 1.a) H-04: وجود مسيّر بحالة "draft" يحجب اعتماد أو إلغاء إجازة متداخلة مع الشهر
    const pendingUnpaid = await leaveSvc.createLeave({
      employeeId: 10,
      leaveType: "بدون راتب",
      fromDate: "2026-06-10",
      toDate: "2026-06-11",
    });
    await d.insert(s.payrollRuns).values({
      id: 500,
      period: "2026-06",
      branchId: 1,
      status: "draft",
      snapshotVersion: 3,
      employeeCount: 1,
      totalGross: "900000.00",
      totalOvertime: "0.00",
      totalDeductions: "0.00",
      totalNet: "900000.00",
      createdBy: 2,
    });
    await expect(
      leaveSvc.decideLeave(Number(pendingUnpaid!.id), "approved", CHECKER),
    ).rejects.toThrow(/مسود/);
    await d.delete(s.payrollRuns).where(eq(s.payrollRuns.id, 500));

    // 1.b) SP-02: حماية بصمات الحضور الفعلية PRESENT من الدهس عند اعتماد الإجازة وعند طيّ البصمات
    await recordAttendance({
      employeeId: 11,
      attendanceDate: "2026-06-01",
      checkIn: "08:00",
      checkOut: "16:00",
      hours: "8",
      status: "PRESENT",
      source: "fingerprint",
    });
    const clashWithPresent = await leaveSvc.createLeave({
      employeeId: 11,
      leaveType: "سنوية",
      fromDate: "2026-06-01",
      toDate: "2026-06-02",
    });
    await expect(
      leaveSvc.decideLeave(Number(clashWithPresent!.id), "approved", CHECKER),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await leaveSvc.decideLeave(Number(clashWithPresent!.id), "rejected", CHECKER);

    // وكذلك في attendanceFold: وجود صف LEAVE لا يطمس البصمات الحقيقية القادمة من الجهاز
    const validHourlyPaidLeave = await leaveSvc.createLeave({
      employeeId: 11,
      leaveType: "سنوية",
      fromDate: "2026-06-02",
      toDate: "2026-06-03", // يومان مدفوعان (الثلاثاء والأربعاء: 8 ساعات × 5,000 = 40,000/يوم = 80,000)
    });
    await leaveSvc.decideLeave(Number(validHourlyPaidLeave!.id), "approved", CHECKER);

    // لو حضر الموظف فعلياً وبصم يوم 2026-06-04 وكان عليه placeholder من مصدر leave، يطوي الجهاز بصمته الفعلية
    const foldLeave = await leaveSvc.createLeave({
      employeeId: 10,
      leaveType: "سنوية",
      fromDate: "2026-06-04",
      toDate: "2026-06-04",
    });
    await leaveSvc.decideLeave(Number(foldLeave!.id), "approved", CHECKER);
    await d.insert(s.hrFingerprintDevices).values({
      id: 1,
      name: "جهاز البصمة",
      branchId: 1,
      serialNumber: "SN-T10",
      enabled: true,
    });
    await d.insert(s.hrAttendancePunches).values([
      { deviceId: 1, serialNumber: "SN-T10", enrollId: 10, employeeId: 10, punchAt: "2026-06-04 08:00:00" },
      { deviceId: 1, serialNumber: "SN-T10", enrollId: 10, employeeId: 10, punchAt: "2026-06-04 16:00:00" },
    ]);
    await processPendingFolds();
    const [foldedAtt] = await d
      .select()
      .from(s.attendance)
      .where(and(eq(s.attendance.employeeId, 10), eq(s.attendance.attendanceDate, "2026-06-04")));
    expect(foldedAtt.status).toBe("PRESENT");
    expect(Number(foldedAtt.hours)).toBe(8);
    expect(foldedAtt.needsReview).toBe(true);
    expect(foldedAtt.reviewReason).toContain("إجازة معتمدة");
    // طيّ ثانٍ (انصراف لاحق / إعادة طيّ) بينما الإجازة المعتمدة ما زالت قائمة يجب أن يحفظ تحذير تعارض الإجازة
    await recordAttendance({
      employeeId: 10,
      attendanceDate: "2026-06-04",
      checkIn: "08:00",
      checkOut: "16:30",
      hours: "8.5",
      status: "PRESENT",
      source: "fingerprint",
    });
    const [refoldedAtt] = await d
      .select()
      .from(s.attendance)
      .where(and(eq(s.attendance.employeeId, 10), eq(s.attendance.attendanceDate, "2026-06-04")));
    expect(refoldedAtt.status).toBe("PRESENT");
    expect(Number(refoldedAtt.hours)).toBe(8.5);
    expect(refoldedAtt.needsReview).toBe(true);
    expect(refoldedAtt.reviewReason).toContain("إجازة معتمدة");

    // 1.c) IL-02: معاينة تعويض الإجازات للساعي تحسب dailyWage = 5,000 × 8 = 40,000 (لا 0.00!)
    const hourlyPreview = await leaveSvc.getLeaveEncashmentPreview(11, 1);
    expect(hourlyPreview.dailyWage).toBe("40000.00");
    // رصيد الساعي المتبقي بعد خصم يومي الإجازة (10 - 2 = 8 أيام) ⇒ 8 × 40,000 = 320,000
    expect(hourlyPreview.unusedDays).toBe(8);
    expect(hourlyPreview.encashmentAmount).toBe("320000.00");

    // 1.d) توليد مسودة 2026-06: الساعي يكسب يوم عمل (40,000) + يومي إجازة مدفوعة (80,000) = 120,000!
    const draftRun = await generatePayroll("2026-06", MAKER);
    const hourlyItem = draftRun!.items!.find((i) => Number(i.employeeId) === 11)!;
    expect(hourlyItem.gross).toBe("120000.00");

    // 1.e) تنفيذ تعويض إجازة بوضع PAYROLL_ADDITION للموظف الشهري (5 أيام × 30,000 = 150,000) يحدّث المسودة فوراً وينقص الرصيد
    const executeEncashment = (leaveSvc as Record<string, any>).executeLeaveEncashment;
    const cancelEncashment = (leaveSvc as Record<string, any>).cancelLeaveEncashment;
    expect(typeof executeEncashment).toBe("function");
    expect(typeof cancelEncashment).toBe("function");

    const enc1 = await executeEncashment(MAKER, {
      employeeId: 10,
      days: 5,
      disbursementType: "PAYROLL_ADDITION",
      payrollPeriod: "2026-06",
      reason: "تعويض رصيد إجازات سنوية",
      clientRequestId: "enc-payroll-add-001",
    });
    expect(enc1.amount).toBe("150000.00");
    let [emp10] = await d.select().from(s.employees).where(eq(s.employees.id, 10));
    // كان 20 - 1 (إجازة 06-04) = 19، ناقص 5 تعويض = 14
    expect(Number(emp10.annualLeaveBalance)).toBe(14);

    let refreshedRun = await getPayrollRun(Number(draftRun!.id));
    let emp10Item = refreshedRun!.items.find((i) => Number(i.employeeId) === 10)!;
    expect(emp10Item.leaveEncashment).toBe("150000.00");
    expect(emp10Item.net).toBe("1050000.00");

    // إلغاء التعويض قبل اعتماد المسيّر يعيد الرصيد ويصفر leaveEncashment في المسودة
    await cancelEncashment(MAKER, {
      id: enc1.id,
      reason: "تعديل عدد الأيام قبل الاعتماد",
    });
    [emp10] = await d.select().from(s.employees).where(eq(s.employees.id, 10));
    expect(Number(emp10.annualLeaveBalance)).toBe(19);
    refreshedRun = await getPayrollRun(Number(draftRun!.id));
    emp10Item = refreshedRun!.items.find((i) => Number(i.employeeId) === 10)!;
    expect(emp10Item.leaveEncashment).toBe("0.00");

    // إعادة إصدار التعويض (4 أيام = 120,000) واعتماد المسيّر ثم عكس البند يعيد الرصيد 4 أيام!
    const enc2 = await executeEncashment(MAKER, {
      employeeId: 10,
      days: 4,
      disbursementType: "PAYROLL_ADDITION",
      payrollPeriod: "2026-06",
      reason: "تعويض 4 أيام في راتب حزيران",
      clientRequestId: "enc-payroll-add-002",
    });
    expect(enc2.amount).toBe("120000.00");
    [emp10] = await d.select().from(s.employees).where(eq(s.employees.id, 10));
    expect(Number(emp10.annualLeaveBalance)).toBe(15);

    await approvePayrollRun(Number(draftRun!.id), OWNER);
    await reverseOrAdjustPaidPayrollItem(OWNER, {
      runId: Number(draftRun!.id),
      itemId: Number(emp10Item.id),
      mode: "CASH_RETURNED",
      reason: "عكس استحقاق بند الموظف مع استرداد رصيد الإجازة",
      clientRequestId: "rev-item-enc-001",
    });
    [emp10] = await d.select().from(s.employees).where(eq(s.employees.id, 10));
    expect(Number(emp10.annualLeaveBalance)).toBe(19);

    // 1.f) تنفيذ تعويض إجازة بوضع DIRECT_PAYOUT للساعي (3 أيام × 40,000 = 120,000) يصرف فوراً ويتطابق في P&L وبوابة التفعيل
    const encDirect = await executeEncashment(OWNER, {
      employeeId: 11,
      days: 3,
      disbursementType: "DIRECT_PAYOUT",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "صرف بدل إجازة نقدي فوري",
      clientRequestId: "enc-direct-out-001",
    });
    expect(encDirect.status).toBe("PAID");
    expect(encDirect.receiptId).toBeGreaterThan(0);
    const [emp11After] = await d.select().from(s.employees).where(eq(s.employees.id, 11));
    expect(Number(emp11After.annualLeaveBalance)).toBe(5); // 8 - 3 = 5

    const today = new Date().toISOString().slice(0, 10);
    const currentPeriod = today.slice(0, 7);
    const recon = await reconcileDoubleEntry({ month: currentPeriod, branchId: 1 });
    expect(recon.ok).toBe(true);
    expect(recon.drift).toBe("0.00");

    const readiness = await canActivate({
      now: new Date(Date.now() + 35 * 86_400_000),
      requireStatutoryCompliance: false,
    });
    expect(
      readiness.blockers.filter((b) => {
        const code = typeof b === "string" ? b : String((b as { code?: unknown }).code ?? "");
        return code.includes("RECEIPT") || code.includes("SPOT_BONUS") || code.includes("DRIFT") || code.includes("VOUCHER");
      }),
    ).toEqual([]);

    const plOut = await plSnapshot(`${currentPeriod}-01`, today, 1);
    expect(plOut.expenseLines.some((l) => l.key.startsWith("VOUCHER:"))).toBe(false);
    expect(plOut.expenseLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "SALARIES", amount: "120000.00" }),
      ]),
    );
  });

  it("(2) التناسب الأجري داخل الشهر (SP-04): ترقية/عقد وسط الشهر للشهري بالتناسب اليومي، وحفظ السعر القديم لبصمات الساعي قبل تاريخ السريان", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-16T09:00:00Z"));
    const d = db();

    await d.insert(s.employees).values([
      {
        id: 20,
        firstName: "حيدر",
        lastName: "العقود",
        payType: "monthly",
        salary: "600000.00",
        allowances: "60000.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 21,
        firstName: "رامي",
        lastName: "الساعات",
        payType: "hourly",
        salary: "0.00",
        allowances: "0.00",
        dayRates: { الأحد: 5000, الاثنين: 5000, الثلاثاء: 5000, الأربعاء: 5000, الخميس: 5000, الجمعة: 0, السبت: 5000 },
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
    ]);

    // بصمتان للساعي قبل الترقية (2026-06-10) وبعد الترقية (2026-06-17)
    await recordAttendance({
      employeeId: 21,
      attendanceDate: "2026-06-10",
      checkIn: "08:00",
      checkOut: "16:00",
      hours: "8",
      status: "PRESENT",
      source: "manual",
    });

    // ترقية للشهري وسط الشهر اعتباراً من 2026-06-16 (15 يوم على 600k+60k، و15 يوم على 900k+90k في شهر 30 يوماً)
    const monthlyPromo = await promoSvc.createPromotion(
      {
        employeeId: 20,
        toTitle: "مشرف أول",
        effectiveDate: "2026-06-16",
        wage: {
          payType: "monthly",
          salary: "900000.00",
          allowances: "90000.00",
          attendanceExempt: true,
        },
      },
      MAKER,
    );
    await promoSvc.approvePromotion(Number(monthlyPromo!.id), CHECKER);

    // ترقية للساعي وسط الشهر اعتباراً من 2026-06-16 ترفع سعر الساعة من 5,000 إلى 8,000
    const hourlyPromo = await promoSvc.createPromotion(
      {
        employeeId: 21,
        effectiveDate: "2026-06-16",
        wage: {
          payType: "hourly",
          dayRates: { الأحد: 8000, الاثنين: 8000, الثلاثاء: 8000, الأربعاء: 8000, الخميس: 8000, الجمعة: 0, السبت: 8000 },
        },
      },
      MAKER,
    );
    await promoSvc.approvePromotion(Number(hourlyPromo!.id), CHECKER);

    await recordAttendance({
      employeeId: 21,
      attendanceDate: "2026-06-17",
      checkIn: "08:00",
      checkOut: "16:00",
      hours: "8",
      status: "PRESENT",
      source: "manual",
    });

    // إعادة تسعير الشهر لا تعيد تسعير بصمة 2026-06-10 بالسعر الجديد!
    await recomputeMonthRates({ period: "2026-06" });
    const attRows = await d
      .select()
      .from(s.attendance)
      .where(eq(s.attendance.employeeId, 21));
    const beforeRow = attRows.find((r) => String(r.attendanceDate).slice(0, 10) === "2026-06-10")!;
    const afterRow = attRows.find((r) => String(r.attendanceDate).slice(0, 10) === "2026-06-17")!;
    expect(beforeRow.hourlyRate).toBe("5000.00");
    expect(beforeRow.amount).toBe("40000.00");
    expect(afterRow.hourlyRate).toBe("8000.00");
    expect(afterRow.amount).toBe("64000.00");

    vi.setSystemTime(new Date("2026-06-30T12:00:00Z"));
    const run = await generatePayroll("2026-06", MAKER);
    const mItem = run!.items!.find((i) => Number(i.employeeId) === 20)!;
    const hItem = run!.items!.find((i) => Number(i.employeeId) === 21)!;

    // للشهري: الأساس = (15/30)*600,000 + (15/30)*900,000 = 750,000؛ البدلات = (15/30)*60,000 + (15/30)*90,000 = 75,000 ⇒ الإجمالي = 825,000
    expect(mItem.allowances).toBe("75000.00");
    expect(mItem.gross).toBe("825000.00");
    // للساعي: 40,000 (قبل الترقية) + 64,000 (بعد الترقية) = 104,000 (لا 128,000!)
    expect(hItem.gross).toBe("104000.00");
  });

  it("(3) العقود والتنقلات والترقيات (IL-04, IL-05): تحول العقد المنتهي لـEXPIRED، وإلغاء/رفض النقل والترقية، وحجب النقل مع وردية مفتوحة وإبطال كاش الجلسة، وحارس setEmploymentStatus", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T09:00:00Z"));
    const d = db();

    await d.insert(s.employees).values({
      id: 30,
      userId: 4,
      firstName: "مصطفى",
      lastName: "النقل",
      payType: "monthly",
      salary: "700000.00",
      allowances: "50000.00",
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    // 3.a) عقد محدد المدة ينتهي 2026-05-31 يتحول تلقائياً إلى EXPIRED مع سجل تدقيق
    const createdContract = await createEmployeeContract(MAKER, {
      employeeId: 30,
      contractType: "FIXED_TERM",
      startDate: "2026-05-01",
      endDate: "2026-05-31",
      basicSalary: "700000.00",
      allowances: "50000.00",
    });
    await approveEmployeeContract(CHECKER, Number(createdContract.id));

    vi.setSystemTime(new Date("2026-06-05T09:00:00Z"));
    const contracts = await listEmployeeContracts(30, 1);
    expect(contracts[0]?.status).toBe("EXPIRED");
    expect(contracts[0]?.displayStatus).toBe("EXPIRED");
    const expireAudits = await d
      .select()
      .from(s.auditLogs)
      .where(and(eq(s.auditLogs.entityType, "employeeContract"), eq(s.auditLogs.action, "employeeContract.expire")));
    expect(expireAudits).toHaveLength(1);

    // 3.b) إلغاء ورفض أوامر النقل المعلقة والترقيات المعلقة (Maker-Checker)
    const cancelTransfer = (transferSvc as Record<string, any>).cancelEmployeeTransfer;
    const rejectTransfer = (transferSvc as Record<string, any>).rejectEmployeeTransfer;
    const cancelPromotion = (promoSvc as Record<string, any>).cancelPromotion;
    const rejectPromotion = (promoSvc as Record<string, any>).rejectPromotion;
    expect(typeof cancelTransfer).toBe("function");
    expect(typeof rejectTransfer).toBe("function");
    expect(typeof cancelPromotion).toBe("function");
    expect(typeof rejectPromotion).toBe("function");

    const tr1 = await transferSvc.requestEmployeeTransfer(MAKER, {
      employeeId: 30,
      toBranchId: 1,
      toDepartment: "المبيعات",
      decisionNumber: "TRF-CANCEL-1",
      transferDate: "2026-06-05",
      effectiveDate: "2026-06-05",
    });
    const cancelledTr = await cancelTransfer(MAKER, { id: Number(tr1.id), reason: "تراجع إداري" });
    expect(cancelledTr.status).toBe("CANCELLED");

    const tr2 = await transferSvc.requestEmployeeTransfer(MAKER, {
      employeeId: 30,
      toBranchId: 1,
      toDepartment: "الحسابات",
      decisionNumber: "TRF-REJECT-1",
      transferDate: "2026-06-05",
      effectiveDate: "2026-06-05",
    });
    // المنشئ لا يرفض قراره كمراجع مستقل (Maker-Checker)
    await expect(
      rejectTransfer(MAKER, { id: Number(tr2.id), reason: "رفض ذاتي" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const rejectedTr = await rejectTransfer(CHECKER, { id: Number(tr2.id), reason: "عدم حاجة القسم" });
    expect(rejectedTr.status).toBe("CANCELLED");

    const pr1 = await promoSvc.createPromotion(
      { employeeId: 30, toTitle: "مشرف", toSalary: "800000.00", effectiveDate: "2026-06-05" },
      MAKER,
    );
    await cancelPromotion(Number(pr1!.id), MAKER, "إلغاء المسودة");
    const [pr1Row] = await d.select().from(s.employeePromotions).where(eq(s.employeePromotions.id, Number(pr1!.id)));
    expect(pr1Row.status).toBe("cancelled");

    const pr2 = await promoSvc.createPromotion(
      { employeeId: 30, toTitle: "مدير قسم", toSalary: "950000.00", effectiveDate: "2026-06-05" },
      MAKER,
    );
    await expect(rejectPromotion(Number(pr2!.id), MAKER, "رفض ذاتي")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await rejectPromotion(Number(pr2!.id), CHECKER, "الميزانية لا تسمح حالياً");
    const [pr2Row] = await d.select().from(s.employeePromotions).where(eq(s.employeePromotions.id, Number(pr2!.id)));
    expect(pr2Row.status).toBe("rejected");

    // 3.c) حجب نقل الفرع عند وجود وردية مفتوحة، وإبطال كاش الجلسة فور النقل بعد إغلاقها
    await d.insert(s.shifts).values({
      id: 77,
      branchId: 1,
      userId: 4,
      openingBalance: "50000.00",
      status: "OPEN",
      openedAt: new Date("2026-06-05T08:00:00Z"),
    });
    const trBranch = await transferSvc.requestEmployeeTransfer(CHECKER, {
      employeeId: 30,
      toBranchId: 2,
      toDepartment: "مبيعات الفرع الثاني",
      decisionNumber: "TRF-BR2-01",
      transferDate: "2026-06-05",
      effectiveDate: "2026-06-05",
    });
    await expect(
      transferSvc.approveEmployeeTransfer(OWNER, Number(trBranch.id)),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await d.update(s.shifts).set({ status: "CLOSED", closedAt: new Date() }).where(eq(s.shifts.id, 77));
    const cacheSpy = vi.spyOn(sessionCacheHooks, "invalidateAuthSessionCache");
    const approvedTr = await transferSvc.approveEmployeeTransfer(OWNER, Number(trBranch.id));
    expect(approvedTr.status).toBe("EFFECTIVE");
    expect(cacheSpy).toHaveBeenCalledWith(4);
    const [movedUser] = await d.select().from(s.users).where(eq(s.users.id, 4));
    expect(Number(movedUser.branchId)).toBe(2);

    // 3.d) IL-04: حارس طبقة الخدمة يمنع setEmploymentStatus("terminated") المباشر خارج المسار الرسمي
    await expect(
      setEmploymentStatus(30, "terminated", { actorUserId: 1, actorRole: "admin", actorIsOwner: true }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("(4) تحصين updateItem (SP-03): قفل الموظف أولاً، وحفظ السلفة والعقوبة، وإعادة احتساب الضمان والضريبة، وكشف البصمة المفتوحة من القاعدة بدل النص", async () => {
    await seedAccountsAndTreasury("OFF");
    const d = db();

    await updatePayrollLegalSettings(
      {
        socialSecurityEnabled: true,
        socialSecurityEmployeeRate: "5",
        socialSecurityEmployerRate: "12",
        socialSecurityBase: "basic",
        incomeTaxEnabled: true,
        incomeTaxExemption: "0.00",
        incomeTaxBrackets: [{ upTo: null, rate: "10" }],
        endOfServiceEnabled: false,
        endOfServiceDaysPerYear: "15",
        enforceTenPercentPenaltyCap: false,
      },
      OWNER,
    );

    await d.insert(s.employees).values({
      id: 40,
      firstName: "عمار",
      lastName: "التسوية",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    // منح سلفة راتب 200,000 + عقوبة إدارية 50,000 لشهر 2026-06
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T09:00:00Z"));
    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 40,
        amount: "200000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        reason: "سلفة شهر حزيران",
        clientRequestId: "task10-adv-updateitem-1",
      },
      "hrEnterprise.loans.requestAndDisburse",
    );
    await createEmployeePenalty(OWNER, {
      employeeId: 40,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-06-11",
      reason: "تأخر عن الجرد",
      deductionAmount: "50000.00",
      autoApprove: true,
    });

    const run = await generatePayroll("2026-06", MAKER);
    const item = run!.items!.find((i) => Number(i.employeeId) === 40)!;
    // قبل التعديل اليدوي: الأساسي 1,000,000 ⇒ ضمان الموظف 5% = 50,000؛ الوعاء الضريبي (1,000,000 - 50,000) × 10% = 95,000 (مجموع قانوني = 145,000)
    expect(item.advanceDeduction).toBe("200000.00");
    expect(item.penaltyDeduction).toBe("50000.00");
    expect(item.socialSecurityEmployee).toBe("50000.00");
    expect(item.incomeTax).toBe("95000.00");

    // تحرير تخفيض أجر يدوي 100,000 عبر manualWageReduction يعيد حساب الضمان والضريبة على 900,000 دون المساس بالسلفة (200,000) أو العقوبة (50,000)!
    const updated = await updateItem(
      Number(item.id),
      { manualWageReduction: "100000.00", overtime: "25000.00" } as never,
      OWNER,
    );
    const uItem = updated!.items.find((i) => Number(i.employeeId) === 40)!;
    expect(uItem.advanceDeduction).toBe("200000.00");
    expect(uItem.penaltyDeduction).toBe("50000.00");
    // بعد تخفيض المستوى 0 بمقدار 100,000 يصبح الأجر المكتسب الخاضع للضمان = 900,000 ⇒ ضمان الموظف 5% = 45,000، وضريبة الدخل 10% على (900,000 - 45,000) = 85,500
    expect(uItem.socialSecurityEmployee).toBe("45000.00");
    expect(uItem.socialSecurityEmployer).toBe("108000.00");
    expect(uItem.incomeTax).toBe("85500.00");
    // إجمالي الاستقطاعات = 100,000 (تخفيض يدوي) + 50,000 (عقوبة) + 130,500 (قانونية) + 200,000 (سلفة) = 480,500
    expect(uItem.deductions).toBe("480500.00");
    // الصافي = 1,000,000 + 25,000 - 480,500 = 544,500
    expect(uItem.net).toBe("544500.00");

    // كشف البصمة المفتوحة من قاعدة البيانات مباشرةً حتى لو خلا حقل note من "تنبيه:"
    await d.insert(s.attendance).values({
      employeeId: 40,
      branchId: 1,
      attendanceDate: "2026-06-15",
      checkIn: new Date("2026-06-15T08:00:00Z"),
      checkOut: null,
      hours: "0.00",
      hourlyRate: "0.00",
      amount: "0.00",
      status: "PRESENT",
      source: "fingerprint",
      notes: null,
      needsReview: true,
    });
    await d
      .update(s.payrollItems)
      .set({ note: "ملاحظة عادية بدون بادئة تنبيه" })
      .where(eq(s.payrollItems.id, Number(item.id)));

    await expect(
      updateItem(Number(item.id), { note: "محاولة تجاوز" }, OWNER),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      approvePayrollRun(Number(run!.id), OWNER),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("(5) استرداد العمولة (Commission Clawback — C-05): كسر الشريحة وfixedBonus مع صفر مبيعات في M2، وإنشاء OTHER_DEDUCTION متزن محاسبياً، وتصفير الترحيل السالب في M3", async () => {
    await seedAccountsAndTreasury("SHADOW");
    const d = db();

    await d.insert(s.employees).values({
      id: 50,
      userId: 4,
      firstName: "وليد",
      lastName: "المندوب",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    const { planId } = await createPlan(
      {
        name: "خطة شرائح مع بونص مقطوع",
        tierMode: "TARGET_PCT",
        tiers: [
          { threshold: "70", ratePct: "1", fixedBonus: "0" },
          { threshold: "100", ratePct: "2", fixedBonus: "50000" },
        ],
      },
      CHECKER,
    );
    const m1Assign = await assignPlan(
      { employeeId: 50, planId, effectiveFrom: "2026-06" },
      CHECKER,
    );
    await endAssignment(
      { assignmentId: m1Assign.assignmentId, effectiveTo: "2026-06" },
      null,
      CHECKER,
    );
    await saveTargets({ period: "2026-06", rows: [{ employeeId: 50, target: "5000000" }] }, CHECKER);

    // شهر M1 (2026-06): مبيعات 5,200,000 (104% ≥ 100%) ⇒ شريحة 2% + 50,000 = 104,000 + 50,000 = 154,000
    await d.insert(s.invoices).values({
      id: 900,
      invoiceNumber: "INV-CLAW-900",
      sourceType: "POS",
      sourceId: "claw-900",
      branchId: 1,
      subtotal: "5200000.00",
      total: "5200000.00",
      paidAmount: "5200000.00",
      status: "PAID",
      createdBy: 4,
    });
    await d.insert(s.accountingEntries).values({
      entryType: "SALE",
      branchId: 1,
      invoiceId: 900,
      revenue: "5200000.00",
      cost: "0.00",
      profit: "5200000.00",
      amount: "5200000.00",
      entryDate: new Date("2026-06-12T10:00:00Z"),
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-30T12:00:00Z"));
    const m1Comm = await computeCommissionRun("2026-06", CHECKER);
    await approveCommissionRun(m1Comm.runId, OWNER);
    const m1Payroll = await generatePayroll("2026-06", MAKER);
    await approvePayrollRun(Number(m1Payroll!.id), OWNER);
    await payRun(Number(m1Payroll!.id), OWNER, { paymentDate: "2026-06-30" });

    // شهر M2 (2026-07): صفر مبيعات جديدة + انتهاء إسناد الخطة، ومرتجع 400,000 من فاتورة M1 (#900)
    // تنخفض قاعدة M1 من 5,200,000 إلى 4,800,000 (96% < 100%) ⇒ تهبط للشريحة 1% بلا بونص = 48,000
    // فرق العمولة المستحق استرداده = 154,000 - 48,000 = 106,000!
    vi.setSystemTime(new Date("2026-07-20T12:00:00Z"));
    await d.insert(s.accountingEntries).values({
      entryType: "RETURN",
      branchId: 1,
      invoiceId: 900,
      revenue: "-400000.00",
      cost: "0.00",
      profit: "-400000.00",
      amount: "-400000.00",
      entryDate: new Date("2026-07-15T10:00:00Z"),
    });

    // نولّد مسودة راتب تموز أولاً للتحقق من المزامنة الحية عند اعتماد عمولات تموز
    const m2DraftPayroll = await generatePayroll("2026-07", MAKER);
    const m2Comm = await computeCommissionRun("2026-07", CHECKER);
    const m2Run = await getCommissionRun(m2Comm.runId);
    const m2Line = m2Run!.lines.find((l) => Number(l.employeeId) === 50)!;
    expect(m2Line.commissionAmount).toBe("-106000.00");
    expect(m2Line.carryOut).toBe("0.00");

    await approveCommissionRun(m2Comm.runId, OWNER);

    // التحقق من إنشاء ذمة OTHER_DEDUCTION (COMMISSION_CLAWBACK) ومزامنة المسودة وتطابق الدفتر المزدوج وP&L
    const clawbackAdvances = await d
      .select()
      .from(s.employeeAdvances)
      .where(and(eq(s.employeeAdvances.employeeId, 50), eq(s.employeeAdvances.sourceType, "OTHER_DEDUCTION")));
    expect(clawbackAdvances).toHaveLength(1);
    expect(clawbackAdvances[0].amount).toBe("106000.00");
    expect(clawbackAdvances[0].remaining).toBe("106000.00");
    expect(clawbackAdvances[0].sourceEntryId).toBeGreaterThan(0);
    expect(clawbackAdvances[0].note).toContain("COMMISSION_CLAWBACK");

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const julyRecon = await reconcileDoubleEntry({ month: "2026-07", branchId: 1 });
    expect(julyRecon.ok).toBe(true);
    expect(julyRecon.drift).toBe("0.00");
    const plJuly = await plSnapshot("2026-07-01", "2026-07-31", 1);
    expect(plJuly.expenseLines.some((l) => l.key.startsWith("VOUCHER:"))).toBe(false);

    // مسودة راتب تموز امتصت الاسترداد في المستوى 5 تلقائياً (1,000,000 - 106,000 = 894,000) دون خصم مزدوج في عمود العمولة
    const m2SyncedPayroll = await getPayrollRun(Number(m2DraftPayroll!.id));
    const m2Item = m2SyncedPayroll!.items.find((i) => Number(i.employeeId) === 50)!;
    expect(m2Item.commission).toBe("0.00");
    expect(m2Item.advanceDeduction).toBe("106000.00");
    expect(m2Item.net).toBe("894000.00");

    // شهر M3 (2026-08): إعادة إسناد الخطة وبيع جديد + مرتجع إضافي 200,000 من نفس فاتورة M1 (#900)
    // لا يوجد ترحيل سالب مزدوج من M2 (carryIn = 0.00)، والمرتجع الإضافي يخصم هامش 1% فقط (48,000 -> 46,000 = 2,000) دون إعادة خصم الـ50,000!
    vi.setSystemTime(new Date("2026-08-25T12:00:00Z"));
    await assignPlan({ employeeId: 50, planId, effectiveFrom: "2026-08" }, CHECKER);
    await saveTargets({ period: "2026-08", rows: [{ employeeId: 50, target: "5000000" }] }, CHECKER);
    await d.insert(s.invoices).values({
      id: 901,
      invoiceNumber: "INV-CLAW-901",
      sourceType: "POS",
      sourceId: "claw-901",
      branchId: 1,
      subtotal: "4000000.00",
      total: "4000000.00",
      paidAmount: "4000000.00",
      status: "PAID",
      createdBy: 4,
    });
    await d.insert(s.accountingEntries).values([
      {
        entryType: "SALE",
        branchId: 1,
        invoiceId: 901,
        revenue: "4000000.00",
        cost: "0.00",
        profit: "4000000.00",
        amount: "4000000.00",
        entryDate: new Date("2026-08-10T10:00:00Z"),
      },
      {
        entryType: "RETURN",
        branchId: 1,
        invoiceId: 900,
        revenue: "-200000.00",
        cost: "0.00",
        profit: "-200000.00",
        amount: "-200000.00",
        entryDate: new Date("2026-08-15T10:00:00Z"),
      },
    ]);

    const m3Comm = await computeCommissionRun("2026-08", CHECKER);
    const m3Run = await getCommissionRun(m3Comm.runId);
    const m3Line = m3Run!.lines.find((l) => Number(l.employeeId) === 50)!;
    expect(m3Line.carryIn).toBe("0.00");
    expect(m3Line.effectiveBase).toBe("4000000.00"); // 80% ⇒ عمولة M3 = 40,000 ناقص فرق M1 الإضافي (2,000) = 38,000!
    expect(m3Line.commissionAmount).toBe("38000.00");
  });

  it("(6) [Critical 1] الإجازة غير المدفوعة للساعي مع تفعيل الأجر بالحضور (attendancePayEnabled=true) لا تُدفع كإجازة مدفوعة", async () => {
    const d = db();
    await d
      .insert(s.hrAttendanceSettings)
      .values({ id: 1, attendancePayEnabled: true, maxDailyHours: "12.00" })
      .onDuplicateKeyUpdate({ set: { attendancePayEnabled: true } });

    await d.insert(s.employees).values({
      id: 60,
      firstName: "نبيل",
      lastName: "الساعي",
      payType: "hourly",
      salary: "0.00",
      allowances: "0.00",
      dayRates: { الأحد: 5000, الاثنين: 5000, الثلاثاء: 5000, الأربعاء: 5000, الخميس: 5000, الجمعة: 0, السبت: 5000 },
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    const unpaidReq = await leaveSvc.createLeave({
      employeeId: 60,
      leaveType: "بدون راتب",
      fromDate: "2026-06-02",
      toDate: "2026-06-03",
    });
    await leaveSvc.decideLeave(Number(unpaidReq!.id), "approved", CHECKER);

    const run = await generatePayroll("2026-06", MAKER);
    const item = run!.items!.find((i) => Number(i.employeeId) === 60)!;
    expect(item.gross).toBe("0.00");
    expect(item.hours).toBe("0.00");
  });

  it("(7) [Important 1] كشف الموظف والتقرير الشهري الحيان يشملان أجر الإجازة المدفوعة للساعي مطابقاً لتوليد المسيّر", async () => {
    const d = db();
    await d.insert(s.employees).values({
      id: 61,
      firstName: "فراس",
      lastName: "الساعي",
      payType: "hourly",
      salary: "0.00",
      allowances: "0.00",
      annualLeaveBalance: "10.00",
      dayRates: { الأحد: 5000, الاثنين: 5000, الثلاثاء: 5000, الأربعاء: 5000, الخميس: 5000, الجمعة: 0, السبت: 5000 },
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    // يوم دوام فعلي (40,000) + يومان إجازة سنوية مدفوعة (80,000) = 120,000
    await recordAttendance({
      employeeId: 61,
      attendanceDate: "2026-06-01",
      checkIn: "08:00",
      checkOut: "16:00",
      hours: "8",
      status: "PRESENT",
      source: "manual",
    });
    const paidReq = await leaveSvc.createLeave({
      employeeId: 61,
      leaveType: "سنوية",
      fromDate: "2026-06-02",
      toDate: "2026-06-03",
    });
    await leaveSvc.decideLeave(Number(paidReq!.id), "approved", CHECKER);

    const stmt = await getEmployeeStatement({ employeeId: 61, period: "2026-06" });
    expect(stmt!.amountDue).toBe("120000.00");
    expect(stmt!.livePayrollComponents.gross).toBe("120000.00");

    const monthlyRep = await getMonthlyAttendanceReport({ period: "2026-06", branchId: 1 });
    const repRow = monthlyRep.rows.find((r) => Number(r.employeeId) === 61)!;
    expect(repRow.totalDue).toBe("120000.00");
    expect(monthlyRep.totals.totalDue).toBe("120000.00");

    const draft = await generatePayroll("2026-06", MAKER);
    const item = draft!.items!.find((i) => Number(i.employeeId) === 61)!;
    expect(item.gross).toBe("120000.00");
  });

  it("(8) [Important 2] ترقية وسط شهر شباط (28 يوماً) تحفظ تعويض الشهر القصير (shortMonthHours=16)، وخصم الإجازة/الإيقاف يتبع شريحة يومه", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-02-15T09:00:00Z"));
    const d = db();
    await d
      .insert(s.hrAttendanceSettings)
      .values({ id: 1, attendancePayEnabled: true, attendancePayFrom: "2026-01-01", maxDailyHours: "12.00" })
      .onDuplicateKeyUpdate({ set: { attendancePayEnabled: true, attendancePayFrom: "2026-01-01" } });

    await d.insert(s.employees).values([
      {
        id: 62,
        firstName: "قاسم",
        lastName: "شباط",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        attendanceExempt: false,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
      {
        id: 63,
        firstName: "أنس",
        lastName: "الثابت",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        attendanceExempt: true,
        employmentStatus: "active",
        isActive: true,
        branchId: 1,
        hireDate: "2025-01-01",
      },
    ]);

    // قاسم حضر كل أيام الدوام في شباط 2026 (24 يوماً، كل جمع راحة: 6 و13 و20 و27 شباط)
    for (let day = 1; day <= 28; day++) {
      if (day === 6 || day === 13 || day === 20 || day === 27) continue;
      const ymd = `2026-02-${String(day).padStart(2, "0")}`;
      await recordAttendance({
        employeeId: 62,
        attendanceDate: ymd,
        checkIn: "08:00",
        checkOut: "16:00",
        hours: "8",
        status: "PRESENT",
        source: "manual",
      });
    }

    const p62 = await promoSvc.createPromotion(
      {
        employeeId: 62,
        effectiveDate: "2026-02-15",
        wage: { payType: "monthly", salary: "900000.00", allowances: "0.00", attendanceExempt: false },
      },
      MAKER,
    );
    await promoSvc.approvePromotion(Number(p62!.id), CHECKER);

    const p63 = await promoSvc.createPromotion(
      {
        employeeId: 63,
        effectiveDate: "2026-02-15",
        wage: { payType: "monthly", salary: "900000.00", allowances: "0.00", attendanceExempt: true },
      },
      MAKER,
    );
    await promoSvc.approvePromotion(Number(p63!.id), CHECKER);

    // أنس أخذ يومين إجازة بلا راتب في الشريحة الأولى (600,000 ÷ 30 = 20,000/يوم ⇒ خصم 40,000 لا 60,000!)
    const unpaidEarly = await leaveSvc.createLeave({
      employeeId: 63,
      leaveType: "بدون راتب",
      fromDate: "2026-02-04",
      toDate: "2026-02-05",
    });
    await leaveSvc.decideLeave(Number(unpaidEarly!.id), "approved", CHECKER);

    vi.setSystemTime(new Date("2026-02-28T18:00:00Z"));
    const febRun = await generatePayroll("2026-02", MAKER);
    const item62 = febRun!.items!.find((i) => Number(i.employeeId) === 62)!;
    const item63 = febRun!.items!.find((i) => Number(i.employeeId) === 63)!;

    // 96 ساعة في الشريحة الأولى + (96 + 16 تعويض شباط القصير = 112 ساعة) في الشريحة الثانية = 208.00 ساعة
    expect(item62.hours).toBe("208.00");
    // (96 * 600,000 / 208) + (112 * 900,000 / 208) = 276,923.08 + 484,615.38 = 761,538.46
    expect(item62.gross).toBe("761538.46");
    expect(item63.leaveDeduction).toBe("40000.00");
  });

  it("(9) [Important 3] موظف معيّن وسط الشهر بعقد ابتدائي مطابق لتاريخ التعيين لا يفشل بـ missing() ويُحتسب تناسباً", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T09:00:00Z"));
    const d = db();

    await d.insert(s.employees).values({
      id: 64,
      firstName: "زيد",
      lastName: "الجديد",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2026-06-15",
    });

    await d.insert(s.employeeContracts).values({
      employeeId: 64,
      branchId: 1,
      contractNumber: "CNT-INIT-64",
      contractType: "FIXED_TERM",
      status: "ACTIVE",
      startDate: "2026-06-15",
      endDate: "2027-06-14",
      basicSalary: "900000.00",
      allowances: "0.00",
      createdById: 2,
      approvedById: 3,
      approvedAt: new Date("2026-06-15T09:00:00Z"),
    });

    vi.setSystemTime(new Date("2026-06-30T12:00:00Z"));
    const run = await generatePayroll("2026-06", MAKER);
    const item = run!.items!.find((i) => Number(i.employeeId) === 64)!;
    // 16 يوماً من أصل 30 (15 حزيران .. 30 حزيران) × 900,000 = 480,000.00
    expect(item.gross).toBe("480000.00");
  });

  it("(10) [Important 5] حارس approveRun يمنع اعتماد مسودة أغفلت تعويض إجازة PAYROLL_ADDITION معتمداً غير ملتقط", async () => {
    const d = db();
    await d.insert(s.employees).values({
      id: 65,
      firstName: "باسم",
      lastName: "التعويض",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      annualLeaveBalance: "15.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    const draft = await generatePayroll("2026-06", MAKER);
    // إدراج تعويض إجازة معتمد غير مربوط بالمسيّر (مثلاً من ترحيل أو فك ربط) بينما بند المسودة يحمل 0.00
    await d.insert(s.leaveRequests).values({
      employeeId: 65,
      leaveType: LEAVE_ENCASHMENT_TYPE,
      paid: true,
      fromDate: "2026-06-20",
      toDate: "2026-06-20",
      days: 3,
      status: "approved",
      reason: encodeLeaveEncashmentEnvelope({
        kind: "LEAVE_ENCASHMENT_V1",
        disbursementType: "PAYROLL_ADDITION",
        dailyWage: "30000.00",
        amount: "90000.00",
        payrollPeriod: "2026-06",
        payrollRunId: null,
        receiptId: null,
        paymentMethod: null,
        cashBucket: null,
        shiftId: null,
        referenceNumber: null,
        cardLastFour: null,
        userReason: "تعويض غير ملتقط",
        createdBy: 2,
      }),
      decidedBy: 3,
      decidedAt: new Date("2026-06-20T10:00:00Z"),
    });

    await expect(
      approvePayrollRun(Number(draft!.id), OWNER),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("(11) PR Review regression: historical clawback uses immutable Month 1 planTiers snapshot even after plan tiers change, and preserves unrelated negative carry", async () => {
    const d = db();
    await d.insert(s.employees).values({
      id: 66,
      userId: 4,
      firstName: "رائد",
      lastName: "العمولة",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      attendanceExempt: true,
      employmentStatus: "active",
      isActive: true,
      branchId: 1,
      hireDate: "2025-01-01",
    });

    const { planId } = await createPlan(
      {
        name: "خطة بمستويين للعمولة",
        tierMode: "AMOUNT_SLAB",
        tiers: [{ threshold: "0", ratePct: "10", fixedBonus: "0" }],
      },
      OWNER,
    );
    await assignPlan({ employeeId: 66, planId, effectiveFrom: "2026-05" }, CHECKER);

    await d.insert(s.invoices).values([
      {
        id: 960,
        invoiceNumber: "INV-CLAW-960",
        sourceType: "POS",
        sourceId: "claw-960",
        branchId: 1,
        subtotal: "1000000.00",
        total: "1000000.00",
        paidAmount: "1000000.00",
        status: "PAID",
        createdBy: 4,
      },
      {
        id: 961,
        invoiceNumber: "INV-CLAW-961",
        sourceType: "POS",
        sourceId: "claw-961",
        branchId: 1,
        subtotal: "500000.00",
        total: "500000.00",
        paidAmount: "500000.00",
        status: "PAID",
        createdBy: 4,
      },
    ]);
    await d.insert(s.accountingEntries).values({
      entryType: "SALE",
      branchId: 1,
      invoiceId: 960,
      revenue: "1000000.00",
      cost: "0.00",
      profit: "1000000.00",
      amount: "1000000.00",
      entryDate: new Date("2026-05-10T10:00:00Z"),
    });

    // Month 1 (2026-05): earned 100,000 at 10%
    vi.setSystemTime(new Date("2026-05-25T12:00:00Z"));
    const m1 = await computeCommissionRun("2026-05", CHECKER);
    await approveCommissionRun(m1.runId, OWNER);

    // Edit plan to 1% AFTER Month 1 was approved — Month 2 clawback must still use Month 1's snapshotted 10% tier!
    const { updatePlan } = await import("../commissions/plans");
    await updatePlan(
      {
        planId,
        name: "خطة معدلة",
        tierMode: "AMOUNT_SLAB",
        tiers: [{ threshold: "0", ratePct: "1", fixedBonus: "0" }],
      },
      OWNER,
    );

    // Month 2 (2026-06): return 300,000 in current period creates negative sales-base carryOut = -300,000
    await d.insert(s.accountingEntries).values({
      entryType: "RETURN",
      branchId: 1,
      invoiceId: 961,
      revenue: "-300000.00",
      cost: "0.00",
      profit: "-300000.00",
      amount: "-300000.00",
      entryDate: new Date("2026-06-15T10:00:00Z"),
    });
    vi.setSystemTime(new Date("2026-06-25T12:00:00Z"));
    const m2 = await computeCommissionRun("2026-06", CHECKER);
    await approveCommissionRun(m2.runId, OWNER);

    // Month 3 (2026-07): unrelated carryIn = -300,000 + historical return of 200,000 from Month 1 (#960)
    // Historical clawback uses Month 1's snapshotted 10% rate (= 20,000), and carryOut preserves the -300,000 deficit!
    await d.insert(s.accountingEntries).values({
      entryType: "RETURN",
      branchId: 1,
      invoiceId: 960,
      revenue: "-200000.00",
      cost: "0.00",
      profit: "-200000.00",
      amount: "-200000.00",
      entryDate: new Date("2026-07-15T10:00:00Z"),
    });
    vi.setSystemTime(new Date("2026-07-25T12:00:00Z"));
    const m3 = await computeCommissionRun("2026-07", CHECKER);
    const m3Run = await getCommissionRun(m3.runId);
    const m3Line = m3Run!.lines.find((l) => Number(l.employeeId) === 66)!;
    expect(m3Line.carryIn).toBe("-300000.00");
    expect(m3Line.commissionAmount).toBe("-20000.00");
    expect(m3Line.carryOut).toBe("-300000.00");
  });
});
