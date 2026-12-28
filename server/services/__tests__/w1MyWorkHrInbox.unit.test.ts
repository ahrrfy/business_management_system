import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DECISION_SUBKIND_LABEL_AR,
  decisionSpec,
} from "@shared/decisionRegistry";
import { DECISION_OPERATION_PATHS } from "../decisions/authority";
import { DECISION_SOURCE_CONTINUATIONS } from "../decisions/continuation";
import { payrollHash } from "../payroll/helpers";
import {
  HISTORICAL_PENALTY_RESOLUTION,
} from "../payroll/historicalPenaltyAttestation";

const mockHarness = vi.hoisted(() => {
  let selectQueue: unknown[][] = [];
  const updates: Array<{ table: unknown; payload: Record<string, unknown> }> = [];
  const inserts: Array<{ table: unknown; payload: unknown }> = [];
  const auditLogsRecorded: Array<Record<string, unknown>> = [];
  const assertPeriodOpenCalls: Array<{ branchId: number; date: unknown }> = [];
  const lockGateCalls: number[] = [];
  const recomputeCalls: Array<Record<string, unknown>> = [];
  const rejectLossRefundCalls: Array<Record<string, unknown>> = [];
  const cancelGiftCalls: Array<Record<string, unknown>> = [];
  const cashVarianceRows: any[] = [];

  let shouldThrowClosedPeriod = false;
  let ownerResult: { userId: number; role: string; isOwner: boolean; branchId: number } = {
    userId: 1,
    role: "admin",
    isOwner: true,
    branchId: 1,
  };
  let hrActorResult: { userId: number; role: string; isOwner: boolean; branchId?: number | null } = {
    userId: 1,
    role: "admin",
    isOwner: true,
    branchId: 1,
  };
  let lockedEmployee: any = {
    id: 42,
    branchId: 1,
    userId: 99,
    status: "active",
    firstName: "أحمد",
    lastName: "علي",
  };

  function makeSelectChain() {
    let resolved: unknown[] | null = null;
    const ensure = () => {
      if (!resolved) resolved = selectQueue.shift() ?? [];
      return resolved;
    };
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      limit: () => chain,
      for: () => chain,
      then: (
        onFulfilled?: (v: unknown[]) => unknown,
        onRejected?: (e: unknown) => unknown,
      ) => Promise.resolve(ensure()).then(onFulfilled, onRejected),
    };
    return chain;
  }

  function makeTx() {
    const tx: Record<string, unknown> = {
      select: () => makeSelectChain(),
      selectDistinct: () => makeSelectChain(),
      update: (table: unknown) => ({
        set: (payload: Record<string, unknown>) => ({
          where: () => {
            updates.push({ table, payload });
            return Promise.resolve([{ affectedRows: 1 }]);
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (payload: unknown) => {
          inserts.push({ table, payload });
          return Promise.resolve([{ insertId: 500 }]);
        },
      }),
      transaction: async <T,>(fn: (inner: unknown) => Promise<T>) => fn(tx),
    };
    return tx;
  }

  const db = makeTx();

  return {
    db,
    updates,
    inserts,
    auditLogsRecorded,
    assertPeriodOpenCalls,
    lockGateCalls,
    recomputeCalls,
    rejectLossRefundCalls,
    cancelGiftCalls,
    cashVarianceRows,
    setSelectQueue(rows: unknown[][]) {
      selectQueue = [...rows];
    },
    setClosedPeriod(v: boolean) {
      shouldThrowClosedPeriod = v;
    },
    getClosedPeriod() {
      return shouldThrowClosedPeriod;
    },
    setOwnerResult(v: typeof ownerResult) {
      ownerResult = v;
    },
    getOwnerResult() {
      return ownerResult;
    },
    setHrActorResult(v: typeof hrActorResult) {
      hrActorResult = v;
    },
    getHrActorResult() {
      return hrActorResult;
    },
    setLockedEmployee(v: any) {
      lockedEmployee = v;
    },
    getLockedEmployee() {
      return lockedEmployee;
    },
    reset() {
      selectQueue = [];
      updates.length = 0;
      inserts.length = 0;
      auditLogsRecorded.length = 0;
      assertPeriodOpenCalls.length = 0;
      lockGateCalls.length = 0;
      recomputeCalls.length = 0;
      rejectLossRefundCalls.length = 0;
      cancelGiftCalls.length = 0;
      cashVarianceRows.length = 0;
      shouldThrowClosedPeriod = false;
      ownerResult = { userId: 1, role: "admin", isOwner: true, branchId: 1 };
      hrActorResult = { userId: 1, role: "admin", isOwner: true, branchId: 1 };
      lockedEmployee = {
        id: 42,
        branchId: 1,
        userId: 99,
        status: "active",
        firstName: "أحمد",
        lastName: "علي",
      };
    },
  };
});

vi.mock("../../db", () => ({
  getDb: () => mockHarness.db,
}));

vi.mock("../tx", () => ({
  requireDb: () => mockHarness.db,
  withTx: async <T,>(fn: (tx: unknown) => Promise<T>) => fn(mockHarness.db),
}));

vi.mock("../periodLockService", () => ({
  assertPeriodOpen: async (branchId: number, date: unknown) => {
    mockHarness.assertPeriodOpenCalls.push({ branchId, date });
    if (mockHarness.getClosedPeriod()) {
      const { TRPCError } = await import("@trpc/server");
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "الفترة المالية مغلقة" });
    }
  },
}));

