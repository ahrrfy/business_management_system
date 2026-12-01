import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GENERATED_OPERATION_PERMISSIONS } from "@shared/operationPermissionCatalog.generated";

const svcMocks = vi.hoisted(() => ({
  dryRunAudit: vi.fn(async () => ({
    period: "2026-11",
    currentBaghdadPeriod: "2026-12",
    generatedAt: "2026-12-01T10:00:00.000Z",
    summary: {
      undisbursedLoanCount: 0,
      undisbursedLoanAmount: "0.00",
      pendingAdvanceReceiptCount: 0,
      pendingAdvanceReceiptAmount: "0.00",
      pendingTerminationCount: 0,
      zeroAttendanceExemptCount: 0,
      zeroAttendanceExemptPayrollAmount: "0.00",
      postTerminationPayrollCount: 0,
      postTerminationPayrollAmount: "0.00",
      totalIssues: 0,
    },
    undisbursedAdvances: [],
    pendingAdvanceReceipts: [],
    pendingTerminations: [],
    zeroAttendanceExemptItems: [],
    postTerminationPayrollItems: [],
    glImpactPreview: {
      undisbursedAdvancesDisburseNote: "",
      undisbursedAdvancesRecoveryNote: "",
      postTerminationCashReturnPreview: {
        totalCashIn: "0.00",
        totalSalariesCredit: "0.00",
      },
      postTerminationReceivablePreview: {
        totalAdvancesDebit: "0.00",
        totalSalariesCredit: "0.00",
      },
    },
  })),
  resolveExpiredAdvance: vi.fn(async () => ({
    id: 101,
    advanceId: 201,
    receiptId: null,
    action: "RECOVER_HANDED_CASH" as const,
    status: "DISBURSED" as const,
    replayed: false,
  })),
  remediateRetroactiveTerminationAndPayroll: vi.fn(async () => ({
    employeeId: 37,
    terminationId: 501,
    lastDay: "2026-10-31",
    reversedItems: [],
    settlementVoucher: null,
    userDisabled: true,
    deviceLinksReleased: 1,
    replayed: false,
  })),
  reverseOrAdjustPaidPayrollItem: vi.fn(async () => ({
    runId: 10,
    itemId: 99,
    employeeId: 37,
    period: "2026-11",
    mode: "CASH_RETURNED" as const,
    accrualReversalEventId: 700,
    salaryReturnEventId: 701,
    returnReceiptId: 702,
    receivableAdvanceId: null,
    reversedAmount: "540000.00",
    runStatusAfter: "paid" as const,
    replayed: false,
  })),
  resolveExpiredLoanRequest: vi.fn(
    async (
      actor: { isOwner?: boolean },
      input: { action: string; loanRequestId: number },
    ) => {
      if (
        (input.action === "DISBURSE_LATE" ||
          input.action === "RECOVER_HANDED_CASH") &&
        !actor.isOwner
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "الإجراء محصور بحساب مالك النظام النشط",
        });
      }
      return {
        id: input.loanRequestId,
        advanceId: 202,
        receiptId: null,
        action: input.action,
        status: input.action === "CANCEL" ? "CANCELLED" : "DISBURSED",
        replayed: false,
      };
    },
  ),
  listExpiredLoanRequests: vi.fn(async () => []),
  requestAndDisburseEmployeeLoan: vi.fn(async () => ({
    id: 105,
    advanceId: 205,
    receiptId: 305,
    status: "DISBURSED" as const,
    payrollPeriod: "2026-11",
    cashBucket: "TREASURY" as const,
    replayed: false,
  })),
  getPayrollPreflightReadiness: vi.fn(async (period: string) => ({
    period,
    pendingLoanRequests: [],
    pendingAdvanceReceipts: [],
    pendingTerminations: [],
    zeroAttendanceExemptEmployees: [],
    terminatedInDraftEmployees: [],
    hasBlockers: false,
  })),
  logAudit: vi.fn(async () => undefined),
}));

vi.mock("../../services/hr/hrRemediationService", () => ({
  dryRunAudit: svcMocks.dryRunAudit,
  resolveExpiredAdvance: svcMocks.resolveExpiredAdvance,
  remediateRetroactiveTerminationAndPayroll:
    svcMocks.remediateRetroactiveTerminationAndPayroll,
}));

