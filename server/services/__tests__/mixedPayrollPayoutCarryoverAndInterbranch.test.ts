import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { payrollRouter } from "../../routers/payrollRouter";
import { canActivate } from "../accounting/activationGate";
import { reconcileDoubleEntryOperational } from "../accounting/doubleEntryOperationalReconcile";
import {
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
} from "../cash/cashAvailability";
import * as loanSvc from "../employeeLoanService";
import { reversePayrollItemTx } from "../payroll/itemRemediation";
import { approveRun, cancelRun } from "../payroll/lifecycle";
import { getRun } from "../payroll/queries";
import { generatePayroll } from "../payroll/generate";
import {
  approveRemittanceRequest,
  createRemittanceRequest,
  payRemittanceRequest,
  returnRemittance,
} from "../payroll/remittance";
import { payRun, returnSalaryPayment } from "../payroll/settlement";
import { updateItem } from "../payroll/update";
import {
  reconcileDoubleEntry,
  reconcileEmployeeAdvances,
} from "../reconcileService";
import { getFinancialPosition } from "../reportsFinancialService";
import { type Actor, withTx } from "../tx";
import { CHART_ACCOUNTS } from "./helpers/operationalChartFixture";

const OWNER: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const OWNER_B2: Actor = { userId: 2, branchId: 2, role: "manager", isOwner: true };
const HR_MGR_B1: Actor = { userId: 3, branchId: 1, role: "manager", isOwner: false };
const CASHIER_B1: Actor = { userId: 4, branchId: 1, role: "cashier", isOwner: false };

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
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await runner.insert(s.users).values([
    { id: 1, openId: "t6-owner-1", name: "المالك الرئيسي", role: "admin", branchId: 1, isOwner: true, isActive: true },
    { id: 2, openId: "t6-owner-2", name: "المالك الثاني", role: "manager", branchId: 2, isOwner: true, isActive: true },
    {
      id: 3,
      openId: "t6-hr-mgr",
      name: "مدير الموارد",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.payroll.deferInstallment": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
        },
      },
    },
    { id: 4, openId: "t6-cashier-b1", name: "كاشير الرئيسي", role: "cashier", branchId: 1, isOwner: false, isActive: true },
    { id: 11, openId: "t6-emp-11", name: "سارة البطاقة", role: "cashier", branchId: 1, isOwner: false, isActive: true },
    { id: 12, openId: "t6-emp-12", name: "زيد البطاقة", role: "cashier", branchId: 1, isOwner: false, isActive: true },
    { id: 13, openId: "t6-emp-13", name: "عمر النقد", role: "cashier", branchId: 1, isOwner: false, isActive: true },
    { id: 14, openId: "t6-emp-14", name: "هدى النقد", role: "cashier", branchId: 1, isOwner: false, isActive: true },
    { id: 15, openId: "t6-emp-15", name: "مازن الصفري", role: "cashier", branchId: 1, isOwner: false, isActive: true },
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
    shadowCycleId: "t6-shadow-cycle",
  });
  // Fund Branch 1 & Branch 2 treasuries via pre-shadow opening receipts (outside shadow window or paired with treasury funding)
  await runner.insert(s.receipts).values([
    {
      branchId: 1,
      direction: "IN" as const,
      amount: "5000000.00",
      paymentMethod: "CASH" as const,
      cashBucket: "TREASURY" as const,
      status: "COMPLETED" as const,
      approvalStatus: "APPROVED" as const,
      referenceNumber: "TF-SEED-T6-B1",
      voucherDate: new Date("2025-12-31T00:00:00.000Z"),
      createdAt: new Date("2025-12-31T00:00:00.000Z"),
      executedAt: new Date("2025-12-31T00:00:00.000Z"),
      createdBy: 1,
      approvedBy: 1,
    },
    {
      branchId: 2,
      direction: "IN" as const,
      amount: "5000000.00",
      paymentMethod: "CASH" as const,
      cashBucket: "TREASURY" as const,
      status: "COMPLETED" as const,
      approvalStatus: "APPROVED" as const,
      referenceNumber: "TF-SEED-T6-B2",
      voucherDate: new Date("2025-12-31T00:00:00.000Z"),
      createdAt: new Date("2025-12-31T00:00:00.000Z"),
      executedAt: new Date("2025-12-31T00:00:00.000Z"),
      createdBy: 1,
      approvedBy: 1,
    },
  ]);
  await runner.insert(s.shifts).values([
    {
      id: 101,
      branchId: 1,
      userId: 3,
      openingBalance: "1000000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:3:RETAIL",
    },
    {
      id: 102,
      branchId: 1,
      userId: 4,
      openingBalance: "1000000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:4:RETAIL",
    },
  ]);
}

