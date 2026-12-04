import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import * as advancesBarrel from "../advances";
import { canActivate } from "../accounting/activationGate";
import { computeDrawerCashBalance, computeTreasuryCashBalance } from "../cash/cashAvailability";
import { getEmployeeAdvanceCapacity } from "../employeeAdvanceCapacityService";
import {
  disburseEmployeeLoan,
  requestAndDisburseEmployeeLoan,
  requestEmployeeLoan,
  reviewEmployeeLoanRequest,
} from "../employeeLoanService";
import { resolveEmployeeMoneyRailTx } from "../hr/employeeMoneyRail";
import {
  approveAdvanceRepaymentRequest,
  createAdvanceRepaymentRequest,
  createAdvanceRepaymentReturnRequest,
} from "../payroll/advanceRepayment";
import { payrollBreakdown, periodAccrualDate } from "../payroll/helpers";
import { buildPayrollLegalPolicyEvidence } from "../payroll/legalSnapshot";
import { approvePayrollAccrualTx } from "../payroll/obligations";
import { recomputeDraftPayrollItemTx } from "../payroll/recomputeDraftItem";
import { PAYROLL_LEGAL_DEFAULTS } from "../payrollLegalService";
import { type Actor, withTx } from "../tx";
import { CHART_ACCOUNTS } from "./helpers/operationalChartFixture";

const OWNER: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const OWNER_CHECKER: Actor = { userId: 2, branchId: 1, role: "manager", isOwner: true };
const HR_MANAGER: Actor = { userId: 3, branchId: 1, role: "manager", isOwner: false };
const CASHIER_B1: Actor = { userId: 4, branchId: 1, role: "cashier", isOwner: false };

const TABLES = [
  "appNotificationOutbox",
  "appNotifications",
  "payrollPenaltyAllocations",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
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

async function seedBase() {
  const runner = db();
  await runner.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await runner.insert(s.users).values([
    { id: 1, openId: "t5-owner-1", name: "المالك الأول", role: "admin", branchId: 1, isOwner: true },
    { id: 2, openId: "t5-owner-2", name: "المالك الثاني", role: "manager", branchId: 1, isOwner: true },
    {
      id: 3,
      openId: "t5-hr-mgr",
      name: "مدير الموارد",
      role: "manager",
      branchId: 1,
      isOwner: false,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
        },
      },
    },
    { id: 4, openId: "t5-cashier", name: "كاشير الفرع", role: "cashier", branchId: 1, isOwner: false },
    { id: 5, openId: "t5-emp-user", name: "حساب موظف", role: "cashier", branchId: 1, isOwner: false },
  ]);
  await runner.insert(s.employees).values([
    {
      id: 10,
      userId: 5,
      branchId: 1,
      firstName: "رامي",
      lastName: "العبيدي",
      payType: "monthly",
      salary: "3000000.00",
      allowances: "0.00",
      attendanceExempt: true,
      hireDate: "2024-01-01",
      employmentStatus: "active",
      isActive: true,
    },
    {
      id: 20,
      branchId: 1,
      firstName: "نور",
      lastName: "الجبوري",
      payType: "monthly",
      salary: "1200000.00",
      allowances: "0.00",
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
  // Fund branch 1 treasury with 5,000,000 IQD
  await runner.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    amount: "5000000.00",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TF-SEED-T5-MAIN",
    createdBy: 1,
    approvedBy: 1,
  });
  // Open shift 101 for HR_MANAGER (opening 800,000) and shift 102 for CASHIER_B1 (opening 600,000)
  await runner.insert(s.shifts).values([
    {
      id: 101,
      branchId: 1,
      userId: 3,
      openingBalance: "800000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:3:RETAIL",
    },
    {
      id: 102,
      branchId: 1,
      userId: 4,
      openingBalance: "600000.00",
      status: "OPEN",
      shiftType: "RETAIL",
      openGuard: "1:4:RETAIL",
    },
  ]);
  await runner.insert(s.accounts).values(CHART_ACCOUNTS);
}