vi.mock("../../services/payroll/itemRemediation", () => ({
  reverseOrAdjustPaidPayrollItem: svcMocks.reverseOrAdjustPaidPayrollItem,
}));

vi.mock("../../services/advances", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/advances")>()),
  listExpiredLoanRequests: svcMocks.listExpiredLoanRequests,
  resolveExpiredLoanRequest: svcMocks.resolveExpiredLoanRequest,
}));

vi.mock("../../services/employeeLoanService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/employeeLoanService")>()),
  requestAndDisburseEmployeeLoan: svcMocks.requestAndDisburseEmployeeLoan,
}));

vi.mock("../../services/payrollService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/payrollService")>()),
  getPayrollPreflightReadiness: svcMocks.getPayrollPreflightReadiness,
}));

vi.mock("../../services/auditService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/auditService")>()),
  logAudit: svcMocks.logAudit,
}));

import { appRouter } from "../../routers";
import type { TrpcContext } from "../../context";

type HrLevel = "NONE" | "READ" | "FULL";

function makeCaller(
  opts: {
    id: number;
    role: string;
    branchId: number | null;
    isOwner: boolean;
    hr?: HrLevel;
  } | null,
) {
  return appRouter.createCaller({
    req: { headers: {} } as TrpcContext["req"],
    res: { cookie() {}, clearCookie() {} } as unknown as TrpcContext["res"],
    sessionId: null,
    nativeClientId: null,
    user: opts
      ? ({
          id: opts.id,
          openId: `auth-test-${opts.id}`,
          name: `مستخدم ${opts.id}`,
          role: opts.role,
          branchId: opts.branchId,
          isOwner: opts.isOwner,
          isActive: true,
          permissionsOverride: opts.hr ? { hr: opts.hr } : undefined,
          totpEnabledAt: new Date("2026-01-01T00:00:00Z"),
        } as unknown as TrpcContext["user"])
      : null,
  });
}

