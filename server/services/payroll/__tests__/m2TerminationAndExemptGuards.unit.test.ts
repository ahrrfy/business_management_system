import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import type { Tx } from "../../../db";
import type { Actor } from "../../tx";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  attendancePayEnabled: true,
  attendancePayFrom: "2026-01-01" as string | null,
  maxDailyHours: 12,
  employees: [] as Row[],
  employeeTerminations: [] as Row[],
  attendance: [] as Row[],
  leaveRequests: [] as Row[],
  payrollRuns: [] as Row[],
  payrollItems: [] as Row[],
  users: [] as Row[],
  hrDeviceUsers: [] as Row[],
  branches: [{ id: 1, name: "الفرع الرئيسي" }] as Row[],
  auditLogs: [] as Row[],
  lockEvents: [] as Array<{
    table: string;
    joinedTables: string[];
    mode: string;
    userId?: number;
  }>,
  approvePayrollAccrualCalled: false,
  recognizeTerminationCalled: false,
}));

function extractSqlInfo(
  cond: unknown,
  stringsOut: string[] = [],
  paramsOut: unknown[] = [],
  eqPairsOut: Array<{ col: string; val: unknown }> = [],
) {
  if (!cond || typeof cond !== "object") return { stringsOut, paramsOut, eqPairsOut };
  if ("value" in cond && Array.isArray((cond as { value?: unknown }).value)) {
    stringsOut.push((cond as { value: string[] }).value.join(" "));
  }
  if ("value" in cond && "encoder" in cond) {
    paramsOut.push((cond as { value: unknown }).value);
  }
  const chunks = (cond as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) {
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (c && typeof c === "object" && "name" in c && typeof (c as { name?: unknown }).name === "string") {
        const nextParam = chunks
          .slice(i + 1, i + 3)
          .find((x) => x && typeof x === "object" && "encoder" in x && "value" in x) as
          | { value: unknown }
          | undefined;
        if (nextParam) {
          eqPairsOut.push({ col: String((c as { name: string }).name), val: nextParam.value });
        }
      }
      extractSqlInfo(c, stringsOut, paramsOut, eqPairsOut);
    }
  }
  return { stringsOut, paramsOut, eqPairsOut };
}

