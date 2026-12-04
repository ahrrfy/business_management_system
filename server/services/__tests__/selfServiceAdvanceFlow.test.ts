import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { payrollRouter } from "../../routers/payrollRouter";
import {
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
} from "../cash/cashAvailability";
import { generatePayroll } from "../payroll/generate";
import { approveRun } from "../payroll/lifecycle";
import { getRun } from "../payroll/queries";
import { payRun } from "../payroll/settlement";
import {
  reconcileDoubleEntry,
  reconcileEmployeeAdvances,
} from "../reconcileService";
import { type Actor, withTx } from "../tx";
import { isCanonicalSystemPaymentRequest, parseSystemPaymentRequest } from "../voucher/create";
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
      openId: `t7-u-${user.id}`,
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
    {
      id: 1,
      openId: "t7-owner-1",
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 3,
      openId: "t7-hr-mgr",
      name: "مدير الموارد",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.payroll.approveAndDisburseAdvanceRequest": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
        },
      },
    },
    {
      id: 4,
      openId: "t7-cashier-b1",
      name: "كاشير الفرع",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 11,
      openId: "t7-emp-card",
      name: "رامي العبيدي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 12,
      openId: "t7-emp-cash",
      name: "نور الجبوري",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
  ]);

  await runner.insert(s.employees).values([
    {
      id: 101,
      userId: 11,
      branchId: 1,
      firstName: "رامي",
      lastName: "العبيدي",
      payType: "monthly",
      salary: "3000000.00",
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
      firstName: "نور",
      lastName: "الجبوري",
      payType: "monthly",
      salary: "1800000.00",
      allowances: "0.00",
      preferredPayoutMethod: "CASH",
      attendanceExempt: true,
      hireDate: "2024-01-01",
      employmentStatus: "active",
      isActive: true,
    },
    {
      id: 103,
      userId: 3,
      branchId: 1,
      firstName: "مدير",
      lastName: "الموارد",
      payType: "monthly",
      salary: "2400000.00",
      allowances: "0.00",
      preferredPayoutMethod: "CASH",
      attendanceExempt: true,
      hireDate: "2024-01-01",
      employmentStatus: "active",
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
    shadowCycleId: "t7-shadow-cycle",
  });

  // Pre-shadow treasury funding for Branch 1 (10,000,000 IQD)
  await runner.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    amount: "10000000.00",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TF-SEED-T7-B1",
    voucherDate: new Date("2025-12-31T00:00:00.000Z"),
    createdAt: new Date("2025-12-31T00:00:00.000Z"),
    executedAt: new Date("2025-12-31T00:00:00.000Z"),
    createdBy: 1,
    approvedBy: 1,
  });

  // Open shift 201 for HR Manager (userId 3, opening 900,000) & shift 202 for Cashier (userId 4, opening 700,000)
  await runner.insert(s.shifts).values([
    {
      id: 201,
      branchId: 1,
      userId: 3,
      openingBalance: "900000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:3:RETAIL",
    },
    {
      id: 202,
      branchId: 1,
      userId: 4,
      openingBalance: "700000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:4:RETAIL",
    },
  ]);
}

