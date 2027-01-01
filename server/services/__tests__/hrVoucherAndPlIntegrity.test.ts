import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import {
  getVoucherExportColumns,
  isNonPoVoucherSystemRef,
  type VoucherRow,
} from "../../../client/src/components/vouchers/voucherExport";
import type { TrpcContext } from "../../context";
import { getDb } from "../../db";
import { voucherCategoryRouter } from "../../routers/voucherRouter";
import { canActivate } from "../accounting/activationGate";
import {
  approveDoubleEntryPolicy,
  prepareDoubleEntryShadowOpening,
  startDoubleEntryShadow,
} from "../accounting/doubleEntrySettings";
import {
  ACTIVATION_REQUIRED_ACCOUNT_ROLES,
  POSTING_POLICY_HASH,
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import {
  approveStatutoryProfile,
  createStatutoryProfile,
  replaceStatutoryAccounts,
  replaceStatutoryMappings,
} from "../accounting/statutoryAccounting";
import { requestAndDisburseEmployeeLoan } from "../employeeLoanService";
import { baghdadToday, todayUtcDate } from "../businessDay";
import {
  approveSpotBonus,
  createSpotBonus,
  paySpotBonusCash,
} from "../employeeSpotBonusService";
import { postEntry } from "../ledgerService";
import { money } from "../money";
import { reconcileDoubleEntry } from "../reconcileService";
import {
  advanceRepaymentPosting,
  approveAdvanceRepaymentRequest,
  createAdvanceRepaymentRequest,
  createAdvanceRepaymentReturnRequest,
} from "../payroll/advanceRepayment";
import {
  approveRemittanceRequest,
  createRemittanceRequest,
  payRemittanceRequest,
  returnRemittance,
} from "../payroll/remittance";
import {
  PAYROLL_LEGAL_DEFAULTS,
  updatePayrollLegalSettings,
} from "../payrollLegalService";
import {
  approveRun,
  generatePayroll,
  payRun,
  returnSalaryPayment,
} from "../payrollService";
import { getDayCloseReconciliation } from "../reportsDayCloseService";
import { plSnapshot } from "../reportsFinancialService";
import { getTreasuryStatement } from "../reportsTreasuryService";
import { closeShift, getShiftReport, openShift } from "../shiftService";
import { getDashboard } from "../treasury/dashboard";
import { getRecentMovements } from "../treasury/movements";
import { withTx } from "../tx";
import { computeSignature } from "../voucher/helpers";
import { approveVoucher, cancelVoucher } from "../voucherService";
import { truncateTables } from "./__testUtils__";

const BRANCH_MAIN = 1;
const MAKER = { userId: 2, branchId: BRANCH_MAIN, role: "manager" as const, isOwner: false };
const OWNER = { userId: 1, branchId: BRANCH_MAIN, role: "admin" as const, isOwner: true };
const CASHIER = { userId: 3, branchId: BRANCH_MAIN, role: "cashier" as const, isOwner: false };
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
let cashierShiftId = 0;

const CURRENT_PERIOD = baghdadToday().slice(0, 7);
const [TEST_YEAR, TEST_MONTH] = CURRENT_PERIOD.split("-").map(Number);
const TEST_MONTH_END = new Date(Date.UTC(TEST_YEAR, TEST_MONTH, 0, 12));

async function withMonthEndClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TEST_MONTH_END);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

function categoryAdminCaller() {
  return voucherCategoryRouter.createCaller({
    req: { headers: {}, id: "hr-voucher-pl-test" },
    res: {},
    sessionId: null,
    user: {
      id: OWNER.userId,
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      permissionsOverride: null,
      totpEnabledAt: new Date(),
    },
  } as unknown as TrpcContext);
}

const ALL_ROLES = Array.from(
  new Set([
    ...ACTIVATION_REQUIRED_ACCOUNT_ROLES,
    "CASH",
    "TREASURY_CASH",
    "CARD_BANK",
    "PAYMENT_WALLET",
    "EMPLOYEE_ADVANCES",
    "SALARIES",
    "OTHER_LIABILITY",
    "OTHER_EXPENSE",
    "OTHER_REVENUE",
    "CAPITAL",
    "RETAINED_EARNINGS",
    "AR",
    "AP",
  ]),
);

function accountTypeForRole(
  role: string,
): "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE" {
  if (
    role === "CASH" ||
    role === "TREASURY_CASH" ||
    role === "CARD_BANK" ||
    role === "PAYMENT_WALLET" ||
    role === "EMPLOYEE_ADVANCES" ||
    role === "AR" ||
    role.startsWith("EXCHANGE_WALLET") ||
    role.startsWith("EXCHANGE_RECEIVABLE")
  ) {
    return "ASSET";
  }
  if (role === "CAPITAL" || role === "RETAINED_EARNINGS") return "EQUITY";
  if (role === "OTHER_REVENUE") return "REVENUE";
  if (
    role === "SALARIES" ||
    role === "SOCIAL_SECURITY_EXPENSE" ||
    role === "EOS_EXPENSE" ||
    role === "OTHER_EXPENSE"
  ) {
    return "EXPENSE";
  }
  return "LIABILITY";
}

