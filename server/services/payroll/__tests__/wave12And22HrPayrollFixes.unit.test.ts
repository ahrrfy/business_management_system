import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  endOfMonthYmd,
  isTerminationPayrollConflict,
} from "../../promotionService";
import { findZeroAttendanceExemptEmployeesTx } from "../readinessChecks";
import {
  autoSyncEmployeeAdvanceToDraftPayrollTx,
  syncAllAdvancesForDraftRunTx,
} from "../syncAdvances";
import {
  buildVisiblePayslipSections,
  normalizeToPayslipDto,
} from "../../../../client/src/lib/payrollPayslipBreakdown";

const hoisted = vi.hoisted(() => ({
  recomputeDraftPayrollItemTx: vi.fn(async (_tx: unknown, opts: { itemId?: number }) => ({
    items: [
      {
        itemId: opts.itemId ?? 101,
        advanceDeduction: "50000.00",
        deductions: "50000.00",
        wageReduction: "0.00",
        net: "450000.00",
      },
    ],
  })),
}));

vi.mock("../recomputeDraftItem", () => ({
  recomputeDraftPayrollItemTx: hoisted.recomputeDraftPayrollItemTx,
  prelockDraftPayrollRunsForEmployeeTx: vi.fn(async () => undefined),
}));

function readRepoFile(relPath: string): string {
  return readFileSync(
    path.resolve(import.meta.dirname, "..", "..", "..", "..", relPath),
    "utf8",
  );
}

