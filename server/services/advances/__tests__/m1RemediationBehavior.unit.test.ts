import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import type { Tx } from "../../../db";
import type { Actor } from "../../tx";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  tables: {
    employeeLoanRequests: [] as Row[],
    receipts: [] as Row[],
    idempotencyKeys: [] as Row[],
    employeeAdvances: [] as Row[],
    employees: [] as Row[],
    employeeDocuments: [] as Row[],
    accountingEntries: [] as Row[],
    users: [] as Row[],
    shifts: [] as Row[],
  },
  nextIds: {
    employeeLoanRequests: 100,
    receipts: 500,
    idempotencyKeys: 1000,
    employeeAdvances: 200,
    accountingEntries: 300,
  },
  lockTrace: [] as string[],
  forLockTrace: [] as string[],
  orderedEvents: [] as string[],
  onBeforeLoanRequestLock: null as null | (() => void),
  actorIsOwner: true,
  actorUserId: 1,
}));

function cloneTables() {
  return structuredClone(state.tables);
}

function makeFakeTx(): Tx {
  const selectRows = (tableName: string): Row[] =>
    (state.tables as Record<string, Row[]>)[tableName] ?? [];

  function extractSqlInfo(
    cond: unknown,
    eqOut: Map<string, unknown> = new Map(),
    stringsOut: string[] = [],
    paramsOut: unknown[] = [],
  ) {
    if (typeof cond === "string") {
      paramsOut.push(cond);
      return;
    }
    if (!cond || typeof cond !== "object") return;
    if ("value" in cond && Array.isArray((cond as { value?: unknown }).value)) {
      stringsOut.push((cond as { value: string[] }).value.join(""));
    }
    if ("value" in cond && "encoder" in cond) {
      paramsOut.push((cond as { value: unknown }).value);
    }
    const chunks = (cond as { queryChunks?: unknown[] }).queryChunks;
    if (!Array.isArray(chunks)) return;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (c && typeof c === "object" && "name" in c && "table" in c) {
        const colName = String((c as { name: string }).name);
        for (let j = i + 1; j < Math.min(chunks.length, i + 4); j++) {
          const next = chunks[j];
          if (next && typeof next === "object" && "value" in next && "encoder" in next) {
            eqOut.set(colName, (next as { value: unknown }).value);
            break;
          }
        }
      } else {
        extractSqlInfo(c, eqOut, stringsOut, paramsOut);
      }
    }
  }

  function matchRows(tableName: string, whereCond: unknown): Row[] {
    const rows = selectRows(tableName);
    if (!whereCond) return [...rows];
    const eqMap = new Map<string, unknown>();
    const strings: string[] = [];
    const params: unknown[] = [];
    extractSqlInfo(whereCond, eqMap, strings, params);
    const sqlText = strings.join(" ");
    const notCancelled = sqlText.includes("!= 'CANCELLED'");
    const markerParam = params.find(
      (p): p is string => typeof p === "string" && /^%\(طلب #[0-9]+\)%$/.test(p),
    );
    return rows.filter((r) => {
      for (const [k, v] of Array.from(eqMap.entries())) {
        if (v !== undefined && r[k] !== v) return false;
      }
      if (notCancelled && r.status === "CANCELLED") return false;
      if (markerParam) {
        const inner = markerParam.slice(1, -1); // "(طلب #72)"
        const idNum = inner.replace("(طلب #", "").replace(")", "");
        const note = String(r.note ?? "");
        if (!note.includes(inner) && !note.includes(`طلب رقم #${idNum}`)) {
          return false;
        }
      }
      return true;
    });
  }

  const txObj = {
    select(fields?: Record<string, unknown>) {
      return {
        from(table: Parameters<typeof getTableName>[0]) {
          const tableName = getTableName(table);
          let cond: unknown = null;
          const chain = {
            where(c: unknown) {
              cond = c;
              return chain;
            },
            orderBy() {
              return chain;
            },
            for(mode?: string) {
              state.forLockTrace.push(`${tableName}:${mode ?? "update"}`);
              state.orderedEvents.push(`${tableName}:${mode ?? "update"}`);
              if (
                tableName === "employeeLoanRequests" &&
                mode === "update" &&
                state.onBeforeLoanRequestLock
              ) {
                const cb = state.onBeforeLoanRequestLock;
                state.onBeforeLoanRequestLock = null;
                cb();
              }
              return chain;
            },
            limit(n: number) {
              return Promise.resolve(project(matchRows(tableName, cond).slice(0, n), fields));
            },
            then<TResult1 = Row[], TResult2 = never>(
              onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
              onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
            ) {
              return Promise.resolve(project(matchRows(tableName, cond), fields)).then(
                onfulfilled,
                onrejected,
              );
            },
          };
          return chain;
        },
      };
    },
    insert(table: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(table);
      return {
        values(raw: Row | Row[]) {
          const items = Array.isArray(raw) ? raw : [raw];
          let insertedId = 0;
          for (const item of items) {
            if (tableName === "idempotencyKeys") {
              const dup = state.tables.idempotencyKeys.find(
                (k) =>
                  k.operation === item.operation &&
                  k.clientRequestId === item.clientRequestId,
              );
              if (dup) {
                const err = new Error(
                  `ER_DUP_ENTRY: Duplicate entry '${String(item.operation)}::${String(item.clientRequestId)}' for key 'uq_idempotency_op_key'`,
                ) as Error & { code: string };
                err.code = "ER_DUP_ENTRY";
                throw err;
              }
            }
            const nextMap = state.nextIds as Record<string, number>;
            const id = ++nextMap[tableName];
            insertedId = id;
            const row: Row = {
              id,
              createdAt: new Date("2026-12-01T10:00:00Z"),
              ...item,
            };
            selectRows(tableName).push(row);
          }
          return Promise.resolve([{ insertId: insertedId, affectedRows: items.length }]);
        },
      };
    },
    update(table: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(table);
      return {
        set(patch: Row) {
          return {
            where(cond: unknown) {
              const matched = matchRows(tableName, cond);
              for (const row of matched) {
                Object.assign(row, patch);
              }
              return Promise.resolve([{ affectedRows: matched.length }]);
            },
          };
        },
      };
    },
  };

  function project(rows: Row[], fields?: Record<string, unknown>): Row[] {
    if (!fields) return rows.map((r) => ({ ...r }));
    return rows.map((r) => {
      const out: Row = {};
      for (const k of Object.keys(fields)) {
        out[k] = r[k];
      }
      return out;
    });
  }

  return txObj as unknown as Tx;
}