function makeFakeReader(): Tx {
  function runQuery(
    primaryTable: string,
    joinedTables: string[],
    fields: Record<string, unknown> | undefined,
    cond: unknown,
  ): Row[] {
    const { stringsOut, paramsOut, eqPairsOut } = extractSqlInfo(cond);
    const condText = stringsOut.join(" ");

    if (primaryTable === "hrAttendanceSettings") {
      return [
        {
          id: 1,
          attendancePayEnabled: state.attendancePayEnabled,
          attendancePayFrom: state.attendancePayFrom,
          maxDailyHours: state.maxDailyHours,
        },
      ];
    }

    if (primaryTable === "branches") {
      return [...state.branches];
    }

    if (primaryTable === "users") {
      const idEq = eqPairsOut.find((p) => p.col === "id");
      if (condText.includes("<>") || condText.includes("!=")) {
        const excludeId = paramsOut.find((p): p is number => typeof p === "number");
        return state.users
          .filter(
            (u) =>
              u.role === "admin" &&
              u.isActive &&
              (excludeId == null || Number(u.id) !== Number(excludeId)),
          )
          .sort((a, b) => Number(a.id) - Number(b.id));
      }
      if (idEq) return state.users.filter((u) => Number(u.id) === Number(idEq.val));
      const uid = paramsOut.find((p): p is number => typeof p === "number");
      return uid != null
        ? state.users.filter((u) => Number(u.id) === uid)
        : [...state.users];
    }

    if (primaryTable === "shifts") {
      return [];
    }

    if (primaryTable === "payrollRuns") {
      if (condText.includes("draft") || paramsOut.includes("draft")) {
        return state.payrollRuns.filter((r) => r.status === "draft");
      }
      return [...state.payrollRuns];
    }

    if (primaryTable === "payrollItems") {
      if (joinedTables.includes("payrollRuns")) {
        return state.payrollItems
          .map((item) => {
            const run = state.payrollRuns.find((r) => r.id === item.runId);
            if (!run) return null;
            return {
              runId: run.id,
              itemId: item.id,
              period: run.period,
              status: run.status,
              gross: item.gross,
              overtime: item.overtime,
              commission: item.commission,
              net: item.net,
              employeeId: item.employeeId,
              revisionNo: item.revisionNo,
              runRevisionNo: run.revisionNo,
            };
          })
          .filter((r): r is NonNullable<typeof r> => {
            if (!r) return false;
            if (r.revisionNo !== r.runRevisionNo) return false;
            return r.status === "approved" || r.status === "paid";
          });
      }
      if (joinedTables.includes("employees")) {
        return state.payrollItems
          .map((item) => {
            const emp = state.employees.find((e) => e.id === item.employeeId);
            if (!emp) return null;
            return { ...emp, ...item, id: emp.id } as Row;
          })
          .filter((r): r is Row => r !== null);
      }
      return [...state.payrollItems];
    }

    if (primaryTable === "employeeTerminations") {
      if (paramsOut.includes("pending")) {
        const ymdParams = paramsOut.filter(
          (p): p is string => typeof p === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p),
        );
        const periodEndCutoff = ymdParams[0] ?? null;
        const empIds = paramsOut.filter((p): p is number => typeof p === "number");
        return state.employeeTerminations
          .filter(
            (t) =>
              t.status === "pending" &&
              (periodEndCutoff == null || String(t.lastDay).slice(0, 10) <= periodEndCutoff) &&
              (empIds.length === 0 || empIds.includes(Number(t.employeeId))),
          )
          .sort((a, b) => Number(a.employeeId) - Number(b.employeeId) || Number(a.id) - Number(b.id))
          .map((t) => ({
            terminationId: t.id,
            employeeId: t.employeeId,
            lastDay: t.lastDay,
          }));
      }
      return [...state.employeeTerminations];
    }

    if (primaryTable === "employees") {
      if (fields && "payType" in fields && "attendanceExempt" in fields) {
        return state.employees.filter((e) =>
          joinedTables.includes("branches")
            ? true
            : e.payType === "monthly" && Boolean(e.attendanceExempt),
        ).map((e) => ({
          ...e,
          branchName:
            state.branches.find((b) => b.id === e.branchId)?.name ?? null,
        }));
      }
      if (condText.includes("terminated")) {
        const ymdParams = paramsOut.filter(
          (p): p is string => typeof p === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p),
        );
        const periodEndCutoff = ymdParams[0] ?? null;
        const monthStartCutoff = ymdParams[1] ?? null;
        const numericParams = paramsOut.filter((p): p is number => typeof p === "number");
        return [...state.employees]
          .filter((e) => {
            if (e.employmentStatus === "terminated" && !e.terminationDate) return false;
            if (periodEndCutoff && e.hireDate && String(e.hireDate).slice(0, 10) > periodEndCutoff) {
              return false;
            }
            if (monthStartCutoff && e.terminationDate && String(e.terminationDate).slice(0, 10) < monthStartCutoff) {
              return false;
            }
            if (numericParams.length > 0 && !numericParams.includes(Number(e.id))) {
              return false;
            }
            return true;
          })
          .sort((a, b) => Number(a.id) - Number(b.id));
      }
      return [...state.employees];
    }

    if (primaryTable === "attendance") {
      return [...state.attendance];
    }

    if (primaryTable === "leaveRequests") {
      return [...state.leaveRequests];
    }

    if (primaryTable === "commissionRuns" || primaryTable === "employeeSpotBonuses" || primaryTable === "employeePenalties") {
      return [];
    }

    return [];
  }

  const reader = {
    select(fields?: Record<string, unknown>) {
      return {
        from(table: Parameters<typeof getTableName>[0]) {
          const primaryTable = getTableName(table);
          const joinedTables: string[] = [];
          let cond: unknown = null;
          let lockMode: string | null = null;
          const recordLock = () => {
            if (lockMode) {
              let lockedUserId: number | undefined;
              if (primaryTable === "users") {
                const { eqPairsOut, paramsOut } = extractSqlInfo(cond);
                const idEq = eqPairsOut.find((p) => p.col === "id");
                const uid = idEq
                  ? Number(idEq.val)
                  : paramsOut.find((p): p is number => typeof p === "number");
                if (uid != null && Number.isFinite(uid)) lockedUserId = uid;
              }
              state.lockEvents.push({
                table: primaryTable,
                joinedTables: [...joinedTables],
                mode: lockMode,
                ...(lockedUserId != null ? { userId: lockedUserId } : {}),
              });
            }
          };
          const chain = {
            innerJoin(t: Parameters<typeof getTableName>[0]) {
              joinedTables.push(getTableName(t));
              return chain;
            },
            leftJoin(t: Parameters<typeof getTableName>[0]) {
              joinedTables.push(getTableName(t));
              return chain;
            },
            where(c: unknown) {
              cond = c;
              return chain;
            },
            orderBy() {
              return chain;
            },
            for(mode: string) {
              lockMode = mode;
              return chain;
            },
            limit(n: number) {
              recordLock();
              return Promise.resolve(runQuery(primaryTable, joinedTables, fields, cond).slice(0, n));
            },
            then<TResult1 = Row[], TResult2 = never>(
              onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
              onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
            ) {
              recordLock();
              return Promise.resolve(runQuery(primaryTable, joinedTables, fields, cond)).then(
                onfulfilled,
                onrejected,
              );
            },
          };
          return chain;
        },
      };
    },
    update(table: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(table);
      return {
        set(patch: Row) {
          return {
            where() {
              if (tableName === "employees" && state.employees[0]) {
                Object.assign(state.employees[0], patch);
              }
              if (tableName === "employeeTerminations" && state.employeeTerminations[0]) {
                Object.assign(state.employeeTerminations[0], patch);
              }
              return Promise.resolve([{ affectedRows: 1 }]);
            },
          };
        },
      };
    },
  };

  return reader as unknown as Tx;
}