describe("HR Remediation Router Authority, Permission Matrix & Catalog E2E (Layer 1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("T1-F5-05: restricts expired advance cash-recovery & 1-step disbursement to active Owner while blocking non-owner HR", async () => {
    const nonOwnerHr = makeCaller({
      id: 20,
      role: "manager",
      branchId: 1,
      isOwner: false,
      hr: "FULL",
    });
    const ownerHr = makeCaller({
      id: 1,
      role: "admin",
      branchId: 1,
      isOwner: true,
      hr: "FULL",
    });

    await expect(
      nonOwnerHr.hrRemediation.resolveExpiredAdvance({
        loanRequestId: 101,
        action: "RECOVER_HANDED_CASH",
        reason: "تسليم نقدي في شهر سابق دون إدخال السند",
        clientRequestId: "auth-exp-nonowner-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(svcMocks.resolveExpiredAdvance).not.toHaveBeenCalled();

    await expect(
      nonOwnerHr.hrEnterprise.loans.resolveExpired({
        loanRequestId: 101,
        action: "RECOVER_HANDED_CASH",
        reason: "تسليم نقدي في شهر سابق دون إدخال السند",
        clientRequestId: "auth-exp-nonowner-2",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      nonOwnerHr.hrEnterprise.loans.requestAndDisburse({
        employeeId: 5,
        amount: "50000.00",
        cashBucket: "TREASURY",
        clientRequestId: "auth-1step-nonowner-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(svcMocks.requestAndDisburseEmployeeLoan).not.toHaveBeenCalled();

    const remRes = await ownerHr.hrRemediation.resolveExpiredAdvance({
      loanRequestId: 101,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم النقد مسبقاً في نوفمبر",
      clientRequestId: "auth-exp-owner-1",
    });
    expect(remRes.status).toBe("DISBURSED");
    expect(svcMocks.resolveExpiredAdvance).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 1, isOwner: true }),
      expect.objectContaining({
        loanRequestId: 101,
        action: "RECOVER_HANDED_CASH",
      }),
    );

    const loanRes = await ownerHr.hrEnterprise.loans.resolveExpired({
      loanRequestId: 102,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم النقد مسبقاً في نوفمبر",
      clientRequestId: "auth-exp-owner-2",
    });
    expect(loanRes.status).toBe("DISBURSED");

    const oneStepRes = await ownerHr.hrEnterprise.loans.requestAndDisburse({
      employeeId: 5,
      amount: "50000.00",
      cashBucket: "TREASURY",
      clientRequestId: "auth-1step-owner-1",
    });
    expect(oneStepRes.status).toBe("DISBURSED");
  });

  it("T1-F7-05: rejects unauthenticated (UNAUTHORIZED) and non-owner HR (FORBIDDEN) on reversal & retroactive termination endpoints while authorizing Owner", async () => {
    const anon = makeCaller(null);
    const nonOwnerHr = makeCaller({
      id: 21,
      role: "manager",
      branchId: 1,
      isOwner: false,
      hr: "FULL",
    });
    const ownerHr = makeCaller({
      id: 1,
      role: "admin",
      branchId: 1,
      isOwner: true,
      hr: "FULL",
    });

    await expect(
      anon.hrRemediation.reversePaidPayrollItem({
        runId: 10,
        itemId: 99,
        mode: "CASH_RETURNED",
        reason: "عكس راتب غير مستحق",
        cashBucket: "TREASURY",
        clientRequestId: "anon-rev-001",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(
      anon.hrRemediation.remediateRetroactiveTermination({
        employeeId: 37,
        existingTerminationId: 501,
        payrollReversalMode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "إنهاء خدمة بأثر رجعي",
        clientRequestId: "anon-retro-001",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(
      nonOwnerHr.hrRemediation.reversePaidPayrollItem({
        runId: 10,
        itemId: 99,
        mode: "CASH_RETURNED",
        reason: "عكس راتب غير مستحق",
        cashBucket: "TREASURY",
        clientRequestId: "mgr-rev-001",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      nonOwnerHr.hrRemediation.remediateRetroactiveTermination({
        employeeId: 37,
        existingTerminationId: 501,
        payrollReversalMode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "إنهاء خدمة بأثر رجعي",
        clientRequestId: "mgr-retro-001",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(svcMocks.reverseOrAdjustPaidPayrollItem).not.toHaveBeenCalled();
    expect(
      svcMocks.remediateRetroactiveTerminationAndPayroll,
    ).not.toHaveBeenCalled();

    const revRes = await ownerHr.hrRemediation.reversePaidPayrollItem({
      runId: 10,
      itemId: 99,
      mode: "CASH_RETURNED",
      reason: "إرجاع راتب مدفوع بعد إنهاء الخدمة",
      cashBucket: "TREASURY",
      clientRequestId: "owner-rev-001",
    });
    expect(revRes.mode).toBe("CASH_RETURNED");
    expect(svcMocks.reverseOrAdjustPaidPayrollItem).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 1, branchId: 1, isOwner: true }),
      expect.objectContaining({ runId: 10, itemId: 99, mode: "CASH_RETURNED" }),
    );

    const retroRes =
      await ownerHr.hrRemediation.remediateRetroactiveTermination({
        employeeId: 37,
        existingTerminationId: 501,
        payrollReversalMode: "CASH_RETURNED",
        cashBucket: "TREASURY",
        reason: "إنهاء خدمة بأثر رجعي للموظف وإرجاع راتب شهر 11",
        clientRequestId: "owner-retro-001",
      });
    expect(retroRes.employeeId).toBe(37);
    expect(
      svcMocks.remediateRetroactiveTerminationAndPayroll,
    ).toHaveBeenCalledTimes(1);
  });

  it("T1-F8-05: registers all new M1-M3 procedures in appRouter and GENERATED_OPERATION_PERMISSIONS with Arabic labels", () => {
    const requiredProcedures = [
      "hrRemediation.dryRunAudit",
      "hrRemediation.resolveExpiredAdvance",
      "hrRemediation.reversePaidPayrollItem",
      "hrRemediation.remediateRetroactiveTermination",
      "payroll.preflightReadiness",
      "payroll.approve",
      "payroll.advanceGrant",
      "hrEnterprise.loans.requestAndDisburse",
      "hrEnterprise.loans.listExpired",
      "hrEnterprise.loans.resolveExpired",
      "hrEnterprise.loans.disburse",
      "hrEnterprise.loans.disburseReadiness",
      "promotions.listTerminations",
    ];

    const mountedPaths = new Set(Object.keys(appRouter._def.procedures));
    const catalogByPath = new Map(
      GENERATED_OPERATION_PERMISSIONS.map((entry) => [entry.path, entry]),
    );

    for (const procPath of requiredProcedures) {
      expect(mountedPaths.has(procPath), `Missing router path: ${procPath}`).toBe(
        true,
      );
      const perm = catalogByPath.get(procPath);
      expect(perm, `Missing permission catalog entry: ${procPath}`).toBeDefined();
      expect(perm!.key.startsWith("operation.")).toBe(true);
      expect(perm!.label.trim().length).toBeGreaterThan(2);
      expect(perm!.module).toBe("hr");
    }
  });

  it("T2-F8-04: enforces READ vs NONE vs FULL permission matrix and schema validation across dryRunAudit and remedial mutations", async () => {
    const hrNone = makeCaller({
      id: 30,
      role: "cashier",
      branchId: 1,
      isOwner: false,
      hr: "NONE",
    });
    const hrReadNonOwner = makeCaller({
      id: 31,
      role: "manager",
      branchId: 1,
      isOwner: false,
      hr: "READ",
    });
    const hrReadOwner = makeCaller({
      id: 32,
      role: "manager",
      branchId: 1,
      isOwner: true,
      hr: "READ",
    });

    // NONE blocked on preflightReadiness & all hrRemediation endpoints
    await expect(
      hrNone.payroll.preflightReadiness({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      hrNone.hrRemediation.dryRunAudit({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      hrNone.hrRemediation.resolveExpiredAdvance({
        loanRequestId: 101,
        action: "CANCEL",
        reason: "إلغاء",
        clientRequestId: "none-cancel-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Non-owner with READ can query payroll.preflightReadiness but CANNOT query owner-only dryRunAudit or mutate
    const preflight = await hrReadNonOwner.payroll.preflightReadiness({
      period: "2026-11",
    });
    expect(preflight.period).toBe("2026-11");
    await expect(
      hrReadNonOwner.hrRemediation.dryRunAudit({ period: "2026-11" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      hrReadNonOwner.hrRemediation.reversePaidPayrollItem({
        runId: 10,
        itemId: 99,
        mode: "CONVERT_TO_RECEIVABLE",
        reason: "محاولة كتابة بصلاحية قراءة",
        clientRequestId: "read-rev-001",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Owner with hr=READ can execute read-only dryRunAudit, but NOT remedial mutations (require hr=FULL)
    const audit = await hrReadOwner.hrRemediation.dryRunAudit({
      period: "2026-11",
    });
    expect(audit.period).toBe("2026-11");
    await expect(
      hrReadOwner.hrRemediation.resolveExpiredAdvance({
        loanRequestId: 101,
        action: "CANCEL",
        reason: "محاولة كتابة بصلاحية قراءة",
        clientRequestId: "owner-read-cancel-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      hrReadOwner.hrRemediation.reversePaidPayrollItem({
        runId: 10,
        itemId: 99,
        mode: "CONVERT_TO_RECEIVABLE",
        reason: "محاولة كتابة بصلاحية قراءة",
        clientRequestId: "owner-read-rev-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      hrReadOwner.hrRemediation.remediateRetroactiveTermination({
        employeeId: 37,
        existingTerminationId: 501,
        payrollReversalMode: "CONVERT_TO_RECEIVABLE",
        reason: "محاولة كتابة بصلاحية قراءة",
        clientRequestId: "owner-read-retro-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Invalid input rejection (BAD_REQUEST) before hitting service
    const ownerFull = makeCaller({
      id: 1,
      role: "admin",
      branchId: 1,
      isOwner: true,
      hr: "FULL",
    });
    await expect(
      ownerFull.hrRemediation.dryRunAudit({ period: "2026-13" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      ownerFull.hrRemediation.reversePaidPayrollItem({
        runId: 10,
        itemId: 99,
        mode: "CASH_RETURNED",
        reason: "قصير",
        clientRequestId: "short",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(svcMocks.dryRunAudit).toHaveBeenCalledTimes(1);
  });
});