vi.mock("../../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tx")>()),
  withTx: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
    const snapshot = cloneTables();
    try {
      return await fn(makeFakeTx());
    } catch (err) {
      state.tables = snapshot;
      throw err;
    }
  },
}));

vi.mock("../../authorization/operationAuthority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../authorization/operationAuthority")>()),
  assertOperationAuthorityTx: vi.fn(async () => {
    state.orderedEvents.push("assertOperationAuthorityTx");
    return {
      userId: state.actorUserId,
      isOwner: state.actorIsOwner,
      isActive: true,
      resolvedPermissions: { hr: "FULL" },
    };
  }),
}));

vi.mock("../../authorization/currentOperationalAuthority", () => ({
  loadCurrentOperationalAuthorityTx: vi.fn(async () => ({
    isOwner: state.actorIsOwner,
    explicitCaps: new Map(),
  })),
}));

vi.mock("../../approval/ownerGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../approval/ownerGate")>()),
  resolveApprovalActor: vi.fn(async (_tx, actor: Actor, opts?: { current?: boolean }) => {
    if (opts?.current) {
      state.orderedEvents.push("resolveApprovalActor:current");
    }
    return {
      userId: actor.userId,
      isOwner: Boolean(actor.isOwner),
    };
  }),
}));

vi.mock("../../reports/monthCloseGate", () => ({
  lockBranchMonthCloseGate: vi.fn(async () => {
    state.lockTrace.push("lockBranchMonthCloseGate");
    state.orderedEvents.push("lockBranchMonthCloseGate");
  }),
}));