describe("Task 6: Mixed/Partial Payroll Payouts, Installment Deferral, Uncovered Advance Carryover, and Cross-Branch Interbranch Clearing", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-31T10:00:00.000Z"));
    await resetAll();
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("1. executes mixed & partial per-employee payroll payouts (CARD exact -> CASH DRAWER/TREASURY 250-IQD rounding), targeted notifications, and full rail returns/remittances", async () => {
    await db().insert(s.employees).values([
      {
        id: 101,
        userId: 11,
        branchId: 1,
        firstName: "سارة",
        lastName: "البطاقة",
        payType: "monthly",
        salary: "666583.00",
        allowances: "0.00",
        preferredPayoutMethod: "CARD",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 102,
        userId: 12,
        branchId: 1,
        firstName: "زيد",
        lastName: "البطاقة",
        payType: "monthly",
        salary: "712340.00",
        allowances: "0.00",
        preferredPayoutMethod: "CARD",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 103,
        userId: 13,
        branchId: 1,
        firstName: "عمر",
        lastName: "النقد",
        payType: "monthly",
        salary: "543120.00",
        allowances: "0.00",
        preferredPayoutMethod: "CASH",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 104,
        userId: 14,
        branchId: 1,
        firstName: "هدى",
        lastName: "النقد",
        payType: "monthly",
        salary: "480190.00",
        allowances: "0.00",
        preferredPayoutMethod: "CASH",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 105,
        userId: 15,
        branchId: 1,
        firstName: "مازن",
        lastName: "الصفري",
        payType: "monthly",
        salary: "400000.00",
        allowances: "0.00",
        preferredPayoutMethod: "CASH",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    // Enable 5% flat income tax above 1,000,000? Keep 0 exemption for small statutory obligation test on remittances:
    await db().insert(s.payrollLegalSettings).values({
      id: 1,
      socialSecurityEnabled: false,
      socialSecurityEmployeeRate: "5.00",
      socialSecurityEmployerRate: "12.00",
      socialSecurityBase: "basic",
      incomeTaxEnabled: true,
      incomeTaxExemption: "700000.00",
      incomeTaxBrackets: [{ upTo: null, rate: "10.00" }],
      endOfServiceEnabled: false,
      endOfServiceDaysPerYear: "15.00",
      enforceTenPercentPenaltyCap: false,
    });
    // Employee 102 has 712,340 -> taxable 12,340 -> tax 1,234.00 -> net = 711,106.00!

    // Give Employee 105 a 100% SALARY_ADVANCE (400,000) so net = 0.00 (IL-08)
    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 105,
        branchId: 1,
        amount: "400000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-adv-emp-105",
      },
      "payroll.advanceGrant",
    );

    const ownerCaller = makeCaller({
      id: 1,
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
    });

    const draft = await ownerCaller.generate({ period: "2026-08" });
    const runId = Number(draft!.id);
    const runView = await ownerCaller.get({ id: runId });
    expect(runView).not.toBeNull();
    const byEmp = new Map(
      runView!.items.map((it) => [Number(it.employeeId), it]),
    );
    expect((byEmp.get(101) as { preferredPayoutMethod?: string }).preferredPayoutMethod).toBe("CARD");
    expect((byEmp.get(103) as { preferredPayoutMethod?: string }).preferredPayoutMethod).toBe("CASH");
    expect(byEmp.get(105)?.net).toBe("0.00");

    await ownerCaller.approve({ id: runId });
    await db().delete(s.appNotifications);

    const treasuryBeforeBatch1 = await withTx((tx) => computeTreasuryCashBalance(tx, 1));
    const drawerBeforeBatch1 = await withTx((tx) => computeDrawerCashBalance(tx, 102, "1000000.00"));

    // Batch 1: Pay ONLY the 2 CARD employees via CARD (zero 250-IQD rounding, CARD_BANK)
    const cardItemIds = [Number(byEmp.get(101)!.id), Number(byEmp.get(102)!.id)];
    const batch1 = await ownerCaller.pay({
      id: runId,
      itemIds: cardItemIds,
      paymentMethod: "CARD",
      cardLastFour: "4821",
      referenceNumber: "BATCH-CARD-01",
      paymentDate: "2026-08-31",
      clientRequestId: "t6-batch-card-01",
    });

    expect(batch1.status).toBe("approved");
    expect(batch1.replayed).toBe(false);

    // Cash balances MUST remain completely untouched after CARD batch!
    expect((await withTx((tx) => computeTreasuryCashBalance(tx, 1))).toFixed(2)).toBe(treasuryBeforeBatch1.toFixed(2));
    expect((await withTx((tx) => computeDrawerCashBalance(tx, 102, "1000000.00"))).toFixed(2)).toBe(drawerBeforeBatch1.toFixed(2));

    // Exact amounts (no 250 IQD rounding!) on CARD receipts + voucherNumber = null
    const cardPayments = (batch1.employeePaymentSnapshots ?? []).filter((p) => p.active);
    expect(cardPayments).toHaveLength(2);
    const p101 = cardPayments.find((p) => p.employeeId === 101)!;
    const p102 = cardPayments.find((p) => p.employeeId === 102)!;
    expect(p101).toMatchObject({
      amount: "666583.00",
      entitlementSettled: "666583.00",
      signedDifference: "0.00",
      classification: "EXACT",
      paymentMethod: "CARD",
    });
    expect(p102).toMatchObject({
      amount: "711106.00",
      entitlementSettled: "711106.00",
      signedDifference: "0.00",
      classification: "EXACT",
      paymentMethod: "CARD",
    });
    const [cardRec101] = await db().select().from(s.receipts).where(eq(s.receipts.id, p101.receiptId!));
    expect(cardRec101.voucherNumber).toBeNull();
    expect(cardRec101.cashBucket).toBeNull();
    expect(cardRec101.shiftId).toBeNull();
    expect(cardRec101.cardLastFour).toBe("4821");

    // Notifications (RL-03): ONLY users 11 & 12 notified on Batch 1!
    const batch1Notifs = await db().select().from(s.appNotifications).orderBy(asc(s.appNotifications.userId));
    expect(batch1Notifs.map((n) => Number(n.userId))).toEqual([11, 12]);

    // Idempotent clientRequestId replay succeeds cleanly without extra receipts
    const batch1Replay = await ownerCaller.pay({
      id: runId,
      itemIds: cardItemIds,
      paymentMethod: "CARD",
      cardLastFour: "4821",
      referenceNumber: "BATCH-CARD-01",
      paymentDate: "2026-08-31",
      clientRequestId: "t6-batch-card-01",
    });
    expect(batch1Replay.replayed).toBe(true);

    // Paying an already-settled itemId with a different clientRequestId rejects cleanly with CONFLICT
    await expect(
      ownerCaller.pay({
        id: runId,
        itemIds: [Number(byEmp.get(101)!.id)],
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
        clientRequestId: "t6-duplicate-item-101",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Batch 2a: Pay Cash Employee 103 via CASH from foreign DRAWER (shift 102) -> 543,120.00 rounds to 543,000.00 (-120.00)
    const batch2a = await ownerCaller.pay({
      id: runId,
      itemIds: [Number(byEmp.get(103)!.id)],
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 102,
      paymentDate: "2026-08-31",
      clientRequestId: "t6-batch-cash-drawer-103",
    });
    expect(batch2a.status).toBe("approved");
    const p103 = (batch2a.employeePaymentSnapshots ?? []).find((p) => p.active && p.employeeId === 103)!;
    expect(p103).toMatchObject({
      amount: "543000.00",
      entitlementSettled: "543120.00",
      signedDifference: "-120.00",
      classification: "ROUNDING_DIFF",
      paymentMethod: "CASH",
    });
    expect((await withTx((tx) => computeDrawerCashBalance(tx, 102, "1000000.00"))).toFixed(2)).toBe("457000.00");
    // Foreign shift owner (user 4) notified via outbox
    const foreignOutbox = await db().select().from(s.appNotificationOutbox);
    expect(foreignOutbox.some((o) => Number(o.recipientUserId) === 4)).toBe(true);

    // Batch 2b: Pay remaining Cash Employee 104 via CASH from TREASURY -> 480,190.00 rounds to 480,250.00 (+60.00) -> Run transitions to "paid"!
    const batch2b = await ownerCaller.pay({
      id: runId,
      itemIds: [Number(byEmp.get(104)!.id)],
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
      clientRequestId: "t6-batch-cash-treasury-104",
    });
    expect(batch2b.status).toBe("paid");
    const p104 = (batch2b.employeePaymentSnapshots ?? []).find((p) => p.active && p.employeeId === 104)!;
    expect(p104).toMatchObject({
      amount: "480250.00",
      entitlementSettled: "480190.00",
      signedDifference: "60.00",
      classification: "ROUNDING_DIFF",
      paymentMethod: "CASH",
    });

    // Return Card Employee 101's salary via CARD -> run reopens to "approved", obligation restored
    const retCard = await returnSalaryPayment(
      {
        accountingEventId: p101.eventId,
        reason: "إعادة دفعة بطاقة مرفوضة من المصرف",
        returnedAt: "2026-08-31",
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "RET-CARD-101",
      },
      OWNER,
    );
    expect(retCard.replayed).toBe(false);
    const afterCardRet = await getRun(runId);
    expect(afterCardRet?.status).toBe("approved");

    // Statutory Tax Remittance paid via DRAWER + shiftId and returned via DRAWER + shiftId
    const remitCreated = await createRemittanceRequest(
      {
        kind: "INCOME_TAX",
        payingBranchId: 1,
        amount: "1234.00",
        authorityName: "الهيئة العامة للضرائب",
        referenceNumber: "TAX-BOOK-88",
        supportingDocumentUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        clientRequestId: "t6-remit-create-1",
      },
      HR_MGR_B1,
    );
    await approveRemittanceRequest(Number(remitCreated.id), OWNER);
    const remitPaid = await payRemittanceRequest(
      {
        requestId: Number(remitCreated.id),
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 102,
        paymentDate: "2026-08-31",
      },
      OWNER,
    );
    expect(remitPaid.replayed).toBe(false);
    expect((await withTx((tx) => computeDrawerCashBalance(tx, 102, "1000000.00"))).toFixed(2)).toBe("455766.00");

    const remitReturned = await returnRemittance(
      Number(remitCreated.id),
      "إعادة مبلغ ضريبة لتصحيح رقم الكتاب",
      OWNER,
      {
        returnedAt: "2026-08-31",
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 102,
      },
    );
    expect(remitReturned.replayed).toBe(false);
    expect((await withTx((tx) => computeDrawerCashBalance(tx, 102, "1000000.00"))).toFixed(2)).toBe("457000.00");

    const shadowRecon = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    expect(shadowRecon.ok).toBe(true);
    expect(shadowRecon.drift).toBe("0.00");
    const gate = await canActivate();
    expect(gate.voucherCategoryMappingIssueCount).toBe(0);
    expect(gate.gapCount).toBe(0);
    expect(gate.drift).toBe("0.00");
  });

  it("2. defers 1-month installment on INSTALLMENT_LOAN (blocking SALARY_ADVANCE & self-dealing) and immediately syncs draft payroll item", async () => {
    await db().insert(s.employees).values([
      {
        id: 201,
        userId: 11,
        branchId: 1,
        firstName: "كرم",
        lastName: "المقسط",
        payType: "monthly",
        salary: "1500000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 202,
        userId: 3, // linked to HR_MGR_B1 to test self-dealing ban!
        branchId: 1,
        firstName: "مدير",
        lastName: "نفسه",
        payType: "monthly",
        salary: "1800000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    // Grant 3-month INSTALLMENT_LOAN (600,000 -> 200,000/mo) and monthly SALARY_ADVANCE (100,000) to emp 201
    const loanRes = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 201,
        branchId: 1,
        amount: "600000.00",
        installmentsCount: 3,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-loan-201",
      },
      "payroll.advanceGrant",
    );
    const salAdvRes = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 201,
        branchId: 1,
        amount: "100000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-saladv-201",
      },
      "payroll.advanceGrant",
    );
    const selfLoanRes = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 202,
        branchId: 1,
        amount: "450000.00",
        installmentsCount: 3,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-loan-202",
      },
      "payroll.advanceGrant",
    );

    const draft = await generatePayroll("2026-08", OWNER);
    const itemBefore = (draft!.items ?? []).find((i) => Number(i.employeeId) === 201)!;
    expect(itemBefore.advanceDeduction).toBe("300000.00");
    expect(itemBefore.net).toBe("1200000.00");

    const hrCaller = makeCaller({
      id: 3,
      name: "مدير الموارد",
      role: "manager",
      branchId: 1,
      isOwner: false,
    });

    // Monthly SALARY_ADVANCE cannot be deferred (Decision 1)
    await expect(
      hrCaller.deferInstallment({
        advanceId: Number(salAdvRes.advanceId),
        period: "2026-08",
        reason: "محاولة تأجيل سلفة راتب شهرية",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Self-dealing ban: HR_MGR_B1 cannot defer their own loan!
    await expect(
      hrCaller.deferInstallment({
        advanceId: Number(selfLoanRes.advanceId),
        period: "2026-08",
        reason: "محاولة تأجيل قرض شخصي للمنفذ",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Deferring emp 201's INSTALLMENT_LOAN for 2026-08 succeeds, logs audit, and recomputes draft item immediately!
    const deferred = await hrCaller.deferInstallment({
      advanceId: Number(loanRes.advanceId),
      period: "2026-08",
      reason: "ظرف عائلي طارئ موثق بطلب رسمي",
    });
    expect(deferred.deferredForPeriod).toBe("2026-08");

    const updatedRun = await getRun(Number(draft!.id));
    const itemAfter = updatedRun!.items.find((i) => Number(i.employeeId) === 201)!;
    expect(itemAfter.advanceDeduction).toBe("100000.00");
    expect(itemAfter.net).toBe("1400000.00");

    const audits = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "payroll.deferInstallment"));
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it("3. handles uncovered monthly SALARY_ADVANCE shortfall carryover at approveRun (CARRYOVER_OUT + child OTHER_DEDUCTION) and reverses cleanly on reopenRun & reversePayrollItemTx", async () => {
    await db().insert(s.employees).values([
      {
        id: 301,
        userId: 11,
        branchId: 1,
        firstName: "حيدر",
        lastName: "العاجز",
        payType: "monthly",
        salary: "500000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 302,
        userId: 12,
        branchId: 1,
        firstName: "سمير",
        lastName: "الكامل",
        payType: "monthly",
        salary: "600000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    // Grant 300,000 SALARY_ADVANCE to emp 301 for 2026-08
    const advGrant = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 301,
        branchId: 1,
        amount: "300000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-shortfall-adv-301",
      },
      "payroll.advanceGrant",
    );
    const origAdvId = Number(advGrant.advanceId);

    const draft = await generatePayroll("2026-08", OWNER);
    const runId = Number(draft!.id);
    const item301 = (draft!.items ?? []).find((i) => Number(i.employeeId) === 301)!;

    await updateItem(
      Number(item301.id),
      { deductions: "500000.00", note: "خصم إجازة غير مدفوعة 320 ألف" },
      OWNER,
    );
    await cancelRun(runId, OWNER, "إعادة التوليد مع الإجازة");
    await db().insert(s.leaveRequests).values({
      employeeId: 301,
      leaveType: "unpaid",
      paid: false,
      fromDate: "2026-08-01",
      toDate: "2026-08-20",
      days: 20,
      status: "approved",
      decidedBy: 1,
      decidedAt: new Date("2026-08-01T08:00:00Z"),
    });
    const draftWithShortfall = await generatePayroll("2026-08", OWNER);
    const shortfallRunId = Number(draftWithShortfall!.id);
    const preApproveView = await getRun(shortfallRunId);
    const sfItem301 = preApproveView!.items.find((i) => Number(i.employeeId) === 301)!;
    // With 20 days unpaid leave out of ~30, earned gross < 300,000, so uncoveredShortfall > 0!
    const coveredAmt = sfItem301.advanceDeduction;
    expect(Number(coveredAmt)).toBeLessThan(300000);
    expect(preApproveView!.uncoveredSalaryAdvances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          advanceId: origAdvId,
          employeeId: 301,
        }),
      ]),
    );

    // 1) Default approveRun WITHOUT carryOverUncoveredAdvances MUST reject with structured shortfall details
    await expect(approveRun(shortfallRunId, OWNER)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // 2) Short statementNote (< 10 chars) MUST reject with BAD_REQUEST
    await expect(
      approveRun(shortfallRunId, OWNER, {
        carryOverUncoveredAdvances: [
          { advanceId: origAdvId, employeeId: 301, statementNote: "قصير" },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 3) Non-owner MUST reject with FORBIDDEN
    await expect(
      approveRun(shortfallRunId, HR_MGR_B1, {
        carryOverUncoveredAdvances: [
          {
            advanceId: origAdvId,
            employeeId: 301,
            statementNote: "تحويل عجز السلفة الشهرية بقرار موثق",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 4) Owner with statementNote >= 10 chars succeeds!
    const approved = await approveRun(shortfallRunId, OWNER, {
      carryOverUncoveredAdvances: [
        {
          advanceId: origAdvId,
          employeeId: 301,
          statementNote: "تحويل الرصيد العاجز من سلفة أغسطس بسبب إجازة بدون راتب",
        },
      ],
    });
    expect(approved.status).toBe("approved");

    const [origAfterApprove] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, origAdvId));
    expect(origAfterApprove).toMatchObject({
      remaining: "0.00",
      status: "SETTLED",
    });

    const settlements = await db()
      .select()
      .from(s.advanceSettlements)
      .where(eq(s.advanceSettlements.advanceId, origAdvId))
      .orderBy(asc(s.advanceSettlements.id));
    expect(settlements.some((st) => st.direction === "CARRYOVER_OUT")).toBe(true);

    const [childAdv] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.originAdvanceId, origAdvId));
    expect(childAdv).toBeDefined();
    expect(childAdv).toMatchObject({
      employeeId: 301,
      branchId: 1,
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      originAdvanceId: origAdvId,
      note: "تحويل الرصيد العاجز من سلفة أغسطس بسبب إجازة بدون راتب",
    });

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const bsShadow = await getFinancialPosition({ asOf: "2026-08-31", verify: false });
    expect(bsShadow.employeeAdvanceReceivable).toBe(childAdv.remaining);
    // Also verify historical asOf subledger reconstruction when journal mode is OFF (CARRYOVER_OUT SQL branch)
    await db().update(s.doubleEntrySettings).set({ mode: "OFF" }).where(eq(s.doubleEntrySettings.id, 1));
    const bsOff = await getFinancialPosition({ asOf: "2026-08-31", verify: false });
    expect(bsOff.employeeAdvanceReceivable).toBe(childAdv.remaining);
    await db().update(s.doubleEntrySettings).set({ mode: "SHADOW" }).where(eq(s.doubleEntrySettings.id, 1));

    // 5) Reopen run (`cancelRun`) cleanly reverses APPLY + CARRYOVER_OUT + cancels child OTHER_DEDUCTION!
    await cancelRun(shortfallRunId, OWNER, "إعادة فتح لاختبار عكس ترحيل العجز");
    const [origAfterReopen] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, origAdvId));
    expect(origAfterReopen).toMatchObject({
      remaining: "300000.00",
      status: "ACTIVE",
    });
    const [childAfterReopen] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, childAdv.id));
    expect(childAfterReopen).toMatchObject({
      remaining: "0.00",
      status: "CANCELLED",
    });
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // 6) Re-approve with carryover, then reverse single item via reversePayrollItemTx -> restores original 300,000!
    await approveRun(shortfallRunId, OWNER, {
      carryOverUncoveredAdvances: [
        {
          advanceId: origAdvId,
          employeeId: 301,
          statementNote: "إعادة اعتماد مع ترحيل العجز لاختبار العكس الفردي",
        },
      ],
    });
    const revItemRes = await withTx((tx) =>
      reversePayrollItemTx(
        tx,
        {
          runId: shortfallRunId,
          itemId: Number(sfItem301.id),
          mode: "CASH_RETURNED",
          reason: "عكس بند فردي مع استعادة السلفة المرحلة",
          returnedAt: "2026-08-31",
          clientRequestId: "t6-rev-item-carryover-301",
        },
        OWNER,
      ),
    );
    expect(revItemRes.mode).toBe("UNPAID_ACCRUAL_REVERSAL");
    const [origAfterItemRev] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, origAdvId));
    expect(origAfterItemRev).toMatchObject({
      remaining: "300000.00",
      status: "ACTIVE",
    });
    expect(await reconcileEmployeeAdvances()).toEqual([]);
  });

  it("4. posts symmetric INTERBRANCH_CLEARING entries on cross-branch advance recovery (Branch 1 -> Branch 2) and reverses symmetrically on reopenRun & reversePayrollItemTx with 0.00 drift", async () => {
    await db().insert(s.employees).values([
      {
        id: 401,
        userId: 11,
        branchId: 1, // Starts in Branch 1!
        firstName: "طارق",
        lastName: "المنقول",
        payType: "monthly",
        salary: "900000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 402,
        userId: 12,
        branchId: 2,
        firstName: "لبنى",
        lastName: "المبيعات",
        payType: "monthly",
        salary: "700000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    // Employee 401 takes 250,000 advance in Branch 1
    const advB1 = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 401,
        branchId: 1,
        amount: "250000.00",
        installmentsCount: 1,
        paymentMethod: "TRANSFER",
        referenceNumber: "BNK-ADV-B1-401",
        clientRequestId: "t6-ib-adv-401",
      },
      "payroll.advanceGrant",
    );
    const [createdAdvB1] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, Number(advB1.advanceId)));
    expect(createdAdvB1.branchId).toBe(1);

    // Employee 401 transfers to Branch 2 before August payroll!
    await db()
      .update(s.employees)
      .set({ branchId: 2 })
      .where(eq(s.employees.id, 401));

    const draft = await generatePayroll("2026-08", OWNER_B2);
    const runId = Number(draft!.id);
    await approveRun(runId, OWNER);

    // Check Branch 1 & Branch 2 double-entry + operational reconciliations after approveRun!
    const reconB1Approve = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    const reconB2Approve = await reconcileDoubleEntry({ month: "2026-08", branchId: 2 });
    expect(reconB1Approve.ok).toBe(true);
    expect(reconB1Approve.drift).toBe("0.00");
    expect(reconB2Approve.ok).toBe(true);
    expect(reconB2Approve.drift).toBe("0.00");

    // In Branch 1: EMPLOYEE_ADVANCES must be 0.00 (250k grant - 250k IB credit) and INTERBRANCH_CLEARING = +250,000.00!
    expect(reconB1Approve.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual ?? "0.00").toBe("0.00");
    expect(reconB1Approve.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual).toBe("250000.00");

    // In Branch 2: EMPLOYEE_ADVANCES must not be negative (0.00) and INTERBRANCH_CLEARING = -250,000.00!
    expect(reconB2Approve.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual ?? "0.00").toBe("0.00");
    expect(reconB2Approve.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual).toBe("-250000.00");

    expect(await reconcileEmployeeAdvances()).toEqual([]);
    const opReconApprove = await reconcileDoubleEntryOperational({ asOf: "2026-08-31" });
    const empAdvBranchDrifts = opReconApprove.branchRows.filter(
      (r) => r.role === "EMPLOYEE_ADVANCES" && !r.matches,
    );
    expect(empAdvBranchDrifts).toEqual([]);

    // Reopen run (`cancelRun`) -> reverses BOTH Branch 2 and Branch 1 entries symmetrically!
    await cancelRun(runId, OWNER, "عكس استحقاق لاختبار مقاصة الفروع");
    const reconB1Reopen = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    const reconB2Reopen = await reconcileDoubleEntry({ month: "2026-08", branchId: 2 });
    expect(reconB1Reopen.ok).toBe(true);
    expect(reconB2Reopen.ok).toBe(true);
    expect(reconB1Reopen.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual).toBe("250000.00");
    expect(reconB1Reopen.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual ?? "0.00").toBe("0.00");
    expect(reconB2Reopen.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual ?? "0.00").toBe("0.00");
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    // Re-approve, pay via TRANSFER, and test CONVERT_TO_RECEIVABLE single-item reversal across branches!
    const reapproved = await approveRun(runId, OWNER);
    const item401 = (reapproved.items ?? []).find((i) => Number(i.employeeId) === 401)!;
    await payRun(runId, OWNER, {
      paymentMethod: "TRANSFER",
      referenceNumber: "BNK-PAY-AUG",
      paymentDate: "2026-08-31",
    });

    await withTx((tx) =>
      reversePayrollItemTx(
        tx,
        {
          runId,
          itemId: Number(item401.id),
          mode: "CONVERT_TO_RECEIVABLE",
          reason: "تحويل راتب مدفوع إلى ذمة موظف مع عكس مقاصة الفرع الأصلي",
          returnedAt: "2026-08-31",
          clientRequestId: "t6-ib-item-rev-receivable-401",
        },
        OWNER,
      ),
    );

    const reconB1AfterItemRev = await reconcileDoubleEntry({ month: "2026-08", branchId: 1 });
    const reconB2AfterItemRev = await reconcileDoubleEntry({ month: "2026-08", branchId: 2 });
    expect(reconB1AfterItemRev.ok).toBe(true);
    expect(reconB2AfterItemRev.ok).toBe(true);
    // Branch 1 restored its 250,000 advance; Branch 2 holds the new 650,000 net receivable; INTERBRANCH_CLEARING = 0.00 in both!
    expect(reconB1AfterItemRev.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual).toBe("250000.00");
    expect(reconB1AfterItemRev.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual ?? "0.00").toBe("0.00");
    expect(reconB2AfterItemRev.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual).toBe("650000.00");
    expect(reconB2AfterItemRev.roles.find((r) => r.role === "INTERBRANCH_CLEARING")?.actual ?? "0.00").toBe("0.00");
    expect(await reconcileEmployeeAdvances()).toEqual([]);

    const opReconFinal = await reconcileDoubleEntryOperational({ asOf: "2026-08-31" });
    expect(
      opReconFinal.branchRows.filter((r) => r.role === "EMPLOYEE_ADVANCES" && !r.matches),
    ).toEqual([]);
  });
});
