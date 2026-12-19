import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  createPostingIntent,
  signedPostingLines,
  validatePostingIntentPolicy,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { filterDisbursedActiveAdvancesTx } from "../advances/advancesService";
import { type UserMonthBase } from "../commissions/base";
import {
  commissionLineDedupeKey,
  commissionLinePayoutRef,
  getStandaloneDisbursedLinesMap,
  STANDALONE_COMMISSION_DISBURSED_MARKER,
} from "../commissions/disbursement";
import {
  evaluateEmployeeCommission,
  type PlanWithTiers,
} from "../commissions/engine";
import {
  assertCommissionArtifactReadyForPayrollTx,
  OWNER_DEFERRED_COMMISSIONS_MARKER,
} from "../commissions/payrollReadiness";
import { checkEmployeeDuplicate } from "../employeeService";
import { money } from "../money";

function makePlan(overrides: Partial<PlanWithTiers> = {}): PlanWithTiers {
  return {
    id: 9,
    name: "خطة عمولة تجريبية",
    basis: "COLLECTED",
    tierMode: "AMOUNT_SLAB",
    perInvoiceFixedAmount: new Decimal(0),
    perInvoiceMinNetAmount: new Decimal(0),
    bountyPerWorkOrder: new Decimal(0),
    bountyPerOnlineOrder: new Decimal(0),
    cashierBalancingAllowance: new Decimal(0),
    cashierDisqualificationThreshold: new Decimal(5000),
    tiers: [
      {
        sort: 0,
        threshold: new Decimal(0),
        ratePct: new Decimal(5),
        fixedBonus: new Decimal(0),
      },
    ],
    ...overrides,
  };
}

function makeBase(overrides: Partial<UserMonthBase> = {}): UserMonthBase {
  return {
    sales: new Decimal(0),
    returns: new Decimal(0),
    consigDeduction: new Decimal(0),
    consigReturnReversal: new Decimal(0),
    badDebtWriteOffs: new Decimal(0),
    collectedAmount: new Decimal(0),
    collectedRefunds: new Decimal(0),
    ownedCogs: new Decimal(0),
    saleEntryCount: 0,
    returnEntryCount: 0,
    fulfilledOrderCount: 0,
    workOrderCount: 0,
    invoiceShares: [],
    splitSuspectCount: 0,
    ...overrides,
  };
}

/**
 * Lightweight mock Drizzle query runner returning canned table rows in order.
 */
function createMockRunner(
  responses: Array<unknown[]>,
) {
  let idx = 0;
  const nextRows = () => {
    const out = responses[idx] ?? [];
    idx += 1;
    return out;
  };
  const makeChain = () => {
    let resolved: unknown[] | null = null;
    const ensure = () => {
      if (!resolved) resolved = nextRows();
      return resolved;
    };
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      as: () => ({ createdBy: "woCreatedBy" }),
      limit: () => chain,
      for: () => chain,
      then: (
        onFulfilled?: (v: unknown[]) => unknown,
        onRejected?: (e: unknown) => unknown,
      ) => Promise.resolve(ensure()).then(onFulfilled, onRejected),
    };
    return chain;
  };
  return {
    select: () => makeChain(),
  };
}