async function resetAndSeed() {
  await truncateTables([
    "auditLogs",
    "journalLines",
    "journalEntries",
    "statutoryAccountMappings",
    "statutoryAccounts",
    "statutoryAccountingProfiles",
    "payrollObligationAllocations",
    "payrollRemittanceRequests",
    "payrollAccountingEvents",
    "payrollObligations",
    "payrollPenaltyAllocations",
    "payrollItems",
    "payrollRuns",
    "payrollLegalSettings",
    "employeeAdvanceRepaymentAllocations",
    "employeeAdvanceRepaymentRequests",
    "advanceSettlements",
    "employeeSpotBonuses",
    "employeeLoanRequests",
    "employeeAdvances",
    "cashCustodyCounts",
    "cashDailyReconciliations",
    "accountingEntries",
    "idempotencyKeys",
    "doubleEntrySettings",
    "expenses",
    "receipts",
    "voucherCategories",
    "shifts",
    "financialPeriods",
    "monthCloseSequence",
    "employees",
    "accounts",
    "branches",
    "users",
  ]);

  const runner = db();
  await runner.insert(s.branches).values({
    id: BRANCH_MAIN,
    name: "الفرع الرئيسي",
    code: "MAIN",
    type: "MAIN",
  });
  await runner.insert(s.users).values([
    {
      id: OWNER.userId,
      openId: "hr-owner-1",
      name: "المالك العام",
      role: "admin",
      branchId: BRANCH_MAIN,
      isOwner: true,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: MAKER.userId,
      openId: "hr-maker-2",
      name: "مدير الموارد",
      role: "manager",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
    {
      id: CASHIER.userId,
      openId: "hr-cashier-3",
      name: "كاشير الدرج",
      role: "cashier",
      branchId: BRANCH_MAIN,
      isOwner: false,
      isActive: true,
      loginMethod: "local",
    },
  ]);

  await runner.insert(s.accounts).values(
    ALL_ROLES.map((role, index) => ({
      code: `ACC-${index + 1}`,
      name: role,
      type: accountTypeForRole(role),
      systemRole: role,
      isActive: true,
    })),
  );

  await runner.insert(s.voucherCategories).values([
    {
      id: 10,
      name: "مصروف تشغيلي عام",
      direction: "OUT",
      postingRole: "OTHER_EXPENSE",
      isActive: true,
    },
    {
      id: 11,
      name: "إيراد متنوع عام",
      direction: "IN",
      postingRole: "OTHER_REVENUE",
      isActive: true,
    },
  ]);

  await runner.insert(s.employees).values([
    {
      id: 10,
      branchId: BRANCH_MAIN,
      firstName: "علي",
      lastName: "الربيعي",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
    {
      id: 11,
      branchId: BRANCH_MAIN,
      userId: CASHIER.userId,
      firstName: "حسن",
      lastName: "الكاشير",
      payType: "monthly",
      salary: "750000.00",
      allowances: "0.00",
      employmentStatus: "active",
      isActive: true,
      hireDate: "2025-01-01",
    },
  ]);

  // Fund treasury properly via TREASURY_FUNDING so operational cash & journal can reconcile
  await withTx(async (tx) => {
    const [res] = await tx.insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      direction: "IN",
      amount: "10000000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: OWNER.userId,
      approvedAt: new Date("2026-07-01T09:00:00.000Z"),
      referenceNumber: "TF-SEED-1",
      description: "تمويل خزينة افتتاحي للاختبار",
      createdBy: OWNER.userId,
      createdAt: new Date("2026-07-01T09:00:00.000Z"),
    });
    const source: PostingSourceComponents = {
      roleDebits: { TREASURY_CASH: "10000000.00" },
      roleCredits: { CAPITAL: "10000000.00" },
    };
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      branchId: BRANCH_MAIN,
      receiptId: res.insertId,
      amount: money("10000000.00"),
      entryDate: new Date("2026-07-01T09:00:00.000Z"),
      dedupeKey: "TF:SEED:1",
      notes: "تمويل خزينة افتتاحي",
      createdBy: OWNER.userId,
      postingIntent: createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        [
          debitLine("TREASURY_CASH", "10000000.00"),
          creditLine("CAPITAL", "10000000.00"),
        ],
        source,
      ),
      postingSourceComponents: source,
    });
  });

  const openedShift = await openShift(
    { branchId: BRANCH_MAIN, openingBalance: "2000000.00", shiftType: "RETAIL" },
    CASHIER,
  );
  cashierShiftId = Number(openedShift.shiftId);
}

async function seedStatutoryProfile() {
  const observedRoles = await db()
    .selectDistinct({ role: s.journalLines.role })
    .from(s.journalLines);
  const current = await db().select().from(s.accounts);
  const existingRoles = new Set(
    current
      .map((row) => row.systemRole)
      .filter((role): role is string => Boolean(role)),
  );
  const missingRoles = observedRoles
    .map((row) => row.role)
    .filter((role) => !existingRoles.has(role));
  if (missingRoles.length > 0) {
    await db().insert(s.accounts).values(
      missingRoles.map((role, idx) => ({
        code: `ACC-OBS-${idx + 1}`,
        name: role,
        type: accountTypeForRole(role),
        systemRole: role,
        isActive: true,
      })),
    );
  }
  const internal = await db()
    .select()
    .from(s.accounts)
    .where(eq(s.accounts.isActive, true));
  await withTx(async (tx) => {
    const { id: profileId } = await createStatutoryProfile(
      tx,
      {
        profileKey: "HR_INTEGRITY_STAT",
        version: 1,
        name: "دليل اختبار سلامة الرواتب",
        authorityReference: "REF-HR-001",
        effectiveFrom: "2026-01-01",
      },
      OWNER.userId,
    );
    await replaceStatutoryAccounts(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        code: `ST-${idx + 1}`,
        name: `نظامي ${acc.name}`,
        type: acc.type,
        normalBalance:
          acc.type === "ASSET" || acc.type === "EXPENSE"
            ? ("DEBIT" as const)
            : ("CREDIT" as const),
      })),
    );
    const statRows = await tx
      .select()
      .from(s.statutoryAccounts)
      .where(eq(s.statutoryAccounts.profileId, profileId));
    await replaceStatutoryMappings(
      tx,
      profileId,
      internal.map((acc, idx) => ({
        internalAccountId: Number(acc.id),
        statutoryAccountId: Number(statRows[idx]!.id),
      })),
      OWNER.userId,
    );
    await approveStatutoryProfile(
      tx,
      {
        profileId,
        accountantName: "محاسب قانوني",
        approvalReference: "STAT-APP-001",
      },
      OWNER.userId,
    );
  });
}

