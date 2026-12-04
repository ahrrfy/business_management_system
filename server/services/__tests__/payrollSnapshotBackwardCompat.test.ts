import Decimal from "decimal.js";
import { eq, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  ALL_POSTING_PROFILES,
  ENTRY_TYPE_PROFILES,
  POSTING_POLICY_HASH,
  PROFILE_POLICIES,
  createPostingIntent,
  createPostingIntentEvidence,
  creditLine,
  debitLine,
  validatePostingIntentPolicy,
  type PostingProfile,
} from "../accounting/postingEngine";
import { adjustDeliveryBalance, postEntry } from "../ledgerService";
import { money, toDbMoney } from "../money";
import {
  payrollBreakdown,
  payrollHash,
  periodAccrualDate,
  recomputeRunTotals,
} from "../payroll/helpers";
import { buildPayrollLegalPolicyEvidence } from "../payroll/legalSnapshot";
import {
  approvePayrollAccrualTx,
  buildPayrollItemSnapshotHash,
  verifyApprovalSnapshotTx,
} from "../payroll/obligations";
import {
  autoSyncEmployeeAdvanceToDraftPayrollTx,
  syncAllAdvancesForDraftRunTx,
} from "../payroll/syncAdvances";
import { PAYROLL_LEGAL_DEFAULTS } from "../payrollLegalService";
import { reconcileDeliveryFloat } from "../reconcileService";
import { withTx } from "../tx";
import { CHART_ACCOUNTS } from "./helpers/operationalChartFixture";

const TABLES = [
  "payrollPenaltyAllocations",
  "payrollObligationAllocations",
  "payrollAccountingEvents",
  "payrollObligations",
  "advanceSettlements",
  "employeeAdvanceRepaymentAllocations",
  "employeeAdvanceRepaymentRequests",
  "terminationAdvanceAllocations",
  "deliveryLedgerEntries",
  "deliveryRemittanceLines",
  "deliveryRemittances",
  "deliveryConsignments",
  "deliveryParties",
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "doubleEntrySettings",
  "accounts",
  "receipts",
  "employeeLoanRequests",
  "employeeSpotBonuses",
  "employeePenalties",
  "employeeTerminations",
  "employeePromotions",
  "employeeAdvances",
  "payrollItems",
  "payrollRuns",
  "payrollLegalSettings",
  "financialPeriods",
  "shifts",
  "employees",
  "branches",
  "users",
];

function db() {
  const value = getDb();
  if (!value) throw new Error("DATABASE_URL not set for tests");
  return value;
}

async function reset() {
  const runner = db();
  await runner.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const table of TABLES) {
    await runner.execute(sql.raw(`TRUNCATE TABLE \`${table}\``));
  }
  await runner.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

async function seedCore() {
  const runner = db();
  await runner.insert(s.branches).values([
    { id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "المبيعات", code: "SALES", type: "SALES" },
  ]);
  await runner.insert(s.users).values([
    {
      id: 1,
      openId: "hr-owner-1",
      role: "admin",
      branchId: 1,
      isOwner: true,
    },
    {
      id: 2,
      openId: "hr-checker-2",
      role: "manager",
      branchId: 1,
      isOwner: true,
    },
  ]);
  await runner.insert(s.employees).values([
    {
      id: 10,
      branchId: 1,
      firstName: "أحمد",
      lastName: "الراوي",
      payType: "monthly",
      salary: "1000000.00",
    },
    {
      id: 20,
      branchId: 2,
      firstName: "سارة",
      lastName: "الكعبي",
      payType: "monthly",
      salary: "800000.00",
    },
  ]);
}

