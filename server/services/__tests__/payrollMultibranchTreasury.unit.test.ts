import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";
import {
  ACTIVATION_REQUIRED_POSTING_PROFILES,
  ENTRY_TYPE_PROFILES,
  createPostingIntent,
  signedPostingLines,
} from "../accounting/postingEngine";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
} from "../cash/cashAvailability";
import {
  payrollSettlementPosting,
  postPayrollSalaryInterbranchTransferTx,
} from "../payroll/accounting";
import { payrollHash } from "../payroll/helpers";
import { activeEmployeeSalaryPaidAtSql } from "../payroll/queries";
import {
  assertSalaryReceiptEvidence,
  readSalarySettlementEvidence,
  salaryEvidenceComponents,
  type SalarySettlementEvidence,
} from "../payroll/settlementEvidence";

function makeFakeTx(options: {
  branchName?: string;
  treasuryBalance?: string;
  drawerOpening?: string;
  drawerReceiptSum?: string;
  isOwner?: boolean;
}) {
  const calls: Array<{ kind: string }> = [];
  let selectStep = 0;

  const tx: any = {
    select: (fields?: Record<string, unknown>) => {
      const keys = fields ? Object.keys(fields) : [];
      const chain: any = {
        from: () => chain,
        where: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (value: any) => void) => {
          selectStep += 1;
          // 1) Branch lock: { id, name }
          if (keys.includes("name") && keys.includes("id") && !keys.includes("isOwner")) {
            calls.push({ kind: "branch_lock" });
            resolve([{ id: 2, name: options.branchName ?? "فرع المبيعات" }]);
            return;
          }
          // 2) Cash daily reconciliation check: { id, status }
          if (keys.includes("status") && keys.includes("id") && keys.length === 2) {
            calls.push({ kind: "cash_day" });
            resolve([]);
            return;
          }
          // 3) Shift lock for DRAWER
          if (keys.includes("openingBalance")) {
            calls.push({ kind: "shift_lock" });
            resolve([
              {
                id: 7,
                branchId: 2,
                status: "OPEN",
                openingBalance: options.drawerOpening ?? "50000.00",
              },
            ]);
            return;
          }
          // 4) Owner lookup for authorizeExternalTreasuryDisbursement
          if (keys.includes("isOwner")) {
            calls.push({ kind: "owner_lock" });
            resolve([
              {
                id: 1,
                isActive: true,
                isOwner: options.isOwner ?? true,
              },
            ]);
            return;
          }
          // 5) Locked cash receipts balance sum
          if (keys.includes("balance")) {
            calls.push({ kind: "balance_sum" });
            resolve([
              {
                balance:
                  options.drawerReceiptSum != null
                    ? options.drawerReceiptSum
                    : (options.treasuryBalance ?? "0.00"),
              },
            ]);
            return;
          }
          resolve([]);
        },
      };
      return chain;
    },
    __getCalls: () => calls,
    __getSelectStep: () => selectStep,
  };
  return tx;
}

