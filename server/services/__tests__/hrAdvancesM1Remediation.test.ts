/**
 * اختبارات التكامل (DB) لمرحلة M1 — إصلاح دورة حياة السلف، الحراسة قبل المسير، ومعالجة السلف المنتهية (F2–F5).
 *  - F2: صرف السلفة المعتمدة من TREASURY أو DRAWER + المسار الفوري للمالك (requestAndDisburseEmployeeLoan) ورفض غير المالك.
 *  - F3: إزالة الاعتماد التلقائي للمالك في generatePayroll + تسوية السلف بالكامل وتصفير الأرصدة عند الاعتماد.
 *  - F4: فحص getPayrollPreflightReadiness ومنع approveRun عند وجود طلبات/سندات سلف غير مصروفة للشهر.
 *  - F5: معالجة السلف المنتهية (CANCEL / REISSUE_CURRENT_PERIOD / DISBURSE_LATE / RECOVER_HANDED_CASH) دون تكرار الخصم ومع عكس الإعفاء.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import type { Actor } from "../tx";
import {
  cancelAdvance,
  listExpiredLoanRequests,
  resolveExpiredLoanRequest,
} from "../advances";
import {
  cancelEmployeeLoanRequest,
  disburseEmployeeLoan,
  requestAndDisburseEmployeeLoan,
  requestEmployeeLoan,
  reviewEmployeeLoanRequest,
} from "../employeeLoanService";
import {
  approveRun,
  generatePayroll,
  getPayrollPreflightReadiness,
} from "../payrollService";
import { reconcileEmployeeAdvances } from "../reconcileService";

const TABLES = [
  "advanceSettlements",
  "payrollObligations",
  "payrollItems",
  "payrollRuns",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "idempotencyKeys",
  "receipts",
  "employeeAdvances",
  "employeeLoanRequests",
  "shifts",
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

async function seedBaseData() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
  ]);
  await d.insert(s.users).values([
    {
      id: 1,
      openId: "m1-owner",
      name: "مالك النظام",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
          "operation.hrEnterprise.loans.requestAndDisburse": true,
          "operation.hrEnterprise.loans.listExpired": true,
          "operation.hrEnterprise.loans.resolveExpired": true,
        },
      },
    },
    {
      id: 2,
      openId: "m1-hr-manager",
      name: "مدير الموارد البشرية",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
          "operation.hrEnterprise.loans.listExpired": true,
          "operation.hrEnterprise.loans.resolveExpired": true,
        },
      },
    },
  ]);
  await d.insert(s.employees).values([
    {
      id: 5,
      branchId: 1,
      firstName: "علي",
      fatherName: "حامد",
      lastName: "الطائي",
      payType: "monthly",
      salary: "900000.00",
      allowances: "0.00",
      employmentStatus: "active",
      attendanceExempt: true,
    },
    {
      id: 32,
      branchId: 1,
      firstName: "سيف",
      fatherName: "علي",
      lastName: "الخالدي",
      payType: "monthly",
      salary: "800000.00",
      allowances: "0.00",
      employmentStatus: "active",
      attendanceExempt: true,
    },
  ]);
  await d.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    cashBucket: "TREASURY",
    amount: "10000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "M1-TREASURY-SEED",
    createdBy: 1,
  });
}

describe("M1 HR Advances Lifecycle, Payroll Guards & Expired Remediation (F2-F5)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
    await resetDb();
    await seedBaseData();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("F2: supports Owner TREASURY disbursement & 1-step requestAndDisburse while blocking non-owners", async () => {
    const d = db();
    await expect(
      requestAndDisburseEmployeeLoan(managerActor, {
        employeeId: 5,
        amount: "50000.00",
        reason: "اختبار منع غير المالك",
        cashBucket: "TREASURY",
        clientRequestId: "m1-nonowner-1step",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const oneStep = await requestAndDisburseEmployeeLoan(ownerActor, {
      employeeId: 5,
      amount: "114000.00",
      reason: "صرف فوري من الخزينة",
      cashBucket: "TREASURY",
      clientRequestId: "m1-owner-1step-1",
    });
    expect(oneStep.status).toBe("DISBURSED");
    expect(oneStep.advanceId).toBeGreaterThan(0);
    expect(oneStep.receiptId).toBeGreaterThan(0);

    const [receipt] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(oneStep.receiptId)));
    expect(receipt.cashBucket).toBe("TREASURY");
    expect(receipt.shiftId).toBeNull();
    expect(receipt.status).toBe("COMPLETED");

    // 2-step request -> review -> TREASURY disburse
    const req2 = await requestEmployeeLoan(managerActor, {
      employeeId: 32,
      amount: "10000.00",
      reason: "طلب عادي",
      clientRequestId: "m1-2step-treasury",
    });
    await reviewEmployeeLoanRequest(ownerActor, { id: req2.id, action: "APPROVE" });
    const disbursed2 = await disburseEmployeeLoan(ownerActor, req2.id, {
      cashBucket: "TREASURY",
    });
    expect(disbursed2.status).toBe("DISBURSED");
  });

  it("F3 & F4: keeps Owner-generated payroll in draft, blocks approval on unmaterialized loans, and settles advances cleanly to 0.00", async () => {
    const d = db();
    // 1. سلفة مصروفة لـ EMP-5 (114,000)
    await requestAndDisburseEmployeeLoan(ownerActor, {
      employeeId: 5,
      amount: "114000.00",
      reason: "سلفة شهر 11",
      cashBucket: "TREASURY",
      clientRequestId: "m1-f3-emp5",
    });

    // 2. طلب غير مصروف لـ EMP-32 (10,000)
    const pendingReq = await requestEmployeeLoan(managerActor, {
      employeeId: 32,
      amount: "10000.00",
      reason: "سلفة معلقة",
      clientRequestId: "m1-f4-emp32",
    });

    const preflightBefore = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflightBefore.hasBlockers).toBe(true);
    expect(preflightBefore.pendingLoanRequests).toHaveLength(1);
    expect(preflightBefore.pendingLoanRequests[0].employeeId).toBe(32);

    // generatePayroll لا يعتمد تلقائياً حتى للمالك (F3)
    const draftRun = await generatePayroll("2026-11", ownerActor);
    expect(draftRun!.status).toBe("draft");
    expect(draftRun!.readinessWarnings.pendingLoanRequests).toHaveLength(1);

    // approveRun يُحجب بوجود الطلب المعلق (F4)
    await expect(approveRun(Number(draftRun!.id), ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // صرف الطلب المعلق من الخزينة يزيل المانع ويُحدّث المسودة
    await reviewEmployeeLoanRequest(ownerActor, {
      id: pendingReq.id,
      action: "APPROVE",
    });
    await disburseEmployeeLoan(ownerActor, pendingReq.id, {
      cashBucket: "TREASURY",
    });

    const approvedRun = await approveRun(Number(draftRun!.id), ownerActor);
    expect(approvedRun!.status).toBe("approved");

    const emp5Item = approvedRun!.items!.find((i) => Number(i.employeeId) === 5)!;
    expect(emp5Item.deductions).toBe("114000.00");
    expect(emp5Item.net).toBe("786000.00");

    const advances = await d.select().from(s.employeeAdvances);
    expect(advances.every((a) => a.status === "SETTLED" && a.remaining === "0.00")).toBe(
      true,
    );
  });

  it("F5: resolves expired prior-month loan requests cleanly without duplicate deduction and reverses waiver cleanly", async () => {
    const d = db();
    // طلب في 2026-11 بقي معلقاً
    const novReq = await requestEmployeeLoan(managerActor, {
      employeeId: 5,
      amount: "114000.00",
      reason: "سلفة نوفمبر المعلقة",
      clientRequestId: "m1-f5-nov-1",
    });
    const novCancelReq = await requestEmployeeLoan(managerActor, {
      employeeId: 32,
      amount: "10000.00",
      reason: "طلب ملغى لاحقاً",
      clientRequestId: "m1-f5-nov-2",
    });

    // الانتقال إلى 2026-12-01
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const expired = await listExpiredLoanRequests(ownerActor, { period: "2026-11" });
    expect(expired).toHaveLength(2);

    // 1. إلغاء الطلب غير المصروف
    const cancelled = await resolveExpiredLoanRequest(managerActor, {
      loanRequestId: novCancelReq.id,
      action: "CANCEL",
      reason: "لم يُصرف للموظف نقداً",
      clientRequestId: "m1-f5-cancel-1",
    });
    expect(cancelled.status).toBe("CANCELLED");

    // 2. إثبات المالك لتسليم نقدي مسبق (RECOVER_HANDED_CASH)
    const recovered = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: novReq.id,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم 114,000 نقداً في نوفمبر دون إتمام الصرف بالنظام",
      clientRequestId: "m1-f5-recover-1",
    });
    expect(recovered.status).toBe("DISBURSED");

    // منع التكرار عند إعادة التنفيذ بمفتاح مختلف
    await expect(
      resolveExpiredLoanRequest(ownerActor, {
        loanRequestId: novReq.id,
        action: "RECOVER_HANDED_CASH",
        reason: "محاولة تكرار الخصم على نفس الطلب",
        clientRequestId: "m1-f5-recover-dup",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // مطابقة رصيد حساب EMPLOYEE_ADVANCES مع القيد المحاسبي
    const diffsBefore = await reconcileEmployeeAdvances();
    expect(diffsBefore).toHaveLength(0);

    // توليد واعتماد مسيّر 2026-12 يستقطع الـ 114,000 بالكامل ويصفرها
    const decDraft = await generatePayroll("2026-12", ownerActor);
    const decApproved = await approveRun(Number(decDraft!.id), ownerActor);
    const emp5Dec = decApproved!.items!.find((i) => Number(i.employeeId) === 5)!;
    expect(emp5Dec.deductions).toBe("114000.00");
    expect(emp5Dec.net).toBe("786000.00");

    const [settledAdv] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, recovered.advanceId!));
    expect(settledAdv.status).toBe("SETTLED");
    expect(settledAdv.remaining).toBe("0.00");

    // التحقق من مسار إعفاء استرداد منتهي (waiver) لطلب منتهي من 2026-11 بعد اعتماد مسيّر ديسمبر
    const [novWaiverRes] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 32,
      branchId: 1,
      amount: "10000.00",
      installmentsCount: 1,
      monthlyDeduction: "10000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "m1-f5-waive-src",
      reason: "طلب للاختبار العكسي",
      status: "PENDING",
      createdById: managerActor.userId,
    });
    const novWaiverReqId = Number(novWaiverRes.insertId);
    const recWaive = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: novWaiverReqId,
      action: "RECOVER_HANDED_CASH",
      reason: "إثبات مسبق ثم إعفاء الموظف من الاستقطاع",
      clientRequestId: "m1-f5-waive-rec",
    });
    await cancelAdvance(
      { advanceId: recWaive.advanceId!, reason: "إعفاء بقرار إداري" },
      ownerActor,
    );
    const diffsAfterWaive = await reconcileEmployeeAdvances();
    expect(diffsAfterWaive).toHaveLength(0);
  });

  it("F5 extended: covers REISSUE_CURRENT_PERIOD, DISBURSE_LATE (TREASURY & DRAWER), and post-completion non-owner/CANCEL guards", async () => {
    const d = db();
    // بذرة وردية مفتوحة للمالك لاختبار DISBURSE_LATE من الدرج مع عهدة نقدية ابتدائية
    const [shiftRes] = await d.insert(s.shifts).values({
      branchId: 1,
      userId: 1,
      status: "OPEN",
      openingBalance: "500000.00",
    });
    const ownerShiftId = Number(shiftRes.insertId);
    await d.insert(s.receipts).values({
      branchId: 1,
      shiftId: ownerShiftId,
      direction: "IN",
      cashBucket: "DRAWER",
      amount: "500000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "M1-DRAWER-SEED",
      createdBy: 1,
    });

    const novReissue = await requestEmployeeLoan(managerActor, {
      employeeId: 5,
      amount: "30000.00",
      reason: "سلفة لإعادة الإصدار",
      clientRequestId: "m1-ext-reissue-src",
    });
    const novLateTreasury = await requestEmployeeLoan(managerActor, {
      employeeId: 5,
      amount: "40000.00",
      reason: "سلفة للصرف المتأخر خزينة",
      clientRequestId: "m1-ext-late-treasury",
    });
    await reviewEmployeeLoanRequest(ownerActor, {
      id: novLateTreasury.id,
      action: "APPROVE",
    });
    const novLateDrawer = await requestEmployeeLoan(managerActor, {
      employeeId: 32,
      amount: "25000.00",
      reason: "سلفة للصرف المتأخر درج",
      clientRequestId: "m1-ext-late-drawer",
    });
    await reviewEmployeeLoanRequest(ownerActor, {
      id: novLateDrawer.id,
      action: "APPROVE",
    });

    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));

    // 1. REISSUE_CURRENT_PERIOD
    const reissued = await resolveExpiredLoanRequest(managerActor, {
      loanRequestId: novReissue.id,
      action: "REISSUE_CURRENT_PERIOD",
      reason: "إعادة إصدار لشهر ديسمبر",
      clientRequestId: "m1-ext-reissue-key",
    });
    expect(reissued.status).toBe("PENDING");
    expect(reissued.payrollPeriod).toBe("2026-12");

    // لا يجوز استدعاء CANCEL بعد REISSUE_CURRENT_PERIOD
    await expect(
      resolveExpiredLoanRequest(managerActor, {
        loanRequestId: novReissue.id,
        action: "CANCEL",
        reason: "إلغاء لاحق غير صالح",
        clientRequestId: "m1-ext-cancel-after-reissue",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 2. DISBURSE_LATE من TREASURY بصيغة OTHER_DEDUCTION
    const lateTreasuryRes = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: novLateTreasury.id,
      action: "DISBURSE_LATE",
      reason: "صرف متأخر من الخزينة بإقرار المالك",
      cashBucket: "TREASURY",
      targetMode: "OTHER_DEDUCTION",
      clientRequestId: "m1-ext-late-t-key",
    });
    expect(lateTreasuryRes.status).toBe("DISBURSED");

    // رفض غير المالك حتى بعد التنفيذ بنفس المفتاح
    await expect(
      resolveExpiredLoanRequest(managerActor, {
        loanRequestId: novLateTreasury.id,
        action: "DISBURSE_LATE",
        reason: "صرف متأخر من الخزينة بإقرار المالك",
        cashBucket: "TREASURY",
        targetMode: "OTHER_DEDUCTION",
        clientRequestId: "m1-ext-late-t-key",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 3. DISBURSE_LATE من DRAWER بصيغة CURRENT_PERIOD_SALARY_ADVANCE
    const lateDrawerRes = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: novLateDrawer.id,
      action: "DISBURSE_LATE",
      reason: "صرف متأخر من الدرج كسلفة شهر جاري",
      cashBucket: "DRAWER",
      targetMode: "CURRENT_PERIOD_SALARY_ADVANCE",
      clientRequestId: "m1-ext-late-d-key",
    });
    expect(lateDrawerRes.status).toBe("DISBURSED");

    const diffs = await reconcileEmployeeAdvances();
    expect(diffs).toHaveLength(0);
  });

  it("F2/F4 lifecycle: closes PENDING_APPROVAL receipt on cancel and supersedes it on Owner disburse without ER_DUP_ENTRY", async () => {
    const d = db();
    // وردية للمدير لإنشاء سند معلق (عند تفعيل قيد المبلغ/الاعتماد)
    const [mgrShift] = await d.insert(s.shifts).values({
      branchId: 1,
      userId: 2,
      status: "OPEN",
      openingBalance: "500000.00",
    });
    await d.insert(s.receipts).values({
      branchId: 1,
      shiftId: Number(mgrShift.insertId),
      direction: "IN",
      cashBucket: "DRAWER",
      amount: "500000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: "M1-MGR-DRAWER-SEED",
      createdBy: 2,
    });

    const reqApprove = await requestEmployeeLoan(ownerActor, {
      employeeId: 5,
      amount: "100000.00",
      reason: "طلب يمر بسند معلق ثم يصرفه المالك",
      clientRequestId: "m1-pending-supersede",
    });
    await reviewEmployeeLoanRequest(ownerActor, {
      id: reqApprove.id,
      action: "APPROVE",
    });
    // محاكاة صرف غير مالك يتجاوز الحد (إنشاء سند PENDING_APPROVAL وربطه بالطلب)
    const pendingRes = await disburseEmployeeLoan(managerActor, reqApprove.id, {
      cashBucket: "DRAWER",
    });
    if ("pendingApproval" in pendingRes && pendingRes.pendingApproval) {
      // صرف المالك المباشر يستبدل السند المعلق بلا ER_DUP_ENTRY
      const ownerDisb = await disburseEmployeeLoan(ownerActor, reqApprove.id, {
        cashBucket: "TREASURY",
      });
      expect(ownerDisb.status).toBe("DISBURSED");
      const [oldReceipt] = await d
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, pendingRes.receiptId!));
      expect(oldReceipt.status).toBe("FAILED");
      expect(oldReceipt.approvalStatus).toBe("REJECTED");
    }

    // إلغاء طلب مرتبط بسند معلق يغلق السند ولا يحجب approveRun
    const reqCancel = await requestEmployeeLoan(ownerActor, {
      employeeId: 32,
      amount: "90000.00",
      reason: "طلب يُلغى مع سند معلق",
      clientRequestId: "m1-pending-cancel",
    });
    await reviewEmployeeLoanRequest(ownerActor, {
      id: reqCancel.id,
      action: "APPROVE",
    });
    const pendingCancelRes = await disburseEmployeeLoan(managerActor, reqCancel.id, {
      cashBucket: "DRAWER",
    });
    if ("pendingApproval" in pendingCancelRes && pendingCancelRes.pendingApproval) {
      await cancelEmployeeLoanRequest(managerActor, {
        id: reqCancel.id,
        reason: "إلغاء الطلب والسند المعلق",
      });
      const [closedReceipt] = await d
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, pendingCancelRes.receiptId!));
      expect(closedReceipt.status).toBe("FAILED");
      expect(closedReceipt.approvalStatus).toBe("REJECTED");
    }

    const preflight = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflight.hasBlockers).toBe(false);
  });
});
