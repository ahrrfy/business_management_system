import { and, asc, eq, sql } from "drizzle-orm";
import { MySql2PreparedQuery } from "drizzle-orm/mysql2/session";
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

  it("5a. enforces Global Total Lock Order (monthCloseSequence/branches -> cash source + cashDailyReconciliations -> users FOR SHARE -> domain rows) and rejects stray shiftId/cashBucket", async () => {
    async function captureLocks<T>(fn: () => Promise<T>): Promise<{ result: T; locks: string[] }> {
      const locks: string[] = [];
      const origExecute = MySql2PreparedQuery.prototype.execute;
      const spy = vi
        .spyOn(MySql2PreparedQuery.prototype, "execute")
        .mockImplementation(async function (
          this: typeof MySql2PreparedQuery.prototype,
          values,
        ) {
          const querySql = (this as unknown as { query: { sql: string } }).query.sql;
          const lower = querySql.toLowerCase();
          const mode = lower.includes("for update")
            ? "update"
            : lower.includes("for share")
              ? "share"
              : null;
          if (mode) {
            const fromMatch = querySql.match(/from\s+`([^`]+)`/i);
            if (fromMatch?.[1]) {
              locks.push(`${fromMatch[1]}:${mode}`);
            }
          }
          return origExecute.call(this, values);
        });
      try {
        const result = await fn();
        return { result, locks };
      } finally {
        spy.mockRestore();
      }
    }

    await db().insert(s.employees).values([
      {
        id: 501,
        userId: 11,
        branchId: 1,
        firstName: "رامي",
        lastName: "الدرج",
        payType: "monthly",
        salary: "500000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 502,
        userId: 12,
        branchId: 1,
        firstName: "سلمى",
        lastName: "الخزينة",
        payType: "monthly",
        salary: "750000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);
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

    const draft = await generatePayroll("2026-08", OWNER);
    const runId = Number(draft!.id);
    const approved = await approveRun(runId, OWNER);
    const item501 = (approved.items ?? []).find((i) => Number(i.employeeId) === 501)!;
    const item502 = (approved.items ?? []).find((i) => Number(i.employeeId) === 502)!;

    // Stray shiftId / cashBucket must reject cleanly with BAD_REQUEST
    await expect(
      payRun(runId, OWNER, {
        itemIds: [Number(item501.id)],
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: 102,
        paymentDate: "2026-08-31",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      payRun(runId, OWNER, {
        itemIds: [Number(item501.id)],
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "CARD-STRAY-SHIFT",
        shiftId: 102,
        paymentDate: "2026-08-31",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      payRun(runId, OWNER, {
        itemIds: [Number(item501.id)],
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "CARD-STRAY-BUCKET",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 1) payRun (CASH + DRAWER): branches:update -> shifts:update -> cashDailyReconciliations:update -> users:share -> employees:update -> payrollRuns:update -> payrollObligations:update
    const drawerPayTrace = await captureLocks(() =>
      payRun(runId, OWNER, {
        itemIds: [Number(item501.id)],
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 102,
        paymentDate: "2026-08-31",
        clientRequestId: "t6-lock-drawer-501",
      }),
    );
    const dp = drawerPayTrace.locks;
    expect(dp.indexOf("branches:update")).toBeGreaterThanOrEqual(0);
    expect(dp.indexOf("shifts:update")).toBeGreaterThan(dp.indexOf("branches:update"));
    expect(dp.indexOf("cashDailyReconciliations:update")).toBeGreaterThan(dp.indexOf("shifts:update"));
    expect(dp.indexOf("users:share")).toBeGreaterThan(dp.lastIndexOf("cashDailyReconciliations:update"));
    expect(dp.indexOf("employees:update")).toBeGreaterThan(dp.indexOf("users:share"));
    expect(dp.indexOf("payrollRuns:update")).toBeGreaterThan(dp.indexOf("employees:update"));
    expect(dp.indexOf("payrollObligations:update")).toBeGreaterThan(dp.indexOf("payrollRuns:update"));

    // 2) payRun (CASH + TREASURY): branches:update -> cashDailyReconciliations:update -> users:share -> employees:update -> payrollRuns:update -> payrollObligations:update
    const treasuryPayTrace = await captureLocks(() =>
      payRun(runId, OWNER, {
        itemIds: [Number(item502.id)],
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
        clientRequestId: "t6-lock-treasury-502",
      }),
    );
    const tp = treasuryPayTrace.locks;
    expect(tp.indexOf("branches:update")).toBeGreaterThanOrEqual(0);
    expect(tp.indexOf("cashDailyReconciliations:update")).toBeGreaterThan(tp.indexOf("branches:update"));
    expect(tp.indexOf("users:share")).toBeGreaterThan(tp.lastIndexOf("cashDailyReconciliations:update"));
    expect(tp.indexOf("employees:update")).toBeGreaterThan(tp.indexOf("users:share"));

    // 3) returnSalaryPayment (CASH + DRAWER): branches:update -> shifts:update -> cashDailyReconciliations:update -> users:share -> payrollAccountingEvents:update
    const p501Snap = (drawerPayTrace.result.employeePaymentSnapshots ?? []).find(
      (p) => p.active && p.employeeId === 501,
    )!;
    await expect(
      returnSalaryPayment(
        {
          accountingEventId: p501Snap.eventId,
          reason: "رفض وردية شاردة مع خزينة",
          returnedAt: "2026-08-31",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          shiftId: 102,
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const salReturnTrace = await captureLocks(() =>
      returnSalaryPayment(
        {
          accountingEventId: p501Snap.eventId,
          reason: "اختبار ترتيب الأقفال عند إعادة الراتب",
          returnedAt: "2026-08-31",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 102,
        },
        OWNER,
      ),
    );
    const sr = salReturnTrace.locks;
    expect(sr.indexOf("branches:update")).toBeGreaterThanOrEqual(0);
    expect(sr.indexOf("shifts:update")).toBeGreaterThan(sr.indexOf("branches:update"));
    expect(sr.indexOf("cashDailyReconciliations:update")).toBeGreaterThan(sr.indexOf("shifts:update"));
    expect(sr.indexOf("users:share")).toBeGreaterThan(sr.lastIndexOf("cashDailyReconciliations:update"));
    expect(sr.indexOf("payrollAccountingEvents:update")).toBeGreaterThan(sr.indexOf("users:share"));

    // 4) returnRemittance (CASH + DRAWER & CASH + TREASURY): CashSource -> users:share -> payrollRemittanceRequests:update
    const remit1 = await createRemittanceRequest(
      {
        kind: "INCOME_TAX",
        payingBranchId: 1,
        amount: "2000.00",
        authorityName: "الهيئة العامة للضرائب",
        referenceNumber: "TAX-LOCK-1",
        supportingDocumentUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        clientRequestId: "t6-remit-lock-1",
      },
      HR_MGR_B1,
    );
    await approveRemittanceRequest(Number(remit1.id), OWNER);
    await payRemittanceRequest(
      {
        requestId: Number(remit1.id),
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 102,
        paymentDate: "2026-08-31",
      },
      OWNER,
    );
    const remitRetDrawerTrace = await captureLocks(() =>
      returnRemittance(
        Number(remit1.id),
        "إعادة تحويل للدرج مع فحص ترتيب الأقفال",
        OWNER,
        {
          returnedAt: "2026-08-31",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 102,
        },
      ),
    );
    const rrd = remitRetDrawerTrace.locks;
    expect(rrd.indexOf("branches:update")).toBeGreaterThanOrEqual(0);
    expect(rrd.indexOf("shifts:update")).toBeGreaterThan(rrd.indexOf("branches:update"));
    expect(rrd.indexOf("cashDailyReconciliations:update")).toBeGreaterThan(rrd.indexOf("shifts:update"));
    expect(rrd.indexOf("users:share")).toBeGreaterThan(rrd.lastIndexOf("cashDailyReconciliations:update"));
    expect(rrd.indexOf("payrollRemittanceRequests:update")).toBeGreaterThan(rrd.indexOf("users:share"));

    const remit2 = await createRemittanceRequest(
      {
        kind: "INCOME_TAX",
        payingBranchId: 1,
        amount: "2000.00",
        authorityName: "الهيئة العامة للضرائب",
        referenceNumber: "TAX-LOCK-2",
        supportingDocumentUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        clientRequestId: "t6-remit-lock-2",
      },
      HR_MGR_B1,
    );
    await approveRemittanceRequest(Number(remit2.id), OWNER);
    await payRemittanceRequest(
      {
        requestId: Number(remit2.id),
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
      },
      OWNER,
    );
    const remitRetTreasuryTrace = await captureLocks(() =>
      returnRemittance(
        Number(remit2.id),
        "إعادة تحويل للخزينة مع فحص ترتيب الأقفال",
        OWNER,
        {
          returnedAt: "2026-08-31",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
        },
      ),
    );
    const rrt = remitRetTreasuryTrace.locks;
    expect(rrt.indexOf("branches:update")).toBeGreaterThanOrEqual(0);
    expect(rrt.indexOf("cashDailyReconciliations:update")).toBeGreaterThan(rrt.indexOf("branches:update"));
    expect(rrt.indexOf("users:share")).toBeGreaterThan(rrt.lastIndexOf("cashDailyReconciliations:update"));
    expect(rrt.indexOf("payrollRemittanceRequests:update")).toBeGreaterThan(rrt.indexOf("users:share"));
  });

  it("5b. rejects zero-net itemIds no-op payouts on approved runs (preserving spot bonus state) and blocks fresh or partial payRun calls on already-paid runs", async () => {
    await db().insert(s.employees).values([
      {
        id: 511,
        userId: 11,
        branchId: 1,
        firstName: "عادل",
        lastName: "الموجب",
        payType: "monthly",
        salary: "500000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
      {
        id: 512,
        userId: 15,
        branchId: 1,
        firstName: "مازن",
        lastName: "الصفري",
        payType: "monthly",
        salary: "250000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    // Add APPROVED PAYROLL_ADDITION spot bonus (50,000) to emp 512 + 300,000 SALARY_ADVANCE => net = 0.00
    await db().insert(s.employeeSpotBonuses).values({
      employeeId: 512,
      branchId: 1,
      amount: "50000.00",
      reason: "مكافأة أداء تضاف للمسيّر",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: 1,
      approvedById: 1,
      approvedAt: new Date("2026-08-15T10:00:00Z"),
    });
    await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 512,
        branchId: 1,
        amount: "300000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-adv-512-zero",
      },
      "payroll.advanceGrant",
    );

    const draft = await generatePayroll("2026-08", OWNER);
    const runId = Number(draft!.id);
    const approved = await approveRun(runId, OWNER);
    const item511 = (approved.items ?? []).find((i) => Number(i.employeeId) === 511)!;
    const zeroNetItem512 = (approved.items ?? []).find((i) => Number(i.employeeId) === 512)!;
    expect(zeroNetItem512.net).toBe("0.00");

    // 1) Passing itemIds: [zeroNetItemId] on an approved run MUST reject and MUST NOT mark spot bonus PAID
    await expect(
      payRun(runId, OWNER, {
        itemIds: [Number(zeroNetItem512.id)],
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
        clientRequestId: "t6-noop-zero-net",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const [bonusAfterRejectedNoop] = await db()
      .select()
      .from(s.employeeSpotBonuses)
      .where(eq(s.employeeSpotBonuses.employeeId, 512));
    expect(bonusAfterRejectedNoop.status).toBe("APPROVED");

    // 2) Pay positive-net employee 511 -> run closes as "paid"
    await payRun(runId, OWNER, {
      itemIds: [Number(item511.id)],
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
      clientRequestId: "t6-pay-511-close",
    });
    const [paidRunRowBefore] = await db()
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    expect(paidRunRowBefore.status).toBe("paid");
    const originalPaidAtMs = paidRunRowBefore.paidAt?.getTime();

    // Advance clock to detect any accidental paidAt/paidBy overwrite
    vi.setSystemTime(new Date("2026-08-31T11:30:00.000Z"));

    await expect(
      payRun(runId, OWNER_B2, {
        itemIds: [Number(zeroNetItem512.id)],
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
        clientRequestId: "t6-zero-net-on-paid-run",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      payRun(runId, OWNER_B2, {
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: "2026-08-31",
        clientRequestId: "t6-fresh-req-on-paid-run",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const [paidRunRowAfter] = await db()
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    expect(paidRunRowAfter.paidAt?.getTime()).toBe(originalPaidAtMs);
    expect(paidRunRowAfter.paidBy).toBe(1);
  });

  it("5c. reports exact pre-settlement advanceAmount, advanceRemaining, and coveredAmount in approveRun shortfall cause after partial manual repayment", async () => {
    await db().insert(s.employees).values([
      {
        id: 521,
        userId: 11,
        branchId: 1,
        firstName: "حسام",
        lastName: "السداد",
        payType: "monthly",
        salary: "500000.00",
        allowances: "0.00",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);

    const advGrant = await loanSvc.requestAndDisburseEmployeeLoan(
      OWNER,
      {
        employeeId: 521,
        branchId: 1,
        amount: "300000.00",
        installmentsCount: 1,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t6-shortfall-repay-521",
      },
      "payroll.advanceGrant",
    );
    const advId = Number(advGrant.advanceId);

    // Manually repay 50,000 IQD before generating payroll -> remaining = 250,000.00
    const hrCaller = makeCaller({
      id: 3,
      name: "مدير الموارد",
      role: "manager",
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
    const repayReq = await hrCaller.requestAdvanceRepayment({
      employeeId: 521,
      branchId: 1,
      targetAdvanceId: advId,
      amount: "50000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      transactionDate: "2026-08-20",
      evidenceNote: "سداد نقدي جزئي من سلفة الشهر قبل الرواتب",
      clientRequestId: "t6-partial-repay-50k",
    });
    await ownerCaller.approveAdvanceRepayment({ id: Number(repayReq.id) });

    const [advAfterPartialRepay] = await db()
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, advId));
    expect(advAfterPartialRepay.remaining).toBe("250000.00");

    // 20 days unpaid leave so absorbable wage < 250,000.00
    await db().insert(s.leaveRequests).values({
      employeeId: 521,
      leaveType: "unpaid",
      paid: false,
      fromDate: "2026-08-01",
      toDate: "2026-08-20",
      days: 20,
      status: "approved",
      decidedBy: 1,
      decidedAt: new Date("2026-08-01T08:00:00Z"),
    });

    const draft = await generatePayroll("2026-08", OWNER);
    const runId = Number(draft!.id);
    const runView = await getRun(runId);
    const sfItem = runView!.items.find((i) => Number(i.employeeId) === 521)!;
    expect(runView!.uncoveredSalaryAdvances).toHaveLength(1);
    expect(runView!.uncoveredSalaryAdvances[0]).toMatchObject({
      advanceId: advId,
      employeeId: 521,
      advanceAmount: "300000.00",
      advanceRemaining: "250000.00",
      coveredAmount: sfItem.advanceDeduction,
    });

    let thrownError: unknown = null;
    try {
      await approveRun(runId, OWNER);
    } catch (err) {
      thrownError = err;
    }
    expect(thrownError).toMatchObject({ code: "PRECONDITION_FAILED" });
    const cause = (thrownError as { cause?: { uncoveredSalaryAdvances?: unknown[] } }).cause;
    expect(cause?.uncoveredSalaryAdvances).toEqual(runView!.uncoveredSalaryAdvances);
  });

  it("5d. rejects CARD replay with CONFLICT when cardLastFour mismatches across payRun, payRemittanceRequest, and returnRemittance", async () => {
    await db().insert(s.employees).values([
      {
        id: 531,
        userId: 11,
        branchId: 1,
        firstName: "دانا",
        lastName: "البطاقة",
        payType: "monthly",
        salary: "800000.00",
        allowances: "0.00",
        preferredPayoutMethod: "CARD",
        attendanceExempt: true,
        hireDate: "2024-01-01",
        employmentStatus: "active",
        isActive: true,
      },
    ]);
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

    const draft = await generatePayroll("2026-08", OWNER);
    const runId = Number(draft!.id);
    await approveRun(runId, OWNER);

    // 1) Whole-run payRun CARD replay verification (assertSalaryRetry)
    await payRun(runId, OWNER, {
      paymentMethod: "CARD",
      cardLastFour: "4821",
      referenceNumber: "BATCH-POS-77",
      paymentDate: "2026-08-31",
    });
    const payReplayOk = await payRun(runId, OWNER, {
      paymentMethod: "CARD",
      cardLastFour: "4821",
      referenceNumber: "BATCH-POS-77",
      paymentDate: "2026-08-31",
    });
    expect(payReplayOk.replayed).toBe(true);

    await expect(
      payRun(runId, OWNER, {
        paymentMethod: "CARD",
        cardLastFour: "9999",
        referenceNumber: "BATCH-POS-77",
        paymentDate: "2026-08-31",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 2) payRemittanceRequest CARD replay verification
    const remit = await createRemittanceRequest(
      {
        kind: "INCOME_TAX",
        payingBranchId: 1,
        amount: "5000.00",
        authorityName: "الهيئة العامة للضرائب",
        referenceNumber: "TAX-CARD-77",
        supportingDocumentUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        clientRequestId: "t6-remit-card-77",
      },
      HR_MGR_B1,
    );
    await approveRemittanceRequest(Number(remit.id), OWNER);
    await payRemittanceRequest(
      {
        requestId: Number(remit.id),
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "REMIT-POS-77",
        paymentDate: "2026-08-31",
      },
      OWNER,
    );
    const remitPayReplayOk = await payRemittanceRequest(
      {
        requestId: Number(remit.id),
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "REMIT-POS-77",
        paymentDate: "2026-08-31",
      },
      OWNER,
    );
    expect(remitPayReplayOk.replayed).toBe(true);

    await expect(
      payRemittanceRequest(
        {
          requestId: Number(remit.id),
          paymentMethod: "CARD",
          cardLastFour: "9999",
          referenceNumber: "REMIT-POS-77",
          paymentDate: "2026-08-31",
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 3) returnRemittance CARD replay verification
    await returnRemittance(
      Number(remit.id),
      "إعادة تحويل بطاقة لاختبار تطابق آخر 4 أرقام",
      OWNER,
      {
        returnedAt: "2026-08-31",
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "REMIT-RET-77",
      },
    );
    const remitRetReplayOk = await returnRemittance(
      Number(remit.id),
      "إعادة تحويل بطاقة لاختبار تطابق آخر 4 أرقام",
      OWNER,
      {
        returnedAt: "2026-08-31",
        paymentMethod: "CARD",
        cardLastFour: "4821",
        referenceNumber: "REMIT-RET-77",
      },
    );
    expect(remitRetReplayOk.replayed).toBe(true);

    await expect(
      returnRemittance(
        Number(remit.id),
        "إعادة تحويل بطاقة لاختبار تطابق آخر 4 أرقام",
        OWNER,
        {
          returnedAt: "2026-08-31",
          paymentMethod: "CARD",
          cardLastFour: "9999",
          referenceNumber: "REMIT-RET-77",
        },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