describe("multi-branch payroll treasury clarity, interbranch posting & settlement evidence", () => {
  it("names the short branch and exposes live available balance for owner-approved TREASURY rejections", async () => {
    const tx = makeFakeTx({ branchName: "فرع المبيعات", treasuryBalance: "0.00" });
    const approval = await authorizeExternalTreasuryDisbursement(tx, {
      actor: { userId: 1, branchId: 1, role: "admin", isOwner: true },
      makerUserIds: [1],
      branchIds: [2],
      operation: "صرف صافي مسيّر الرواتب",
    });

    await expect(
      assertApprovedTreasuryOutAvailable(
        tx,
        { branchId: 2, amount: "1500000.00", operation: "صرف صافي مسيّر الرواتب" },
        approval,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("فرع «فرع المبيعات» (#2)"),
    });

    try {
      await assertApprovedTreasuryOutAvailable(
        tx,
        { branchId: 2, amount: "1500000.00", operation: "صرف صافي مسيّر الرواتب" },
        approval,
      );
      expect.unreachable("should have thrown insufficient cash error");
    } catch (err: any) {
      expect(err.message).toContain("0.00 د.ع");
      expect(err.message).toContain("1500000.00 د.ع");
      expect(err.cause?.cashAvailability).toMatchObject({
        cashBucket: "TREASURY",
        branchId: 2,
        branchName: "فرع المبيعات",
        available: "0.00",
        requested: "1500000.00",
      });
    }
  });

  it("keeps DRAWER available balance redacted by default to protect blind shift close", async () => {
    const tx = makeFakeTx({ drawerOpening: "50000.00", drawerReceiptSum: "0.00" });
    try {
      await assertCashOutAvailable(tx, {
        branchId: 2,
        cashBucket: "DRAWER",
        shiftId: 7,
        amount: "100000.00",
        operation: "صرف صافي مسيّر الرواتب من الدرج",
      });
      expect.unreachable("should have thrown insufficient drawer error");
    } catch (err: any) {
      expect(err.code).toBe("PRECONDITION_FAILED");
      expect(err.message).toContain("100000.00 د.ع");
      expect(err.message).not.toContain("50000.00");
      expect(err.cause?.cashAvailability?.available).toBeNull();
    }
  });

  it("registers symmetric ADJUST_PAYROLL_SALARY_INTERBRANCH_OUT and IN profiles cleanly", () => {
    expect(ENTRY_TYPE_PROFILES.ADJUST).toContain("ADJUST_PAYROLL_SALARY_INTERBRANCH_OUT");
    expect(ENTRY_TYPE_PROFILES.ADJUST).toContain("ADJUST_PAYROLL_SALARY_INTERBRANCH_IN");
    expect(ACTIVATION_REQUIRED_POSTING_PROFILES).toContain("ADJUST_PAYROLL_SALARY_INTERBRANCH_OUT");
    expect(ACTIVATION_REQUIRED_POSTING_PROFILES).toContain("ADJUST_PAYROLL_SALARY_INTERBRANCH_IN");

    const outIntent = createPostingIntent(
      "ADJUST_PAYROLL_SALARY_INTERBRANCH_OUT",
      "ADJUST",
      signedPostingLines("ACCRUED_SALARY", "INTERBRANCH_CLEARING", "1500000.00"),
      {
        roleDebits: { ACCRUED_SALARY: "1500000.00" },
        roleCredits: { INTERBRANCH_CLEARING: "1500000.00" },
      },
    );
    const inIntent = createPostingIntent(
      "ADJUST_PAYROLL_SALARY_INTERBRANCH_IN",
      "ADJUST",
      signedPostingLines("INTERBRANCH_CLEARING", "ACCRUED_SALARY", "1500000.00"),
      {
        roleDebits: { INTERBRANCH_CLEARING: "1500000.00" },
        roleCredits: { ACCRUED_SALARY: "1500000.00" },
      },
    );
    expect(outIntent.lines).toHaveLength(2);
    expect(inIntent.lines).toHaveLength(2);
  });

  it("skips interbranch transfer helper when source and destination branches match or amount is zero", async () => {
    const spyTx: any = { insert: vi.fn(), select: vi.fn() };
    await postPayrollSalaryInterbranchTransferTx(spyTx, {
      fromBranchId: 1,
      toBranchId: 1,
      amount: new Decimal("1500000.00"),
      dedupeSuffix: "SAME",
      occurredAt: new Date("2027-01-01T12:00:00Z"),
      actorUserId: 1,
      notes: "same branch",
    });
    await postPayrollSalaryInterbranchTransferTx(spyTx, {
      fromBranchId: 2,
      toBranchId: 1,
      amount: new Decimal("0.00"),
      dedupeSuffix: "ZERO",
      occurredAt: new Date("2027-01-01T12:00:00Z"),
      actorUserId: 1,
      notes: "zero amount",
    });
    expect(spyTx.insert).not.toHaveBeenCalled();
    expect(spyTx.select).not.toHaveBeenCalled();
  });

  it("validates centralized v2 settlementEvidence with payingBranchId and rejects tampering", () => {
    const posting = payrollSettlementPosting({
      kind: "SALARY",
      direction: "OUT",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      amount: new Decimal("1500000.00"),
      entitlementAmount: new Decimal("1500000.00"),
    });
    const evidence: SalarySettlementEvidence = {
      version: 2,
      kind: "SALARY_PAYMENT",
      sourceKey: "PAYROLL:NET:10:0:42:0",
      batchId: "batch-central-1",
      obligationId: 88,
      obligationSourceKey: "PAYROLL:OB:10:0:42",
      runId: 10,
      employeeId: 42,
      branchId: 2,
      payingBranchId: 1,
      revisionNo: 0,
      approvalSnapshotHash: "snap-hash",
      entitlementSettled: "1500000.00",
      actualPayout: "1500000.00",
      signedDifference: "0.00",
      roundingRule: "IQD_250_HALF_UP_V1",
      classification: "EXACT",
      method: "CASH",
      cashBucket: "TREASURY",
      shiftId: null,
      referenceNumber: null,
      paymentYmd: "2027-01-01",
      postingProfile: "PAYMENT_OUT_PAYROLL_NET",
      components: salaryEvidenceComponents(posting.source),
    };
    const hash = payrollHash(evidence);
    expect(readSalarySettlementEvidence(evidence, hash)).toEqual(evidence);

    // Valid event & receipt on payingBranchId=1 while obligation stays on branchId=2
    expect(() =>
      assertSalaryReceiptEvidence(evidence, {
        event: {
          sourceKey: evidence.sourceKey,
          eventKind: "SALARY_PAYMENT",
          runId: 10,
          obligationId: 88,
          revisionNo: 0,
          branchIdSnapshot: 1,
          occurredAt: new Date("2027-01-01T12:00:00Z"),
          receiptId: 501,
        } as any,
        receipt: {
          id: 501,
          branchId: 1,
          amount: "1500000.00",
          direction: "OUT",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          shiftId: null,
          referenceNumber: null,
          cardLastFour: null,
          voucherDate: new Date("2027-01-01T00:00:00Z"),
          createdAt: new Date("2027-01-01T12:00:00Z"),
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        } as any,
        obligation: {
          id: 88,
          sourceKey: "PAYROLL:OB:10:0:42",
          employeeId: 42,
          branchIdSnapshot: 2,
        } as any,
        entryAmount: "1500000.00",
        reversed: false,
      }),
    ).not.toThrow();

    // Tampered: payingBranchId === branchId is rejected
    const redundant = { ...evidence, payingBranchId: 2 };
    expect(() =>
      readSalarySettlementEvidence(redundant, payrollHash(redundant)),
    ).toThrow(/دليل تسوية الراتب/);

    // Tampered: receipt on wrong branch (branch 2 instead of payingBranchId 1) is rejected
    expect(() =>
      assertSalaryReceiptEvidence(evidence, {
        event: {
          sourceKey: evidence.sourceKey,
          eventKind: "SALARY_PAYMENT",
          runId: 10,
          obligationId: 88,
          revisionNo: 0,
          branchIdSnapshot: 1,
          occurredAt: new Date("2027-01-01T12:00:00Z"),
          receiptId: 501,
        } as any,
        receipt: {
          id: 501,
          branchId: 2,
          amount: "1500000.00",
          direction: "OUT",
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          shiftId: null,
          referenceNumber: null,
          cardLastFour: null,
          voucherDate: new Date("2027-01-01T00:00:00Z"),
          createdAt: new Date("2027-01-01T12:00:00Z"),
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        } as any,
        reversed: false,
      }),
    ).toThrow(/دليل تسوية الراتب لا يطابق مستند الصرف/);
  });

  it("ensures activeEmployeeSalaryPaidAtSql covers centralized payingBranchId and zero-cash rounding, and settlement drawer error is accurate", () => {
    const rawSql = (activeEmployeeSalaryPaidAtSql().queryChunks ?? [])
      .map((chunk: any) => (Array.isArray(chunk?.value) ? chunk.value.join("") : ""))
      .join("");
    expect(rawSql).toContain("LEFT JOIN");
    expect(rawSql).toContain("$.payingBranchId");
    expect(rawSql).toContain("$.actualPayout");

    const settlementSrc = readFileSync(
      path.resolve(process.cwd(), "server/services/payroll/settlement.ts"),
      "utf8",
    );
    expect(settlementSrc).not.toContain("أنشئ مسيّراً منفصلاً لكل فرع");
    expect(settlementSrc).toContain("فعّل خيار الصرف المركزي من فرع الوردية");
    // Ensure month-close lock covers all positive remaining obligations (including zero-rounded <125 IQD items)
    // and that payingBranch.isActive is validated with a locking current read AFTER the branch FOR UPDATE gate.
    expect(settlementSrc).toContain("const allPositiveObligationBranchIds");
    expect(settlementSrc).toContain("await assertLockedPayingBranchActiveTx();");
    expect(settlementSrc.indexOf("await lockBranchMonthCloseGate(tx, b);")).toBeLessThan(
      settlementSrc.indexOf("await assertLockedPayingBranchActiveTx();"),
    );
    const activeHelperStart = settlementSrc.indexOf("const assertLockedPayingBranchActiveTx");
    const activeHelperSlice = settlementSrc.slice(activeHelperStart, activeHelperStart + 500);
    expect(activeHelperSlice).toContain('.for("update")');

    // Ensure OFF-mode branch balance sheet includes centralized payroll interbranch clearing entries.
    const reportsSrc = readFileSync(
      path.resolve(process.cwd(), "server/services/reportsFinancialService.ts"),
      "utf8",
    );
    expect(reportsSrc).toContain("PAYROLL:IB-SAL-IN:%");
    expect(reportsSrc).toContain("PAYROLL:IB-SAL-OUT:%");

    // Ensure retroactive termination CASH_RETURNED prelocks the actual paying branch (not only employee origin branch).
    const hrRemSrc = readFileSync(
      path.resolve(process.cwd(), "server/services/hr/hrRemediationService.ts"),
      "utf8",
    );
    expect(hrRemSrc).toContain("receiptBranchId: receipts.branchId");
    expect(hrRemSrc).toContain("activePay.receiptBranchId ??");
    expect(hrRemSrc).toContain("sortedGateBranchIds");
  });
});