describe("Wave 1.2 & Wave 2.2 — Pure Logic & Runtime Unit Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. End-of-Month Termination Conflict Logic (endOfMonthYmd & isTerminationPayrollConflict)", () => {
    it("computes exact calendar end-of-month including leap years", () => {
      expect(endOfMonthYmd("2026-10")).toBe("2026-10-31");
      expect(endOfMonthYmd("2026-11")).toBe("2026-11-30");
      expect(endOfMonthYmd("2026-02")).toBe("2026-02-28");
      expect(endOfMonthYmd("2024-02")).toBe("2024-02-29");
    });

    it("returns FALSE on full-month lastDay === endOfMonth when earnedGrossWages=0 and wageReductions=0", () => {
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-10",
          lastDay: "2026-10-31",
          row: { gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(false);

      // Leap year full month (Feb 29)
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2024-02",
          lastDay: "2024-02-29",
          row: { gross: "500000.00", overtime: "25000.00", commission: "0.00", net: "525000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(false);
    });

    it("returns TRUE on lastDay === endOfMonth when termination has earnedGrossWages > 0 or wageReductions > 0", () => {
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-10",
          lastDay: "2026-10-31",
          row: { gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
          termination: { earnedGrossWages: "100000.00", wageReductions: "0.00" },
        }),
      ).toBe(true);

      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-10",
          lastDay: "2026-10-31",
          row: { gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "5000.00" },
        }),
      ).toBe(true);
    });

    it("returns TRUE on mid-month lastDay < endOfMonth even when termination earnedGrossWages=0", () => {
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-10",
          lastDay: "2026-10-15",
          row: { gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(true);

      // Leap year Feb 28 is NOT end of month (Feb 29 is) -> conflict
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2024-02",
          lastDay: "2024-02-28",
          row: { gross: "500000.00", overtime: "0.00", commission: "0.00", net: "500000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(true);
    });

    it("preserves commission-only exception in termination month, ignores prior months, and flags any positive pay in future months", () => {
      // Commission-only in same month -> not a conflict
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-10",
          lastDay: "2026-10-15",
          row: { gross: "0.00", overtime: "0.00", commission: "120000.00", net: "120000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(false);

      // Prior month -> never a conflict
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-09",
          lastDay: "2026-10-15",
          row: { gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
          termination: { earnedGrossWages: "200000.00", wageReductions: "0.00" },
        }),
      ).toBe(true && false); // strictly false

      // Subsequent month (M+1) with any positive pay (even commission-only) -> conflict
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-11",
          lastDay: "2026-10-31",
          row: { gross: "0.00", overtime: "0.00", commission: "10000.00", net: "10000.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(true);

      // Subsequent month with zero pay -> not a conflict
      expect(
        isTerminationPayrollConflict({
          rowPeriod: "2026-11",
          lastDay: "2026-10-31",
          row: { gross: "0.00", overtime: "0.00", commission: "0.00", net: "0.00" },
          termination: { earnedGrossWages: "0.00", wageReductions: "0.00" },
        }),
      ).toBe(false);
    });
  });

  describe("2. Decision A2 — Hide attendanceExempt=true employees completely", () => {
    it("findZeroAttendanceExemptEmployeesTx unconditionally returns [] without touching DB", async () => {
      const selectSpy = vi.fn();
      const fakeTx = { select: selectSpy } as never;
      const result = await findZeroAttendanceExemptEmployeesTx(fakeTx, "2026-11", [
        {
          id: 37,
          payType: "monthly",
          attendanceExempt: true,
          employmentStatus: "active",
          firstName: "علي",
          lastName: "الباكستاني",
        } as never,
      ]);
      expect(result).toEqual([]);
      expect(selectSpy).not.toHaveBeenCalled();
    });
  });

  describe("3. Wave 2.2 — syncAdvances routes through recomputeDraftPayrollItemTx (Waterfall Preservation)", () => {
    it("syncAllAdvancesForDraftRunTx acquires employees -> payrollRuns -> payrollItems locks and delegates to recomputeDraftPayrollItemTx", async () => {
      const lockOrder: string[] = [];
      let selectCall = 0;
      const fakeTx = {
        select: vi.fn(() => {
          selectCall += 1;
          const callNo = selectCall;
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
            for: (mode: string) => {
              if (callNo === 3) lockOrder.push(`employees:${mode}`);
              if (callNo === 4) lockOrder.push(`payrollRuns:${mode}`);
              if (callNo === 5) lockOrder.push(`payrollItems:${mode}`);
              return chain;
            },
            then: (resolve: (v: unknown) => void) => {
              if (callNo === 1 || callNo === 4) {
                resolve([{ id: 10, status: "draft", revisionNo: 0 }]);
              } else if (callNo === 2) {
                resolve([{ id: 101, employeeId: 37 }]);
              } else if (callNo === 3) {
                resolve([{ id: 37 }]);
              } else {
                resolve([
                  {
                    id: 101,
                    employeeId: 37,
                    advanceDeduction: "0.00",
                    deductions: "0.00",
                    wageReduction: "0.00",
                    net: "500000.00",
                  },
                ]);
              }
            },
          };
          return chain;
        }),
      } as never;

      const changed = await syncAllAdvancesForDraftRunTx(fakeTx, 10);
      expect(changed).toBe(true);
      expect(lockOrder).toEqual([
        "employees:update",
        "payrollRuns:update",
        "payrollItems:update",
      ]);
      expect(hoisted.recomputeDraftPayrollItemTx).toHaveBeenCalledWith(fakeTx, {
        employeeId: 37,
        runId: 10,
        itemId: 101,
        preserveStatutory: true,
      });
    });

    it("autoSyncEmployeeAdvanceToDraftPayrollTx delegates directly to recomputeDraftPayrollItemTx", async () => {
      const fakeTx = {} as never;
      await autoSyncEmployeeAdvanceToDraftPayrollTx(fakeTx, 37, "2026-11");
      expect(hoisted.recomputeDraftPayrollItemTx).toHaveBeenCalledWith(fakeTx, {
        employeeId: 37,
        period: "2026-11",
        preserveStatutory: true,
      });
    });
  });

  describe("4. Payslip Deferred/Unabsorbed Active Advances Visibility", () => {
    it("surfaces deferred/unabsorbed active advances in advanceRows & deferredAdvanceRows even when deducted amount is 0", () => {
      const baseDto = normalizeToPayslipDto({
        employee: { id: 37, firstName: "علي", lastName: "الباكستاني", branchId: 1 },
        item: {
          runId: 10,
          id: 101,
          period: "2026-11",
          runStatus: "draft",
          payType: "monthly",
          gross: "500000.00",
          overtime: "0.00",
          commission: "0.00",
          deductions: "100000.00",
          advanceDeduction: "100000.00",
          net: "400000.00",
        },
      });
      const sections = buildVisiblePayslipSections({
        ...baseDto,
        advanceLines: [
          {
            advanceId: 401,
            sourceType: "INSTALLMENT_LOAN",
            label: "قسط قرض #401",
            voucherNumber: "PAY-1",
            installmentsCount: 4,
            installmentIndex: 1,
            previousBalance: "200000.00",
            deductedNow: "0.00",
            remainingBalance: "200000.00",
            carryoverAmount: "50000.00",
            carryoverNote: "مؤجل عن شهر 2026-11",
          },
          {
            advanceId: 402,
            sourceType: "SALARY_ADVANCE",
            label: "سلفة راتب #402",
            voucherNumber: "PAY-2",
            installmentsCount: 1,
            installmentIndex: null,
            previousBalance: "100000.00",
            deductedNow: "100000.00",
            remainingBalance: "0.00",
            carryoverAmount: "0.00",
            carryoverNote: null,
          },
        ],
      });

      expect(sections.advanceRows).toHaveLength(2);
      expect(sections.deferredAdvanceRows).toHaveLength(1);
      expect(sections.deferredAdvanceRows[0]?.label).toBe("قسط قرض #401");
      expect(sections.deferredAdvanceRows[0]?.carryoverNote).toContain("مؤجل");
    });
  });

  describe("5. Wave 1.2 & Wave 2.2 Server Architectural & Anti-Regression Invariants", () => {
    it("enforces Decision A2 across readinessChecks, preflightReadiness, lifecycle, and hrRemediationService", () => {
      const readiness = readRepoFile("server/services/payroll/readinessChecks.ts");
      const preflight = readRepoFile("server/services/payroll/preflightReadiness.ts");
      const lifecycle = readRepoFile("server/services/payroll/lifecycle.ts");
      const remediation = readRepoFile("server/services/hr/hrRemediationService.ts");

      expect(readiness).toContain("return [];");
      expect(preflight).toContain("zeroAttendanceExemptEmployees: []");
      expect(lifecycle).not.toContain("findZeroAttendanceExemptEmployeesTx");
      expect(lifecycle).not.toContain("payroll.zeroAttendanceExempt.confirmed");
      expect(remediation).not.toContain("zeroAttendanceExemptItems.push(");
      expect(remediation).not.toContain("findZeroAttendanceExemptEmployeesTx(");
    });

    it("enforces termination anti-duplicate, atomic owner completion, sibling pending cleanup, and safe cancelPendingTermination", () => {
      const promo = readRepoFile("server/services/promotionService.ts");
      const remediation = readRepoFile("server/services/hr/hrRemediationService.ts");
      const remRouter = readRepoFile("server/routers/hrRemediationRouter.ts");
      const termSettle = readRepoFile("server/services/terminationSettlementService.ts");

      // createTermination guards: duplicate pending + active completed + terminated status
      expect(promo).toContain("يوجد إجراء إنهاء خدمة معلّق بالفعل لهذا الموظف");
      expect(promo).toContain("الموظف منتهي الخدمة مسبقاً");
      // Owner atomic insert + completeTerminationTx in one withTx
      expect(promo).toContain("await completeTerminationTx(\n        tx,\n        insertedId,");
      // completeTerminationTx auto-cleans sibling pending rows
      expect(promo).toContain("termination.siblingPending.autoCleaned");
      // cancelPendingTermination NEVER mutates employees or hrDeviceUsers
      const cancelIdx = promo.indexOf("export async function cancelPendingTermination");
      const nextExportIdx = promo.indexOf("\nexport ", cancelIdx + 1);
      const cancelBlock = promo.slice(cancelIdx, nextExportIdx > 0 ? nextExportIdx : undefined);
      expect(cancelBlock).toContain("preservedEmploymentStatus");
      expect(cancelBlock).not.toContain(".update(employees)");
      expect(cancelBlock).not.toContain("hrDeviceUsers");

      // HrRemediation Catch-22 & orphan cleanup endpoint
      expect(remediation).toContain("hasCompletedTermination");
      expect(remediation).toContain("allowManuallyTerminatedWithoutCompleted");
      expect(remediation).toContain("export async function cancelOrphanPendingTerminations");
      expect(remRouter).toContain("cancelOrphanPendingTerminations:");

      // Single-owner reversal + zero-settlement period lock skip
      const assertOwnerIdx = termSettle.indexOf("async function assertActiveOwner(");
      const assertOwnerBlock = termSettle.slice(assertOwnerIdx, assertOwnerIdx + 600);
      expect(assertOwnerBlock).toContain("_forbidden:");
      expect(assertOwnerBlock).not.toContain("includes(actor.userId)");
      expect(termSettle).toContain("if (hasRecognitionEffect) {");
      expect(termSettle).toContain("await assertPeriodOpen(tx, input.recognizedAt);");
    });

    it("enforces Employee Statement advances API and disbursed-only advance scoping in obligations, queries, and payslipDto", () => {
      const stmt = readRepoFile("server/services/hr/employeeStatement.ts");
      const obligations = readRepoFile("server/services/payroll/obligations.ts");
      const queries = readRepoFile("server/services/payroll/queries.ts");
      const payslip = readRepoFile("server/services/payroll/payslipDto.ts");

      expect(stmt).toContain("filterDisbursedActiveAdvancesTx");
      expect(stmt).toContain("totalDue: toDbMoney(advancesTotalDue)");
      expect(stmt).toContain("totalDeducted: toDbMoney(advancesTotalDeducted)");
      expect(stmt).toContain("advances: {");

      expect(obligations).toContain("inArray(employeeAdvances.employeeId, runEmployeeIds)");
      expect(obligations).toContain("filterDisbursedActiveAdvancesTx");
      expect(queries).toContain("inArray(employeeAdvances.employeeId, activeEmployeeIds)");
      expect(queries).toContain("filterDisbursedActiveAdvancesTx");
      expect(queries).toContain("createdByName: users.name");
      expect(payslip).toContain("filterDisbursedActiveAdvancesTx");
    });

    it("enforces all Wave 2.2 HR/Payroll deadlock fixes across leaves, promotions, transfers, loans, repayments, encashment, spot bonuses, and attendance", () => {
      const leaveSvc = readRepoFile("server/services/leaveService.ts");
      const promoSvc = readRepoFile("server/services/promotionService.ts");
      const transferSvc = readRepoFile("server/services/employeeTransferService.ts");
      const loanSvc = readRepoFile("server/services/employeeLoanService.ts");
      const repaySvc = readRepoFile("server/services/payroll/advanceRepayment.ts");
      const encashCancel = readRepoFile("server/services/hr/leaveEncashmentCancel.ts");
      const encashPayout = readRepoFile("server/services/hr/leaveEncashmentPayout.ts");
      const leaveRouter = readRepoFile("server/routers/leaveRouter.ts");
      const spotSvc = readRepoFile("server/services/employeeSpotBonusService.ts");
      const attSvc = readRepoFile("server/services/attendanceService.ts");

      // Atomic owner createLeave+decide & shortenLeave constant
      expect(leaveSvc).toContain("async function createLeaveInTx");
      expect(leaveSvc).toContain("lv.leaveType === LEAVE_ENCASHMENT_TYPE");
      expect(leaveSvc).not.toContain('=== "تعويض نقدي"');

      // Atomic owner createPromotion+approve & duplicate pending guard
      expect(promoSvc).toContain("يوجد طلب ترقية أو تعديل أجر معلّق بالفعل لهذا الموظف");

      // Duplicate pending transfer guard
      expect(transferSvc).toContain("يوجد قرار نقل معلّق بالفعل لهذا الموظف");

      // Duplicate pending installment loan guard
      expect(loanSvc).toContain("يوجد طلب قرض مقسّط معلّق بالفعل لهذا الموظف");

      // Advance repayment pending-sum subtraction & closed DRAWER -> TREASURY fallback
      expect(repaySvc).toContain("pendingReserved");
      expect(repaySvc).toContain('let effectiveCashBucket = preview.cashBucket;');
      expect(repaySvc).toContain('effectiveCashBucket = "TREASURY";');
      expect(repaySvc).toContain("effectiveShiftId = null;");

      // Leave encashment cancel (no assertPeriodOpen call + runId passed) & governed cash return
      expect(encashCancel).not.toContain("assertPeriodOpen(");
      expect(encashCancel).toContain("runId: env.payrollRunId ?? undefined");
      expect(encashPayout).toContain("export async function returnLeaveEncashmentCash");
      expect(encashPayout).toContain("PAYMENT_IN_SPOT_BONUS_RETURN");
      expect(leaveRouter).toContain("returnEncashmentCash:");

      // Spot bonus 2-step finalized carry-forward (approveSpotBonus does not block on finalized current month) & cancel recompute even with linkedDraftRunId == null
      const approveSpotIdx = spotSvc.indexOf("export async function approveSpotBonus");
      const cancelSpotIdx = spotSvc.indexOf("export async function cancelSpotBonus");
      const approveSpotBlock = spotSvc.slice(approveSpotIdx, cancelSpotIdx);
      expect(approveSpotBlock).not.toContain("assertNoFinalizedPayrollRun");
      expect(approveSpotBlock).toContain("recomputeDraftPayrollItemTx(tx, {");
      const cancelSpotBlock = spotSvc.slice(cancelSpotIdx, spotSvc.indexOf("\nexport ", cancelSpotIdx + 1));
      expect(cancelSpotBlock).toContain("recomputeDraftPayrollItemTx(tx, {");

      // Fingerprint fold preserves existing.source === "leave" with needsReview=true
      expect(attSvc).toContain('existing.source === "leave"');
      expect(attSvc).toContain("needsReview: true");
      expect(attSvc).toContain("بصمة حضور في يوم إجازة معتمدة");
    });
  });
});