describe("PR #9: HR, Payroll <-> Commissions Non-Interference, Clawback Math & Deactivation Guards", () => {
  describe("1. Commissions <-> Payroll Non-Interference & Standalone Disbursement Rail", () => {
    it("prevents digitalPayoutHold from blocking base salary approval/payout when Owner explicitly deferred commissions", async () => {
      // Sequence inside assertCommissionArtifactReadyForPayrollTx:
      // 1) commissionRuns select -> run with payrollRunId: null (uncaptured)
      // 2) loadEligible -> 1 active eligible employee
      // 3) employees status select -> active
      // 4) positive lines select -> 1 line
      // 5) standalone receipts select -> none yet
      // 6) getDigitalCommissionPayoutHold -> commissionRunLines select (legacy unstamped line with baseSales > 0)
      // 7) getDigitalCommissionPayoutHold -> digitalSaleDetails select (has digital sale -> triggers digitalPayoutHold!)
      const makeHoldTx = () =>
        createMockRunner([
          // 1) commissionRuns select
          [
            {
              id: 77,
              period: "2026-08",
              computedAt: new Date("2026-08-31T10:00:00Z"),
              status: "approved",
              createdBy: 10,
              payrollRunId: null,
              notes: null,
            },
          ],
          // 2) loadEligible
          [{ employeeId: 5, planId: 1, effectiveFrom: "2026-01", userId: 50, branchId: 1 }],
          // 3) employees status select
          [{ id: 5, status: "active" }],
          // 4) positive lines select
          [{ id: 501 }],
          // 5) standalone receipts select
          [],
          // 6) getDigitalCommissionPayoutHold -> paid payrollRuns select
          [],
          // 7) getDigitalCommissionPayoutHold -> commissionRunLines select (legacy unstamped line)
          [
            {
              userId: 50,
              detail: {},
              createdAt: new Date("2026-08-31T10:00:00Z"),
            },
          ],
          // 8) readDigitalSources -> accountingEntries events
          [
            {
              entryId: 91,
              invoiceId: 700,
              branchId: 1,
              entryDate: new Date("2026-08-15T10:00:00Z"),
              entryType: "SALE",
              revenue: "10000.00",
              amount: "10000.00",
              userId: 50,
              share: new Decimal(1),
            },
          ],
          // 9) readDigitalSources -> digitalSaleDetails
          [
            {
              id: 1,
              invoiceId: 700,
              settlementMode: "PREPAID",
              sellPrice: new Decimal("10000.00"),
            },
          ],
        ]);

      // Without Owner deferral: digitalPayoutHold blocks
      await expect(
        assertCommissionArtifactReadyForPayrollTx(
          makeHoldTx() as never,
          "2026-08",
          { allowUnapprovedCommissionsForOwner: false, payrollRunId: 900 },
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      // With Owner deferral ([COMMISSIONS_DEFERRED_BY_OWNER]) and NOT captured in payrollRunId 900:
      // NEVER freezes base salary approval or disbursement!
      const deferredReadiness = await assertCommissionArtifactReadyForPayrollTx(
        makeHoldTx() as never,
        "2026-08",
        { allowUnapprovedCommissionsForOwner: true, payrollRunId: 900 },
      );
      expect(deferredReadiness.digitalPayoutHold).toBeTruthy();
      expect(deferredReadiness.capturedPayrollRunId).toBeNull();
      expect(OWNER_DEFERRED_COMMISSIONS_MARKER).toBe(
        "[COMMISSIONS_DEFERRED_BY_OWNER]",
      );
    });

    it("treats standalone-disbursed commission runs as settled for payroll readiness and builds valid PAYMENT_OUT_EXPENSE posting intent", async () => {
      expect(commissionLinePayoutRef(42, 7)).toBe("COMM-RUN-42-L7");
      expect(commissionLineDedupeKey(42, 7)).toBe("COMMISSION_PAYOUT:42:7");
      expect(STANDALONE_COMMISSION_DISBURSED_MARKER).toBe(
        "[COMMISSION_STANDALONE_DISBURSED]",
      );

      const mockReceiptsRunner = createMockRunner([
        [
          {
            id: 3001,
            referenceNumber: "COMM-RUN-42-L7",
            voucherNumber: "PV-001",
            amount: "25000.00",
            paymentMethod: "CASH",
            executedAt: new Date("2026-08-31T12:00:00Z"),
            createdAt: new Date("2026-08-31T12:00:00Z"),
          },
        ],
      ]);
      const paidMap = await getStandaloneDisbursedLinesMap(
        mockReceiptsRunner as never,
        42,
      );
      expect(paidMap.size).toBe(1);
      expect(paidMap.get(7)).toMatchObject({
        lineId: 7,
        receiptId: 3001,
        voucherNumber: "PV-001",
        amount: "25000.00",
      });

      const amt = money("25000.00");
      const sourceComponents: PostingSourceComponents = {
        roleDebits: { SALARIES: amt },
        roleCredits: { TREASURY_CASH: amt },
      };
      const intent = createPostingIntent(
        "PAYMENT_OUT_EXPENSE",
        "PAYMENT_OUT",
        signedPostingLines("SALARIES", "TREASURY_CASH", amt),
        sourceComponents,
      );
      expect(() =>
        validatePostingIntentPolicy(intent, "PAYMENT_OUT", {
          amount: amt,
          ...sourceComponents,
        }),
      ).not.toThrow();
    });

    it("keeps Owner commission-deferral action accessible in Payroll.tsx even when digitalPayoutHold or uncaptured run exists", () => {
      const payrollUi = readFileSync(
        path.resolve(process.cwd(), "client/src/pages/Payroll.tsx"),
        "utf8",
      );
      expect(payrollUi).toContain("isCommissionDeferredRun");
      expect(payrollUi).toContain("اعتماد الرواتب دون انتظار العمولات");
      expect(payrollUi).not.toMatch(
        /isOwner\s*&&\s*isDraft\s*&&\s*run\s*&&\s*!commissionReadiness\?\.digitalPayoutHold\s*&&\s*!commissionUncaptured/,
      );
    });
  });

  describe("2. Commission Base Exclusions & COLLECTED Clawback Math", () => {
    it("eliminates 200% double-clawback on COLLECTED-basis prior-month returns while preserving same-month refund deduction", () => {
      // Scenario: Seller collected 500,000 in M2, and refunded 100,000 cash in M2 for an M1 invoice.
      // Historical clawback already claws back 5% of 100,000 = 5,000 from M1!
      // M2 grossBase MUST NOT also subtract that same 100,000 a second time (which previously caused a 10,000 = 200% loss!).
      const plan = makePlan({ basis: "COLLECTED" });
      const base = makeBase({
        collectedAmount: new Decimal("500000"),
        collectedRefunds: new Decimal("100000"),
      });

      const priorMonthClawed = evaluateEmployeeCommission({
        plan,
        base,
        carrySnapshot: undefined,
        target: null,
        clawedReturnBase: new Decimal("100000"),
        historicalClawback: new Decimal("5000"),
      });
      // M2 effectiveBase remains 500,000 -> M2 tier commission = 25,000 - 5,000 clawback = 20,000 (exact 100% clawback, NOT 15,000!)
      expect(priorMonthClawed.effectiveBase.toFixed(2)).toBe("500000.00");
      expect(priorMonthClawed.tierCommission.toFixed(2)).toBe("25000.00");
      expect(priorMonthClawed.totalLineCommission.toFixed(2)).toBe("20000.00");

      // Same-month refund (clawedReturnBase = 0, historicalClawback = 0): deducted normally once (500,000 - 100,000 = 400,000 -> 20,000)
      const sameMonthRefund = evaluateEmployeeCommission({
        plan,
        base,
        carrySnapshot: undefined,
        target: null,
        clawedReturnBase: new Decimal(0),
        historicalClawback: new Decimal(0),
      });
      expect(sameMonthRefund.effectiveBase.toFixed(2)).toBe("400000.00");
      expect(sameMonthRefund.totalLineCommission.toFixed(2)).toBe("20000.00");
    });

    it("enforces active-plan filter, catalog digital exclusion, and single deliveryFee deduction on courier remittances", () => {
      const engineSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/engine.ts"),
        "utf8",
      );
      const baseSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/base.ts"),
        "utf8",
      );
      const clawbackSrc = readFileSync(
        path.resolve(
          process.cwd(),
          "server/services/commissions/clawbackPosting.ts",
        ),
        "utf8",
      );

      // Inactive commissionPlans (isActive = false) excluded in loadEligible
      expect(engineSrc).toContain("eq(commissionPlans.isActive, true)");

      // Digital cards & subscriptions excluded via both digitalSaleDetails AND products.productType IN ('DIGITAL_CARD', 'DIGITAL')
      expect(baseSrc).toContain("IN ('DIGITAL_CARD', 'DIGITAL')");
      expect(clawbackSrc).toContain("IN ('DIGITAL_CARD', 'DIGITAL')");

      // Courier remittance uses grossApplied / (cashReceived + feeOffset) before applying nonDeliveryRatioSql once
      expect(baseSrc).toContain("deliveryRemittanceLines.grossApplied");
      expect(baseSrc).toContain("deliveryRemittanceLines.feeOffset");
      expect(baseSrc).not.toMatch(
        /\$\{deliveryRemittanceLines\.cashReceived\}\s*\*\s*\$\{nonDeliveryRatioSql\}/,
      );

      // Collected-basis clawback caps return base by actual collected merchandise in origin period and caps delta at origLine award
      expect(clawbackSrc).toContain("collectedMerchByInvoiceInOrigin");
      expect(clawbackSrc).toContain("maxOriginLineAward");
    });
  });

  describe("3. Reopened Payroll Drafts (revisionNo >= 1), Undisbursed Loan Guard & HR Lifecycle", () => {
    it("guards undisbursed or unapproved loan/advance payout vouchers from premature installment deduction", async () => {
      const advances = [
        { id: 101, receiptId: 501, amount: "300000.00", remaining: "300000.00" }, // APPROVED + COMPLETED -> eligible
        { id: 102, receiptId: 502, amount: "300000.00", remaining: "300000.00" }, // PENDING_APPROVAL -> blocked!
        { id: 103, receiptId: 503, amount: "300000.00", remaining: "300000.00" }, // APPROVED but PENDING execution -> blocked!
        { id: 104, receiptId: null, amount: "150000.00", remaining: "150000.00" }, // linked to PENDING loan request -> blocked!
        { id: 105, receiptId: null, amount: "50000.00", remaining: "50000.00" }, // OTHER_DEDUCTION carry-over with no pending voucher -> eligible
      ];

      const mockTx = createMockRunner([
        // employeeLoanRequests linked by advanceId
        [
          { advanceId: 101, status: "DISBURSED", receiptId: 501 },
          { advanceId: 104, status: "APPROVED", receiptId: null }, // not DISBURSED yet!
        ],
        // receipts status rows
        [
          { id: 501, status: "COMPLETED", approvalStatus: "APPROVED" },
          { id: 502, status: "PENDING", approvalStatus: "PENDING_APPROVAL" },
          { id: 503, status: "PENDING", approvalStatus: "APPROVED" },
        ],
      ]);

      const eligible = await filterDisbursedActiveAdvancesTx(
        mockTx as never,
        advances,
      );
      expect(eligible.map((a) => a.id)).toEqual([101, 105]);
    });

    it("detects proactive duplicate active employee Iraqi phone numbers and lineage Arabic names while ignoring terminated records", async () => {
      const mockRunner = createMockRunner([
        [
          {
            id: 11,
            firstName: "أحمد",
            fatherName: "كريم",
            grandfatherName: "جاسم",
            lastName: "الدليمي",
            phone: "07701234567",
            branchId: 1,
            employmentStatus: "active",
            isActive: true,
          },
          {
            id: 12,
            firstName: "سامر",
            fatherName: "علي",
            grandfatherName: "حسن",
            lastName: "العبيدي",
            phone: "+9647809998877",
            branchId: 1,
            employmentStatus: "terminated",
            isActive: false,
          },
        ],
      ]);

      // Matches active employee #11 across +964 / 0770 normalization and Alef/Hamza normalization, ignores terminated #12
      const dup = await checkEmployeeDuplicate(
        {
          firstName: "احمد",
          fatherName: "كريم",
          grandfatherName: "جاسم",
          lastName: "الدليمي",
          phone: "+964 770 123 4567",
        },
        mockRunner as never,
      );
      expect(dup.phoneDuplicates).toHaveLength(1);
      expect(dup.phoneDuplicates[0]?.id).toBe(11);
      expect(dup.exactLineageNameDuplicates).toHaveLength(1);
      expect(dup.exactLineageNameDuplicates[0]?.id).toBe(11);
    });

    it("unlocks reopened payroll drafts (revisionNo >= 1) across attendance, biometric folding, leaves, and payroll regeneration", () => {
      const generateSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/payroll/generate.ts"),
        "utf8",
      );
      const attendanceSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/attendanceService.ts"),
        "utf8",
      );
      const foldSrc = readFileSync(
        path.resolve(
          process.cwd(),
          "server/services/hrDevices/attendanceFold.ts",
        ),
        "utf8",
      );
      const leaveSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/leaveService.ts"),
        "utf8",
      );
      const promoSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/promotionService.ts"),
        "utf8",
      );

      expect(generateSrc).toContain("canRunPreflightFold");
      expect(attendanceSrc).toContain("Number(lockedRun.revisionNo ?? 0) === 0");
      expect(foldSrc).toContain("isReopenedDraft");
      expect(leaveSrc).toContain("eq(payrollRuns.revisionNo, 0)");
      expect(leaveSrc).toContain("export async function shortenLeave");
      expect(promoSrc).toContain("export async function updatePendingTermination");
      expect(promoSrc).toContain("export async function cancelPendingTermination");
      expect(promoSrc).toContain("export async function reverseApprovedPromotion");
      expect(promoSrc).toContain('employmentStatus: "active"');
      expect(promoSrc).toContain("!recognizer.isOwner");
    });
  });

  describe("4. Branch & User Deactivation Financial Custody Pre-Flight Guards", () => {
    it("guards setBranchActive(false) and setUserActive(false) against open shifts, drawer custody, IN_TRANSIT transfers, pending CD-* drops, and courier custody", () => {
      const branchSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/branchService.ts"),
        "utf8",
      );
      const userSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/userService.ts"),
        "utf8",
      );

      for (const src of [branchSrc, userSrc]) {
        expect(src).toContain("computeDrawerCashBalance");
        expect(src).toContain('eq(cashTransfers.status, "IN_TRANSIT")');
        expect(src).toContain("LIKE 'CD-%'");
        expect(src).toContain("deliveryConsignments");
        expect(src).toContain("deliveryParties");
        expect(src).toContain('code: "PRECONDITION_FAILED"');
      }
      expect(branchSrc).toContain("assertBranchDeactivationCustodyClearTx");
      expect(userSrc).toContain("assertUserDeactivationCustodyClearTx");
    });
  });
});