describe("Task 5: Unified Employee Money Rail, recomputeDraftPayrollItemTx 5-Level Waterfall, Atomic Advance/Loan, Repayment & SP-05 Capacity", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-20T09:00:00.000Z"));
    await resetAll();
    await seedBase();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("1. resolveEmployeeMoneyRailTx across CASH (TREASURY & DRAWER) and CARD / TRANSFER / WALLET", () => {
    it("resolves CASH TREASURY and DRAWER, enforces shift ownership for non-owners, and rejects insufficient live cash on OUT", async () => {
      // Owner OUT via TREASURY -> TREASURY_CASH, shiftId = null, live balance verified
      const treasuryRail = await withTx((tx) =>
        resolveEmployeeMoneyRailTx(tx, OWNER, {
          direction: "OUT",
          branchId: 1,
          amount: "500000.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          operation: "اختبار صرف خزينة",
        }),
      );
      expect(treasuryRail).toMatchObject({
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        referenceNumber: null,
        cardLastFour: null,
        assetRole: "TREASURY_CASH",
        availableBefore: "5000000.00",
        availableAfter: "4500000.00",
      });

      // Non-owner OUT via TREASURY -> FORBIDDEN
      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, HR_MANAGER, {
            direction: "OUT",
            branchId: 1,
            amount: "100000.00",
            paymentMethod: "CASH",
            cashBucket: "TREASURY",
            operation: "اختبار خزينة لغير المالك",
          }),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Non-owner OUT via own open DRAWER (shift 101) -> CASH
      const ownDrawerRail = await withTx((tx) =>
        resolveEmployeeMoneyRailTx(tx, HR_MANAGER, {
          direction: "OUT",
          branchId: 1,
          amount: "200000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          operation: "صرف من درج المدير",
        }),
      );
      expect(ownDrawerRail).toMatchObject({
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 101,
        assetRole: "CASH",
        availableBefore: "800000.00",
        availableAfter: "600000.00",
        isForeignShift: false,
      });

      // Non-owner targeting foreign drawer (shift 102 owned by user 4) -> FORBIDDEN
      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, HR_MANAGER, {
            direction: "OUT",
            branchId: 1,
            amount: "100000.00",
            paymentMethod: "CASH",
            cashBucket: "DRAWER",
            shiftId: 102,
            operation: "محاولة صرف من درج زميل",
          }),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Owner targeting foreign open drawer (shift 102) -> allowed & marks isForeignShift = true
      const ownerForeignDrawer = await withTx((tx) =>
        resolveEmployeeMoneyRailTx(tx, OWNER, {
          direction: "OUT",
          branchId: 1,
          amount: "150000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 102,
          operation: "صرف مالك من درج مفتوح بالفرع",
        }),
      );
      expect(ownerForeignDrawer).toMatchObject({
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 102,
        assetRole: "CASH",
        shiftOwnerUserId: 4,
        isForeignShift: true,
        availableBefore: "600000.00",
        availableAfter: "450000.00",
      });

      // Insufficient live cash on DRAWER & TREASURY -> PRECONDITION_FAILED
      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, HR_MANAGER, {
            direction: "OUT",
            branchId: 1,
            amount: "900000.00",
            paymentMethod: "CASH",
            cashBucket: "DRAWER",
            shiftId: 101,
            operation: "صرف يفوق رصيد الدرج",
          }),
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, OWNER, {
            direction: "OUT",
            branchId: 1,
            amount: "6000000.00",
            paymentMethod: "CASH",
            cashBucket: "TREASURY",
            operation: "صرف يفوق رصيد الخزينة",
          }),
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });

    it("normalizes CARD, TRANSFER, and WALLET with cashBucket=null & shiftId=null, validates references, and leaves cash balances untouched", async () => {
      const cardRail = await withTx((tx) =>
        resolveEmployeeMoneyRailTx(tx, OWNER, {
          direction: "OUT",
          branchId: 1,
          amount: "333333.33",
          paymentMethod: "CARD",
          cashBucket: "TREASURY", // must be forced to null!
          shiftId: 101, // must be forced to null!
          cardLastFour: "4242",
          referenceNumber: "pos-ref-99",
        }),
      );
      expect(cardRail).toMatchObject({
        paymentMethod: "CARD",
        cashBucket: null,
        shiftId: null,
        cardLastFour: "4242",
        referenceNumber: "POS-REF-99",
        assetRole: "CARD_BANK",
      });

      const walletRail = await withTx((tx) =>
        resolveEmployeeMoneyRailTx(tx, OWNER, {
          direction: "IN",
          branchId: 1,
          amount: "75000.00",
          paymentMethod: "WALLET",
          cashBucket: "DRAWER",
          shiftId: 101,
          referenceNumber: "zc-778899",
        }),
      );
      expect(walletRail).toMatchObject({
        paymentMethod: "WALLET",
        cashBucket: null,
        shiftId: null,
        cardLastFour: null,
        referenceNumber: "ZC-778899",
        assetRole: "PAYMENT_WALLET",
      });

      // Missing reference on TRANSFER / WALLET, or missing both reference & cardLastFour on CARD -> BAD_REQUEST
      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, OWNER, {
            direction: "OUT",
            branchId: 1,
            amount: "50000.00",
            paymentMethod: "TRANSFER",
          }),
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, OWNER, {
            direction: "OUT",
            branchId: 1,
            amount: "50000.00",
            paymentMethod: "CARD",
          }),
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        withTx((tx) =>
          resolveEmployeeMoneyRailTx(tx, OWNER, {
            direction: "OUT",
            branchId: 1,
            amount: "50000.00",
            paymentMethod: "CARD",
            cardLastFour: "99", // invalid (< 4 digits)
          }),
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("2. Atomic 1-step SALARY_ADVANCE & multi-month INSTALLMENT_LOAN (3rd-installment dust absorption & H-07 dead grantAdvance removal)", () => {
    it("removes dead grantAdvance export & 1,000,000 cap, executes 1-step atomic SALARY_ADVANCE per Role Matrix, and creates zero orphan vouchers for non-owner CARD/TREASURY", async () => {
      expect("grantAdvance" in advancesBarrel).toBe(false);
      await db().insert(s.doubleEntrySettings).values({
        id: 1,
        mode: "SHADOW",
        shadowStartedAt: new Date("2026-01-01T00:00:00Z"),
        shadowCycleId: "t5-shadow-cycle",
      });

      // Owner grants > 1,000,000 (1,400,000 IQD within earned ~1,935,483 on 20/31 of 3,000,000) via TRANSFER with zero cash drawer impact
      const drawerBefore = await withTx((tx) => computeDrawerCashBalance(tx, 101, "800000.00"));
      const treasuryBefore = await withTx((tx) => computeTreasuryCashBalance(tx, 1));

      const ownerTransferAdv = await requestAndDisburseEmployeeLoan(
        OWNER,
        {
          employeeId: 10,
          amount: "1400000.00",
          paymentMethod: "TRANSFER",
          referenceNumber: "BNK-ADV-1400K",
          reason: "سلفة تحويل مصرفي فوق المليون ضمن المكتسب",
          clientRequestId: "t5-owner-transfer-1400k",
        },
        "payroll.advanceGrant",
      );
      expect(ownerTransferAdv.status).toBe("DISBURSED");

      const drawerAfter = await withTx((tx) => computeDrawerCashBalance(tx, 101, "800000.00"));
      const treasuryAfter = await withTx((tx) => computeTreasuryCashBalance(tx, 1));
      expect(drawerAfter.toFixed(2)).toBe(drawerBefore.toFixed(2));
      expect(treasuryAfter.toFixed(2)).toBe(treasuryBefore.toFixed(2));

      const [transferReceipt] = await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, Number(ownerTransferAdv.receiptId)));
      expect(transferReceipt).toMatchObject({
        paymentMethod: "TRANSFER",
        cashBucket: null,
        shiftId: null,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
      });
      expect(transferReceipt.referenceNumber).toMatch(/^EMP-ADV-10-/);

      // Owner disburses from cashier's open shift (102) -> notifies shift owner (user 4)
      const ownerForeignShiftAdv = await requestAndDisburseEmployeeLoan(
        OWNER,
        {
          employeeId: 10,
          amount: "100000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 102,
          reason: "صرف مالك من درج الكاشير",
          clientRequestId: "t5-owner-foreign-shift-102",
        },
        "payroll.advanceGrant",
      );
      expect(ownerForeignShiftAdv.status).toBe("DISBURSED");
      const outboxNotices = await db()
        .select()
        .from(s.appNotificationOutbox)
        .where(eq(s.appNotificationOutbox.recipientUserId, 4));
      expect(outboxNotices.length).toBeGreaterThanOrEqual(1);

      // Non-owner HR_MANAGER (hr: FULL) 1-step atomic SALARY_ADVANCE via OWN open DRAWER (shift 101) -> DISBURSED!
      const mgrOwnDrawerAdv = await requestAndDisburseEmployeeLoan(
        HR_MANAGER,
        {
          employeeId: 20,
          amount: "200000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 101,
          reason: "سلفة نقدية من درج مدير الموارد",
          clientRequestId: "t5-mgr-own-drawer",
        },
        "payroll.advanceGrant",
      );
      expect(mgrOwnDrawerAdv.status).toBe("DISBURSED");
      expect(mgrOwnDrawerAdv.advanceId).toBeGreaterThan(0);

      // Non-owner HR_MANAGER requesting CARD or TREASURY -> creates PENDING employeeLoanRequests with ZERO orphan PENDING_APPROVAL receipts!
      const receiptsCountBeforePending = (await db().select().from(s.receipts)).length;
      const mgrCardPending = await requestAndDisburseEmployeeLoan(
        HR_MANAGER,
        {
          employeeId: 20,
          amount: "150000.00",
          paymentMethod: "CARD",
          cardLastFour: "7788",
          referenceNumber: "CARD-REQ-01",
          reason: "طلب صرف بالبطاقة ينتظر المالك",
          clientRequestId: "t5-mgr-card-pending",
        },
        "payroll.advanceGrant",
      );
      expect(mgrCardPending.status).toBe("PENDING");
      expect(mgrCardPending.advanceId).toBeNull();
      expect(mgrCardPending.receiptId).toBeNull();

      const mgrTreasuryPending = await requestAndDisburseEmployeeLoan(
        HR_MANAGER,
        {
          employeeId: 20,
          amount: "100000.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          reason: "طلب صرف من الخزينة ينتظر المالك",
          clientRequestId: "t5-mgr-treasury-pending",
        },
        "payroll.advanceGrant",
      );
      expect(mgrTreasuryPending.status).toBe("PENDING");
      expect((await db().select().from(s.receipts)).length).toBe(receiptsCountBeforePending);

      const [storedCardReq] = await db()
        .select()
        .from(s.employeeLoanRequests)
        .where(eq(s.employeeLoanRequests.id, Number(mgrCardPending.id)));
      expect(storedCardReq).toMatchObject({
        status: "PENDING",
        paymentMethod: "CARD",
        cashBucket: null,
        cardLastFour: "7788",
        referenceNumber: "CARD-REQ-01",
      });

      // Activation gate stays clean with all non-cash & cash EMP-ADV receipts!
      const gate = await canActivate();
      const mappingDetail =
        gate.blockers.find((b) => b.key === "VOUCHER_CATEGORY_MAPPING")
          ?.detail ?? "";
      expect(mappingDetail).not.toContain(`#${ownerTransferAdv.receiptId}`);
      expect(mappingDetail).not.toContain(`#${ownerForeignShiftAdv.receiptId}`);
      expect(mappingDetail).not.toContain(`#${mgrOwnDrawerAdv.receiptId}`);
    });

    it("amortizes INSTALLMENT_LOAN (100,000 / 3 -> 33,333.33, 33,333.33, 33,333.34) absorbing rounding dust on the 3rd installment so remaining = 0.00", async () => {
      const loan = await requestAndDisburseEmployeeLoan(
        OWNER,
        {
          employeeId: 20,
          amount: "100000.00",
          installmentsCount: 3,
          paymentMethod: "WALLET",
          referenceNumber: "ZAINCASH-LOAN-100K",
          reason: "قرض مقسط على 3 أشهر",
          clientRequestId: "t5-loan-100k-3m",
        },
        "payroll.advanceGrant",
      );
      expect(loan.status).toBe("DISBURSED");

      const [createdAdv] = await db()
        .select()
        .from(s.employeeAdvances)
        .where(eq(s.employeeAdvances.id, Number(loan.advanceId)));
      expect(createdAdv).toMatchObject({
        sourceType: "INSTALLMENT_LOAN",
        payrollPeriod: null,
        installmentsCount: 3,
        amount: "100000.00",
        remaining: "100000.00",
        monthlyDeduction: "33333.33",
        status: "ACTIVE",
      });

      const policy = buildPayrollLegalPolicyEvidence(PAYROLL_LEGAL_DEFAULTS);
      const expectedSchedule = [
        { period: "2026-08", deducted: "33333.33", remainingAfter: "66666.67", statusAfter: "ACTIVE" },
        { period: "2026-09", deducted: "33333.33", remainingAfter: "33333.34", statusAfter: "ACTIVE" },
        { period: "2026-10", deducted: "33333.34", remainingAfter: "0.00", statusAfter: "SETTLED" },
      ] as const;

      for (const step of expectedSchedule) {
        const runRes = await db().insert(s.payrollRuns).values({
          period: step.period,
          branchId: 1,
          status: "draft",
          revisionNo: 0,
          snapshotVersion: 3,
          legalPolicySnapshot: policy.snapshot,
          legalPolicyHash: policy.hash,
          employeeCount: 1,
        });
        const runId = extractInsertId(runRes);
        const itemRes = await db().insert(s.payrollItems).values({
          runId,
          employeeId: 20,
          branchIdSnapshot: 1,
          revisionNo: 0,
          snapshotVersion: 3,
          payType: "monthly",
          gross: "1200000.00",
          deductions: "0.00",
          wageReduction: "0.00",
          penaltySnapshotComplete: true,
          advanceDeduction: "0.00",
          net: "1200000.00",
        });
        const itemId = extractInsertId(itemRes);

        await withTx((tx) =>
          recomputeDraftPayrollItemTx(tx, {
            runId,
            period: step.period,
            itemId,
            employeeId: 20,
          }),
        );

        const [draftRun] = await db().select().from(s.payrollRuns).where(eq(s.payrollRuns.id, runId));
        const [draftItem] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.id, itemId));
        expect(draftItem.advanceDeduction).toBe(step.deducted);

        await withTx((tx) =>
          approvePayrollAccrualTx(tx, {
            run: draftRun,
            items: [{ ...draftItem, currentBranchId: 1 }],
            actorUserId: OWNER_CHECKER.userId,
            approvedAt: new Date(`${periodAccrualDate(step.period)}T12:00:00.000Z`),
          }),
        );

        const [afterAdv] = await db()
          .select()
          .from(s.employeeAdvances)
          .where(eq(s.employeeAdvances.id, Number(loan.advanceId)));
        expect(afterAdv.remaining).toBe(step.remainingAfter);
        expect(afterAdv.status).toBe(step.statusAfter);
      }
    });
  });

  describe("3. recomputeDraftPayrollItemTx 5-Level Deduction Waterfall", () => {
    it("applies Level 0 wageReduction -> Level 1 statutory -> Level 2 SALARY_ADVANCE -> Level 3 INSTALLMENT_LOAN (skipping deferredForPeriod) -> Level 4 employeePenalties -> Level 5 OTHER_DEDUCTION FIFO", async () => {
      const period = "2026-08";
      await db().insert(s.payrollLegalSettings).values({
        id: 1,
        socialSecurityEnabled: true,
        socialSecurityEmployeeRate: "5.00",
        socialSecurityEmployerRate: "12.00",
        socialSecurityBase: "gross",
        incomeTaxEnabled: true,
        incomeTaxExemption: "100000.00",
        incomeTaxBrackets: [{ upTo: null, rate: "10.00" }],
        endOfServiceEnabled: false,
        endOfServiceDaysPerYear: "0.00",
        enforceTenPercentPenaltyCap: false,
        updatedBy: 1,
      });

      // Employee 20:
      // gross = 600,000, spotBonus = 50,000, leaveEncashment = 50,000 => effectiveGross = 700,000
      // overtime = 50,000, commission = 50,000 => grossEarned = 800,000
      // Level 0: leaveDeduction = 40,000 + suspensionDeduction = 30,000 + manualWageReduction = 30,000 => 100,000
      // Post-Level-0 insurable gross = 700,000 - 100,000 = 600,000:
      //   SS employee (5%) = 30,000.00, SS employer (12%) = 72,000.00
      //   Taxable = 600,000 - 30,000 - 100,000 = 470,000 => Income Tax (10%) = 47,000.00
      //   Level 1 statutory = 77,000.00
      // absorbableWage = 800,000 - 100,000 - 77,000 = 623,000.00
      // Level 2 SALARY_ADVANCE (2026-08): 250,000 => absorbed 250,000 (left: 373,000)
      // Level 3 INSTALLMENT_LOAN #1 (active): monthly 100,000 => absorbed 100,000 (left: 273,000)
      // Level 3 INSTALLMENT_LOAN #2 (deferredForPeriod = '2026-08'): monthly 90,000 => SKIPPED (0.00)!
      // Level 4 APPROVED Penalty (enforceTenPercentPenaltyCap = false): 200,000 => absorbed 200,000 (left: 73,000)
      // Level 5 OTHER_DEDUCTION #1 (id ASC): 50,000 => absorbed 50,000 (left: 23,000)
      // Level 5 OTHER_DEDUCTION #2 (id ASC): 60,000 => absorbed 23,000 (capped at remaining absorbableWage -> net = 0.00!)
      // LEGACY_UNCLASSIFIED: 80,000 => SKIPPED (0.00)!
      const runRes = await db().insert(s.payrollRuns).values({
        period,
        branchId: 1,
        status: "draft",
        revisionNo: 0,
        snapshotVersion: 3,
        employeeCount: 1,
      });
      const runId = extractInsertId(runRes);
      const itemRes = await db().insert(s.payrollItems).values({
        runId,
        employeeId: 20,
        branchIdSnapshot: 1,
        revisionNo: 0,
        snapshotVersion: 3,
        payType: "monthly",
        gross: "600000.00",
        spotBonus: "50000.00",
        leaveEncashment: "50000.00",
        leaveDeduction: "40000.00",
        suspensionDeduction: "30000.00",
        overtime: "50000.00",
        commission: "50000.00",
        deductions: "100000.00",
        wageReduction: "100000.00", // 40k leave + 30k suspension + 30k manual
        penaltySnapshotComplete: true,
        advanceDeduction: "0.00",
        net: "700000.00",
      });
      const itemId = extractInsertId(itemRes);

      await db().insert(s.employeePenalties).values({
        id: 501,
        employeeId: 20,
        branchId: 1,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-202608-0001",
        decisionDate: "2026-08-10",
        reason: "تأخير تسليم عهدة",
        deductionAmount: "200000.00",
        status: "APPROVED",
        approvedById: 1,
        approvedAt: new Date("2026-08-10T10:00:00Z"),
        createdById: 1,
      });

      await db().insert(s.employeeAdvances).values([
        // Seed OTHER_DEDUCTION with smaller id FIRST to prove waterfall priority beats raw id order!
        {
          id: 301,
          employeeId: 20,
          branchId: 1,
          amount: "50000.00",
          remaining: "50000.00",
          monthlyDeduction: "50000.00",
          sourceType: "OTHER_DEDUCTION",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 302,
          employeeId: 20,
          branchId: 1,
          amount: "60000.00",
          remaining: "60000.00",
          monthlyDeduction: "60000.00",
          sourceType: "OTHER_DEDUCTION",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 303,
          employeeId: 20,
          branchId: 1,
          amount: "80000.00",
          remaining: "80000.00",
          monthlyDeduction: "80000.00",
          sourceType: "LEGACY_UNCLASSIFIED",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 304,
          employeeId: 20,
          branchId: 1,
          amount: "300000.00",
          remaining: "300000.00",
          installmentsCount: 3,
          monthlyDeduction: "100000.00",
          sourceType: "INSTALLMENT_LOAN",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 305,
          employeeId: 20,
          branchId: 1,
          amount: "270000.00",
          remaining: "270000.00",
          installmentsCount: 3,
          monthlyDeduction: "90000.00",
          sourceType: "INSTALLMENT_LOAN",
          payrollPeriod: null,
          deferredForPeriod: "2026-08",
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 306,
          employeeId: 20,
          branchId: 1,
          amount: "250000.00",
          remaining: "250000.00",
          installmentsCount: 1,
          monthlyDeduction: "250000.00",
          sourceType: "SALARY_ADVANCE",
          payrollPeriod: period,
          status: "ACTIVE",
          createdBy: 1,
        },
      ]);

      await withTx((tx) =>
        recomputeDraftPayrollItemTx(tx, {
          runId,
          period,
          itemId,
          employeeId: 20,
        }),
      );

      const [updatedItem] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.id, itemId));
      const [updatedRun] = await db().select().from(s.payrollRuns).where(eq(s.payrollRuns.id, runId));
      const penaltyAllocs = await db()
        .select()
        .from(s.payrollPenaltyAllocations)
        .where(eq(s.payrollPenaltyAllocations.itemId, itemId));

      expect(updatedItem.socialSecurityEmployee).toBe("30000.00");
      expect(updatedItem.socialSecurityEmployer).toBe("72000.00");
      expect(updatedItem.incomeTax).toBe("47000.00");
      // advanceDeduction = 250,000 (L2) + 100,000 (L3 active) + 50,000 (L5 #1) + 23,000 (L5 #2) = 423,000.00
      expect(updatedItem.advanceDeduction).toBe("423000.00");
      // penalty allocation = 200,000.00; stored wageReduction = 100,000 (L0) + 200,000 (L4) = 300,000.00
      expect(penaltyAllocs).toHaveLength(1);
      expect(penaltyAllocs[0]?.amount).toBe("200000.00");
      expect(updatedItem.wageReduction).toBe("300000.00");
      expect(updatedItem.deductions).toBe("800000.00");
      expect(updatedItem.net).toBe("0.00");
      expect(() => payrollBreakdown(updatedItem)).not.toThrow();

      expect(updatedRun.totalGross).toBe("700000.00");
      expect(updatedRun.totalOvertime).toBe("50000.00");
      expect(updatedRun.totalCommission).toBe("50000.00");
      expect(updatedRun.totalDeductions).toBe("800000.00");
      expect(updatedRun.totalNet).toBe("0.00");
    });
  });

  describe("4. advanceRepayment with targetAdvanceId, all 4 rails, LEGACY_UNCLASSIFIED exclusion, and live draft payroll sync", () => {
    it("excludes LEGACY_UNCLASSIFIED from auto-FIFO, pays targetAdvanceId first (including explicit legacy target), supports TREASURY/DRAWER/CARD/WALLET, and syncs draft payroll", async () => {
      const period = "2026-08";
      const policy = buildPayrollLegalPolicyEvidence(PAYROLL_LEGAL_DEFAULTS);

      await db().insert(s.employeeAdvances).values([
        {
          id: 401,
          employeeId: 10,
          branchId: 1,
          amount: "100000.00",
          remaining: "100000.00",
          sourceType: "LEGACY_UNCLASSIFIED",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 402,
          employeeId: 10,
          branchId: 1,
          amount: "200000.00",
          remaining: "200000.00",
          monthlyDeduction: "200000.00",
          sourceType: "SALARY_ADVANCE",
          payrollPeriod: period,
          status: "ACTIVE",
          createdBy: 1,
        },
        {
          id: 403,
          employeeId: 10,
          branchId: 1,
          amount: "300000.00",
          remaining: "300000.00",
          installmentsCount: 3,
          monthlyDeduction: "100000.00",
          sourceType: "INSTALLMENT_LOAN",
          payrollPeriod: null,
          status: "ACTIVE",
          createdBy: 1,
        },
      ]);

      // Seed draft payroll run for 2026-08 (advanceDeduction starts at 300,000 = 200k + 100k)
      const runRes = await db().insert(s.payrollRuns).values({
        period,
        branchId: 1,
        status: "draft",
        revisionNo: 0,
        snapshotVersion: 3,
        legalPolicySnapshot: policy.snapshot,
        legalPolicyHash: policy.hash,
        employeeCount: 1,
      });
      const runId = extractInsertId(runRes);
      const itemRes = await db().insert(s.payrollItems).values({
        runId,
        employeeId: 10,
        branchIdSnapshot: 1,
        revisionNo: 0,
        snapshotVersion: 3,
        payType: "monthly",
        gross: "3000000.00",
        deductions: "300000.00",
        wageReduction: "0.00",
        penaltySnapshotComplete: true,
        advanceDeduction: "300000.00",
        net: "2700000.00",
      });
      const itemId = extractInsertId(itemRes);

      // 1. Auto-FIFO repayment (no targetAdvanceId) via WALLET skips LEGACY_UNCLASSIFIED (#401) and pays #402 first!
      const autoFifoRepay = await createAdvanceRepaymentRequest(
        {
          employeeId: 10,
          branchId: 1,
          amount: "150000.00",
          paymentMethod: "WALLET",
          referenceNumber: "ZC-REPAY-150K",
          transactionDate: "2026-08-20",
          evidenceNote: "سداد عبر محفظة إلكترونية يوزع تلقائياً",
          clientRequestId: "t5-repay-fifo-wallet",
        },
        OWNER,
      );
      expect(autoFifoRepay.status).toBe("APPROVED");

      const afterFifo = await db()
        .select()
        .from(s.employeeAdvances)
        .where(eq(s.employeeAdvances.employeeId, 10))
        .orderBy(asc(s.employeeAdvances.id));
      expect(afterFifo.map((r) => [r.id, r.remaining])).toEqual([
        [401, "100000.00"], // LEGACY_UNCLASSIFIED untouched!
        [402, "50000.00"],  // 200k - 150k = 50k
        [403, "300000.00"],
      ]);

      // Draft payroll item must have auto-synced from 300,000 down to 150,000 (50k + 100k)!
      const [syncedItem1] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.id, itemId));
      expect(syncedItem1.advanceDeduction).toBe("150000.00");
      expect(syncedItem1.net).toBe("2850000.00");

      // 2. Targeted repayment via CASH TREASURY targeting #403 (INSTALLMENT_LOAN) ahead of #402!
      const targetedLoanRepay = await createAdvanceRepaymentRequest(
        {
          employeeId: 10,
          branchId: 1,
          targetAdvanceId: 403,
          amount: "300000.00",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          transactionDate: "2026-08-20",
          evidenceNote: "سداد نقدي في الخزينة مخصص للقرض المقسط",
          clientRequestId: "t5-repay-target-403",
        },
        OWNER,
      );
      expect(targetedLoanRepay.status).toBe("APPROVED");

      const [loan403] = await db().select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, 403));
      expect(loan403).toMatchObject({ remaining: "0.00", status: "SETTLED" });

      // Draft payroll item syncs down to 50,000 (only #402 remains)!
      const [syncedItem2] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.id, itemId));
      expect(syncedItem2.advanceDeduction).toBe("50000.00");
      expect(syncedItem2.net).toBe("2950000.00");

      // 3. Explicit targetAdvanceId = 401 (LEGACY_UNCLASSIFIED) via CASH DRAWER succeeds ONLY when explicitly targeted!
      const legacyTargetRepay = await createAdvanceRepaymentRequest(
        {
          employeeId: 10,
          branchId: 1,
          targetAdvanceId: 401,
          amount: "100000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: 101,
          transactionDate: "2026-08-20",
          evidenceNote: "تسوية نقدية صريحة للسلفة التاريخية",
          clientRequestId: "t5-repay-legacy-401",
        },
        HR_MANAGER,
      );
      expect(legacyTargetRepay.status).toBe("PENDING");
      await approveAdvanceRepaymentRequest(Number(legacyTargetRepay.id), OWNER_CHECKER);

      const [legacy401] = await db().select().from(s.employeeAdvances).where(eq(s.employeeAdvances.id, 401));
      expect(legacy401).toMatchObject({ remaining: "0.00", status: "SETTLED" });

      // 4. Returning the targeted loan repayment (#403) via TRANSFER restores #403 and re-syncs draft payroll back up to 150,000!
      const returnLoanRepay = await createAdvanceRepaymentReturnRequest(
        {
          originalRequestId: Number(targetedLoanRepay.id),
          paymentMethod: "TRANSFER",
          referenceNumber: "BNK-RET-403",
          transactionDate: "2026-08-20",
          evidenceNote: "إعادة مبلغ السداد للموظف بحوالة مصرفية",
          clientRequestId: "t5-repay-return-403",
        },
        OWNER,
      );
      expect(returnLoanRepay.status).toBe("APPROVED");

      const [syncedItem3] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.id, itemId));
      expect(syncedItem3.advanceDeduction).toBe("150000.00");
      expect(syncedItem3.net).toBe("2850000.00");
    });
  });

  describe("5. employeeAdvanceCapacityService SP-05 fixes (custom workSchedule, unpaid leave denominator parity, manual ABSENT on exempt)", () => {
    it("respects custom workSchedule in countScheduledDaysWithin & leave denominator, and deducts manual ABSENT rows for attendanceExempt employees", async () => {
      // Custom 4-day schedule: Sun..Wed (8h), Thu..Sat (0h rest days).
      // In August 2026 (2026-08-01 Saturday .. 2026-08-31 Monday):
      // Sundays: 2, 9, 16, 23, 30 (5)
      // Mondays: 3, 10, 17, 24, 31 (5)
      // Tuesdays: 4, 11, 18, 25 (4)
      // Wednesdays: 5, 12, 19, 26 (4)
      // Total scheduled workdays in August 2026 = 18 days!
      // Salary = 1,800,000.00 => 100,000.00 per scheduled workday!
      const fourDaySchedule = {
        الأحد: { hours: 8 },
        الاثنين: { hours: 8 },
        الثلاثاء: { hours: 8 },
        الأربعاء: { hours: 8 },
        الخميس: { hours: 0 },
        الجمعة: { hours: 0 },
        السبت: { hours: 0 },
      };
      await db()
        .update(s.employees)
        .set({
          salary: "1800000.00",
          allowances: "0.00",
          attendanceExempt: true,
          workSchedule: fourDaySchedule,
        })
        .where(eq(s.employees.id, 20));

      // Unpaid leave 2026-08-05 (Wed) .. 2026-08-08 (Sat): spans 4 calendar days,
      // but ONLY 1 scheduled workday (2026-08-05 Wed; Thu/Fri/Sat are rest days!).
      await db().insert(s.leaveRequests).values({
        employeeId: 20,
        leaveType: "إجازة بدون راتب",
        paid: false,
        fromDate: "2026-08-05",
        toDate: "2026-08-08",
        days: 4,
        status: "approved",
        decidedBy: 1,
        decidedAt: new Date("2026-08-04T10:00:00Z"),
      });

      // Manual ABSENT row on 2026-08-10 (Monday, scheduled workday) for this attendanceExempt employee!
      await db().insert(s.attendance).values({
        employeeId: 20,
        branchId: 1,
        attendanceDate: "2026-08-10",
        status: "ABSENT",
        hours: "0.00",
        hourlyRate: "0.00",
        amount: "0.00",
        source: "manual",
      });

      // Evaluate at end of month 2026-08-31:
      // 18 scheduled workdays total - 1 unpaid leave workday - 1 manual ABSENT workday = 16 paid workdays = 1,600,000.00!
      const cap = await getEmployeeAdvanceCapacity({
        employeeId: 20,
        scopedBranchId: 1,
        period: "2026-08",
        asOf: "2026-08-31",
      });
      expect(cap.earnedCompensation).toBe("1600000.00");
      expect(cap.maxAvailable).toBe("1600000.00");
    });

    it("serializes concurrent PENDING fallbacks, replays capped DRAWER PENDING rows, and rejects rail mismatch replays with CONFLICT", async () => {
      // 1) Concurrent non-owner !shouldAttemptDirectDisburse race (CARD) -> 1 PENDING row + 1 clean replay
      const cardPayload = {
        employeeId: 20,
        branchId: 1,
        amount: "120000.00",
        paymentMethod: "CARD" as const,
        cardLastFour: "4455",
        referenceNumber: "RACE-CARD-1",
        clientRequestId: "fix1-concurrent-card-pending",
      };
      const [r1, r2] = await Promise.all([
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          cardPayload,
          "payroll.advanceGrant",
        ),
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          cardPayload,
          "payroll.advanceGrant",
        ),
      ]);
      expect(r1.status).toBe("PENDING");
      expect(r2.status).toBe("PENDING");
      expect(r1.id).toBe(r2.id);
      expect([r1.replayed, r2.replayed].filter(Boolean)).toHaveLength(1);

      // Replaying the same clientRequestId with altered rail parameters MUST reject with CONFLICT
      await expect(
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          { ...cardPayload, referenceNumber: "TAMPERED-REF-99" },
          "payroll.advanceGrant",
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          {
            ...cardPayload,
            paymentMethod: "TRANSFER",
            cardLastFour: null,
            referenceNumber: "RACE-CARD-1",
          },
          "payroll.advanceGrant",
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 2) Non-owner exceeding explicit operational payment cap on own DRAWER -> PENDING + clean replay + rail conflict guard
      await db()
        .update(s.users)
        .set({ operationalCaps: { maxPaymentVoucherAmountIqd: "50000.00" } })
        .where(eq(s.users.id, HR_MANAGER.userId));

      const cappedPayload = {
        employeeId: 20,
        branchId: 1,
        amount: "100000.00",
        paymentMethod: "CASH" as const,
        cashBucket: "DRAWER" as const,
        clientRequestId: "fix1-capped-drawer-pending",
      };
      const [c1, c2] = await Promise.all([
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          cappedPayload,
          "payroll.advanceGrant",
        ),
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          cappedPayload,
          "payroll.advanceGrant",
        ),
      ]);
      expect(c1.status).toBe("PENDING");
      expect(c2.status).toBe("PENDING");
      expect(c1.id).toBe(c2.id);
      expect([c1.replayed, c2.replayed].filter(Boolean)).toHaveLength(1);

      await expect(
        requestAndDisburseEmployeeLoan(
          HR_MANAGER,
          { ...cappedPayload, cashBucket: "TREASURY" },
          "payroll.advanceGrant",
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });
  });
});