vi.mock("../../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tx")>()),
  requireDb: () => makeFakeReader(),
  withTx: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn(makeFakeReader()),
}));

vi.mock("../../auditService", () => ({
  logAuditTx: vi.fn(async (_tx, _actor, data: Row) => {
    state.auditLogs.push(data);
  }),
}));

vi.mock("../../advances", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../advances")>()),
  listUnmaterializedLoanRequestsForPeriodTx: vi.fn(async () => []),
  listPendingAdvanceReceiptsForPeriodTx: vi.fn(async () => []),
}));

vi.mock("../syncAdvances", () => ({
  syncAllAdvancesForDraftRunTx: vi.fn(async () => undefined),
}));

vi.mock("../obligations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../obligations")>()),
  approvePayrollAccrualTx: vi.fn(async () => {
    state.approvePayrollAccrualCalled = true;
  }),
  verifyApprovalSnapshotIfPresentTx: vi.fn(async () => undefined),
}));

vi.mock("../settlement", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settlement")>()),
  assertPayrollActiveOwnerChecker: vi.fn(async () => undefined),
}));

vi.mock("../employeeLocks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../employeeLocks")>()),
  lockPayrollEmployeesTx: vi.fn(async () => new Map(state.employees.map((e) => [Number(e.id), e]))),
  assertNoLegacyUnclassifiedAdvanceTx: vi.fn(async () => undefined),
  assertPayrollEmployeeMembershipStable: vi.fn(() => undefined),
}));

vi.mock("../penaltyAllocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../penaltyAllocations")>()),
  readPenaltySourcesTx: vi.fn(async () => []),
  assertRunPenaltyAllocationsTx: vi.fn(async () => undefined),
  assertPenaltyCapAtApprovalTx: vi.fn(async () => undefined),
}));

vi.mock("../../commissions/payrollReadiness", () => ({
  assertCommissionArtifactReadyForPayrollTx: vi.fn(async () => undefined),
}));