describe("Task 7: Employee Self-Service Advance Portal (/account) & 1-Click Atomic Approve-and-Disburse Queue", () => {
  const ownerCaller = () =>
    makeCaller({
      id: 1,
      name: "المالك الرئيسي",
      role: "admin",
      branchId: 1,
      isOwner: true,
    });
  const hrMgrCaller = () =>
    makeCaller({
      id: 3,
      name: "مدير الموارد",
      role: "manager",
      branchId: 1,
      isOwner: false,
    });
  const ramiCaller = () =>
    makeCaller({
      id: 11,
      name: "رامي العبيدي",
      role: "cashier",
      branchId: 1,
      isOwner: false,
    });
  const noorCaller = () =>
    makeCaller({
      id: 12,
      name: "نور الجبوري",
      role: "cashier",
      branchId: 1,
      isOwner: false,
    });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-20T09:00:00.000Z"));
    await resetAll();
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns linkedEmployee: null cleanly for non-employee accounts and submits zero-effect 2-field requestMyAdvance with capacity reservation & idempotency", async () => {
    // Owner has no linked employee record -> clean null dashboard, PRECONDITION_FAILED on submit
    const nonEmpDash = await ownerCaller().myAdvanceDashboard();
    expect(nonEmpDash.linkedEmployee).toBeNull();
    await expect(
      ownerCaller().requestMyAdvance({
        amount: "100000.00",
        reason: "اختبار حساب غير مرتبط",
        clientRequestId: "t7-non-emp-req",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Linked employee (Rami, salary 3,000,000, on 2026-08-20) views live dashboard
    const beforeDash = await ramiCaller().myAdvanceDashboard();
    expect(beforeDash.linkedEmployee).toMatchObject({
      id: 101,
      name: "رامي العبيدي",
      branchId: 1,
      preferredPayoutMethod: "CARD",
    });
    expect(beforeDash.capacity).not.toBeNull();
    expect(beforeDash.capacity?.period).toBe("2026-08");
    expect(Number(beforeDash.capacity?.availableCapacity ?? 0)).toBeGreaterThan(1_500_000);
    expect(beforeDash.capacity?.reservedPendingAmount).toBe("0.00");
    expect(beforeDash.activeAdvances).toEqual([]);
    expect(beforeDash.recentRequests).toEqual([]);

    const initialAvailable = Number(beforeDash.capacity!.availableCapacity);

    // Over-capacity request rejected cleanly
    await expect(
      ramiCaller().requestMyAdvance({
        amount: "2900000.00",
        reason: "مبلغ يتجاوز المكتسب حتى اليوم",
        clientRequestId: "t7-over-cap-1",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Valid 2-field self-service monthly advance request
    const created = await ramiCaller().requestMyAdvance({
      amount: "450000.00",
      reason: "التزام عائلي عاجل",
      clientRequestId: "t7-self-req-1",
    });
    expect(created).toMatchObject({
      status: "PENDING",
      payrollPeriod: "2026-08",
      installmentsCount: 1,
      monthlyDeduction: "450000.00",
      replayed: false,
    });

    // Zero financial or ledger side effects while PENDING
    const receiptsAfterReq = await db()
      .select()
      .from(s.receipts)
      .where(sql`${s.receipts.referenceNumber} <> 'TF-SEED-T7-B1'`);
    const entriesAfterReq = await db().select().from(s.accountingEntries);
    const advancesAfterReq = await db().select().from(s.employeeAdvances);
    expect(receiptsAfterReq).toHaveLength(0);
    expect(entriesAfterReq).toHaveLength(0);
    expect(advancesAfterReq).toHaveLength(0);

    // Audit log + in-app notifications written for Owner & HR Manager
    const audits = await db()
      .select()
      .from(s.auditLogs)
      .where(eq(s.auditLogs.action, "payroll.requestMyAdvance"));
    expect(audits).toHaveLength(1);

    const notifications = await db()
      .select()
      .from(s.appNotifications)
      .where(eq(s.appNotifications.entityId, created.id));
    const recipientIds = notifications.map((n) => Number(n.userId));
    expect(recipientIds).toEqual(expect.arrayContaining([1, 3]));
    expect(recipientIds).not.toContain(11);

    // Capacity immediately reserves 450,000.00
    const afterDash = await ramiCaller().myAdvanceDashboard();
    expect(afterDash.capacity?.reservedPendingAmount).toBe("450000.00");
    expect(Number(afterDash.capacity!.availableCapacity)).toBeCloseTo(
      initialAvailable - 450_000,
      2,
    );
    expect(afterDash.recentRequests).toHaveLength(1);
    expect(afterDash.recentRequests[0]).toMatchObject({
      id: created.id,
      amount: "450000.00",
      reason: "التزام عائلي عاجل",
      status: "PENDING",
      payrollPeriod: "2026-08",
    });

    // Idempotent replay with identical payload returns replayed: true
    const replayed = await ramiCaller().requestMyAdvance({
      amount: "450000.00",
      reason: "التزام عائلي عاجل",
      clientRequestId: "t7-self-req-1",
    });
    expect(replayed).toMatchObject({
      id: created.id,
      status: "PENDING",
      replayed: true,
    });

    // Conflicting payload on same clientRequestId -> CONFLICT
    await expect(
      ramiCaller().requestMyAdvance({
        amount: "500000.00",
        reason: "التزام عائلي عاجل",
        clientRequestId: "t7-self-req-1",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("enforces self-beneficiary, Maker-Checker, and rail/shift matrix on non-owner approveAndDisburseAdvanceRequest while allowing 1-click own-shift DRAWER disbursement", async () => {
    // 1) HR Manager (userId 3, employeeId 103) submits own self-service advance request -> cannot self-approve/disburse
    const mgrOwnReq = await hrMgrCaller().requestMyAdvance({
      amount: "200000.00",
      reason: "سلفة خاصة بمدير الموارد",
      clientRequestId: "t7-mgr-own-req",
    });
    await expect(
      hrMgrCaller().approveAndDisburseAdvanceRequest({
        id: mgrOwnReq.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 201,
        clientRequestId: "t7-mgr-self-disb",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2) HR Manager creates a request on behalf of Noor (employeeId 102) -> Maker-Checker blocks same manager from approving & disbursing it
    const mgrCreatedForNoor = await hrMgrCaller().advanceGrant({
      employeeId: 102,
      amount: "150000.00",
      note: "طلب أنشأه المدير لنور",
      clientRequestId: "t7-mgr-maker-noor",
    });
    await expect(
      hrMgrCaller().approveAndDisburseAdvanceRequest({
        id: mgrCreatedForNoor.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 201,
        clientRequestId: "t7-mgr-maker-disb",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 3) Noor (employeeId 102, userId 12) submits her own self-service request -> HR Manager IS a distinct checker!
    const noorReq = await noorCaller().requestMyAdvance({
      amount: "250000.00",
      reason: "مصاريف دراسية شهرية",
      clientRequestId: "t7-noor-self-req",
    });

    // Non-owner HR Manager blocked on TREASURY, CARD, and foreign Cashier shift (202)
    await expect(
      hrMgrCaller().approveAndDisburseAdvanceRequest({
        id: noorReq.id,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        clientRequestId: "t7-mgr-try-treasury",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      hrMgrCaller().approveAndDisburseAdvanceRequest({
        id: noorReq.id,
        paymentMethod: "CARD",
        cardLastFour: "1234",
        referenceNumber: "CARD-TRY-1",
        clientRequestId: "t7-mgr-try-card",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      hrMgrCaller().approveAndDisburseAdvanceRequest({
        id: noorReq.id,
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 202,
        clientRequestId: "t7-mgr-try-foreign-shift",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Non-owner HR Manager succeeds in 1 click via CASH + own open shift DRAWER (shift 201)!
    const disbursed = await hrMgrCaller().approveAndDisburseAdvanceRequest({
      id: noorReq.id,
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 201,
      clientRequestId: "t7-mgr-own-drawer-ok",
      note: "صرف نقدي فوري من درج الوردية",
    });
    expect(disbursed).toMatchObject({
      id: noorReq.id,
      status: "DISBURSED",
      replayed: false,
    });
    expect(disbursed.advanceId).toBeGreaterThan(0);
    expect(disbursed.receiptId).toBeGreaterThan(0);
    expect(disbursed.voucherNumber).toBeTruthy();

    // Drawer balance of shift 201 reduced from 900,000 to 650,000
    const drawerAfter = await withTx((tx) =>
      computeDrawerCashBalance(tx, 201, "900000.00"),
    );
    expect(drawerAfter.toFixed(2)).toBe("650000.00");

    // Canonical EMP-ADV v1 receipt + notification to Noor ("تم اعتماد وصرف سلفتك")
    const [receipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, disbursed.receiptId));
    expect(receipt).toMatchObject({
      direction: "OUT",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 201,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      amount: "250000.00",
    });
    const parsedSysReq = parseSystemPaymentRequest(receipt.internalNote);
    expect(parsedSysReq?.kind).toBe("EMPLOYEE_ADVANCE");
    expect(
      isCanonicalSystemPaymentRequest(parsedSysReq!, receipt.referenceNumber),
    ).toBe(true);

    const noorNotices = await db()
      .select()
      .from(s.appNotifications)
      .where(
        and(
          eq(s.appNotifications.userId, 12),
          eq(s.appNotifications.entityId, noorReq.id),
        ),
      );
    expect(noorNotices).toHaveLength(1);
    expect(noorNotices[0]?.title).toBe("تم اعتماد وصرف سلفتك");
  });

  it("executes Owner 1-click approveAndDisburseAdvanceRequest via CARD and CASH+TREASURY, syncs open draft payroll run, settles 100% on payRun, and closes with 0.00 reconciliation drift", async () => {
    // 1) Open draft payroll run for 2026-08 BEFORE advance requests are submitted/disbursed
    const draftRun = await generatePayroll("2026-08", {
      userId: OWNER.userId,
      branchId: 1,
    });
    expect(draftRun.status).toBe("draft");

    // 2) Rami (preferred CARD) requests 500,000 IQD; Noor (preferred CASH) requests 300,000 IQD
    const ramiReq = await ramiCaller().requestMyAdvance({
      amount: "500000.00",
      reason: "صيانة مركبة طارئة",
      clientRequestId: "t7-loop-rami-req",
    });
    const noorReq = await noorCaller().requestMyAdvance({
      amount: "300000.00",
      reason: "قسط إيجار شهري",
      clientRequestId: "t7-loop-noor-req",
    });

    // 3) Owner 1-click approves & disburses Rami's request via CARD -> CARD_BANK, cashBucket = null
    const ramiDisb = await ownerCaller().approveAndDisburseAdvanceRequest({
      id: ramiReq.id,
      paymentMethod: "CARD",
      cardLastFour: "7788",
      referenceNumber: "pos-adv-7788",
      clientRequestId: "t7-owner-disb-rami-card",
    });
    expect(ramiDisb).toMatchObject({
      id: ramiReq.id,
      status: "DISBURSED",
      replayed: false,
    });
    expect(ramiDisb.request).toMatchObject({
      id: ramiReq.id,
      status: "DISBURSED",
      paymentMethod: "CARD",
      cashBucket: null,
      shiftId: null,
      cardLastFour: "7788",
      referenceNumber: "POS-ADV-7788",
    });

    // Verify CARD journal lines: Dr EMPLOYEE_ADVANCES 500,000 / Cr CARD_BANK 500,000
    const [ramiEntry] = await db()
      .select()
      .from(s.accountingEntries)
      .where(
        eq(
          s.accountingEntries.dedupeKey,
          `EMPLOYEE_LOAN_DISBURSEMENT:${ramiReq.id}`,
        ),
      );
    expect(ramiEntry).toBeTruthy();
    const [ramiJournal] = await db()
      .select()
      .from(s.journalEntries)
      .where(
        and(
          eq(s.journalEntries.sourceType, "ACCOUNTING_ENTRY"),
          eq(s.journalEntries.entryId, Number(ramiEntry.id)),
        ),
      );
    const ramiLines = await db()
      .select()
      .from(s.journalLines)
      .where(eq(s.journalLines.journalId, Number(ramiJournal.id)));
    expect(ramiLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "EMPLOYEE_ADVANCES",
          debit: "500000.00",
          credit: "0.00",
        }),
        expect.objectContaining({
          role: "CARD_BANK",
          debit: "0.00",
          credit: "500000.00",
        }),
      ]),
    );

    // 4) Owner 1-click approves & disburses Noor's request via CASH + TREASURY -> TREASURY_CASH
    const noorDisb = await ownerCaller().approveAndDisburseAdvanceRequest({
      id: noorReq.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "t7-owner-disb-noor-treasury",
    });
    expect(noorDisb).toMatchObject({
      id: noorReq.id,
      status: "DISBURSED",
      replayed: false,
    });

    // Idempotent replay on already-disbursed request returns replayed: true without duplicate receipt
    const noorDisbReplay = await ownerCaller().approveAndDisburseAdvanceRequest({
      id: noorReq.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      clientRequestId: "t7-owner-disb-noor-treasury",
    });
    expect(noorDisbReplay).toMatchObject({
      id: noorReq.id,
      advanceId: noorDisb.advanceId,
      receiptId: noorDisb.receiptId,
      voucherNumber: noorDisb.voucherNumber,
      status: "DISBURSED",
      replayed: true,
    });

    const treasuryAfterAdvances = await withTx((tx) =>
      computeTreasuryCashBalance(tx, 1),
    );
    expect(treasuryAfterAdvances.toFixed(2)).toBe("9700000.00");

    // 5) Open draft payroll run immediately reflects both advances via recomputeDraftPayrollItemTx!
    const syncedDraft = await getRun(Number(draftRun.id));
    const ramiItem = syncedDraft?.items.find((it) => Number(it.employeeId) === 101);
    const noorItem = syncedDraft?.items.find((it) => Number(it.employeeId) === 102);
    expect(ramiItem).toMatchObject({
      gross: "3000000.00",
      advanceDeduction: "500000.00",
      net: "2500000.00",
    });
    expect(noorItem).toMatchObject({
      gross: "1800000.00",
      advanceDeduction: "300000.00",
      net: "1500000.00",
    });

    // Self-service dashboard shows active advance before payroll settlement
    const ramiActiveDash = await ramiCaller().myAdvanceDashboard();
    expect(ramiActiveDash.activeAdvances).toHaveLength(1);
    expect(ramiActiveDash.activeAdvances[0]).toMatchObject({
      id: ramiDisb.advanceId,
      sourceType: "SALARY_ADVANCE",
      amount: "500000.00",
      remaining: "500000.00",
      payrollPeriod: "2026-08",
    });

    // 6) Advance time to month-end, approveRun + payRun -> 100% deducted & advances SETTLED
    vi.setSystemTime(new Date("2026-08-31T15:00:00.000Z"));
    const approved = await approveRun(Number(draftRun.id), OWNER);
    expect(approved.status).toBe("approved");

    const paid = await payRun(Number(draftRun.id), OWNER, {
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-08-31",
      clientRequestId: "t7-pay-aug-run",
    });
    expect(paid.status).toBe("paid");

    // Both employeeAdvances rows are now SETTLED with remaining = 0.00
    const settledAdvances = await db()
      .select()
      .from(s.employeeAdvances)
      .orderBy(s.employeeAdvances.id);
    expect(settledAdvances).toHaveLength(2);
    expect(settledAdvances[0]).toMatchObject({
      id: ramiDisb.advanceId,
      employeeId: 101,
      amount: "500000.00",
      remaining: "0.00",
      status: "SETTLED",
    });
    expect(settledAdvances[1]).toMatchObject({
      id: noorDisb.advanceId,
      employeeId: 102,
      amount: "300000.00",
      remaining: "0.00",
      status: "SETTLED",
    });

    // Employee self-service dashboard after settlement shows 0 active advances & DISBURSED history
    const ramiSettledDash = await ramiCaller().myAdvanceDashboard();
    expect(ramiSettledDash.activeAdvances).toHaveLength(0);
    expect(ramiSettledDash.recentRequests[0]).toMatchObject({
      id: ramiReq.id,
      status: "DISBURSED",
      receiptId: ramiDisb.receiptId,
      voucherNumber: ramiDisb.voucherNumber,
    });

    // 7) Reconcile double-entry & employeeAdvances subledger -> ZERO drift!
    const deReconcile = await reconcileDoubleEntry({
      month: "2026-08",
      branchId: 1,
    });
    expect(deReconcile.ok).toBe(true);
    expect(deReconcile.drift).toBe("0.00");
    expect(
      deReconcile.roles.find((r) => r.role === "EMPLOYEE_ADVANCES")?.actual ??
        "0.00",
    ).toBe("0.00");

    const advReconcile = await reconcileEmployeeAdvances();
    expect(advReconcile).toEqual([]);
  });
});