describe("Task 0: Payroll snapshot backward compatibility (v2 vs v3), posting profiles, and 0442 schema", () => {
  beforeEach(async () => {
    await reset();
    await seedCore();
  });

  it("preserves byte-for-byte snapshot hashes and verification for legacy snapshotVersion = 2 runs after 0442 upgrade", async () => {
    const runner = db();
    const policy = buildPayrollLegalPolicyEvidence(PAYROLL_LEGAL_DEFAULTS);
    const period = "2026-07";
    const accrualDate = periodAccrualDate(period);

    // Pre-0442 legacy run: bonus (50,000) was folded directly into `gross` (1,050,000.00),
    // and the upgraded columns carry their SQL defaults (snapshotVersion = 2, spotBonus = "0.00", leaveEncashment = "0.00").
    const runRes = await runner.insert(s.payrollRuns).values({
      period,
      branchId: 1,
      status: "approved",
      revisionNo: 1,
      accrualDate,
      legalPolicySnapshot: policy.snapshot,
      legalPolicyHash: policy.hash,
      employeeCount: 1,
      totalGross: "1050000.00",
      totalOvertime: "25000.00",
      totalCommission: "15000.00",
      totalDeductions: "40000.00",
      totalNet: "1050000.00",
      approvedAt: new Date("2026-07-31T12:00:00.000Z"),
      approvedBy: 2,
    });
    const runId = extractInsertId(runRes);

    const itemRes = await runner.insert(s.payrollItems).values({
      runId,
      employeeId: 10,
      branchIdSnapshot: 1,
      revisionNo: 1,
      payType: "monthly",
      hours: null,
      gross: "1050000.00",
      allowances: "0.00",
      overtime: "25000.00",
      commission: "15000.00",
      deductions: "40000.00",
      wageReduction: "10000.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "30000.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "1050000.00",
    });
    const itemId = extractInsertId(itemRes);

    // Exact historical pre-0442 canonical v2 item object (no spotBonus / leaveEncashment keys!)
    const historicalItemCanonical = {
      version: 2 as const,
      runId,
      itemId,
      employeeId: 10,
      branchId: 1,
      revisionNo: 1,
      payType: "monthly",
      hours: null,
      gross: "1050000.00",
      overtime: "25000.00",
      commission: "15000.00",
      wageReduction: "10000.00",
      advance: "30000.00",
      incomeTax: "0.00",
      socialSecurityEmployee: "0.00",
      socialSecurityEmployer: "0.00",
      eosProvision: "0.00",
      earnedWage: "1080000.00",
      net: "1050000.00",
      expenseTotal: "1080000.00",
      penaltyAllocations: [],
    };
    const historicalItemHash = payrollHash(historicalItemCanonical);

    // Exact historical pre-0442 canonical v1 approval object (no snapshotVersion key!)
    const historicalApprovalCanonical = {
      version: 1 as const,
      runId,
      period,
      revisionNo: 1,
      accrualDate,
      legalPolicyHash: policy.hash,
      employeeCount: 1,
      totalGross: "1050000.00",
      totalOvertime: "25000.00",
      totalCommission: "15000.00",
      totalDeductions: "40000.00",
      totalNet: "1050000.00",
      terminationWageCoverage: null,
      itemHashes: [historicalItemHash],
    };
    const historicalApprovalHash = payrollHash(historicalApprovalCanonical);

    await runner
      .update(s.payrollItems)
      .set({ snapshotHash: historicalItemHash })
      .where(eq(s.payrollItems.id, itemId));
    await runner
      .update(s.payrollRuns)
      .set({ approvalSnapshotHash: historicalApprovalHash })
      .where(eq(s.payrollRuns.id, runId));

    const [storedRun] = await runner
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    const [storedItem] = await runner
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.id, itemId));

    expect((storedRun as Record<string, unknown>).snapshotVersion).toBe(2);
    expect((storedItem as Record<string, unknown>).snapshotVersion).toBe(2);
    expect((storedItem as Record<string, unknown>).spotBonus).toBe("0.00");
    expect((storedItem as Record<string, unknown>).leaveEncashment).toBe(
      "0.00",
    );

    const breakdown = payrollBreakdown(storedItem);
    expect(
      buildPayrollItemSnapshotHash({
        item: storedItem,
        branchId: 1,
        revisionNo: 1,
        breakdown,
        penaltyAllocations: [],
      }),
    ).toBe(historicalItemHash);

    // Must pass verifyApprovalSnapshotTx byte-for-byte without CONFLICT
    const verified = await withTx((tx) =>
      verifyApprovalSnapshotTx(tx, storedRun, { readOnly: true }),
    );
    expect(verified).toHaveLength(1);
    expect(verified[0]!.snapshotHash).toBe(historicalItemHash);
  });

  it("computes payrollBreakdown, recomputeRunTotals, approvePayrollAccrualTx, and verifyApprovalSnapshotTx for snapshotVersion = 3 and detects tampering on spotBonus / leaveEncashment", async () => {
    const runner = db();
    const policy = buildPayrollLegalPolicyEvidence(PAYROLL_LEGAL_DEFAULTS);
    const period = "2026-08";

    // Base gross = 1,000,000; spotBonus = 50,000; leaveEncashment = 25,000; overtime = 10,000; commission = 15,000
    // => grossEarned = 1,100,000.00
    // deductions = wageReduction (20,000) + advanceDeduction (30,000) = 50,000.00
    // => earnedWage = 1,080,000.00, net = 1,050,000.00
    const runRes = await runner.insert(s.payrollRuns).values({
      period,
      branchId: 1,
      status: "draft",
      revisionNo: 1,
      snapshotVersion: 3,
      legalPolicySnapshot: policy.snapshot,
      legalPolicyHash: policy.hash,
    } as typeof s.payrollRuns.$inferInsert);
    const runId = extractInsertId(runRes);

    const itemRes = await runner.insert(s.payrollItems).values({
      runId,
      employeeId: 10,
      branchIdSnapshot: 1,
      revisionNo: 1,
      snapshotVersion: 3,
      payType: "monthly",
      gross: "1000000.00",
      spotBonus: "50000.00",
      leaveEncashment: "25000.00",
      leaveDeduction: "12000.00",
      suspensionDeduction: "8000.00",
      contractSalarySnapshot: "1000000.00",
      allowances: "0.00",
      overtime: "10000.00",
      commission: "15000.00",
      deductions: "50000.00",
      wageReduction: "20000.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "30000.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "1050000.00",
    } as typeof s.payrollItems.$inferInsert);
    const itemId = extractInsertId(itemRes);

    // Seed matching active advance so approvePayrollAccrualTx settles it cleanly
    await runner.insert(s.employeeAdvances).values({
      employeeId: 10,
      branchId: 1,
      amount: "30000.00",
      remaining: "30000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: period,
      status: "ACTIVE",
      createdBy: 1,
    });

    await withTx((tx) => recomputeRunTotals(tx, runId));

    const [recomputedRun] = await runner
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));

    // totalGross includes gross (1,000,000) + spotBonus (50,000) + leaveEncashment (25,000) = 1,075,000.00
    expect(recomputedRun.totalGross).toBe("1075000.00");
    expect(recomputedRun.totalOvertime).toBe("10000.00");
    expect(recomputedRun.totalCommission).toBe("15000.00");
    expect(recomputedRun.totalDeductions).toBe("50000.00");
    expect(recomputedRun.totalNet).toBe("1050000.00");
    // Exact header identity: totalGross + totalOvertime + totalCommission - totalDeductions === totalNet
    expect(
      money(recomputedRun.totalGross)
        .plus(money(recomputedRun.totalOvertime))
        .plus(money(recomputedRun.totalCommission))
        .minus(money(recomputedRun.totalDeductions))
        .toFixed(2),
    ).toBe(money(recomputedRun.totalNet).toFixed(2));

    const [draftItem] = await runner
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.id, itemId));

    const breakdown = payrollBreakdown(draftItem);
    expect(breakdown.earnedWage.toFixed(2)).toBe("1080000.00");
    expect(breakdown.net.toFixed(2)).toBe("1050000.00");
    expect(breakdown.expenseTotal.toFixed(2)).toBe("1080000.00");

    await withTx((tx) =>
      approvePayrollAccrualTx(tx, {
        run: recomputedRun,
        items: [{ ...draftItem, currentBranchId: 1 }],
        actorUserId: 2,
        approvedAt: new Date("2026-08-31T12:00:00.000Z"),
      }),
    );

    const [approvedRun] = await runner
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    expect(approvedRun.status).toBe("approved");

    const verified = await withTx((tx) =>
      verifyApprovalSnapshotTx(tx, approvedRun, { readOnly: true }),
    );
    expect(verified).toHaveLength(1);

    // Tamper with spotBonus & leaveEncashment (keeping sum equal so payrollBreakdown passes, testing canonicalItem v3 hash!)
    await runner
      .update(s.payrollItems)
      .set({
        spotBonus: "40000.00",
        leaveEncashment: "35000.00",
      } as Partial<typeof s.payrollItems.$inferInsert>)
      .where(eq(s.payrollItems.id, itemId));

    await expect(
      withTx((tx) =>
        verifyApprovalSnapshotTx(tx, approvedRun, { readOnly: true }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("preserves snapshotVersion = 3 spotBonus and leaveEncashment in totalGross and item net across syncAdvances", async () => {
    const runner = db();
    const policy = buildPayrollLegalPolicyEvidence(PAYROLL_LEGAL_DEFAULTS);
    const period = "2026-09";

    const runRes = await runner.insert(s.payrollRuns).values({
      period,
      branchId: 1,
      status: "draft",
      revisionNo: 1,
      snapshotVersion: 3,
      legalPolicySnapshot: policy.snapshot,
      legalPolicyHash: policy.hash,
    });
    const runId = extractInsertId(runRes);

    const itemRes = await runner.insert(s.payrollItems).values({
      runId,
      employeeId: 10,
      branchIdSnapshot: 1,
      revisionNo: 1,
      snapshotVersion: 3,
      payType: "monthly",
      gross: "1000000.00",
      spotBonus: "50000.00",
      leaveEncashment: "25000.00",
      allowances: "0.00",
      overtime: "10000.00",
      commission: "15000.00",
      deductions: "0.00",
      wageReduction: "0.00",
      penaltySnapshotComplete: true,
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "1100000.00",
    });
    const itemId = extractInsertId(itemRes);

    await withTx((tx) => recomputeRunTotals(tx, runId));

    // 1. Grant an advance after draft creation and run syncAllAdvancesForDraftRunTx (as approveRun does)
    await runner.insert(s.employeeAdvances).values({
      employeeId: 10,
      branchId: 1,
      amount: "60000.00",
      remaining: "60000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: period,
      status: "ACTIVE",
      createdBy: 1,
    });

    const changed = await withTx((tx) => syncAllAdvancesForDraftRunTx(tx, runId));
    expect(changed).toBe(true);

    const [syncedRun1] = await runner
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    const [syncedItem1] = await runner
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.id, itemId));

    expect(syncedRun1.totalGross).toBe("1075000.00");
    expect(syncedRun1.totalDeductions).toBe("60000.00");
    expect(syncedRun1.totalNet).toBe("1040000.00");
    expect(syncedItem1.advanceDeduction).toBe("60000.00");
    expect(syncedItem1.net).toBe("1040000.00");
    expect(() => payrollBreakdown(syncedItem1)).not.toThrow();

    // 2. Grant a second advance and exercise autoSyncEmployeeAdvanceToDraftPayrollTx
    await runner.insert(s.employeeAdvances).values({
      employeeId: 10,
      branchId: 1,
      amount: "40000.00",
      remaining: "40000.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: period,
      status: "ACTIVE",
      createdBy: 1,
    });

    await withTx((tx) =>
      autoSyncEmployeeAdvanceToDraftPayrollTx(tx, 10, period),
    );

    const [syncedRun2] = await runner
      .select()
      .from(s.payrollRuns)
      .where(eq(s.payrollRuns.id, runId));
    const [syncedItem2] = await runner
      .select()
      .from(s.payrollItems)
      .where(eq(s.payrollItems.id, itemId));

    expect(syncedRun2.totalGross).toBe("1075000.00");
    expect(syncedRun2.totalDeductions).toBe("100000.00");
    expect(syncedRun2.totalNet).toBe("1000000.00");
    expect(syncedItem2.advanceDeduction).toBe("100000.00");
    expect(syncedItem2.net).toBe("1000000.00");
    expect(() => payrollBreakdown(syncedItem2)).not.toThrow();
  });

  it("validates new & updated posting profiles and keeps reconcileDeliveryFloat at 0.00 drift in OFF and P2 modes", async () => {
    const spotReturnProfile = "PAYMENT_IN_SPOT_BONUS_RETURN" as PostingProfile;
    const shortfallBridgeProfile =
      "DELIVERY_SHORTFALL_TO_EMPLOYEE_ADVANCE" as PostingProfile;

    expect(ALL_POSTING_PROFILES).toContain(spotReturnProfile);
    expect(ALL_POSTING_PROFILES).toContain(shortfallBridgeProfile);
    expect(ENTRY_TYPE_PROFILES.PAYMENT_IN).toContain(spotReturnProfile);

    // 1. PAYMENT_IN_SPOT_BONUS_RETURN
    for (const cashRole of [
      "TREASURY_CASH",
      "CASH",
      "CARD_BANK",
      "PAYMENT_WALLET",
    ] as const) {
      const components = {
        roleDebits: { [cashRole]: "50000.00" },
        roleCredits: { SALARIES: "50000.00" },
      };
      const intent = createPostingIntent(
        spotReturnProfile,
        "PAYMENT_IN",
        [debitLine(cashRole, "50000.00"), creditLine("SALARIES", "50000.00")],
        components,
      );
      expect(() =>
        createPostingIntentEvidence(intent, {
          amount: "50000.00",
          ...components,
        }),
      ).not.toThrow();
    }

    // 2. ADJUST_PAYROLL_ACCRUAL & ADJUST_PAYROLL_ACCRUAL_REVERSAL with INTERBRANCH_CLEARING
    const payrollInterbranchComponents = {
      roleDebits: { SALARIES: "800000.00" },
      roleCredits: {
        ACCRUED_SALARY: "650000.00",
        EMPLOYEE_ADVANCES: "50000.00",
        INTERBRANCH_CLEARING: "100000.00",
      },
    };
    const payrollInterbranchIntent = createPostingIntent(
      "ADJUST_PAYROLL_ACCRUAL",
      "ADJUST",
      [
        debitLine("SALARIES", "800000.00"),
        creditLine("ACCRUED_SALARY", "650000.00"),
        creditLine("EMPLOYEE_ADVANCES", "50000.00"),
        creditLine("INTERBRANCH_CLEARING", "100000.00"),
      ],
      payrollInterbranchComponents,
    );
    expect(() =>
      validatePostingIntentPolicy(payrollInterbranchIntent, "ADJUST", {
        amount: "800000.00",
        ...payrollInterbranchComponents,
      }),
    ).not.toThrow();

    // Origin branch clearing leg (amount = 0.00 because expense stays in payroll branch)
    const originBranchClearingComponents = {
      roleDebits: { INTERBRANCH_CLEARING: "100000.00" },
      roleCredits: { EMPLOYEE_ADVANCES: "100000.00" },
    };
    const originBranchClearingIntent = createPostingIntent(
      "ADJUST_PAYROLL_ACCRUAL",
      "ADJUST",
      [
        debitLine("INTERBRANCH_CLEARING", "100000.00"),
        creditLine("EMPLOYEE_ADVANCES", "100000.00"),
      ],
      originBranchClearingComponents,
    );
    expect(() =>
      validatePostingIntentPolicy(originBranchClearingIntent, "ADJUST", {
        amount: "0.00",
        ...originBranchClearingComponents,
      }),
    ).not.toThrow();

    const payrollInterbranchReversalComponents = {
      roleDebits: {
        ACCRUED_SALARY: "650000.00",
        EMPLOYEE_ADVANCES: "50000.00",
        INTERBRANCH_CLEARING: "100000.00",
      },
      roleCredits: { SALARIES: "800000.00" },
    };
    const payrollInterbranchReversalIntent = createPostingIntent(
      "ADJUST_PAYROLL_ACCRUAL_REVERSAL",
      "ADJUST",
      [
        debitLine("ACCRUED_SALARY", "650000.00"),
        debitLine("EMPLOYEE_ADVANCES", "50000.00"),
        debitLine("INTERBRANCH_CLEARING", "100000.00"),
        creditLine("SALARIES", "800000.00"),
      ],
      payrollInterbranchReversalComponents,
    );
    expect(() =>
      validatePostingIntentPolicy(payrollInterbranchReversalIntent, "ADJUST", {
        amount: "-800000.00",
        ...payrollInterbranchReversalComponents,
      }),
    ).not.toThrow();

    // 3. ADJUST_EOS_SETTLEMENT & ADJUST_EOS_SETTLEMENT_REVERSAL with OTHER_REVENUE
    const eosWithRecoverySurplusComponents = {
      roleDebits: {
        SALARIES: "100000.00",
        EOS_PROVISION: "400000.00",
      },
      roleCredits: {
        ACCRUED_SALARY: "250000.00",
        EMPLOYEE_ADVANCES: "100000.00",
        OTHER_REVENUE: "150000.00",
      },
    };
    const eosIntent = createPostingIntent(
      "ADJUST_EOS_SETTLEMENT",
      "ADJUST",
      [
        debitLine("SALARIES", "100000.00"),
        debitLine("EOS_PROVISION", "400000.00"),
        creditLine("ACCRUED_SALARY", "250000.00"),
        creditLine("EMPLOYEE_ADVANCES", "100000.00"),
        creditLine("OTHER_REVENUE", "150000.00"),
      ],
      eosWithRecoverySurplusComponents,
    );
    expect(() =>
      validatePostingIntentPolicy(
        eosIntent,
        "ADJUST",
        eosWithRecoverySurplusComponents,
      ),
    ).not.toThrow();

    const eosReversalComponents = {
      roleDebits: {
        ACCRUED_SALARY: "250000.00",
        EMPLOYEE_ADVANCES: "100000.00",
        OTHER_REVENUE: "150000.00",
      },
      roleCredits: {
        SALARIES: "100000.00",
        EOS_PROVISION: "400000.00",
      },
    };
    const eosReversalIntent = createPostingIntent(
      "ADJUST_EOS_SETTLEMENT_REVERSAL",
      "ADJUST",
      [
        debitLine("ACCRUED_SALARY", "250000.00"),
        debitLine("EMPLOYEE_ADVANCES", "100000.00"),
        debitLine("OTHER_REVENUE", "150000.00"),
        creditLine("SALARIES", "100000.00"),
        creditLine("EOS_PROVISION", "400000.00"),
      ],
      eosReversalComponents,
    );
    expect(() =>
      validatePostingIntentPolicy(
        eosReversalIntent,
        "ADJUST",
        eosReversalComponents,
      ),
    ).not.toThrow();

    // 4. DELIVERY_SHORTFALL_TO_EMPLOYEE_ADVANCE + reconcileDeliveryFloat in OFF & ACTIVE/SHADOW modes
    const runner = db();
    const bridgeEntryType = PROFILE_POLICIES[shortfallBridgeProfile].entryType;

    // Party 1: OFF mode
    await runner.insert(s.deliveryParties).values([
      {
        id: 1,
        name: "مندوب ١",
        partyType: "INDIVIDUAL",
        userId: 2,
        currentBalance: "0.00",
      },
      {
        id: 2,
        name: "مندوب ٢",
        partyType: "INDIVIDUAL",
        currentBalance: "0.00",
      },
    ]);

    await withTx(async (tx) => {
      await adjustDeliveryBalance(tx, 1, new Decimal("40000.00"));
      await postEntry(tx, {
        entryType: "DELIVERY_DISPATCH",
        postingIntent: createPostingIntent(
          "DELIVERY_DISPATCH_COD",
          "DELIVERY_DISPATCH",
          [],
        ),
        branchId: 1,
        deliveryPartyId: 1,
        amount: new Decimal("40000.00"),
        dedupeKey: "TEST:DISPATCH:1",
      });
      await tx.insert(s.deliveryLedgerEntries).values({
        eventKey: "TEST:SHORTFALL_ASSIGNED:1",
        partyId: 1,
        branchId: 1,
        entryType: "SHORTFALL_ASSIGNED",
        amount: "40000.00",
        createdBy: 1,
      });

      // Convert 15,000 shortfall to employee advance in OFF mode
      const bridgeAmount = new Decimal("15000.00");
      const bridgeComponents = {
        roleDebits: { EMPLOYEE_ADVANCES: toDbMoney(bridgeAmount) },
        roleCredits: { DELIVERY_FLOAT: toDbMoney(bridgeAmount) },
      };
      await adjustDeliveryBalance(tx, 1, bridgeAmount.neg());
      await tx.insert(s.deliveryLedgerEntries).values({
        eventKey: "TEST:SHORTFALL_SETTLED:1",
        partyId: 1,
        branchId: 1,
        entryType: "SHORTFALL_SETTLED",
        amount: "15000.00",
        createdBy: 1,
      });
      await postEntry(tx, {
        entryType: bridgeEntryType,
        postingIntent: createPostingIntent(
          shortfallBridgeProfile,
          bridgeEntryType,
          [
            debitLine("EMPLOYEE_ADVANCES", bridgeAmount),
            creditLine("DELIVERY_FLOAT", bridgeAmount),
          ],
          bridgeComponents,
        ),
        postingSourceComponents: bridgeComponents,
        branchId: 1,
        deliveryPartyId: 1,
        amount: bridgeAmount,
        dedupeKey: "DELIVERY_SHORTFALL_TO_ADVANCE:1",
      });
    });

    expect(await reconcileDeliveryFloat()).toEqual([]);

    // Party 2: ACTIVE double-entry mode (verifies journal lines + postingIntentHash + reconcileDeliveryFloat)
    await runner.insert(s.accounts).values(CHART_ACCOUNTS);
    await runner
      .update(s.doubleEntrySettings)
      .set({
        mode: "ACTIVE",
        shadowStartedAt: new Date("2026-01-01T00:00:00.000Z"),
        shadowCycleId: "cycle-task0-test",
        shadowOpeningHash: "a".repeat(64),
        policyApprovalReference: "TASK0-APPROVED",
        policyApprovalPolicyHash: POSTING_POLICY_HASH,
        policyApprovalCycleId: "cycle-task0-test",
        policyApprovalOpeningHash: "a".repeat(64),
        policyAccountantName: "المحاسب",
        policyApprovedAt: new Date("2026-02-01T00:00:00.000Z"),
        policyApprovedBy: 2,
      })
      .where(eq(s.doubleEntrySettings.id, 1));

    await withTx(async (tx) => {
      await adjustDeliveryBalance(tx, 2, new Decimal("30000.00"));
      await postEntry(tx, {
        entryType: "DELIVERY_DISPATCH",
        postingIntent: createPostingIntent(
          "DELIVERY_DISPATCH_COD",
          "DELIVERY_DISPATCH",
          [],
        ),
        branchId: 1,
        deliveryPartyId: 2,
        amount: new Decimal("30000.00"),
        dedupeKey: "TEST:DISPATCH:2",
      });
      await tx.insert(s.deliveryLedgerEntries).values({
        eventKey: "TEST:SHORTFALL_ASSIGNED:2",
        partyId: 2,
        branchId: 1,
        entryType: "SHORTFALL_ASSIGNED",
        amount: "30000.00",
        createdBy: 1,
      });

      const bridgeAmount = new Decimal("30000.00");
      const bridgeComponents = {
        roleDebits: { EMPLOYEE_ADVANCES: toDbMoney(bridgeAmount) },
        roleCredits: { DELIVERY_FLOAT: toDbMoney(bridgeAmount) },
      };
      await adjustDeliveryBalance(tx, 2, bridgeAmount.neg());
      await tx.insert(s.deliveryLedgerEntries).values({
        eventKey: "TEST:SHORTFALL_SETTLED:2",
        partyId: 2,
        branchId: 1,
        entryType: "SHORTFALL_SETTLED",
        amount: "30000.00",
        createdBy: 1,
      });
      await postEntry(tx, {
        entryType: bridgeEntryType,
        postingIntent: createPostingIntent(
          shortfallBridgeProfile,
          bridgeEntryType,
          [
            debitLine("EMPLOYEE_ADVANCES", bridgeAmount),
            creditLine("DELIVERY_FLOAT", bridgeAmount),
          ],
          bridgeComponents,
        ),
        postingSourceComponents: bridgeComponents,
        branchId: 1,
        deliveryPartyId: 2,
        amount: bridgeAmount,
        dedupeKey: "DELIVERY_SHORTFALL_TO_ADVANCE:2",
      });
    });

    expect(await reconcileDeliveryFloat()).toEqual([]);
    const [activeEntry] = await runner
      .select()
      .from(s.accountingEntries)
      .where(
        eq(s.accountingEntries.dedupeKey, "DELIVERY_SHORTFALL_TO_ADVANCE:2"),
      );
    expect(activeEntry.postingProfile).toBe(shortfallBridgeProfile);
  });

  it("exposes all 0442 unified HR/Payroll columns, enums, and named constraints in drizzle schema", () => {
    const colNames = (table: Parameters<typeof getTableConfig>[0]) =>
      new Set(getTableConfig(table).columns.map((c) => c.name));

    expect(
      colNames(s.payrollLegalSettings).has("enforceTenPercentPenaltyCap"),
    ).toBe(true);
    expect(colNames(s.payrollRuns).has("snapshotVersion")).toBe(true);
    for (const col of [
      "snapshotVersion",
      "spotBonus",
      "leaveEncashment",
      "leaveDeduction",
      "suspensionDeduction",
      "contractSalarySnapshot",
    ]) {
      expect(colNames(s.payrollItems).has(col)).toBe(true);
    }
    expect(colNames(s.payrollItems).has("penaltyDeduction")).toBe(false);

    expect(s.employeeAdvances.sourceType.enumValues).toEqual([
      "SALARY_ADVANCE",
      "INSTALLMENT_LOAN",
      "OTHER_DEDUCTION",
      "LEGACY_UNCLASSIFIED",
    ]);
    for (const col of [
      "installmentsCount",
      "deferredForPeriod",
      "cancelledAt",
      "sourceEntryId",
      "originAdvanceId",
    ]) {
      expect(colNames(s.employeeAdvances).has(col)).toBe(true);
    }

    expect(s.advanceSettlements.direction.enumValues).toEqual([
      "APPLY",
      "REVERSE",
      "CARRYOVER_OUT",
    ]);
    expect(
      colNames(s.employeeAdvanceRepaymentRequests).has("targetAdvanceId"),
    ).toBe(true);

    for (const col of [
      "suspensionFrom",
      "suspensionTo",
      "waivedAmount",
      "waivedById",
      "waivedAt",
      "waiverReason",
    ]) {
      expect(colNames(s.employeePenalties).has(col)).toBe(true);
    }
    expect(s.employeePenalties.penaltyType.enumValues).toContain("DISMISSAL");

    const penaltyAllocCols = getTableConfig(
      s.payrollPenaltyAllocations,
    ).columns;
    expect(penaltyAllocCols.find((c) => c.name === "runId")?.notNull).toBe(
      false,
    );
    expect(penaltyAllocCols.find((c) => c.name === "itemId")?.notNull).toBe(
      false,
    );
    expect(colNames(s.payrollPenaltyAllocations).has("terminationId")).toBe(
      true,
    );
    expect(
      colNames(s.payrollPenaltyAllocations).has("paypenaltyDirection"),
    ).toBe(true);
    expect(colNames(s.payrollPenaltyAllocations).has("reversalOfId")).toBe(
      true,
    );

    for (const col of [
      "penaltyRecovery",
      "commissionClawbackRecovery",
      "settlementCashBucket",
      "settlementShiftId",
      "excessDebtHandling",
      "excessDebtWaivedAmount",
    ]) {
      expect(colNames(s.employeeTerminations).has(col)).toBe(true);
    }

    expect(s.employeePromotions.status.enumValues).toEqual([
      "pending",
      "approved",
      "cancelled",
      "rejected",
    ]);
    expect(colNames(s.employees).has("preferredPayoutMethod")).toBe(true);

    for (const col of [
      "paymentMethod",
      "cashBucket",
      "shiftId",
      "referenceNumber",
      "cardLastFour",
    ]) {
      expect(colNames(s.employeeLoanRequests).has(col)).toBe(true);
      expect(colNames(s.employeeSpotBonuses).has(col)).toBe(true);
    }
    for (const col of [
      "returnReceiptId",
      "returnedAt",
      "returnedById",
      "returnReason",
    ]) {
      expect(colNames(s.employeeSpotBonuses).has(col)).toBe(true);
    }
  });
});