vi.mock("../queries", () => ({
  getRun: vi.fn(async (id: number) => ({
    id,
    period: state.payrollRuns.find((r) => r.id === id)?.period ?? "2026-11",
    status: "approved",
  })),
}));

vi.mock("../../hr/offboarding", () => ({
  getEmployeeClearance: vi.fn(async () => ({ items: [] })),
}));

vi.mock("../../terminationSettlementService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../terminationSettlementService")>()),
  recognizeTerminationSettlementTx: vi.fn(async () => {
    state.recognizeTerminationCalled = true;
    return { obligationId: 901, snapshotHash: "snap-hash" };
  }),
}));

import {
  findZeroAttendanceExemptEmployeesTx,
  listPendingTerminationsForPeriodTx,
} from "../readinessChecks";
import { getPayrollPreflightReadiness } from "../preflightReadiness";
import { approveRun } from "../lifecycle";
import { completeTerminationTx } from "../../promotionService";
import { getEmployeeStatement } from "../../hr/employeeStatement";
import { getMonthlyAttendanceReport } from "../../hr/monthlyAttendanceReport";

const ownerActor: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };

describe("M2 termination, zero-attendance exempt, statement & retroactive payroll guards", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    state.attendancePayEnabled = true;
    state.attendancePayFrom = "2026-01-01";
    state.maxDailyHours = 12;
    state.employees = [];
    state.employeeTerminations = [];
    state.attendance = [];
    state.leaveRequests = [];
    state.payrollRuns = [];
    state.payrollItems = [];
    state.users = [{ id: 1, isOwner: true, isActive: true, role: "admin" }];
    state.auditLogs = [];
    state.lockEvents = [];
    state.approvePayrollAccrualCalled = false;
    state.recognizeTerminationCalled = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flags attendanceExempt monthly employees with 0 hours only when attendancePayEnabled is true", async () => {
    state.employees = [
      {
        id: 37,
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        firstName: "علي",
        lastName: "الباكستاني",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
      },
    ];

    const flagged = await findZeroAttendanceExemptEmployeesTx(
      makeFakeReader(),
      "2026-11",
      state.employees as never[],
    );
    expect(flagged).toEqual([
      {
        employeeId: 37,
        employeeName: "علي الباكستاني",
        scheduledHours: "208.00",
        absentDays: 26,
      },
    ]);

    state.attendancePayEnabled = false;
    const disabled = await findZeroAttendanceExemptEmployeesTx(
      makeFakeReader(),
      "2026-11",
      state.employees as never[],
    );
    expect(disabled).toEqual([]);
  });

  it("populates preflightReadiness and gates approveRun on pendingTerminations & zeroAttendanceExempt confirmation", async () => {
    state.employees = [
      {
        id: 37,
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        firstName: "علي",
        lastName: "الباكستاني",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
      },
    ];
    state.payrollRuns = [
      { id: 10, period: "2026-11", status: "draft", revisionNo: 0, employeeCount: 1, createdBy: 2 },
    ];
    state.payrollItems = [
      { id: 101, runId: 10, employeeId: 37, gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00", note: null, revisionNo: 0 },
    ];
    state.employeeTerminations = [
      { id: 42, employeeId: 37, status: "pending", lastDay: "2026-10-31" },
    ];

    const preflightWithPending = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflightWithPending.pendingTerminations).toHaveLength(1);
    expect(preflightWithPending.zeroAttendanceExemptEmployees).toHaveLength(1);
    expect(preflightWithPending.hasBlockers).toBe(true);

    // approveRun blocks on pending termination first
    await expect(approveRun(10, ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // Clear pending termination -> approveRun blocks until zeroAttendanceExempt employee 37 is confirmed
    state.employeeTerminations = [];
    await expect(approveRun(10, ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(state.approvePayrollAccrualCalled).toBe(false);

    // Passing confirmedZeroAttendanceEmployeeIds: [37] succeeds and writes auditLog
    await approveRun(10, ownerActor, { confirmedZeroAttendanceEmployeeIds: [37] });
    expect(state.approvePayrollAccrualCalled).toBe(true);
    expect(state.auditLogs).toEqual([
      expect.objectContaining({
        action: "payroll.zeroAttendanceExempt.confirmed",
        entityType: "payrollRun",
        entityId: 10,
      }),
    ]);

    // listPendingTerminationsForPeriodTx filters by employeeIds and skips future lastDay
    state.employeeTerminations = [
      { id: 43, employeeId: 37, status: "pending", lastDay: "2026-12-15" },
    ];
    const futureExcluded = await listPendingTerminationsForPeriodTx(
      makeFakeReader(),
      "2026-11-30",
      { employeeIds: [37] },
    );
    expect(futureExcluded).toEqual([]);
  });

  it("detects retroactive payroll conflicts in period >= lastPeriod (including M+1) while preserving M commission-only exception", async () => {
    state.employees = [
      {
        id: 37,
        branchId: 1,
        userId: null,
        employmentStatus: "active",
        firstName: "علي",
        lastName: "الباكستاني",
      },
    ];
    state.employeeTerminations = [
      {
        id: 55,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        settlement: "0.00",
        earnedGrossWages: "0.00",
        wageReductions: "0.00",
        advanceRecovery: "0.00",
        incomeTax: "0.00",
        employeeSocialSecurity: "0.00",
        employerSocialSecurity: "0.00",
        leaveCompensation: "0.00",
        noticeCompensation: "0.00",
        eosBenefit: "0.00",
        otherSettlement: "0.00",
        otherSettlementLabel: null,
        settlementEvidenceNote: "تسوية نهائية موثقة",
        zeroAmountsAttested: true,
        settlementPaymentMethod: "CASH",
        settlementPaymentReference: null,
        status: "pending",
        createdBy: 2,
      },
    ];
    // Month M (2026-10) has commission-only item (allowed), Month M+1 (2026-11) has paid wage (conflict!)
    state.payrollRuns = [
      { id: 20, period: "2026-10", status: "paid", revisionNo: 0 },
      { id: 21, period: "2026-11", status: "paid", revisionNo: 0 },
    ];
    state.payrollItems = [
      { id: 201, runId: 20, employeeId: 37, revisionNo: 0, gross: "0.00", overtime: "0.00", commission: "200.00", net: "200.00" },
      { id: 202, runId: 21, employeeId: 37, revisionNo: 0, gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00" },
    ];

    let caught: unknown;
    try {
      await completeTerminationTx(makeFakeReader(), 55, 37, ownerActor);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      code: "CONFLICT",
      cause: {
        code: "RETROACTIVE_PAYROLL_CONFLICT",
        employeeId: 37,
        terminationId: 55,
        lastDay: "2026-10-31",
        lastPeriod: "2026-10",
        hasLaterPeriodConflict: true,
        conflicts: [
          expect.objectContaining({
            runId: 21,
            itemId: 202,
            period: "2026-11",
            status: "paid",
            gross: "540000.00",
          }),
        ],
      },
    });
    expect(state.recognizeTerminationCalled).toBe(false);

    // When M+1 run is skipped (after M3 reversal), M commission-only alone succeeds!
    const ok = await completeTerminationTx(makeFakeReader(), 55, 37, ownerActor, {
      skipRetroactivePayrollRunIds: [21],
    });
    expect(ok.terminationId).toBe(55);
    expect(state.recognizeTerminationCalled).toBe(true);
  });

  it("zeros live statement & excludes from monthlyAttendanceReport when employmentStatus is terminated even if terminationDate is null", async () => {
    state.employees = [
      {
        id: 37,
        userId: null,
        branchId: 1,
        branchName: "الفرع الرئيسي",
        firstName: "علي",
        fatherName: null,
        grandfatherName: null,
        lastName: "الباكستاني",
        position: "فني",
        department: "الصيانة",
        payType: "monthly",
        salary: "540000.00",
        allowances: "0.00",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "terminated",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
      },
    ];

    const stmt = await getEmployeeStatement({ employeeId: 37, period: "2026-11" });
    expect(stmt).not.toBeNull();
    expect(stmt!.employee.employmentStatus).toBe("terminated");
    expect(stmt!.employee.terminationDate).toBeNull();
    expect(stmt!.amountDue).toBe("0.00");
    expect(stmt!.totals.scheduledHours).toBe("0.00");
    expect(stmt!.totals.absentDays).toBe(0);

    const report = await getMonthlyAttendanceReport({ period: "2026-11" });
    expect(report.rows).toHaveLength(0);
  });

  it("blocks stale M+1 draft for employees terminated before M+1 while allowing commission-only settlement items", async () => {
    state.employees = [
      {
        id: 37,
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        firstName: "علي",
        lastName: "الباكستاني",
        hireDate: "2025-01-01",
        terminationDate: "2026-10-31",
        employmentStatus: "terminated",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
      },
    ];
    state.payrollRuns = [
      { id: 10, period: "2026-11", status: "draft", revisionNo: 0, employeeCount: 1, createdBy: 2 },
    ];
    state.payrollItems = [
      { id: 101, runId: 10, employeeId: 37, gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00", note: null, revisionNo: 0 },
    ];

    const preflightWithStale = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflightWithStale.terminatedInDraftEmployees).toEqual([
      {
        employeeId: 37,
        employeeName: "علي الباكستاني",
        terminationDate: "2026-10-31",
      },
    ]);
    expect(preflightWithStale.hasBlockers).toBe(true);

    await expect(approveRun(10, ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(state.approvePayrollAccrualCalled).toBe(false);

    // Overtime-only stale item for legacy terminated employee (terminationDate = null) is also blocked
    state.employees[0]!.terminationDate = null;
    state.payrollItems[0]!.gross = "0.00";
    state.payrollItems[0]!.overtime = "5000.00";
    const preflightLegacy = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflightLegacy.terminatedInDraftEmployees).toEqual([
      {
        employeeId: 37,
        employeeName: "علي الباكستاني",
        terminationDate: null,
      },
    ]);
    expect(preflightLegacy.hasBlockers).toBe(true);
    await expect(approveRun(10, ownerActor)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // Commission-only settlement item (gross === 0 && overtime === 0) remains permitted
    state.employees[0]!.terminationDate = "2026-10-31";
    state.payrollItems[0]!.gross = "0.00";
    state.payrollItems[0]!.overtime = "0.00";
    state.payrollItems[0]!.commission = "25000.00";
    state.payrollItems[0]!.net = "25000.00";
    const preflightCommissionOnly = await getPayrollPreflightReadiness("2026-11", ownerActor);
    expect(preflightCommissionOnly.terminatedInDraftEmployees).toEqual([]);
    expect(preflightCommissionOnly.hasBlockers).toBe(false);

    await approveRun(10, ownerActor);
    expect(state.approvePayrollAccrualCalled).toBe(true);
  });

  it("locks employees FOR SHARE before employeeTerminations FOR SHARE without join, and skips employee re-lock when employeesAlreadyLocked is true", async () => {
    state.employees = [
      {
        id: 37,
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        firstName: "علي",
        lastName: "الباكستاني",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: false,
      },
      {
        id: 38,
        branchId: 1,
        payType: "monthly",
        salary: "600000.00",
        firstName: "حسن",
        lastName: "سالم",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: false,
      },
    ];
    state.employeeTerminations = [
      { id: 42, employeeId: 37, status: "pending", lastDay: "2026-10-31" },
    ];

    state.lockEvents = [];
    const generatePathRows = await listPendingTerminationsForPeriodTx(
      makeFakeReader(),
      "2026-11-30",
      { employeeIds: [38, 37], lockShare: true },
    );
    expect(generatePathRows).toEqual([
      {
        terminationId: 42,
        employeeId: 37,
        employeeName: "علي الباكستاني",
        lastDay: "2026-10-31",
      },
    ]);
    expect(state.lockEvents).toEqual([
      { table: "employees", joinedTables: [], mode: "share" },
      { table: "employeeTerminations", joinedTables: [], mode: "share" },
    ]);

    state.lockEvents = [];
    const approvePathRows = await listPendingTerminationsForPeriodTx(
      makeFakeReader(),
      "2026-11-30",
      { employeeIds: [38, 37], lockShare: true, employeesAlreadyLocked: true },
    );
    expect(approvePathRows).toHaveLength(1);
    expect(state.lockEvents).toEqual([
      { table: "employeeTerminations", joinedTables: [], mode: "share" },
    ]);

    // approveRun also locks employeeTerminations without joining or re-locking employees
    state.employeeTerminations = [];
    state.payrollRuns = [
      { id: 10, period: "2026-11", status: "draft", revisionNo: 0, employeeCount: 1, createdBy: 2 },
    ];
    state.payrollItems = [
      { id: 101, runId: 10, employeeId: 37, gross: "540000.00", overtime: "0.00", commission: "0.00", net: "540000.00", note: null, revisionNo: 0 },
    ];
    state.lockEvents = [];
    await approveRun(10, ownerActor);
    const termShareLocks = state.lockEvents.filter(
      (e) => e.table === "employeeTerminations" && e.mode === "share",
    );
    expect(termShareLocks.length).toBeGreaterThan(0);
    expect(termShareLocks.every((e) => e.joinedTables.length === 0)).toBe(true);
    expect(state.lockEvents.some((e) => e.table === "employees" && e.mode === "share")).toBe(false);
  });

  it("T5-02b: completeTerminationTx acquires shifts and users locks strictly BEFORE employees FOR UPDATE", async () => {
    state.users = [
      { id: 1, isOwner: true, isActive: true, role: "admin" },
      { id: 37, isOwner: false, isActive: true, role: "cashier" },
    ];
    state.employees = [
      {
        id: 37,
        userId: 37,
        branchId: 1,
        payType: "monthly",
        salary: "540000.00",
        firstName: "علي",
        lastName: "الباكستاني",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
        isActive: true,
      },
    ];
    state.employeeTerminations = [
      {
        id: 56,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        settlement: "0.00",
        earnedGrossWages: "0.00",
        wageReductions: "0.00",
        advanceRecovery: "0.00",
        incomeTax: "0.00",
        employeeSocialSecurity: "0.00",
        employerSocialSecurity: "0.00",
        leaveCompensation: "0.00",
        noticeCompensation: "0.00",
        eosBenefit: "0.00",
        otherSettlement: "0.00",
        otherSettlementLabel: null,
        settlementEvidenceNote: "تسوية نهائية موثقة",
        zeroAmountsAttested: true,
        settlementPaymentMethod: "CASH",
        settlementPaymentReference: null,
        status: "pending",
        createdBy: 2,
      },
    ];
    state.payrollRuns = [];
    state.payrollItems = [];
    state.lockEvents = [];

    const ok = await completeTerminationTx(makeFakeReader(), 56, 37, ownerActor);
    expect(ok.terminationId).toBe(56);
    expect(ok.userDisabled).toBe(true);

    const empUpdateIdx = state.lockEvents.findIndex(
      (e) => e.table === "employees" && e.mode === "update",
    );
    expect(empUpdateIdx).toBeGreaterThan(0);

    const shiftsIdx = state.lockEvents.findIndex((e) => e.table === "shifts");
    expect(shiftsIdx).toBeGreaterThanOrEqual(0);
    expect(shiftsIdx).toBeLessThan(empUpdateIdx);

    const userIndices = state.lockEvents
      .map((e, i) => (e.table === "users" ? i : -1))
      .filter((i) => i >= 0);
    expect(userIndices.length).toBeGreaterThanOrEqual(2);
    expect(userIndices.every((i) => i < empUpdateIdx)).toBe(true);
    expect(userIndices.every((i) => i > shiftsIdx)).toBe(true);

    const postEmpForbidden = state.lockEvents
      .slice(empUpdateIdx + 1)
      .filter((e) => e.table === "shifts" || e.table === "users");
    expect(postEmpForbidden).toHaveLength(0);
  });

  it("T5-02d: acquireTerminationLocksTx locks admin users strictly ascending with zero S->X upgrades when linkedUser.role === admin", async () => {
    // Case 1: actorUserId === candidateOtherAdminId (actor=1 active admin owner, linkedUser=5 active admin)
    state.users = [
      { id: 1, isOwner: true, isActive: true, role: "admin" },
      { id: 5, isOwner: false, isActive: true, role: "admin" },
    ];
    state.employees = [
      {
        id: 50,
        userId: 5,
        branchId: 1,
        payType: "monthly",
        salary: "500000.00",
        firstName: "مدير",
        lastName: "ثاني",
        hireDate: "2025-01-01",
        terminationDate: null,
        employmentStatus: "active",
        workSchedule: null,
        dayRates: null,
        attendanceExempt: true,
        isActive: true,
      },
    ];
    state.employeeTerminations = [
      {
        id: 57,
        employeeId: 50,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        settlement: "0.00",
        earnedGrossWages: "0.00",
        wageReductions: "0.00",
        advanceRecovery: "0.00",
        incomeTax: "0.00",
        employeeSocialSecurity: "0.00",
        employerSocialSecurity: "0.00",
        leaveCompensation: "0.00",
        noticeCompensation: "0.00",
        eosBenefit: "0.00",
        otherSettlement: "0.00",
        otherSettlementLabel: null,
        settlementEvidenceNote: "تسوية موثقة لمدير",
        zeroAmountsAttested: true,
        settlementPaymentMethod: "CASH",
        settlementPaymentReference: null,
        status: "pending",
        createdBy: 2,
      },
    ];
    state.payrollRuns = [];
    state.payrollItems = [];
    state.lockEvents = [];

    const res1 = await completeTerminationTx(makeFakeReader(), 57, 50, ownerActor);
    expect(res1.terminationId).toBe(57);
    expect(res1.userDisabled).toBe(true);

    const empIdx1 = state.lockEvents.findIndex(
      (e) => e.table === "employees" && e.mode === "update",
    );
    const userLocks1 = state.lockEvents.filter((e) => e.table === "users");
    expect(userLocks1).toEqual([
      { table: "users", joinedTables: [], mode: "update", userId: 1 },
      { table: "users", joinedTables: [], mode: "update", userId: 5 },
    ]);
    expect(
      state.lockEvents
        .map((e, i) => (e.table === "users" ? i : -1))
        .filter((i) => i >= 0)
        .every((i) => i < empIdx1),
    ).toBe(true);

    // Case 2: otherAdmin.id < linkedUser.id (otherAdmin=3, linkedUser=5, actor=10 non-admin owner)
    state.users = [
      { id: 3, isOwner: false, isActive: true, role: "admin" },
      { id: 5, isOwner: false, isActive: true, role: "admin" },
      { id: 10, isOwner: true, isActive: true, role: "manager" },
    ];
    state.employees[0].employmentStatus = "active";
    state.employees[0].isActive = true;
    state.employees[0].terminationDate = null;
    state.employeeTerminations[0].status = "pending";
    state.lockEvents = [];

    const actor10: Actor = { userId: 10, branchId: 1, role: "manager", isOwner: true };
    const res2 = await completeTerminationTx(makeFakeReader(), 57, 50, actor10);
    expect(res2.terminationId).toBe(57);
    expect(res2.userDisabled).toBe(true);

    const empIdx2 = state.lockEvents.findIndex(
      (e) => e.table === "employees" && e.mode === "update",
    );
    const userLocks2 = state.lockEvents.filter((e) => e.table === "users");
    expect(userLocks2).toEqual([
      { table: "users", joinedTables: [], mode: "update", userId: 3 },
      { table: "users", joinedTables: [], mode: "update", userId: 5 },
      { table: "users", joinedTables: [], mode: "share", userId: 10 },
    ]);
    expect(
      state.lockEvents
        .map((e, i) => (e.table === "users" ? i : -1))
        .filter((i) => i >= 0)
        .every((i) => i < empIdx2),
    ).toBe(true);
  });
});