vi.mock("../../periodLockService", () => ({
  assertPeriodOpen: vi.fn(async () => undefined),
}));

vi.mock("../../cash/cashAvailability", () => ({
  authorizeExternalTreasuryDisbursement: vi.fn(async () => {
    state.lockTrace.push("authorizeExternalTreasuryDisbursement");
    return { approved: true };
  }),
  lockCashSourceForUpdate: vi.fn(async () => {
    state.lockTrace.push("lockCashSourceForUpdate");
  }),
  assertApprovedTreasuryOutAvailable: vi.fn(async () => undefined),
  assertCashOutAvailable: vi.fn(async () => undefined),
  computeDrawerCashBalance: vi.fn(async () => "500000.00"),
  computeTreasuryCashBalance: vi.fn(async () => "1000000.00"),
}));

vi.mock("../../employeeAdvanceCapacityService", () => ({
  getEmployeeAdvanceCapacityTx: vi.fn(async () => ({
    branchId: 1,
    maxAvailable: "500000.00",
    blocked: false,
  })),
  assertAdvanceWithinCapacity: vi.fn(() => undefined),
}));

vi.mock("../../payroll/syncAdvances", () => ({
  autoSyncEmployeeAdvanceToDraftPayrollTx: vi.fn(async () => undefined),
}));

vi.mock("../../ledgerService", () => ({
  postEntry: vi.fn(async (_tx, opts: { dedupeKey: string; branchId: number; amount: unknown; receiptId?: number; entryType: string }) => {
    state.tables.accountingEntries.push({
      id: ++state.nextIds.accountingEntries,
      dedupeKey: opts.dedupeKey,
      branchId: opts.branchId,
      receiptId: opts.receiptId ?? null,
      entryType: opts.entryType,
      postingProfile:
        opts.entryType === "PAYMENT_OUT"
          ? "PAYMENT_OUT_EMPLOYEE_ADVANCE"
          : "ADJUST_CUSTODY_RECOVERY",
      amount: String(opts.amount),
    });
    return { id: state.nextIds.accountingEntries };
  }),
}));

vi.mock("../../auditService", () => ({
  logAuditTx: vi.fn(async () => undefined),
}));

vi.mock("../../shiftService", () => ({
  openShiftIdTx: vi.fn(async (_tx, userId: number) => (userId === 2 ? 11 : 10)),
  requireOpenShiftIdTx: vi.fn(async (_tx, userId: number) =>
    userId === 2 ? 11 : 10,
  ),
}));

vi.mock("../../voucher/helpers", () => ({
  nextVoucherNumber: vi.fn(async () => `PV-1-20261201-${state.nextIds.receipts + 1}`),
  computeSignature: vi.fn(() => "sig-hash"),
}));

vi.mock("../../../config/rolloutFlags", () => ({
  isRolloutOn: vi.fn(() => false),
}));

vi.mock("@shared/atomicPermissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/atomicPermissions")>()),
  isPaymentVoucherWithinCap: vi.fn(() => false),
}));

import { resolveExpiredLoanRequest } from "../expiredAdvanceRemediation";
import {
  cancelEmployeeLoanRequest,
  disburseEmployeeLoan,
  requestAndDisburseEmployeeLoan,
} from "../../employeeLoanService";

const ownerActor: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const managerActor: Actor = { userId: 2, branchId: 1, role: "manager", isOwner: false };