vi.mock("../reports/monthCloseGate", () => ({
  lockFinancialPostingGate: async () => {
    mockHarness.lockGateCalls.push(1);
  },
}));

vi.mock("../approval/ownerGate", () => ({
  resolveApprovalActor: async () => mockHarness.getOwnerResult(),
}));

vi.mock("../hr/resourceScope", () => ({
  resolveHrActorTx: async () => mockHarness.getHrActorResult(),
  lockHrEmployeeTx: async () => mockHarness.getLockedEmployee(),
  assertHrBranch: () => {},
}));

vi.mock("../hr/selfDealingGuard", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../hr/selfDealingGuard")>();
  return {
    ...orig,
    resolveSelfDealingActorTx: async () => ({
      userId: mockHarness.getHrActorResult().userId,
      isOwner: mockHarness.getHrActorResult().isOwner,
    }),
  };
});

vi.mock("../auditService", () => ({
  logAuditTx: async (_tx: unknown, _actor: unknown, entry: Record<string, unknown>) => {
    mockHarness.auditLogsRecorded.push(entry);
  },
}));

vi.mock("../payroll/recomputeDraftItem", () => ({
  prelockDraftPayrollRunsForEmployeeTx: async () => {},
  recomputeDraftPayrollItemTx: async (_tx: unknown, payload: Record<string, unknown>) => {
    mockHarness.recomputeCalls.push(payload);
  },
}));

vi.mock("../payroll/penaltyAllocations", () => ({
  readReversedPenaltyItemKeysTx: async () => new Set<string>(),
  zeroNetEvidenceTx: async () => new Set<number>(),
}));

vi.mock("../payroll/penaltyRead", () => ({
  readLockedPenaltyBreakdownsTx: async () => new Map(),
}));

vi.mock("../digitalCards/reversalService", () => ({
  rejectLossRefund: async (
    _tx: unknown,
    input: { invoiceId: number; detailIds: number[] },
    actor: unknown,
  ) => {
    mockHarness.rejectLossRefundCalls.push({ ...input, actor });
    return { rejected: input.detailIds.length };
  },
}));

vi.mock("../gifts/outbound", () => ({
  approveOutboundGift: async () => ({ status: "APPROVED" }),
  cancelOutboundGift: async (giftId: number, actor: unknown, reason: string) => {
    mockHarness.cancelGiftCalls.push({ giftId, actor, reason });
    return { status: "CANCELLED" };
  },
}));

vi.mock("../cashVarianceService", () => ({
  approveCashVarianceCase: async () => ({ status: "APPROVED" }),
  rejectCashVarianceCase: async () => ({ status: "REJECTED" }),
  listCashVarianceCases: async () => ({ rows: mockHarness.cashVarianceRows }),
}));

import {
  cancelEmployeePenalty,
  listEmployeePenalties,
  resolveHistoricalPenaltyAttestation,
} from "../employeePenaltyService";
import {
  cancelDraftEmployeeContract,
  createEmployeeContract,
} from "../employeeContractService";
import {
  digitalCardLossRefundOpenSource,
  hrContractOpenSource,
  hrPenaltyOpenSource,
  stocktakeSessionOpenSource,
} from "../decisions/sources/operationalExtended";
import {
  accrualCorrectionSource,
  cashVarianceSource,
} from "../decisions/sources/treasury";
import { giftSource } from "../decisions/sources/others";
import type { DecisionActor, DecisionScope } from "../decisions/types";

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function makeAttestationAuditRow(
  penalty: {
    id: number;
    employeeId: number;
    branchId: number;
    decisionNumber: string;
    decisionDate: string;
    deductionAmount: string;
    reason: string;
    createdById?: number;
  },
  period = "2026-06",
) {
  const snapshot = {
    version: "payroll-historical-penalty-attestation.v1",
    penaltyId: penalty.id,
    employeeId: penalty.employeeId,
    branchId: penalty.branchId,
    decisionNumber: penalty.decisionNumber,
    decisionDate: penalty.decisionDate,
    period,
    penaltyReasonHash: sha256(penalty.reason),
    penaltyAmount: penalty.deductionAmount,
    recordedPayout: "400000.00",
    cashBucket: "TREASURY",
  };
  const reportedActualPayout = (400000 - Number(penalty.deductionAmount)).toFixed(2);
  const evidenceStatement = "أقر بوقوع الحسم اليدوي فعلاً بعد مراجعة سند الصرف والخزينة";
  return {
    id: 901,
    entityId: String(penalty.employeeId),
    branchId: penalty.branchId,
    operation: {
      version: "operation.v2",
      outcome: "SUCCESS",
      actor: {
        source: "system",
        label: "External owner confirmation recorded by operator",
      },
    },
    value: {
      ...snapshot,
      sourceHash: payrollHash(snapshot),
      requestKey: "hist-req-2026-06-001",
      evidenceKind: "EXTERNAL_OWNER_CONFIRMATION",
      evidenceStatement,
      evidenceReference: "سند صرف رقم 77 ومطابقة الخزينة",
      evidenceHash: sha256(evidenceStatement),
      reportedActualPayout,
      reportedCashSource: "TREASURY",
      status: "NEEDS_RECONCILIATION",
    },
  };
}

