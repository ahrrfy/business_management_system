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
import {
  DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY,
  DIGITAL_COMMISSION_POLICY,
  getDigitalCommissionPayoutHold,
} from "../commissions/digitalReconciliation";
import {
  commissionLineDedupeKey,
  commissionLinePayoutRef,
  commissionLineReversalDedupeKey,
  commissionLineReversalRef,
  getStandaloneDisbursedLinesMap,
} from "../commissions/disbursement";
import {
  assertCommissionPeriodMutableTx,
  OWNER_DEFERRED_COMMISSIONS_MARKER,
} from "../commissions/period";
import {
  classifyHrReceipt,
  detectNonCancellableHrSubledgerReceiptTx,
} from "../hr/receiptClassification";
import { money } from "../money";
import { isSystemPaymentReference } from "../voucher/create";

function createMockRunner(responses: Array<unknown[]>) {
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

describe("Wave 2.1 — Complete Commissions & Targets Lifecycle", () => {
  describe("1. Reopen/Reverse Approved Runs, Stale Draft Cleanup & Atomic Owner Approval", () => {
    const runsSrc = readFileSync(
      path.resolve(process.cwd(), "server/services/commissions/runs.ts"),
      "utf8",
    );
    const approvalsSrc = readFileSync(
      path.resolve(process.cwd(), "server/services/commissions/runApprovals.ts"),
      "utf8",
    );
    const routerSrc = readFileSync(
      path.resolve(process.cwd(), "server/routers/commissionsRouter.ts"),
      "utf8",
    );

    it("implements audited owner-gated reopenOrReverseRun with payroll, standalone disbursement, and clawback advance guards", () => {
      expect(runsSrc).toContain("export async function reopenOrReverseRun");
      expect(runsSrc).toContain("!verifiedActor.isOwner");
      expect(runsSrc).toContain("getStandaloneDisbursedLinesMap(tx, runId)");
      expect(runsSrc).toContain("COMMISSION_CLAWBACK_WAIVER:");
      expect(runsSrc).toContain("ADJUST_PAYROLL_ACCRUAL");
      expect(runsSrc).toContain('action: "commissions.runReopen"');
      expect(runsSrc).toContain("const nextVersion = Number(run.version) + 1");
      expect(routerSrc).toContain("reopen: commissionsWriteProcedure");
    });

    it("fixes deleteDraft to allow deleting drafts with only REJECTED/STALE approval requests while blocking PENDING/APPROVED", () => {
      const delSlice = runsSrc.slice(runsSrc.indexOf("export async function deleteDraft"));
      expect(delSlice).toContain('r.status === "PENDING" || r.status === "APPROVED"');
      expect(delSlice).toContain('inArray(commissionRunApprovalRequests.status, ["REJECTED", "STALE"])');
      expect(delSlice).toContain("commissions.runDeleteCleanedRequests");
    });

    it("exposes cancelPendingCommissionRunRequest and executes Owner auto-approval inside ONE atomic withTx", () => {
      expect(approvalsSrc).toContain("export async function cancelPendingCommissionRunRequest");
      expect(approvalsSrc).toContain("autoApproveOwnerCommissionRequestInTx");
      expect(approvalsSrc).not.toContain("autoDecideForActiveOwner(");
      expect(routerSrc).toContain("cancelPendingRequest: commissionsWriteProcedure");
    });
  });

  describe("2. Resolve digitalPayoutHold Deadlock", () => {
    it("clears getDigitalCommissionPayoutHold once lines carry OWNER_ATTESTED_RECONCILIATION_V1 without adding DB queries", async () => {
      const run = {
        id: 88,
        period: "2026-06",
        computedAt: new Date("2026-06-30T10:00:00Z"),
      };

      // Before resolution: unstamped legacy line with digital sale triggers hold
      const legacyTx = createMockRunner([
        [], // paid payrollRuns -> none
        [{ userId: 40, detail: {}, createdAt: new Date("2026-06-30T10:00:00Z") }], // commissionRunLines
        [
          {
            entryId: 501,
            invoiceId: 900,
            branchId: 1,
            entryDate: new Date("2026-06-15T10:00:00Z"),
            entryType: "SALE",
            revenue: "50000.00",
            amount: "50000.00",
            userId: 40,
            share: new Decimal(1),
          },
        ],
        [{ id: 1, invoiceId: 900, settlementMode: "PREPAID", sellPrice: new Decimal("50000.00") }],
      ]);
      const holdBefore = await getDigitalCommissionPayoutHold(legacyTx as never, run);
      expect(holdBefore).toEqual({
        reason: "LEGACY_DIGITAL_COMMISSION_REQUIRES_RECONCILIATION",
        affectedEmployeeCount: 1,
      });

      // After owner resolution: stamped with DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY -> hold is null
      const resolvedTx = createMockRunner([
        [], // paid payrollRuns -> none
        [
          {
            userId: 40,
            detail: {
              digitalExclusionPolicy: DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY,
              digitalHoldResolution: { resolvedBy: 1, note: "تمت مراجعة الكروت الرقمية" },
            },
            createdAt: new Date("2026-06-30T10:00:00Z"),
          },
        ],
      ]);
      const holdAfter = await getDigitalCommissionPayoutHold(resolvedTx as never, run);
      expect(holdAfter).toBeNull();
      expect(DIGITAL_COMMISSION_POLICY).toBe("EXCLUDE_DIGITAL_V1");
      expect(DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY).toBe("OWNER_ATTESTED_RECONCILIATION_V1");
    });

    it("mounts reviewDigitalDifferences and resolveDigitalPayoutHold on commissionsRouter with audit attestation", () => {
      const reconSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/digitalReconciliation.ts"),
        "utf8",
      );
      const routerSrc = readFileSync(
        path.resolve(process.cwd(), "server/routers/commissionsRouter.ts"),
        "utf8",
      );
      expect(reconSrc).toContain("export async function resolveDigitalPayoutHold");
      expect(reconSrc).toContain('action: "commissions.resolveDigitalPayoutHold"');
      expect(routerSrc).toContain("reviewDigitalDifferences: commissionsReadProcedure");
      expect(routerSrc).toContain("resolveDigitalPayoutHold: commissionsWriteProcedure");
    });
  });

  describe("3. Plan Assignment Correction, [COMMISSIONS_DEFERRED_BY_OWNER], & isActive Promise", () => {
    it("skips payroll lock in assertCommissionPeriodMutableTx when [COMMISSIONS_DEFERRED_BY_OWNER] is set and no approved commission run exists", async () => {
      // Case A: approved payroll WITHOUT marker -> throws PRECONDITION_FAILED
      const lockedTx = createMockRunner([
        [], // financialPeriods (period open)
        [], // commissionRuns (no approved commission run)
        [{ period: "2026-08", status: "paid", notes: "صرف عادي" }], // payrollRuns
      ]);
      await expect(
        assertCommissionPeriodMutableTx(lockedTx as never, "2026-08"),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      // Case B: approved/paid payroll WITH [COMMISSIONS_DEFERRED_BY_OWNER] and no approved commission run -> ALLOWED!
      const deferredTx = createMockRunner([
        [], // financialPeriods (period open)
        [], // commissionRuns (no approved commission run)
        [
          {
            period: "2026-08",
            status: "paid",
            notes: `اعتماد المالك | ${OWNER_DEFERRED_COMMISSIONS_MARKER}`,
          },
        ],
      ]);
      await expect(
        assertCommissionPeriodMutableTx(deferredTx as never, "2026-08"),
      ).resolves.toBeUndefined();

      // Case C: approved commission run exists -> STILL throws PRECONDITION_FAILED even if payroll deferred
      const commApprovedTx = createMockRunner([
        [], // financialPeriods (period open)
        [{ period: "2026-08" }], // commissionRuns (approved!)
      ]);
      await expect(
        assertCommissionPeriodMutableTx(commApprovedTx as never, "2026-08"),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });

    it("honors deactivation UI promise in loadEligible and exposes replaceAssignment/cancelAssignment/draft warning", () => {
      const engineSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/engine.ts"),
        "utf8",
      );
      const plansSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/plans.ts"),
        "utf8",
      );
      const routerSrc = readFileSync(
        path.resolve(process.cwd(), "server/routers/commissionsRouter.ts"),
        "utf8",
      );
      const loadEligibleSlice = engineSrc.slice(
        engineSrc.indexOf("export async function loadEligible"),
        engineSrc.indexOf("export async function loadPlans"),
      );
      expect(loadEligibleSlice).not.toContain("eq(commissionPlans.isActive, true)");
      expect(plansSrc).toContain("export async function replaceAssignment");
      expect(plansSrc).toContain("export async function cancelAssignment");
      expect(plansSrc).toContain("PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER");
      expect(plansSrc).toContain("UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER");
      expect(plansSrc).toContain("planIsActive: commissionPlans.isActive");
      // Lock-order guard: updatePlan must lock draft commissionRuns BEFORE commissionPlans (matching computeCommissionRun)
      const updatePlanSlice = plansSrc.slice(
        plansSrc.indexOf("export async function updatePlan"),
        plansSrc.indexOf("export async function setPlanActive"),
      );
      expect(updatePlanSlice.indexOf("from(commissionRuns)")).toBeGreaterThan(-1);
      expect(updatePlanSlice.indexOf("from(commissionPlans)")).toBeGreaterThan(-1);
      expect(updatePlanSlice.indexOf("from(commissionRuns)")).toBeLessThan(
        updatePlanSlice.indexOf("from(commissionPlans)"),
      );

      // Downstream carry-in guard: reopenOrReverseRun and computeCommissionRun block when later approved runs exist and mark later drafts
      const runsSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/runs.ts"),
        "utf8",
      );
      const reopenSlice = runsSrc.slice(
        runsSrc.indexOf("export async function reopenOrReverseRun"),
        runsSrc.indexOf("export async function deleteDraft"),
      );
      expect(reopenSlice).toContain("gt(commissionRuns.period, run.period)");
      expect(reopenSlice).toContain("UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER");
      const approveSlice = runsSrc.slice(
        runsSrc.indexOf("export async function approveRunInTx"),
        runsSrc.indexOf("export async function approveRun("),
      );
      expect(approveSlice).toContain("lt(commissionRuns.period, run.period)");
      expect(approveSlice).toContain("gt(commissionRuns.period, run.period)");
      expect(approveSlice).toContain("UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER");
      const computeSlice = engineSrc.slice(
        engineSrc.indexOf("export async function computeCommissionRun"),
      );
      expect(computeSlice).toContain("gt(commissionRuns.period, p)");
      expect(computeSlice).toContain("UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER");
      expect(routerSrc).toContain("replaceAssignment: commissionsWriteProcedure");
      expect(routerSrc).toContain("cancelAssignment: commissionsWriteProcedure");
    });
  });

  describe("4. Standalone Commission Disbursement Reversal & Ledger Classification", () => {
    it("registers COMM-RUN- in SYSTEM_REFERENCE_PREFIXES, classifyHrReceipt, and detectNonCancellableHrSubledgerReceiptTx", async () => {
      expect(isSystemPaymentReference("COMM-RUN-42-L7")).toBe(true);
      expect(isSystemPaymentReference("COMM-RUN-REV-42-L7-R3001")).toBe(true);

      const payoutClass = classifyHrReceipt({
        direction: "OUT",
        referenceNumber: "COMM-RUN-42-L7",
        internalNote: JSON.stringify({ kind: "COMMISSION_STANDALONE_PAYOUT" }),
      });
      expect(payoutClass?.kind).toBe("COMMISSION_STANDALONE_PAYOUT");
      expect(payoutClass?.partyKind).toBe("employee");

      const returnClass = classifyHrReceipt({
        direction: "IN",
        referenceNumber: "COMM-RUN-REV-42-L7-R3001",
        internalNote: JSON.stringify({ kind: "COMMISSION_STANDALONE_PAYOUT_RETURN" }),
      });
      expect(returnClass?.kind).toBe("COMMISSION_STANDALONE_PAYOUT_RETURN");
      expect(returnClass?.partyKind).toBe("employee");

      const nonCancellable = await detectNonCancellableHrSubledgerReceiptTx(
        {} as never,
        { id: 3001, referenceNumber: "COMM-RUN-42-L7" },
      );
      expect(nonCancellable).toBe("COMMISSION_STANDALONE_PAYOUT");

      // Leave-encashment return receipts must also be protected from generic categorization & cancellation
      expect(isSystemPaymentReference("EMP-LEAVE-ENC-RETURN:9")).toBe(true);
      const leaveEncReturnClass = classifyHrReceipt({
        direction: "IN",
        referenceNumber: "EMP-LEAVE-ENC-RETURN:9",
        internalNote: JSON.stringify({ kind: "EMPLOYEE_LEAVE_ENCASHMENT_RETURN" }),
      });
      expect(leaveEncReturnClass?.kind).toBe("LEAVE_ENCASHMENT_RETURN");
      expect(
        await detectNonCancellableHrSubledgerReceiptTx({} as never, {
          id: 3009,
          referenceNumber: "EMP-LEAVE-ENC-RETURN:9",
          internalNote: JSON.stringify({ kind: "EMPLOYEE_LEAVE_ENCASHMENT_RETURN" }),
        }),
      ).toBe("SPOT_BONUS");
    });

    it("computes live standaloneDisbursed strictly from non-reversed COMPLETED receipts and validates reversal GL intent", async () => {
      expect(commissionLinePayoutRef(42, 7)).toBe("COMM-RUN-42-L7");
      expect(commissionLinePayoutRef(42, 7, 2)).toBe("COMM-RUN-42-L7-A2");
      expect(commissionLineReversalRef(42, 7, 3001)).toBe("COMM-RUN-REV-42-L7-R3001");
      expect(commissionLineDedupeKey(42, 7, 2)).toBe("COMMISSION_PAYOUT:42:7:A2");
      expect(commissionLineReversalDedupeKey(42, 7, 3001)).toBe("COMMISSION_PAYOUT_REV:42:7:3001");

      // Receipt 3001 was reversed by 3002; line 8 (3003) remains live; line 7 was later re-disbursed as 3004 (A2)!
      const mockRunner = createMockRunner([
        [
          {
            id: 3001,
            direction: "OUT",
            branchId: 1,
            cashBucket: "TREASURY",
            referenceNumber: "COMM-RUN-42-L7",
            voucherNumber: "PV-001",
            amount: "25000.00",
            paymentMethod: "CASH",
            executedAt: new Date("2026-08-31T10:00:00Z"),
            createdAt: new Date("2026-08-31T10:00:00Z"),
            internalNote: null,
          },
          {
            id: 3002,
            direction: "IN",
            branchId: 1,
            cashBucket: "TREASURY",
            referenceNumber: "COMM-RUN-REV-42-L7-R3001",
            voucherNumber: "RV-001",
            amount: "25000.00",
            paymentMethod: "CASH",
            executedAt: new Date("2026-08-31T11:00:00Z"),
            createdAt: new Date("2026-08-31T11:00:00Z"),
            internalNote: JSON.stringify({ originalReceiptId: 3001 }),
          },
          {
            id: 3003,
            direction: "OUT",
            branchId: 2,
            cashBucket: "TREASURY",
            referenceNumber: "COMM-RUN-42-L8",
            voucherNumber: "PV-002",
            amount: "40000.00",
            paymentMethod: "CASH",
            executedAt: new Date("2026-08-31T10:05:00Z"),
            createdAt: new Date("2026-08-31T10:05:00Z"),
            internalNote: null,
          },
        ],
      ]);

      const activeAfterReversal = await getStandaloneDisbursedLinesMap(mockRunner as never, 42);
      expect(activeAfterReversal.has(7)).toBe(false);
      expect(activeAfterReversal.get(8)).toMatchObject({
        lineId: 8,
        receiptId: 3003,
        branchId: 2,
        voucherNumber: "PV-002",
      });

      // Validate GL posting intent for standalone disbursement reversal (Dr TREASURY_CASH / Cr SALARIES)
      const amt = money("25000.00");
      const sourceComponents: PostingSourceComponents = {
        roleDebits: { TREASURY_CASH: amt },
        roleCredits: { SALARIES: amt },
      };
      const intent = createPostingIntent(
        "PAYMENT_IN_SPOT_BONUS_RETURN",
        "PAYMENT_IN",
        signedPostingLines("TREASURY_CASH", "SALARIES", amt),
        sourceComponents,
      );
      expect(() =>
        validatePostingIntentPolicy(intent, "PAYMENT_IN", {
          amount: amt,
          ...sourceComponents,
        }),
      ).not.toThrow();

      // Verify sticky marker no longer controls standaloneDisbursed in runs.ts & payrollReadiness.ts
      const runsSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/runs.ts"),
        "utf8",
      );
      const readinessSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/payrollReadiness.ts"),
        "utf8",
      );
      expect(runsSrc).not.toContain("includes(\n        STANDALONE_COMMISSION_DISBURSED_MARKER");
      expect(readinessSrc).not.toContain("STANDALONE_COMMISSION_DISBURSED_MARKER");
    });
  });

  describe("5. Targets, Optional Branch Targets & Live Performance Accuracy", () => {
    it("fixes copyTargetsFromPrevious self-dealing verification and adds optional branchSalesTargets CRUD", () => {
      const targetsSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/targets.ts"),
        "utf8",
      );
      const copySlice = targetsSrc.slice(
        targetsSrc.indexOf("export async function copyTargetsFromPrevious"),
        targetsSrc.indexOf("export interface BranchTargetGridRow"),
      );
      expect(copySlice).toContain("resolveSelfDealingActorTx(tx, actor)");
      expect(copySlice).toContain("!verifiedActor.isOwner");
      expect(targetsSrc).toContain("export async function getBranchTargetsGrid");
      expect(targetsSrc).toContain("export async function saveBranchTargets");
      expect(targetsSrc).toContain("export async function copyBranchTargetsFromPrevious");

      const schemaSrc = readFileSync(
        path.resolve(process.cwd(), "drizzle/schema/hrAndPayroll.ts"),
        "utf8",
      );
      expect(schemaSrc).toContain("export const branchSalesTargets = mysqlTable");
      expect(schemaSrc).toContain('unique("uq_branch_target_period")');
    });

    it("fixes performance.ts consig double-subtraction, Baghdad period, cashier bonus & clawback preview, and employeeSummary", () => {
      const perfSrc = readFileSync(
        path.resolve(process.cwd(), "server/services/commissions/performance.ts"),
        "utf8",
      );
      const routerSrc = readFileSync(
        path.resolve(process.cwd(), "server/routers/commissionsRouter.ts"),
        "utf8",
      );
      expect(perfSrc).not.toContain(".minus(base?.consigReturnReversal");
      expect(perfSrc).toContain("baghdadToday().slice(0, 7)");
      expect(perfSrc).toContain("loadClosedCashierShiftsByUser");
      expect(perfSrc).toContain("computeHistoricalReturnClawbacksTx");
      expect(perfSrc).toContain("!mine && !target && !hasHistoricalClawback && !settledRowRaw");
      expect(perfSrc).toContain("export async function getEmployeeCommissionSummary");
      expect(routerSrc).toContain("employeeSummary: commissionsReadProcedure");
    });
  });
});