describe("Task 1: HR Voucher, ProfitLoss, ActivationGate & Treasury/Shift/Day-Close Integrity", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("(a) ADVREP-IN (DRAWER & TREASURY) and ADVREP-OUT: posts TREASURY_CASH for treasury, seals signatureHash, keeps ProfitLoss 0.00 across OFF/SHADOW/ACTIVE, excludes from unclassifiedOther SQL, blocks assignHistoricalCategory & cancelVoucher, and maps voucherExport labels", async () => {
    const txDate = todayUtcDate();
    await db().insert(s.employeeAdvances).values({
      id: 50,
      employeeId: 10,
      branchId: BRANCH_MAIN,
      amount: "600000.00",
      remaining: "600000.00",
      sourceType: "INSTALLMENT_LOAN",
      payrollPeriod: null,
      status: "ACTIVE",
      createdBy: MAKER.userId,
    });

    // Pure posting contract check: TREASURY cash must map to TREASURY_CASH, DRAWER cash to CASH
    const treasuryPosting = advanceRepaymentPosting({
      requestKind: "REPAYMENT",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      amount: "200000.00",
    });
    expect(treasuryPosting.source).toEqual({
      roleDebits: { TREASURY_CASH: "200000.00" },
      roleCredits: { EMPLOYEE_ADVANCES: "200000.00" },
    });

    const drawerPosting = advanceRepaymentPosting({
      requestKind: "REPAYMENT",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      amount: "150000.00",
    });
    expect(drawerPosting.source).toEqual({
      roleDebits: { CASH: "150000.00" },
      roleCredits: { EMPLOYEE_ADVANCES: "150000.00" },
    });

    // 1. ADVREP-IN via DRAWER cash (OFF mode)
    const drawerReq = await createAdvanceRepaymentRequest(
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "150000.00",
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: cashierShiftId,
        transactionDate: txDate,
        evidenceNote: "سداد نقدي مباشر في درج الكاشير",
        clientRequestId: "advrep-drawer-001",
      },
      MAKER,
    );
    const drawerApproved = await approveAdvanceRepaymentRequest(
      Number(drawerReq.id),
      OWNER,
    );

    // 2. ADVREP-IN via TREASURY cash (OFF mode)
    const treasuryReq = await createAdvanceRepaymentRequest(
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "200000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        transactionDate: txDate,
        evidenceNote: "سداد نقدي مباشر في خزينة الفرع",
        clientRequestId: "advrep-treasury-001",
      },
      MAKER,
    );
    const treasuryApproved = await approveAdvanceRepaymentRequest(
      Number(treasuryReq.id),
      OWNER,
    );

    // 3. ADVREP-OUT (return of TREASURY repayment) via TREASURY cash
    const returnReq = await createAdvanceRepaymentReturnRequest(
      {
        originalRequestId: Number(treasuryReq.id),
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        transactionDate: txDate,
        evidenceNote: "إعادة سداد سلفة نقداً من خزينة الفرع",
        clientRequestId: "advrep-return-treasury-001",
      },
      MAKER,
    );
    const returnApproved = await approveAdvanceRepaymentRequest(
      Number(returnReq.id),
      OWNER,
    );

    // Verify signatureHash sealed identically to computeSignature on all 3 receipts
    for (const approved of [drawerApproved, treasuryApproved, returnApproved]) {
      const [receipt] = await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, Number(approved.receiptId)));
      expect(receipt).toBeDefined();
      expect(receipt!.signatureHash).toMatch(/^[a-f0-9]{64}$/);
      const expectedSig = computeSignature({
        id: Number(receipt!.id),
        amount: receipt!.amount,
        partyType: "OTHER",
        partyId: null,
        paymentMethod: "CASH",
        voucherDate: txDate,
        voucherNumber: String(receipt!.voucherNumber),
        createdBy: Number(receipt!.createdBy),
        approvedBy: receipt!.approvedBy == null ? null : Number(receipt!.approvedBy),
        branchId: Number(receipt!.branchId),
      });
      expect(receipt!.signatureHash).toBe(expectedSig);
    }

    // ProfitLoss in OFF mode: 0.00 revenue and 0.00 expense
    const plOff = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(plOff.accountingBasis).toBe("LEGACY_DERIVED");
    expect(money(plOff.revenue).toFixed(2)).toBe("0.00");
    expect(money(plOff.totalExpenses).toFixed(2)).toBe("0.00");
    expect(plOff.expenseLines).toEqual([]);

    // Switch to SHADOW mode and test TREASURY ADVREP-IN journal lines + ProfitLoss SHADOW & ACTIVE
    const cycleId = "hr-advrep-shadow-cycle";
    await db()
      .insert(s.doubleEntrySettings)
      .values({
        id: 1,
        mode: "SHADOW",
        shadowCycleId: cycleId,
      })
      .onDuplicateKeyUpdate({
        set: { mode: "SHADOW", shadowCycleId: cycleId },
      });
    const shadowTreasuryReq = await createAdvanceRepaymentRequest(
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "100000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        transactionDate: txDate,
        evidenceNote: "سداد نقدي للخزينة في وضع الظل",
        clientRequestId: "advrep-treasury-shadow-001",
      },
      MAKER,
    );
    const shadowApproved = await approveAdvanceRepaymentRequest(
      Number(shadowTreasuryReq.id),
      OWNER,
    );
    const [journalHead] = await db()
      .select()
      .from(s.journalEntries)
      .where(eq(s.journalEntries.entryId, Number(shadowApproved.accountingEntryId)));
    expect(journalHead?.status).toBe("POSTED");
    const jLines = await db()
      .select()
      .from(s.journalLines)
      .where(eq(s.journalLines.journalId, Number(journalHead!.id)));
    expect(jLines.map((l) => [l.role, l.debit, l.credit])).toEqual(
      expect.arrayContaining([
        ["TREASURY_CASH", "100000.00", "0.00"],
        ["EMPLOYEE_ADVANCES", "0.00", "100000.00"],
      ]),
    );

    const plShadow = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plShadow.revenue).toFixed(2)).toBe("0.00");
    expect(money(plShadow.totalExpenses).toFixed(2)).toBe("0.00");

    await db()
      .update(s.doubleEntrySettings)
      .set({
        mode: "ACTIVE",
        shadowOpeningHash: "a".repeat(64),
        policyApprovalReference: "TEST-POL",
        policyApprovalPolicyHash: POSTING_POLICY_HASH,
        policyApprovalCycleId: cycleId,
        policyApprovalOpeningHash: "a".repeat(64),
        policyAccountantName: "محاسب",
        policyApprovedAt: new Date(),
        policyApprovedBy: OWNER.userId,
      })
      .where(eq(s.doubleEntrySettings.id, 1));
    const plActive = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(plActive.accountingBasis).toBe("DOUBLE_ENTRY_ACTIVE");
    expect(money(plActive.revenue).toFixed(2)).toBe("0.00");
    expect(money(plActive.totalExpenses).toFixed(2)).toBe("0.00");

    // Excluded from unclassifiedOther SQL BEFORE LIMIT 500
    const unclassified = await categoryAdminCaller().unclassifiedOther();
    expect(
      unclassified.some((r) => String(r.voucherNumber ?? "").startsWith("ADVREP-")),
    ).toBe(false);

    // Blocked in assignHistoricalCategory & cancelVoucher
    await expect(
      categoryAdminCaller().assignHistoricalCategory({
        receiptId: Number(drawerApproved.receiptId),
        voucherCategoryId: 11,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      cancelVoucher(Number(drawerApproved.receiptId), OWNER),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // voucherExport label & system-ref guard
    expect(isNonPoVoucherSystemRef(null, `ADVREP-IN-${drawerReq.id}`)).toBe(true);
    const cols = getVoucherExportColumns({
      branchMap: new Map([[1, "الرئيسي"]]),
      categoryMap: new Map(),
    });
    const categoryCol = cols.find((c) => c.key === "voucherCategoryId")!;
    expect(
      categoryCol.map?.({
        voucherNumber: `ADVREP-IN-${drawerReq.id}`,
        referenceNumber: null,
        direction: "IN",
        voucherCategoryId: null,
      } as unknown as VoucherRow),
    ).toContain("سداد سلفة");
  });

  it("(b) EMP-BONUS: immediate spot bonus and EMP-BONUS-RETURN appear under key SALARIES in ProfitLoss across OFF, SHADOW, and ACTIVE modes with zero SHADOW drift, and block manual reclassification & generic cancel", async () => {
    const txDate = todayUtcDate();
    const created = await createSpotBonus(MAKER, {
      employeeId: 10,
      amount: "125000.00",
      reason: "مكافأة أداء فورية",
      disbursementType: "CASH_TREASURY",
    });
    await approveSpotBonus(OWNER, created.id);
    const paid = await paySpotBonusCash(OWNER, {
      id: created.id,
      cashBucket: "TREASURY",
    });
    expect(paid.status).toBe("PAID");

    // 1. OFF mode (including legacy rows without postingIntentJson): key MUST be "SALARIES"
    const plOff = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(plOff.accountingBasis).toBe("LEGACY_DERIVED");
    expect(money(plOff.revenue).toFixed(2)).toBe("0.00");
    expect(money(plOff.totalExpenses).toFixed(2)).toBe("125000.00");
    expect(plOff.expenseLines).toEqual([
      {
        key: "SALARIES",
        label: "الرواتب والأجور",
        amount: "125000.00",
      },
    ]);

    // Partial return in OFF mode reduces SALARIES line cleanly without inflating revenue
    await withTx(async (tx) => {
      const [retRes] = await tx.insert(s.receipts).values({
        branchId: BRANCH_MAIN,
        cashBucket: "TREASURY",
        direction: "IN",
        amount: "25000.00",
        paymentMethod: "CASH",
        referenceNumber: `EMP-BONUS-RETURN:${created.id}`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: OWNER.userId,
        approvedAt: new Date(),
        partyType: "OTHER",
        counterpartyName: "علي الربيعي",
        description: `استرداد جزئي لمكافأة استثنائية #${created.id}`,
        createdBy: OWNER.userId,
      });
      await tx
        .update(s.employeeSpotBonuses)
        .set({ returnReceiptId: retRes.insertId })
        .where(eq(s.employeeSpotBonuses.id, created.id));
      const retSource: PostingSourceComponents = {
        roleDebits: { TREASURY_CASH: "25000.00" },
        roleCredits: { SALARIES: "25000.00" },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: BRANCH_MAIN,
        receiptId: retRes.insertId,
        amount: money("25000.00"),
        paymentMethod: "CASH",
        dedupeKey: `EMPLOYEE_SPOT_BONUS_RETURN:${created.id}:PART1`,
        notes: `استرداد مكافأة استثنائية #${created.id}`,
        createdBy: OWNER.userId,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_SPOT_BONUS_RETURN",
          "PAYMENT_IN",
          [
            debitLine("TREASURY_CASH", "25000.00"),
            creditLine("SALARIES", "25000.00"),
          ],
          retSource,
        ),
        postingSourceComponents: retSource,
      });
    });
    const plOffAfterPartial = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(money(plOffAfterPartial.revenue).toFixed(2)).toBe("0.00");
    expect(money(plOffAfterPartial.totalExpenses).toFixed(2)).toBe("100000.00");
    expect(plOffAfterPartial.expenseLines).toEqual([
      {
        key: "SALARIES",
        label: "الرواتب والأجور",
        amount: "100000.00",
      },
    ]);

    // 2. SHADOW mode -> verify EMP-BONUS + EMP-BONUS-RETURN + Payroll Run reconcile with 0.00 drift and identical P&L in SHADOW vs ACTIVE
    const prep0 = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: [],
    });
    const prep = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: prep0.preview.branchTotals
        .filter((bt) => !money(bt.difference).isZero())
        .map((bt) => ({
          branchId: bt.branchId,
          role: "CAPITAL" as const,
          debit: money(bt.difference).lt(0) ? money(bt.difference).abs().toFixed(2) : "0.00",
          credit: money(bt.difference).gt(0) ? money(bt.difference).toFixed(2) : "0.00",
        })),
    });
    await withTx((tx) =>
      startDoubleEntryShadow(tx, {
        actorId: OWNER.userId,
        preparationToken: prep.preparationToken,
        expectedOpeningHash: prep.preview.openingHash,
        allocations: prep.preview.manualAllocations,
        auditContext: {
          user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
          req: { headers: {}, ip: "127.0.0.1" },
        } as never,
      }),
    );

    const shadowBonus = await createSpotBonus(MAKER, {
      employeeId: 11,
      amount: "150000.00",
      reason: "مكافأة أداء تحت مراقبة الظل",
      disbursementType: "CASH_TREASURY",
    });
    await approveSpotBonus(OWNER, shadowBonus.id);
    await paySpotBonusCash(OWNER, {
      id: shadowBonus.id,
      cashBucket: "TREASURY",
    });

    await withTx(async (tx) => {
      const [retRes2] = await tx.insert(s.receipts).values({
        branchId: BRANCH_MAIN,
        cashBucket: "TREASURY",
        direction: "IN",
        amount: "30000.00",
        paymentMethod: "CASH",
        referenceNumber: `EMP-BONUS-RETURN:${shadowBonus.id}`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: OWNER.userId,
        approvedAt: new Date(),
        partyType: "OTHER",
        counterpartyName: "حسن الكاشير",
        description: `استرداد جزئي لمكافأة استثنائية #${shadowBonus.id}`,
        createdBy: OWNER.userId,
      });
      await tx
        .update(s.employeeSpotBonuses)
        .set({ returnReceiptId: retRes2.insertId })
        .where(eq(s.employeeSpotBonuses.id, shadowBonus.id));
      const retSource2: PostingSourceComponents = {
        roleDebits: { TREASURY_CASH: "30000.00" },
        roleCredits: { SALARIES: "30000.00" },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: BRANCH_MAIN,
        receiptId: retRes2.insertId,
        amount: money("30000.00"),
        paymentMethod: "CASH",
        dedupeKey: `EMPLOYEE_SPOT_BONUS_RETURN:${shadowBonus.id}`,
        notes: `استرداد مكافأة استثنائية #${shadowBonus.id}`,
        createdBy: OWNER.userId,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_SPOT_BONUS_RETURN",
          "PAYMENT_IN",
          [
            debitLine("TREASURY_CASH", "30000.00"),
            creditLine("SALARIES", "30000.00"),
          ],
          retSource2,
        ),
        postingSourceComponents: retSource2,
      });
    });

    // Net spot bonus across OFF(100,000) + SHADOW(120,000) = 220,000.00 in LEGACY_DERIVED;
    // in SHADOW cycle window alone, journal has 150,000 - 30,000 = 120,000.00
    const plShadowBeforePayroll = await plSnapshot(txDate, txDate, BRANCH_MAIN);
    expect(plShadowBeforePayroll.accountingBasis).toBe("LEGACY_DERIVED");
    expect(money(plShadowBeforePayroll.revenue).toFixed(2)).toBe("0.00");
    expect(money(plShadowBeforePayroll.totalExpenses).toFixed(2)).toBe("220000.00");
    expect(plShadowBeforePayroll.expenseLines).toEqual([
      {
        key: "SALARIES",
        label: "الرواتب والأجور",
        amount: "220000.00",
      },
    ]);

    // Combine with an approved Payroll Run in the same period to verify zero double-counting & zero SHADOW drift
    const currentPeriod = txDate.slice(0, 7);
    const [yr, mo] = currentPeriod.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yr!, mo!, 0)).getUTCDate();
    const monthStart = `${currentPeriod}-01`;
    const monthEnd = `${currentPeriod}-${String(lastDay).padStart(2, "0")}`;
    const run = await generatePayroll(currentPeriod, MAKER as never);
    await approveRun(Number(run.id), OWNER as never);

    const plShadowWithPayroll = await plSnapshot(monthStart, monthEnd, BRANCH_MAIN);
    expect(plShadowWithPayroll.accountingBasis).toBe("LEGACY_DERIVED");
    expect(
      plShadowWithPayroll.expenseLines.some((l) => l.key.startsWith("VOUCHER:")),
    ).toBe(false);
    expect(plShadowWithPayroll.expenseLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "SALARIES", amount: "220000.00" }),
        expect.objectContaining({ key: "PAYROLL", amount: "1750000.00" }),
      ]),
    );
    expect(money(plShadowWithPayroll.totalExpenses).toFixed(2)).toBe("1970000.00");

    const shadowRecon = await reconcileDoubleEntry({
      month: currentPeriod,
      branchId: BRANCH_MAIN,
    });
    expect(shadowRecon.ok).toBe(true);
    expect(shadowRecon.drift).toBe("0.00");
    expect(shadowRecon.gapCount).toBe(0);
    expect(shadowRecon.missingCount).toBe(0);
    expect(shadowRecon.sourceMismatchCount).toBe(0);
    expect(shadowRecon.roles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "SALARIES",
          // SHADOW cycle includes shadowBonus (150,000 - 30,000 = 120,000) + payroll accrual (1,750,000) = 1,870,000.00
          expected: "1870000.00",
          actual: "1870000.00",
          drift: "0.00",
        }),
      ]),
    );

    // 3. Switch to ACTIVE mode -> key is "SALARIES" and matches SHADOW cycle journal (1,870,000.00)
    await db()
      .update(s.doubleEntrySettings)
      .set({
        mode: "ACTIVE",
        policyApprovalReference: "TEST-POL-BONUS",
        policyApprovalPolicyHash: POSTING_POLICY_HASH,
        policyApprovalCycleId: prep.preview.cycleId,
        policyApprovalOpeningHash: prep.preview.openingHash,
        policyAccountantName: "محاسب",
        policyApprovedAt: new Date(),
        policyApprovedBy: OWNER.userId,
      })
      .where(eq(s.doubleEntrySettings.id, 1));

    const plActive = await plSnapshot(monthStart, monthEnd, BRANCH_MAIN);
    expect(plActive.accountingBasis).toBe("DOUBLE_ENTRY_ACTIVE");
    expect(money(plActive.revenue).toFixed(2)).toBe("0.00");
    expect(money(plActive.totalExpenses).toFixed(2)).toBe("1870000.00");
    expect(plActive.expenseLines).toEqual([
      expect.objectContaining({
        key: "SALARIES",
        amount: "1870000.00",
      }),
    ]);

    // UnclassifiedOther excludes EMP-BONUS:
    const unclassified = await categoryAdminCaller().unclassifiedOther();
    expect(unclassified.some((r) => Number(r.id) === Number(paid.receiptId))).toBe(
      false,
    );

    // assignHistoricalCategory & cancelVoucher reject EMP-BONUS:
    await expect(
      categoryAdminCaller().assignHistoricalCategory({
        receiptId: Number(paid.receiptId),
        voucherCategoryId: 10,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      cancelVoucher(Number(paid.receiptId), OWNER),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // voucherExport maps EMP-BONUS: accurately
    expect(isNonPoVoucherSystemRef(`EMP-BONUS:${created.id}`)).toBe(true);
    const cols = getVoucherExportColumns({
      branchMap: new Map([[1, "الرئيسي"]]),
      categoryMap: new Map(),
    });
    const categoryCol = cols.find((c) => c.key === "voucherCategoryId")!;
    expect(
      categoryCol.map?.({
        voucherNumber: "PV-1-20261203-00001",
        referenceNumber: `EMP-BONUS:${created.id}`,
        direction: "OUT",
        voucherCategoryId: null,
      } as unknown as VoucherRow),
    ).toContain("مكافأة");
  });

  it("(c) payRun, returnSalaryPayment, payRemittanceRequest (voucherNumber = NULL), ADVREP-*, EMP-BONUS:*, and SV- receipts pass activationGate cleanly", async () => {
    const period = "2026-11";
    const ymd = todayUtcDate();

    // Prepare SHADOW opening & start shadow mode 31 days before activation check
    const prep0 = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: [],
    });
    const prep = await prepareDoubleEntryShadowOpening({
      actorId: OWNER.userId,
      allocations: prep0.preview.branchTotals
        .filter((bt) => !money(bt.difference).isZero())
        .map((bt) => ({
          branchId: bt.branchId,
          role: "CAPITAL" as const,
          debit: money(bt.difference).lt(0) ? money(bt.difference).abs().toFixed(2) : "0.00",
          credit: money(bt.difference).gt(0) ? money(bt.difference).toFixed(2) : "0.00",
        })),
    });
    await withTx((tx) =>
      startDoubleEntryShadow(tx, {
        actorId: OWNER.userId,
        preparationToken: prep.preparationToken,
        expectedOpeningHash: prep.preview.openingHash,
        allocations: prep.preview.manualAllocations,
        auditContext: {
          user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
          req: { headers: {}, ip: "127.0.0.1" },
        } as never,
      }),
    );

    // Enable income tax so payRemittanceRequest has an OPEN obligation
    await updatePayrollLegalSettings(
      {
        ...PAYROLL_LEGAL_DEFAULTS,
        incomeTaxEnabled: true,
        incomeTaxExemption: "0",
        incomeTaxBrackets: [{ upTo: null, rate: "5" }],
      },
      OWNER,
    );

    // 1. Grant an employee advance + ADVREP-IN + ADVREP-OUT (within earned-to-date capacity)
    await openShift(
      { branchId: BRANCH_MAIN, openingBalance: "500000.00", shiftType: "RETAIL" },
      OWNER,
    );
    await withMonthEndClock(() =>
      requestAndDisburseEmployeeLoan(
        OWNER,
        {
          employeeId: 10,
          branchId: BRANCH_MAIN,
          amount: "80000.00",
          monthlyDeduction: "80000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          clientRequestId: "act-adv-001",
        },
        "payroll.advanceGrant",
      ),
    );

    const advRepReq = await createAdvanceRepaymentRequest(
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "50000.00",
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        transactionDate: ymd,
        evidenceNote: "سداد قرض الموظف للخزينة",
        clientRequestId: "act-advrep-in-001",
      },
      MAKER,
    );
    await approveAdvanceRepaymentRequest(Number(advRepReq.id), OWNER);

    const advRepRet = await createAdvanceRepaymentReturnRequest(
      {
        originalRequestId: Number(advRepReq.id),
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        shiftId: null,
        transactionDate: ymd,
        evidenceNote: "إعادة مبلغ السداد للموظف",
        clientRequestId: "act-advrep-out-001",
      },
      MAKER,
    );
    await approveAdvanceRepaymentRequest(Number(advRepRet.id), OWNER);

    // 2. EMP-BONUS: immediate cash spot bonus
    const spot = await createSpotBonus(MAKER, {
      employeeId: 10,
      amount: "50000.00",
      reason: "مكافأة فورية تحت بوابة التفعيل",
      disbursementType: "CASH_TREASURY",
    });
    await approveSpotBonus(OWNER, spot.id);
    await paySpotBonusCash(OWNER, { id: spot.id, cashBucket: "TREASURY" });

    // 3. Payroll run -> approve -> payRun -> returnSalaryPayment (for one employee) + payRemittanceRequest
    const run = await generatePayroll(period, MAKER as never);
    await approveRun(Number(run.id), OWNER as never);
    await payRun(
      Number(run.id),
      OWNER as never,
      {
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: ymd,
      },
    );

    const payEvents = await db()
      .select()
      .from(s.payrollAccountingEvents)
      .where(eq(s.payrollAccountingEvents.runId, Number(run.id)));
    const salaryPayEvent = payEvents.find(
      (ev) => ev.eventKind === "SALARY_PAYMENT" && ev.receiptId != null,
    )!;
    expect(salaryPayEvent).toBeDefined();

    const [salaryReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(salaryPayEvent.receiptId)));
    expect(salaryReceipt?.voucherNumber).toBeNull();

    const retSalary = await returnSalaryPayment(
      {
        accountingEventId: Number(salaryPayEvent.id),
        reason: "إرجاع راتب غير مستلم للخزينة",
        returnedAt: ymd,
        cashBucket: "TREASURY",
      },
      OWNER,
    );
    const [retSalaryReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(retSalary.receiptId)));
    expect(retSalaryReceipt?.voucherNumber).toBeNull();

    // Statutory tax remittance
    const remitCreated = await createRemittanceRequest(
      {
        kind: "INCOME_TAX",
        payingBranchId: BRANCH_MAIN,
        amount: "25000.00",
        authorityName: "الهيئة العامة للضرائب",
        referenceNumber: "TAX-REMIT-001",
        supportingDocumentUrl: VALID_PNG_DATA_URL,
        clientRequestId: "act-tax-remit-001",
      },
      MAKER,
    );
    await approveRemittanceRequest(Number(remitCreated.id), OWNER);
    const remitPaid = await payRemittanceRequest(
      {
        requestId: Number(remitCreated.id),
        paymentMethod: "CASH",
        paymentDate: ymd,
      },
      OWNER,
    );
    const [remitReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(remitPaid.receiptId)));
    expect(remitReceipt?.voucherNumber).toBeNull();

    const remitReturned = await returnRemittance(
      Number(remitCreated.id),
      "إرجاع تحويل ضريبي للاختبار",
      OWNER,
      { returnedAt: ymd },
    );
    const [remitReturnReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, Number(remitReturned.receiptId)));
    expect(remitReturnReceipt?.voucherNumber).toBeNull();

    // 4. Close cashierShiftId with an approved shortage variance to generate SV-<shiftId> receipt
    await closeShift(
      {
        shiftId: cashierShiftId,
        countedCash: "1990000.00",
        countedBreakdown: { "50000": 39, "10000": 4 },
        varianceReasonCode: "COUNT_ERROR",
        varianceReason: "نقص عد بسيط محمل على ذمة الكاشير",
        managerApprovedByUserId: OWNER.userId,
      },
      CASHIER,
    );
    const [svReceipt] = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.referenceNumber, `SV-${cashierShiftId}`));
    expect(svReceipt).toBeDefined();
    expect(svReceipt?.voucherNumber).toBeNull();

    await seedStatutoryProfile();
    await withTx((tx) =>
      approveDoubleEntryPolicy(tx, {
        actorId: OWNER.userId,
        reference: "POLICY-HR-ACT-001",
        accountantName: "محاسب قانوني",
        auditContext: {
          user: { id: OWNER.userId, role: "admin", branchId: BRANCH_MAIN },
          req: { headers: {}, ip: "127.0.0.1" },
        } as never,
      }),
    );

    const futureAfterShadow = new Date(Date.now() + 35 * 86_400_000);
    const readiness = await canActivate({
      now: futureAfterShadow,
      requireStatutoryCompliance: true,
    });
    expect(readiness.blockers).toEqual([]);
    expect(readiness.voucherCategoryMappingIssueCount).toBe(0);
    expect(readiness.ok).toBe(true);

    // Negative guard: forged prefixes without subledger/entry backing MUST still be blocked
    const [forged] = await db().insert(s.receipts).values({
      branchId: BRANCH_MAIN,
      direction: "IN",
      amount: "10000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      status: "REVERSED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      voucherCategoryId: null,
      voucherNumber: "ADVREP-IN-999999",
      referenceNumber: "ADVREP-FORGED",
      createdBy: OWNER.userId,
    });
    const forgedId = Number(forged.insertId);
    expect(
      (await canActivate({ now: futureAfterShadow })).voucherCategoryMappingIssueCount,
    ).toBe(1);

    await db()
      .update(s.receipts)
      .set({ voucherNumber: "PV-FORGED-BONUS", referenceNumber: "EMP-BONUS:999999" })
      .where(eq(s.receipts.id, forgedId));
    expect(
      (await canActivate({ now: futureAfterShadow })).voucherCategoryMappingIssueCount,
    ).toBe(1);

    await db()
      .update(s.receipts)
      .set({ voucherNumber: null, referenceNumber: "SV-999999" })
      .where(eq(s.receipts.id, forgedId));
    expect(
      (await canActivate({ now: futureAfterShadow })).voucherCategoryMappingIssueCount,
    ).toBe(1);
  });

  it("(d) Treasury dashboard/movements/statement, Shift Z-Report, and Day-close classify ADVREP-IN, ADVREP-OUT, EMP-ADV, EMP-BONUS, and PAYROLL accurately", async () => {
    const period = "2026-11";
    const ymd = todayUtcDate();

    // 1. Open shift for OWNER and grant advance from DRAWER — EMP-ADV-*
    const ownerShift = await openShift(
      { branchId: BRANCH_MAIN, openingBalance: "1000000.00", shiftType: "RETAIL" },
      OWNER,
    );
    const ownerShiftId = Number(ownerShift.shiftId);
    await withMonthEndClock(() =>
      requestAndDisburseEmployeeLoan(
        OWNER,
        {
          employeeId: 10,
          branchId: BRANCH_MAIN,
          amount: "80000.00",
          monthlyDeduction: "80000.00",
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: ownerShiftId,
          clientRequestId: "cls-adv-drawer-001",
        },
        "payroll.advanceGrant",
      ),
    );

    // 2. Repay advance into DRAWER (cashierShiftId) — ADVREP-IN-*
    const advRepDrawer = await createAdvanceRepaymentRequest(
      {
        employeeId: 10,
        branchId: BRANCH_MAIN,
        amount: "50000.00",
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: cashierShiftId,
        transactionDate: ymd,
        evidenceNote: "سداد سلفة في درج الوردية",
        clientRequestId: "cls-advrep-drawer-001",
      },
      MAKER,
    );
    await approveAdvanceRepaymentRequest(Number(advRepDrawer.id), OWNER);

    // 3. Return advance repayment from DRAWER (cashierShiftId) — ADVREP-OUT-*
    const advRepRetDrawer = await createAdvanceRepaymentReturnRequest(
      {
        originalRequestId: Number(advRepDrawer.id),
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: cashierShiftId,
        transactionDate: ymd,
        evidenceNote: "إعادة سداد سلفة من درج الوردية",
        clientRequestId: "cls-advrep-ret-drawer-001",
      },
      MAKER,
    );
    await approveAdvanceRepaymentRequest(Number(advRepRetDrawer.id), OWNER);

    // 4. Spot bonus from TREASURY — EMP-BONUS:*
    const bonus = await createSpotBonus(MAKER, {
      employeeId: 10,
      amount: "75000.00",
      reason: "مكافأة خزينة للتصنيف",
      disbursementType: "CASH_TREASURY",
    });
    await approveSpotBonus(OWNER, bonus.id);
    const bonusPaid = await paySpotBonusCash(OWNER, {
      id: bonus.id,
      cashBucket: "TREASURY",
    });

    // 5. Payroll run paid from TREASURY — PAYROLL
    const run = await generatePayroll(period, MAKER as never);
    await approveRun(Number(run.id), OWNER as never);
    await payRun(
      Number(run.id),
      OWNER as never,
      {
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        paymentDate: ymd,
      },
    );

    // Check 1: Day-Close Report (reportsDayCloseService)
    const dayClose = await getDayCloseReconciliation({
      date: ymd,
      branchId: BRANCH_MAIN,
    });
    const shiftLine = dayClose.shifts.find((sRow) => sRow.shiftId === cashierShiftId)!;
    expect(shiftLine).toBeDefined();

    const advRepInMovement = shiftLine.movements.find((m) =>
      String(m.voucherNumber ?? "").startsWith("ADVREP-IN-"),
    )!;
    expect(advRepInMovement).toBeDefined();
    expect(advRepInMovement.classification).not.toBe("تحصيل حساب عميل");
    expect(advRepInMovement.categoryLabel).toContain("سداد سلفة");

    const advRepOutMovement = shiftLine.movements.find((m) =>
      String(m.voucherNumber ?? "").startsWith("ADVREP-OUT-"),
    )!;
    expect(advRepOutMovement).toBeDefined();
    expect(advRepOutMovement.classification).not.toBe("مصروفات عامة");
    expect(advRepOutMovement.categoryLabel).toContain("إعادة سداد سلفة");

    const ownerShiftLine = dayClose.shifts.find((sRow) => sRow.shiftId === ownerShiftId);
    const empAdvMovement = ownerShiftLine?.movements.find((m) =>
      String(m.referenceNumber ?? "").startsWith("EMP-ADV-"),
    );
    if (empAdvMovement) {
      expect(empAdvMovement.classification).not.toBe("مصروفات عامة");
      expect(empAdvMovement.categoryLabel).toContain("سلفة");
    }

    // Check 2: Shift Z-Report (shiftService.getShiftReport)
    const zReport = await getShiftReport(cashierShiftId);
    expect(zReport).not.toBeNull();
    // ADVREP-OUT (and EMP-ADV if in drawer) are balance-sheet settlements, not operating expenses
    expect(
      zReport!.cashReconciliation.breakdown.expenses.some((it) =>
        String(it.voucherNumber ?? "").startsWith("ADVREP-OUT-"),
      ),
    ).toBe(false);
    const zAdvRepOut = zReport!.cashReconciliation.breakdown.otherCashOut.find(
      (it) => String(it.voucherNumber ?? "").startsWith("ADVREP-OUT-"),
    );
    expect(zAdvRepOut).toBeDefined();

    // Check 3: Treasury Statement Report (reportsTreasuryService)
    const statement = await getTreasuryStatement({
      from: ymd,
      to: ymd,
      branchId: BRANCH_MAIN,
    });
    const bonusStmtRow = statement.movements.find(
      (m) => m.receiptId === Number(bonusPaid.receiptId),
    )!;
    expect(bonusStmtRow).toBeDefined();
    expect(bonusStmtRow.reasonKey).not.toBe("VOUCHER_OUT");
    expect(bonusStmtRow.reason).toContain("مكافأة");

    const payrollStmtRows = statement.movements.filter((m) =>
      m.reasonKey.startsWith("PAYROLL_"),
    );
    expect(payrollStmtRows.length).toBeGreaterThan(0);
    expect(payrollStmtRows[0]!.reason).toContain("راتب");

    // Check 4: Treasury Recent Movements (treasury/movements.ts)
    const movements = await getRecentMovements(
      { branchId: BRANCH_MAIN, limit: 50 },
      { scopedBranchId: null, role: "admin", userId: OWNER.userId },
    );
    const advRepInMov = movements.find((m) =>
      String(m.voucherNumber ?? "").startsWith("ADVREP-IN-"),
    )!;
    expect(advRepInMov).toBeDefined();
    expect(advRepInMov.provenance?.movementType).not.toBe("revenue");
    expect(advRepInMov.provenance?.classification).toContain("سداد سلفة");

    const bonusMov = movements.find(
      (m) => m.rawId === Number(bonusPaid.receiptId),
    )!;
    expect(bonusMov).toBeDefined();
    expect(bonusMov.provenance?.movementType).toBe("expense");
    expect(bonusMov.provenance?.classification).toContain("مكافأة");

    // Check 5: Treasury Dashboard (treasury/dashboard.ts)
    const dashboard = await getDashboard(
      { branchId: BRANCH_MAIN },
      { scopedBranchId: null, role: "admin", userId: OWNER.userId },
    );
    // ADVREP-IN is an advance recovery, not an operational revenue receipt
    expect(money(dashboard.todayReceiptsTotal).toFixed(2)).toBe("0.00");
  });
});