const ownerActor: DecisionActor = {
  userId: 1,
  role: "admin",
  branchId: 1,
  crossBranch: true,
  isOwner: true,
  permissionsOverride: null,
};

const managerActor: DecisionActor = {
  userId: 20,
  role: "manager",
  branchId: 1,
  crossBranch: false,
  isOwner: false,
  permissionsOverride: null,
};

const baseScope: DecisionScope = {
  now: new Date("2026-12-27T12:00:00Z"),
  branchIds: null,
};

describe("PR-1 Wave 1.1 Backend Regressions", () => {
  beforeEach(() => {
    mockHarness.reset();
  });

  describe("1. HR Penalties Quadruple Deadlock Fix", () => {
    const sampleDraftPenalty = {
      id: 70,
      employeeId: 42,
      branchId: 1,
      penaltyType: "SALARY_DEDUCTION",
      decisionNumber: "PEN-2026-070",
      decisionDate: "2026-06-15",
      deductionDays: "1.00",
      deductionAmount: "50000.00",
      waivedAmount: "0.00",
      reason: "تأخير متكرر عن الدوام",
      status: "DRAFT",
      payrollRunId: null,
      suspensionFrom: null,
      suspensionTo: null,
      createdById: 5,
    };

    it("cancelEmployeePenalty cancels a DRAFT penalty from a closed financial period without assertPeriodOpen or period gate lock", async () => {
      mockHarness.setClosedPeriod(true);
      // Select sequence in cancelEmployeePenalty (DRAFT with positive deductionAmount):
      // 1. preview select
      // 2. periodRunCandidates ([])
      // 3. draftItemCandidates ([])
      // 4. assertNoHistoricalAttestationTx -> auditLogs select ([])
      // 5. employeePenalties FOR UPDATE NOWAIT ([sampleDraftPenalty])
      // 6. payrollPenaltyAllocations check ([])
      mockHarness.setSelectQueue([
        [sampleDraftPenalty],
        [],
        [],
        [],
        [sampleDraftPenalty],
        [],
      ]);

      const res = await cancelEmployeePenalty(
        { userId: 1, role: "admin", branchId: 1, isOwner: true },
        70,
        "مسودة قديمة من شهر مغلق",
      );

      expect(res).toEqual({ id: 70, status: "CANCELLED" });
      expect(mockHarness.assertPeriodOpenCalls).toHaveLength(0);
      expect(mockHarness.lockGateCalls).toHaveLength(0);
      expect(mockHarness.recomputeCalls).toHaveLength(0);
      expect(mockHarness.updates).toHaveLength(1);
      expect(mockHarness.updates[0]?.payload.status).toBe("CANCELLED");
    });

    it("cancelEmployeePenalty STILL enforces assertPeriodOpen on APPROVED penalties from closed periods", async () => {
      mockHarness.setClosedPeriod(true);
      const approvedPenalty = { ...sampleDraftPenalty, status: "APPROVED" };
      mockHarness.setSelectQueue([[approvedPenalty]]);

      await expect(
        cancelEmployeePenalty(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          70,
          "محاولة إلغاء عقوبة معتمدة بشهر مغلق",
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      expect(mockHarness.lockGateCalls.length).toBeGreaterThan(0);
      expect(mockHarness.assertPeriodOpenCalls).toHaveLength(1);
    });

    it("resolveHistoricalPenaltyAttestation lets active Owner close an attested DRAFT as APPLIED without mutating reason or checking assertPeriodOpen", async () => {
      mockHarness.setClosedPeriod(true);
      const attRow = makeAttestationAuditRow(sampleDraftPenalty, "2026-06");
      mockHarness.setSelectQueue([
        [sampleDraftPenalty],
        [sampleDraftPenalty],
        [],
        [attRow],
      ]);

      const res = await resolveHistoricalPenaltyAttestation(
        { userId: 1, role: "admin", branchId: 1, isOwner: true },
        {
          id: 70,
          resolution: "MARK_APPLIED_HISTORICAL",
          note: "تمت مطابقة السند والخزينة يدوياً بلا خصم مكرر",
        },
      );

      expect(res).toEqual({
        id: 70,
        status: "APPLIED",
        resolution: "MARK_APPLIED_HISTORICAL",
        attestationAuditId: 901,
      });
      expect(mockHarness.assertPeriodOpenCalls).toHaveLength(0);
      expect(mockHarness.updates).toHaveLength(1);
      expect(mockHarness.updates[0]?.payload.status).toBe("APPLIED");
      expect(mockHarness.updates[0]?.payload.approvedById).toBe(1);
      // MUST NOT mutate reason or deductionAmount (preserves SHA-256 attestation hash)
      expect(mockHarness.updates[0]?.payload).not.toHaveProperty("reason");
      expect(mockHarness.updates[0]?.payload).not.toHaveProperty("deductionAmount");
      expect(mockHarness.auditLogsRecorded).toHaveLength(1);
      expect(mockHarness.auditLogsRecorded[0]?.action).toBe(HISTORICAL_PENALTY_RESOLUTION);
      expect((mockHarness.auditLogsRecorded[0]?.newValue as Record<string, unknown>)?.resolution).toBe(
        "MARK_APPLIED_HISTORICAL",
      );
    });

    it("resolveHistoricalPenaltyAttestation supports CANCEL_DRAFT and rejects non-owner, missing attestation, or short note", async () => {
      const attRow = makeAttestationAuditRow(sampleDraftPenalty, "2026-06");
      mockHarness.setSelectQueue([
        [sampleDraftPenalty],
        [sampleDraftPenalty],
        [],
        [attRow],
      ]);

      const cancelRes = await resolveHistoricalPenaltyAttestation(
        { userId: 1, role: "admin", branchId: 1, isOwner: true },
        {
          id: 70,
          resolution: "CANCEL_DRAFT",
          note: "إلغاء المسودة بعد ثبوت عدم استحقاق الخصم",
        },
      );
      expect(cancelRes.status).toBe("CANCELLED");

      // Non-owner -> FORBIDDEN
      mockHarness.setOwnerResult({ userId: 20, role: "manager", isOwner: false, branchId: 1 });
      await expect(
        resolveHistoricalPenaltyAttestation(
          { userId: 20, role: "manager", branchId: 1, isOwner: false },
          { id: 70, resolution: "CANCEL_DRAFT", note: "محاولة مدير غير مالك" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Missing attestation -> PRECONDITION_FAILED
      mockHarness.setOwnerResult({ userId: 1, role: "admin", isOwner: true, branchId: 1 });
      mockHarness.setSelectQueue([
        [sampleDraftPenalty],
        [sampleDraftPenalty],
        [],
        [],
      ]);
      await expect(
        resolveHistoricalPenaltyAttestation(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          { id: 70, resolution: "MARK_APPLIED_HISTORICAL", note: "لا يوجد إقرار تاريخي مسجل" },
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      // Short note -> BAD_REQUEST
      await expect(
        resolveHistoricalPenaltyAttestation(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          { id: 70, resolution: "CANCEL_DRAFT", note: "قصير" },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("listEmployeePenalties reports historicalAttestation as RESOLVED once resolved without hash conflict", async () => {
      const resolvedPenalty = { ...sampleDraftPenalty, status: "APPLIED" };
      const attRow = makeAttestationAuditRow(resolvedPenalty, "2026-06");
      mockHarness.setSelectQueue([
        [{ id: 70 }],
        [],
        [resolvedPenalty],
        [],
        [attRow],
        [
          {
            value: {
              penaltyId: 70,
              resolution: "MARK_APPLIED_HISTORICAL",
              note: "تمت المطابقة",
            },
            createdAt: new Date("2026-12-27T10:00:00Z"),
          },
        ],
      ]);

      const rows = await listEmployeePenalties(42);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.historicalAttestation).toEqual({
        status: "RESOLVED",
        period: "2026-06",
        resolution: "MARK_APPLIED_HISTORICAL",
        note: "تمت المطابقة",
      });
    });
  });

  describe("2. Unkillable DRAFT HR Contracts Fix", () => {
    it("createEmployeeContract throws CONFLICT when an unapproved DRAFT already exists for the employee", async () => {
      mockHarness.setSelectQueue([[{ id: 12, contractNumber: "CNT-12" }]]);

      await expect(
        createEmployeeContract(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          {
            employeeId: 42,
            contractType: "FIXED_TERM",
            startDate: "2026-12-01",
          },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mockHarness.inserts).toHaveLength(0);
    });

    it("cancelDraftEmployeeContract transitions unapproved DRAFT to TERMINATED with audit log without touching employees", async () => {
      const draftContract = {
        id: 12,
        employeeId: 42,
        branchId: 1,
        contractType: "FIXED_TERM",
        contractNumber: "CNT-12",
        startDate: "2026-12-01",
        endDate: null,
        status: "DRAFT",
        approvedAt: null,
        terms: "شروط أولية",
      };
      mockHarness.setSelectQueue([[{ employeeId: 42 }], [draftContract]]);

      const res = await cancelDraftEmployeeContract(
        { userId: 1, role: "admin", branchId: 1, isOwner: true },
        12,
        "مسودة مكررة عن طريق الخطأ",
      );

      expect(res).toEqual({ id: 12, status: "TERMINATED", cancelledDraft: true });
      expect(mockHarness.assertPeriodOpenCalls).toHaveLength(0);
      expect(mockHarness.updates).toHaveLength(1);
      expect(mockHarness.updates[0]?.payload.status).toBe("TERMINATED");
      expect(String(mockHarness.updates[0]?.payload.terms)).toContain("أُلغيت مسودة العقد بتاريخ");
      expect(String(mockHarness.updates[0]?.payload.terms)).toContain("مسودة مكررة عن طريق الخطأ");
      expect(mockHarness.auditLogsRecorded).toHaveLength(1);
      expect(mockHarness.auditLogsRecorded[0]?.action).toBe("employeeContract.cancelDraft");
    });

    it("cancelDraftEmployeeContract rejects scheduled (approved) DRAFT, ACTIVE contract, short reason, and non-owner self-beneficiary", async () => {
      await expect(
        cancelDraftEmployeeContract(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          12,
          "لا",
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      mockHarness.setSelectQueue([
        [{ employeeId: 42 }],
        [{ id: 12, employeeId: 42, branchId: 1, status: "DRAFT", approvedAt: new Date() }],
      ]);
      await expect(
        cancelDraftEmployeeContract(
          { userId: 1, role: "admin", branchId: 1, isOwner: true },
          12,
          "محاولة إلغاء عقد مؤجل معتمد",
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      mockHarness.setHrActorResult({ userId: 99, role: "manager", isOwner: false, branchId: 1 });
      mockHarness.setLockedEmployee({ id: 42, branchId: 1, userId: 99, status: "active" });
      mockHarness.setSelectQueue([
        [{ employeeId: 42 }],
        [{ id: 12, employeeId: 42, branchId: 1, status: "DRAFT", approvedAt: null }],
      ]);
      await expect(
        cancelDraftEmployeeContract(
          { userId: 99, role: "manager", branchId: 1, isOwner: false },
          12,
          "محاولة إلغاء عقد شخصي",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("3. Decision Inbox Sources, Registry, Authority, Continuation & Localization", () => {
    it("verifies fixed registry hrefs, modes, SHORT_CLOSE subkind label, continuation hrefs, and authority paths", () => {
      expect(decisionSpec("inventory.adjustment.approve")?.href(10)).toBe("/inventory?tab=stock");
      expect(decisionSpec("inventory.adjustment.reject")?.href(10)).toBe("/inventory?tab=stock");
      expect(decisionSpec("stocktake.session.approve")?.href(77)).toBe("/stocktakes/77/review");
      expect(decisionSpec("hrEnterprise.penalty.approve")?.mode).toBeUndefined();
      expect(decisionSpec("hrEnterprise.contract.approve")?.mode).toBeUndefined();
      expect(decisionSpec("hrEnterprise.spotBonus.approve")?.href(12)).toBe(
        "/hr/employees/12?tab=compensation",
      );
      expect(decisionSpec("hrEnterprise.transfer.approve")?.href(12)).toBe(
        "/hr/employees/12?tab=contracts",
      );
      expect(decisionSpec("hrEnterprise.transfer.reject")?.href(12)).toBe(
        "/hr/employees/12?tab=contracts",
      );
      expect(decisionSpec("digitalCards.lossRefund.approve")?.mode).toBe("OPEN_ONLY");
      expect(decisionSpec("digitalCards.lossRefund.reject")?.mode).toBeUndefined();
      expect(DECISION_SUBKIND_LABEL_AR.SHORT_CLOSE).toBe("إغلاق جزئي");

      expect(DECISION_SOURCE_CONTINUATIONS["stocktake.session"]).toBe("/inventory?tab=stocktakes");
      expect(DECISION_SOURCE_CONTINUATIONS["digitalCards.lossRefund"]).toBe("/invoices");

      expect(DECISION_OPERATION_PATHS["gifts.request"]?.REJECT).toEqual(["gifts.cancelGift"]);
      expect(DECISION_OPERATION_PATHS["digitalCards.lossRefund"]?.REJECT).toEqual([
        "digitalCards.reversal.rejectLossRefund",
      ]);
      expect(DECISION_OPERATION_PATHS["hrEnterprise.penalty"]?.APPROVE).toEqual([
        "hrEnterprise.penalties.approve",
      ]);
      expect(DECISION_OPERATION_PATHS["hrEnterprise.penalty"]?.REJECT).toEqual([
        "hrEnterprise.penalties.cancel",
      ]);
      expect(DECISION_OPERATION_PATHS["hrEnterprise.contract"]?.APPROVE).toEqual([
        "hrEnterprise.contracts.approve",
      ]);
      expect(DECISION_OPERATION_PATHS["hrEnterprise.contract"]?.REJECT?.length).toBeGreaterThan(0);
    });

    it("hrPenaltyOpenSource excludes attested drafts, blocks approve on terminated/closed-period rows while keeping REJECT active, and localizes penalty type", async () => {
      const attestedPenalty = {
        id: 1,
        employeeId: 10,
        branchId: 1,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-HIST-1",
        decisionDate: "2026-06-15",
        deductionAmount: "50000.00",
        reason: "تأخير تاريخي",
        createdById: 5,
        createdAt: new Date("2026-06-15T10:00:00Z"),
        suspensionFrom: null,
        suspensionTo: null,
      };
      const terminatedPenalty = {
        id: 2,
        employeeId: 11,
        branchId: 1,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-TERM-2",
        decisionDate: "2026-09-10",
        deductionAmount: "30000.00",
        reason: "غياب قبل الإنهاء",
        createdById: 5,
        createdAt: new Date("2026-09-10T10:00:00Z"),
        suspensionFrom: null,
        suspensionTo: null,
      };
      const attAudit = makeAttestationAuditRow(attestedPenalty, "2026-06");
      // Queries inside hrPenaltyOpenSource.list:
      // 1. rawRows ({ penalty, firstName, lastName, employeeUserId, employmentStatus, branchName })
      // 2. userNames
      // 3. attestationEntries
      // 4. activeLockRows (cutoffDate)
      // 5. finalizedRuns
      mockHarness.setSelectQueue([
        [
          {
            penalty: attestedPenalty,
            firstName: "خالد",
            lastName: "سالم",
            employeeUserId: 110,
            employmentStatus: "active",
            branchName: "الفرع الرئيسي",
          },
          {
            penalty: terminatedPenalty,
            firstName: "بلال",
            lastName: "الجواري",
            employeeUserId: 111,
            employmentStatus: "terminated",
            branchName: "الفرع الرئيسي",
          },
        ],
        [{ id: 5, name: "مسؤول الموارد" }],
        [attAudit],
        [{ cutoffDate: "2026-09-30" }],
        [{ period: "2026-09", status: "paid" }],
      ]);

      const rows = await hrPenaltyOpenSource.list(ownerActor, baseScope);
      // Attested penalty #1 excluded; terminated penalty #2 included
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(2);
      expect(rows[0]?.subkind).toBe("استقطاع من الراتب · موظف منتهي الخدمة");
      expect(rows[0]?.subkind).not.toContain("SALARY_DEDUCTION");
      expect(rows[0]?.allowedActions).toEqual(["APPROVE", "REJECT"]);
      expect(rows[0]?.approveBlockedReason).toContain("منتهي الخدمة");
      expect(rows[0]?.approveBlockedReason).toContain("الفترة المالية مقفلة");
      expect(rows[0]?.approveBlockedReason).toContain("مسيّر رواتب شهر 2026-09");
      expect(rows[0]?.operationalContext?.badgeLabel).toBe("موظف منتهي الخدمة");
      expect(rows[0]?.operationalContext?.facts?.map((f) => f.badge)).toContain("موظف منتهي الخدمة");
      expect(rows[0]?.rejectReason).toBe("REQUIRED");

      // Freshness check
      mockHarness.setSelectQueue([[{ status: "DRAFT" }]]);
      expect(await hrPenaltyOpenSource.freshness(2)).toBe("PENDING");
      mockHarness.setSelectQueue([[{ status: "CANCELLED" }]]);
      expect(await hrPenaltyOpenSource.freshness(2)).toBe("DECIDED");
    });

    it("hrContractOpenSource localizes FULL_TIME, enforces SOD, and checks real DB freshness", async () => {
      const draftRow = {
        contract: {
          id: 30,
          employeeId: 42,
          branchId: 1,
          contractType: "FULL_TIME",
          contractNumber: "CNT-30",
          basicSalary: "1200000.00",
          jobTitle: "محاسب",
          startDate: "2026-12-01",
          createdById: 20, // matches managerActor.userId -> hidden by SOD for managerActor
          createdAt: new Date("2026-12-01T10:00:00Z"),
        },
        employeeName: "أحمد علي",
        employeeUserId: 99,
        branchName: "الفرع الرئيسي",
      };
      mockHarness.setSelectQueue([[draftRow], [{ id: 20, name: "مدير" }]]);
      const hiddenForCreator = await hrContractOpenSource.list(managerActor, baseScope);
      expect(hiddenForCreator).toHaveLength(0);

      mockHarness.setSelectQueue([[draftRow], [{ id: 20, name: "مدير" }]]);
      const visibleForOwner = await hrContractOpenSource.list(ownerActor, baseScope);
      expect(visibleForOwner).toHaveLength(1);
      expect(visibleForOwner[0]?.subkind).toBe("دوام كامل");
      expect(visibleForOwner[0]?.title).not.toContain("FULL_TIME");
      expect(visibleForOwner[0]?.allowedActions).toEqual(["APPROVE", "REJECT"]);

      mockHarness.setSelectQueue([[{ status: "DRAFT", approvedAt: null }]]);
      expect(await hrContractOpenSource.freshness(30)).toBe("PENDING");
      mockHarness.setSelectQueue([[{ status: "DRAFT", approvedAt: new Date() }]]);
      expect(await hrContractOpenSource.freshness(30)).toBe("DECIDED");
    });

    it("stocktakeSessionOpenSource links to /review, localizes scopeType, and applies SOD on createdBy/firstSignBy", async () => {
      const session = {
        id: 77,
        code: "ST-77",
        name: "جرد سنوي",
        scopeType: "FULL",
        branchId: 1,
        createdBy: 5,
        firstSignBy: 20, // matches managerActor.userId -> hidden for manager, visible for owner
        submittedAt: new Date("2026-12-20T10:00:00Z"),
        createdAt: new Date("2026-12-20T09:00:00Z"),
      };
      mockHarness.setSelectQueue([
        [session],
        [{ id: 1, name: "الفرع الرئيسي" }],
        [{ id: 5, name: "موظف" }],
      ]);
      expect(await stocktakeSessionOpenSource.list(managerActor, baseScope)).toHaveLength(0);

      mockHarness.setSelectQueue([
        [session],
        [{ id: 1, name: "الفرع الرئيسي" }],
        [{ id: 5, name: "موظف" }],
      ]);
      const rows = await stocktakeSessionOpenSource.list(ownerActor, baseScope);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.href).toBe("/stocktakes/77/review");
      expect(rows[0]?.subkind).not.toBe("FULL");
    });

    it("digitalCardLossRefundOpenSource aggregates ALL requester IDs per invoice (not MIN) and executes inline REJECT", async () => {
      const aggregated = {
        invoiceId: 500,
        invoiceNumber: "INV-500",
        branchId: 1,
        requestedBy: 5, // MIN requester
        requestedAt: new Date("2026-12-20T10:00:00Z"),
        reason: "بطاقة غير مفعلة",
        totalLoss: "30000.00",
        cardCount: 2,
      };
      // Detail rows show BOTH user 5 AND user 20 (managerActor) requested cards on invoice 500
      mockHarness.setSelectQueue([
        [aggregated],
        [{ id: 1, name: "الفرع الرئيسي" }],
        [
          { invoiceId: 500, requestedBy: 5 },
          { invoiceId: 500, requestedBy: 20 },
        ],
        [
          { id: 5, name: "مدير أول" },
          { id: 20, name: "مدير ثان" },
        ],
      ]);
      // Manager 20 MUST be hidden by SOD even though MIN(requestedBy) was 5!
      const hiddenForSecondRequester = await digitalCardLossRefundOpenSource.list(managerActor, baseScope);
      expect(hiddenForSecondRequester).toHaveLength(0);

      // Inline REJECT executes rejectLossRefund across all pending detail IDs
      mockHarness.setSelectQueue([[{ id: 801 }, { id: 802 }]]);
      const outcome = await digitalCardLossRefundOpenSource.decide(
        {
          kind: "digitalCards.lossRefund.approve",
          id: 500,
          action: "REJECT",
          clientRequestId: "dc-reject-1",
          reason: "تم التحقق من استلام البطاقة",
        },
        ownerActor,
        {},
      );
      expect(outcome.outcome).toBe("REJECTED");
      expect(mockHarness.rejectLossRefundCalls).toHaveLength(1);
      expect(mockHarness.rejectLossRefundCalls[0]?.detailIds).toEqual([801, 802]);
    });

    it("giftSource wires safe inline REJECT calling cancelOutboundGift", async () => {
      expect(giftSource.supportedActions).toContain("REJECT");
      const res = await giftSource.decide(
        {
          kind: "gifts.request.approve",
          id: 44,
          action: "REJECT",
          clientRequestId: "gift-reject-1",
          reason: "خارج الميزانية المعتمدة",
        },
        ownerActor,
        {},
      );
      expect(res.outcome).toBe("REJECTED");
      expect(mockHarness.cancelGiftCalls).toEqual([
        {
          giftId: 44,
          reason: "خارج الميزانية المعتمدة",
          actor: expect.objectContaining({ userId: 1 }),
        },
      ]);
    });

    it("cashVarianceSource freshness checks latest event === PROPOSED and SOD includes countedByUserId", async () => {
      mockHarness.setSelectQueue([[{ id: 15 }], [{ eventType: "PROPOSED" }]]);
      expect(await cashVarianceSource.freshness(15)).toBe("PENDING");

      mockHarness.setSelectQueue([[{ id: 15 }], [{ eventType: "APPROVED" }]]);
      expect(await cashVarianceSource.freshness(15)).toBe("DECIDED");

      mockHarness.setSelectQueue([[]]);
      expect(await cashVarianceSource.freshness(15)).toBe("GONE");

      mockHarness.cashVarianceRows.push({
        id: 15,
        status: "PROPOSED",
        branchId: 1,
        branchName: "الفرع الرئيسي",
        proposedByUserId: 5,
        proposedByName: "محاسب",
        countedByUserId: 20, // matches managerActor.userId -> hidden by SOD!
        responsibleUserId: 99,
        responsibleNameSnapshot: "كاشير",
        variance: "-15000",
        reasonCode: "COUNT_ERROR",
        reason: "فرق عد",
        sourceReference: "SH-15",
        expectedAmount: "100000",
        actualAmount: "85000",
        evidenceReference: "EV-15",
        version: 1,
        createdAt: new Date("2026-12-20T10:00:00Z"),
      });
      const hiddenForCounter = await cashVarianceSource.list(managerActor, baseScope);
      expect(hiddenForCounter).toHaveLength(0);
    });

    it("accrualCorrectionSource localizes obligationKind/previousStatus and reportsAlertsService points to /closing?tab=reconcile", async () => {
      mockHarness.setSelectQueue([
        [
          {
            id: 61,
            obligationId: 900,
            obligationKind: "PURCHASE_SHIPPING",
            previousStatus: "ACCRUED_UNPAID",
            amount: "75000",
            reason: "تصحيح مبلغ الشحن",
            branchId: 1,
            createdBy: 5,
            createdAt: new Date("2026-12-20T10:00:00Z"),
            purchaseOrderId: null,
            fixedAssetId: null,
            supplierId: null,
            paymentMethod: "CASH",
          },
        ],
        [{ id: 1, name: "الفرع الرئيسي" }],
        [{ id: 5, name: "محاسب" }],
        [],
        [],
        [],
      ]);

      const rows = await accrualCorrectionSource.list(ownerActor, baseScope);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.title).toContain("شحن وتخليص مشتريات");
      expect(rows[0]?.title).not.toContain("PURCHASE_SHIPPING");
      expect(rows[0]?.title).not.toContain("OTHER_LIABILITY");
      expect(rows[0]?.summaryItems.map((i) => i.label).join(" ")).not.toContain("ACCRUED_UNPAID");

      const root = path.resolve(import.meta.dirname, "../../..");
      const reportsSrc = readFileSync(path.join(root, "server/services/reportsAlertsService.ts"), "utf8");
      expect(reportsSrc).not.toContain("/reports/tools");
      expect(reportsSrc).toContain("/closing?tab=reconcile");

      const treasurySrc = readFileSync(path.join(root, "server/services/decisions/sources/treasury.ts"), "utf8");
      expect(treasurySrc).toContain('sysReq?.kind === "VOUCHER_CANCELLATION"');
      expect(treasurySrc).not.toContain("OTHER_LIABILITY");
      expect(treasurySrc).toContain('ne(accrualCorrectionRequests.previousObligationStatus, "PAID")');
    });

    it("guards against raw English enum leaks across all 6 decision source modules", () => {
      const root = path.resolve(import.meta.dirname, "../../..");
      const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
      const purchasingSrc = read("server/services/decisions/sources/purchasing.ts");
      const salesSrc = read("server/services/decisions/sources/sales.ts");
      const inventorySrc = read("server/services/decisions/sources/inventory.ts");
      const othersSrc = read("server/services/decisions/sources/others.ts");
      const operationalSrc = read("server/services/decisions/sources/operationalExtended.ts");

      expect(purchasingSrc).toContain("PURCHASE_CHARGE_TYPE_LABELS");
      expect(purchasingSrc).toContain("INTEGRITY_SEVERITY_LABELS");
      expect(purchasingSrc).toContain("paymentMethodCompact(");
      expect(salesSrc).toContain("paymentMethodCompact(");
      expect(inventorySrc).toContain("STOCK_ADJUSTMENT_REASON_LABELS");
      expect(othersSrc).toContain("paymentMethodCompact(");
      expect(othersSrc).toContain("LEAVE_TYPE_FALLBACK_LABELS");
      expect(operationalSrc).toContain("STOCKTAKE_SCOPE_LABEL");
      expect(operationalSrc).toContain("PENALTY_TYPE_LABELS");
      expect(operationalSrc).toContain("CONTRACT_TYPE_LABELS");
    });
  });
});