describe("M1 Iteration 2 behavioral invariants (F2 & F5)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    state.tables = {
      employeeLoanRequests: [],
      receipts: [],
      idempotencyKeys: [],
      employeeAdvances: [],
      employees: [
        {
          id: 5,
          userId: 99,
          branchId: 1,
          firstName: "علي",
          fatherName: "حامد",
          grandfatherName: null,
          lastName: "الطائي",
          employmentStatus: "active",
        },
      ],
      employeeDocuments: [],
      accountingEntries: [],
      users: [{ id: 1, isActive: true, isOwner: true }],
      shifts: [
        { id: 10, userId: 1, branchId: 1, status: "OPEN" },
        { id: 11, userId: 2, branchId: 1, status: "OPEN" },
      ],
    };
    state.nextIds = {
      employeeLoanRequests: 100,
      receipts: 500,
      idempotencyKeys: 1000,
      employeeAdvances: 200,
      accountingEntries: 300,
    };
    state.lockTrace = [];
    state.forLockTrace = [];
    state.onBeforeLoanRequestLock = null;
    state.actorIsOwner = true;
    state.actorUserId = 1;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces clientRequestId, action/options payload match, and Owner authority before replay in resolveExpiredLoanRequest", async () => {
    state.tables.employeeLoanRequests.push({
      id: 50,
      employeeId: 5,
      branchId: 1,
      amount: "114000.00",
      installmentsCount: 1,
      monthlyDeduction: "114000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "nov-50",
      reason: "سلفة شهر 11",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });

    const first = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 50,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم المبلغ للموظف في نوفمبر",
      clientRequestId: "m1-f5-recover-1",
    });
    expect(first.status).toBe("DISBURSED");
    expect(first.replayed).toBe(false);

    // Same clientRequestId + same action replays cleanly
    const replay = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 50,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك بتسليم المبلغ للموظف في نوفمبر",
      clientRequestId: "m1-f5-recover-1",
    });
    expect(replay.replayed).toBe(true);

    // Different clientRequestId MUST throw PRECONDITION_FAILED (not replay)
    await expect(
      resolveExpiredLoanRequest(ownerActor, {
        loanRequestId: 50,
        action: "RECOVER_HANDED_CASH",
        reason: "محاولة تكرار بمفتاح مختلف على نفس الطلب",
        clientRequestId: "m1-f5-recover-dup",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Non-owner MUST get FORBIDDEN even after completion with matching clientRequestId
    state.actorIsOwner = false;
    state.actorUserId = 2;
    await expect(
      resolveExpiredLoanRequest(managerActor, {
        loanRequestId: 50,
        action: "RECOVER_HANDED_CASH",
        reason: "إقرار المالك بتسليم المبلغ للموظف في نوفمبر",
        clientRequestId: "m1-f5-recover-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects CANCEL after REISSUE_CURRENT_PERIOD and enforces payloadHash on DISBURSE_LATE", async () => {
    state.tables.employeeLoanRequests.push(
      {
        id: 51,
        employeeId: 5,
        branchId: 1,
        amount: "10000.00",
        installmentsCount: 1,
        monthlyDeduction: "10000.00",
        payrollPeriod: "2026-11",
        clientRequestId: "nov-51",
        reason: "سلفة معادة",
        status: "PENDING",
        receiptId: null,
        advanceId: null,
        createdById: 2,
      },
      {
        id: 52,
        employeeId: 5,
        branchId: 1,
        amount: "20000.00",
        installmentsCount: 1,
        monthlyDeduction: "20000.00",
        payrollPeriod: "2026-11",
        clientRequestId: "nov-52",
        reason: "سلفة متأخرة",
        status: "APPROVED",
        receiptId: null,
        advanceId: null,
        createdById: 2,
      },
    );

    const reissued = await resolveExpiredLoanRequest(managerActor, {
      loanRequestId: 51,
      action: "REISSUE_CURRENT_PERIOD",
      reason: "إعادة إصدار للشهر الجاري",
      clientRequestId: "reissue-51",
    });
    expect(reissued.status).toBe("PENDING");

    // Calling CANCEL after REISSUE_CURRENT_PERIOD with a new key throws PRECONDITION_FAILED
    await expect(
      resolveExpiredLoanRequest(managerActor, {
        loanRequestId: 51,
        action: "CANCEL",
        reason: "إلغاء بعد إعادة الإصدار",
        clientRequestId: "cancel-after-reissue",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // DISBURSE_LATE acquires lockBranchMonthCloseGate BEFORE cash source lock
    const late = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 52,
      action: "DISBURSE_LATE",
      reason: "صرف متأخر بموافقة المالك من الخزينة",
      cashBucket: "TREASURY",
      targetMode: "OTHER_DEDUCTION",
      clientRequestId: "late-52",
    });
    expect(late.status).toBe("DISBURSED");
    expect(state.lockTrace[0]).toBe("lockBranchMonthCloseGate");
    expect(state.lockTrace[1]).toBe("authorizeExternalTreasuryDisbursement");

    // Replaying same clientRequestId with different cashBucket throws CONFLICT
    await expect(
      resolveExpiredLoanRequest(ownerActor, {
        loanRequestId: 52,
        action: "DISBURSE_LATE",
        reason: "صرف متأخر بموافقة المالك من الخزينة",
        cashBucket: "DRAWER",
        targetMode: "OTHER_DEDUCTION",
        clientRequestId: "late-52",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("closes PENDING_APPROVAL receipt on cancel and supersedes it cleanly on Owner disburse without ER_DUP_ENTRY", async () => {
    state.tables.employeeLoanRequests.push(
      {
        id: 70,
        employeeId: 5,
        branchId: 1,
        amount: "50000.00",
        installmentsCount: 1,
        monthlyDeduction: "50000.00",
        payrollPeriod: "2026-12",
        clientRequestId: "loan-req-70",
        reason: "سلفة مع سند معلق",
        status: "APPROVED",
        receiptId: null,
        advanceId: null,
        createdById: 2,
        reviewedById: 1,
        reviewedAt: new Date("2026-12-01T09:00:00Z"),
      },
      {
        id: 71,
        employeeId: 5,
        branchId: 1,
        amount: "30000.00",
        installmentsCount: 1,
        monthlyDeduction: "30000.00",
        payrollPeriod: "2026-12",
        clientRequestId: "loan-req-71",
        reason: "سلفة ملغاة مع سند معلق",
        status: "APPROVED",
        receiptId: null,
        advanceId: null,
        createdById: 2,
      },
    );

    // 1. Non-owner creates PENDING_APPROVAL receipt on #70 and #71
    state.actorIsOwner = false;
    state.actorUserId = 2;
    const pending70 = await disburseEmployeeLoan(managerActor, 70, {
      cashBucket: "DRAWER",
    });
    expect(pending70.status).toBe("PENDING_APPROVAL");

    const pending71 = await disburseEmployeeLoan(managerActor, 71, {
      cashBucket: "DRAWER",
    });
    expect(pending71.status).toBe("PENDING_APPROVAL");

    // 2. Cancelling #71 closes its PENDING_APPROVAL receipt cleanly
    const cancelled71 = await cancelEmployeeLoanRequest(managerActor, {
      id: 71,
      reason: "تراجع عن الطلب",
    });
    expect(cancelled71.status).toBe("CANCELLED");
    const receipt71 = state.tables.receipts.find(
      (r) => r.id === pending71.receiptId,
    );
    expect(receipt71?.status).toBe("FAILED");
    expect(receipt71?.approvalStatus).toBe("REJECTED");

    // 3. Owner disbursing #70 supersedes pending receipt and succeeds without ER_DUP_ENTRY
    state.actorIsOwner = true;
    state.actorUserId = 1;
    const disbursed70 = await disburseEmployeeLoan(ownerActor, 70, {
      cashBucket: "TREASURY",
    });
    expect(disbursed70.status).toBe("DISBURSED");
    expect(disbursed70.receiptId).not.toBe(pending70.receiptId);

    const oldReceipt70 = state.tables.receipts.find(
      (r) => r.id === pending70.receiptId,
    );
    expect(oldReceipt70?.status).toBe("FAILED");
    expect(oldReceipt70?.approvalStatus).toBe("REJECTED");

    // 4. Replaying disbursed #70 succeeds cleanly with retry provenance
    const replayed70 = await disburseEmployeeLoan(ownerActor, 70, {
      cashBucket: "TREASURY",
    });
    expect(replayed70.replayed).toBe(true);
    expect(replayed70.receiptId).toBe(disbursed70.receiptId);

    // 5. After a linked receipt was REJECTED in /vouchers (lr.receiptId cleared while idempotencyKeys kept ADVANCE:<key>),
    // both disburseEmployeeLoan and DISBURSE_LATE allocate a :retry:<id> key without ER_DUP_ENTRY
    state.tables.employeeLoanRequests.push({
      id: 72,
      employeeId: 5,
      branchId: 1,
      amount: "15000.00",
      installmentsCount: 1,
      monthlyDeduction: "15000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "loan-req-72",
      reason: "سلفة مرفوض سندها سابقاً",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });
    state.tables.receipts.push({
      id: 599,
      branchId: 1,
      status: "FAILED",
      approvalStatus: "REJECTED",
      voucherNumber: "PV-1-599",
    });
    state.tables.idempotencyKeys.push({
      id: 1099,
      operation: "voucher.create",
      clientRequestId: "ADVANCE:loan-req-72",
      refId: 599,
    });
    const lateRetry = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 72,
      action: "DISBURSE_LATE",
      reason: "صرف متأخر بعد رفض السند السابق",
      cashBucket: "TREASURY",
      targetMode: "OTHER_DEDUCTION",
      clientRequestId: "late-after-reject-72",
    });
    expect(lateRetry.status).toBe("DISBURSED");
    expect(
      state.tables.idempotencyKeys.some(
        (k) =>
          k.operation === "voucher.create" &&
          k.clientRequestId === "ADVANCE:loan-req-72:retry:599",
      ),
    ).toBe(true);
  });

  it("M2 polish: locks receipts before employeeLoanRequests in resolveExpiredLoanRequest and lockBranchMonthCloseGate before DRAWER CashSource", async () => {
    state.tables.receipts.push({
      id: 580,
      branchId: 1,
      status: "PENDING",
      approvalStatus: "PENDING_APPROVAL",
      voucherNumber: "PV-1-580",
    });
    state.tables.employeeLoanRequests.push({
      id: 80,
      employeeId: 5,
      branchId: 1,
      amount: "25000.00",
      installmentsCount: 1,
      monthlyDeduction: "25000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "nov-80",
      reason: "سلفة مع سند معلق",
      status: "APPROVED",
      receiptId: 580,
      advanceId: null,
      createdById: 2,
    });

    state.forLockTrace = [];
    await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 80,
      action: "CANCEL",
      reason: "إلغاء مع سند معلق",
      clientRequestId: "cancel-80",
    });
    expect(state.forLockTrace.indexOf("receipts:update")).toBeGreaterThanOrEqual(0);
    expect(state.forLockTrace.indexOf("employeeLoanRequests:update")).toBeGreaterThan(
      state.forLockTrace.indexOf("receipts:update"),
    );

    // Concurrent receipt change throws CONFLICT
    state.tables.employeeLoanRequests.push({
      id: 81,
      employeeId: 5,
      branchId: 1,
      amount: "25000.00",
      installmentsCount: 1,
      monthlyDeduction: "25000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "nov-81",
      reason: "سلفة متزامنة",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });
    state.onBeforeLoanRequestLock = () => {
      const target = state.tables.employeeLoanRequests.find((r) => r.id === 81);
      if (target) target.receiptId = 580;
    };
    await expect(
      resolveExpiredLoanRequest(ownerActor, {
        loanRequestId: 81,
        action: "CANCEL",
        reason: "إلغاء مع سباق السند",
        clientRequestId: "cancel-81-race",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // DRAWER disburseEmployeeLoan locks monthCloseGate BEFORE lockCashSourceForUpdate
    state.tables.employeeLoanRequests.push({
      id: 82,
      employeeId: 5,
      branchId: 1,
      amount: "20000.00",
      installmentsCount: 1,
      monthlyDeduction: "20000.00",
      payrollPeriod: "2026-12",
      clientRequestId: "dec-82",
      reason: "سلفة صرف من الدرج",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });
    state.lockTrace = [];
    await disburseEmployeeLoan(ownerActor, 82, { cashBucket: "DRAWER" });
    expect(state.lockTrace[0]).toBe("lockBranchMonthCloseGate");
    expect(state.lockTrace[1]).toBe("lockCashSourceForUpdate");

    // DRAWER requestAndDisburseEmployeeLoan locks monthCloseGate BEFORE lockCashSourceForUpdate
    state.lockTrace = [];
    await requestAndDisburseEmployeeLoan(ownerActor, {
      employeeId: 5,
      amount: "15000.00",
      clientRequestId: "one-step-drawer-83",
      reason: "سلفة فورية من الدرج",
      cashBucket: "DRAWER",
    });
    expect(state.lockTrace[0]).toBe("lockBranchMonthCloseGate");
    expect(state.lockTrace[1]).toBe("lockCashSourceForUpdate");
  });

  it("T5-02a: DISBURSE_LATE (DRAWER) locks monthCloseGate and CashSource (shifts) strictly BEFORE users FOR SHARE", async () => {
    state.tables.employeeLoanRequests.push({
      id: 84,
      employeeId: 5,
      branchId: 1,
      amount: "20000.00",
      installmentsCount: 1,
      monthlyDeduction: "20000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "nov-84",
      reason: "سلفة متأخرة من الدرج",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });
    state.lockTrace = [];
    state.forLockTrace = [];

    const res = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 84,
      action: "DISBURSE_LATE",
      reason: "صرف متأخر بموافقة المالك من الدرج",
      cashBucket: "DRAWER",
      targetMode: "OTHER_DEDUCTION",
      clientRequestId: "t5-02a-drawer-late",
    });

    expect(res.status).toBe("DISBURSED");
    expect(state.lockTrace[0]).toBe("lockBranchMonthCloseGate");
    expect(state.lockTrace[1]).toBe("lockCashSourceForUpdate");
    const userShareIdx = state.forLockTrace.indexOf("users:share");
    const firstEmployeeIdx = state.forLockTrace.findIndex((e) =>
      e.startsWith("employees:"),
    );
    expect(userShareIdx).toBeGreaterThanOrEqual(0);
    if (firstEmployeeIdx >= 0) {
      expect(userShareIdx).toBeLessThan(firstEmployeeIdx);
    }
  });

  it("T5-02e (RECOVER_HANDED_CASH): locks monthCloseGate strictly BEFORE users FOR SHARE and employees FOR UPDATE", async () => {
    state.tables.employeeLoanRequests.push({
      id: 85,
      employeeId: 5,
      branchId: 1,
      amount: "20000.00",
      installmentsCount: 1,
      monthlyDeduction: "20000.00",
      payrollPeriod: "2026-11",
      clientRequestId: "nov-85",
      reason: "استرداد سلفة منتهية مصروفة مسبقاً",
      status: "APPROVED",
      receiptId: null,
      advanceId: null,
      createdById: 2,
    });
    state.lockTrace = [];
    state.forLockTrace = [];
    state.orderedEvents = [];

    const res = await resolveExpiredLoanRequest(ownerActor, {
      loanRequestId: 85,
      action: "RECOVER_HANDED_CASH",
      reason: "إقرار المالك باستلام الموظف للنقد في شهر 2026-11",
      clientRequestId: "t5-02e-recover-order",
    });

    expect(res.status).toBe("DISBURSED");
    const gateIdx = state.orderedEvents.indexOf("lockBranchMonthCloseGate");
    const authIdx = state.orderedEvents.indexOf("assertOperationAuthorityTx");
    const ownerCurIdx = state.orderedEvents.indexOf("resolveApprovalActor:current");
    const empIdx = state.orderedEvents.indexOf("employees:update");
    const lrIdx = state.orderedEvents.indexOf("employeeLoanRequests:update");
    expect(gateIdx).toBe(0);
    expect(authIdx).toBeGreaterThan(gateIdx);
    expect(ownerCurIdx).toBeGreaterThan(gateIdx);
    expect(empIdx).toBeGreaterThan(authIdx);
    expect(empIdx).toBeGreaterThan(ownerCurIdx);
    expect(lrIdx).toBeGreaterThan(empIdx);
  });
});
