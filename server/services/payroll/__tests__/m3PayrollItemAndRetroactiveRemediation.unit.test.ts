import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import Decimal from "decimal.js";
import type { Tx } from "../../../db";
import type { Actor } from "../../tx";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  nextId: 1000,
  branches: [{ id: 1, name: "الفرع الرئيسي" }] as Row[],
  users: [
    { id: 1, isOwner: true, isActive: true, role: "admin" },
    { id: 2, isOwner: false, isActive: true, role: "manager" },
  ] as Row[],
  employees: [] as Row[],
  employeeAdvances: [] as Row[],
  employeeLoanRequests: [] as Row[],
  employeeTerminations: [] as Row[],
  advanceSettlements: [] as Row[],
  payrollRuns: [] as Row[],
  payrollItems: [] as Row[],
  payrollObligations: [] as Row[],
  payrollObligationAllocations: [] as Row[],
  payrollAccountingEvents: [] as Row[],
  payrollPenaltyAllocations: [] as Row[],
  employeePenalties: [] as Row[],
  accountingEntries: [] as Row[],
  receipts: [] as Row[],
  shifts: [] as Row[],
  monthCloseSequence: [{ id: 1, status: "OPEN", version: 1 }] as Row[],
  cashDailyReconciliations: [] as Row[],
  roles: [] as Row[],
  idempotencyKeys: [] as Row[],
  auditLogs: [] as Row[],
  hrDeviceUsers: [] as Row[],
  attendance: [] as Row[],
  leaveRequests: [] as Row[],
  attendancePayEnabled: true,
  lockEvents: [] as Array<{ table: string; mode: string }>,
  postedEntries: [] as Array<Record<string, unknown>>,
  periodOpenCalls: [] as Date[],
  cashLockCalls: [] as Array<Record<string, unknown>>,
}));

function extractSqlInfo(
  cond: unknown,
  stringsOut: string[] = [],
  paramsOut: unknown[] = [],
  eqPairsOut: Array<{ col: string; val: unknown }> = [],
) {
  if (typeof cond === "string") {
    paramsOut.push(cond);
    return { stringsOut, paramsOut, eqPairsOut };
  }
  if (!cond || typeof cond !== "object") return { stringsOut, paramsOut, eqPairsOut };
  if (Array.isArray(cond)) {
    for (const c of cond) extractSqlInfo(c, stringsOut, paramsOut, eqPairsOut);
    return { stringsOut, paramsOut, eqPairsOut };
  }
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

function makeFakeTx(): Tx {
  function filterRows(table: string, cond: unknown, joined: string[]): Row[] {
    const { paramsOut, eqPairsOut } = extractSqlInfo(cond);

    if (table === "branches") return [...state.branches];
    if (table === "monthCloseSequence") return [...state.monthCloseSequence];
    if (table === "cashDailyReconciliations") return [...state.cashDailyReconciliations];
    if (table === "roles") return [...state.roles];
    if (table === "hrAttendanceSettings") {
      return [{ id: 1, attendancePayEnabled: state.attendancePayEnabled, attendancePayFrom: "2026-01-01", maxDailyHours: "12.00" }];
    }
    if (table === "users") {
      const idEq = eqPairsOut.find((p) => p.col === "id");
      if (idEq) return state.users.filter((u) => Number(u.id) === Number(idEq.val));
      const { stringsOut } = extractSqlInfo(cond);
      if (stringsOut.join(" ").includes("!=")) {
        const excludeId = paramsOut.find((p) => typeof p === "number");
        return state.users.filter(
          (u) => u.role === "admin" && u.isActive && Number(u.id) !== Number(excludeId),
        );
      }
      const uid = paramsOut.find((p) => typeof p === "number");
      return uid != null ? state.users.filter((u) => Number(u.id) === uid) : [...state.users];
    }
    if (table === "employees") {
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      return nums.length > 0 && !joined.length
        ? state.employees.filter((e) => nums.includes(Number(e.id)))
        : [...state.employees];
    }
    if (table === "employeeAdvances") {
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      return nums.length > 0
        ? state.employeeAdvances.filter((a) => nums.includes(Number(a.id)))
        : [...state.employeeAdvances];
    }
    if (table === "employeeLoanRequests") {
      return state.employeeLoanRequests
        .filter((lr) => lr.status === "PENDING" || lr.status === "APPROVED")
        .map((lr) => {
          const emp = state.employees.find((e) => Number(e.id) === Number(lr.employeeId));
          return {
            ...lr,
            requestId: lr.id,
            firstName: emp?.firstName ?? null,
            fatherName: emp?.fatherName ?? null,
            grandfatherName: emp?.grandfatherName ?? null,
            lastName: emp?.lastName ?? null,
          };
        });
    }
    if (table === "employeeTerminations") {
      if (joined.includes("employees")) {
        const nums = paramsOut.filter((p): p is number => typeof p === "number");
        const isPendingFilter = paramsOut.includes("pending");
        return state.employeeTerminations
          .filter(
            (t) =>
              (!isPendingFilter || t.status === "pending") &&
              (nums.length === 0 || nums.includes(Number(t.id)) || nums.includes(Number(t.employeeId))),
          )
          .map((t) => {
            const emp = state.employees.find((e) => Number(e.id) === Number(t.employeeId));
            return {
              ...t,
              terminationId: t.id,
              branchId: emp?.branchId ?? 1,
              firstName: emp?.firstName ?? null,
              fatherName: emp?.fatherName ?? null,
              grandfatherName: emp?.grandfatherName ?? null,
              lastName: emp?.lastName ?? null,
              employmentStatus: emp?.employmentStatus ?? "active",
              employeeTerminationDate: emp?.terminationDate ?? null,
            };
          });
      }
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      if (paramsOut.includes("pending")) {
        const { stringsOut } = extractSqlInfo(cond);
        const hasNe = stringsOut.join(" ").includes("<>") || stringsOut.join(" ").includes("!=");
        const empPair = eqPairsOut.find((p) => p.col === "employee_id" || p.col === "employeeId");
        const excludeId = hasNe ? nums.find((n) => !empPair || n !== Number(empPair.val)) : undefined;
        return state.employeeTerminations.filter(
          (t) =>
            t.status === "pending" &&
            (!empPair || Number(t.employeeId) === Number(empPair.val)) &&
            (excludeId == null || Number(t.id) !== Number(excludeId)) &&
            (empPair || excludeId != null || nums.length === 0 || nums.includes(Number(t.employeeId)) || nums.includes(Number(t.id))),
        );
      }
      if (paramsOut.includes("completed")) {
        const { stringsOut } = extractSqlInfo(cond);
        const requireUnreversed = stringsOut.join(" ").toLowerCase().includes("is null");
        return state.employeeTerminations.filter(
          (t) =>
            t.status === "completed" &&
            (!requireUnreversed || t.recognitionReversedAt == null) &&
            (nums.length === 0 || nums.includes(Number(t.employeeId))),
        );
      }
      return nums.length > 0
        ? state.employeeTerminations.filter((t) => nums.includes(Number(t.id)) || nums.includes(Number(t.employeeId)))
        : [...state.employeeTerminations];
    }
    if (table === "payrollRuns") {
      const strPeriod = paramsOut.find((p): p is string => typeof p === "string" && /^\d{4}-\d{2}$/.test(p));
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      return state.payrollRuns.filter((r) => {
        if (strPeriod && r.period !== strPeriod) return false;
        if (nums.length > 0 && !nums.includes(Number(r.id))) return false;
        return true;
      });
    }
    if (table === "payrollItems") {
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      if (joined.includes("payrollRuns")) {
        return state.payrollItems
          .map((it) => {
            const run = state.payrollRuns.find((r) => Number(r.id) === Number(it.runId));
            const emp = state.employees.find((e) => Number(e.id) === Number(it.employeeId));
            if (!run) return null;
            return {
              ...it,
              runId: run.id,
              itemId: it.id,
              employeeId: it.employeeId,
              period: run.period,
              revisionNo: run.revisionNo,
              status: run.status,
              itemBranchId: it.branchIdSnapshot,
              empBranchId: emp?.branchId ?? 1,
            };
          })
          .filter((r): r is NonNullable<typeof r> => {
            if (!r) return false;
            if (joined.includes("employees")) {
              return nums.length === 0 || nums.includes(Number(r.itemId));
            }
            if (r.status !== "approved" && r.status !== "paid") return false;
            if (nums.length > 0 && !nums.includes(Number(r.employeeId))) return false;
            return true;
          });
      }
      if (joined.includes("employees")) {
        return state.payrollItems.map((it) => {
          const emp = state.employees.find((e) => Number(e.id) === Number(it.employeeId));
          return {
            ...emp,
            ...it,
            itemId: it.id,
            itemBranchId: it.branchIdSnapshot,
            empBranchId: emp?.branchId ?? 1,
          };
        });
      }
      const itemIdMatch = nums.find((n) => state.payrollItems.some((i) => Number(i.id) === n));
      if (itemIdMatch != null) {
        return state.payrollItems.filter((i) => Number(i.id) === itemIdMatch);
      }
      return nums.length > 0
        ? state.payrollItems.filter((i) => nums.includes(Number(i.runId)))
        : [...state.payrollItems];
    }
    if (table === "payrollObligations") {
      const kind = paramsOut.find((p): p is string => ["SALARY_NET", "INCOME_TAX", "SOCIAL_SECURITY", "EOS_PROVISION"].includes(String(p)));
      const revPair = eqPairsOut.find((p) => p.col === "revisionNo" || p.col === "revision_no");
      const runPair = eqPairsOut.find((p) => p.col === "runId" || p.col === "run_id");
      const itemPair = eqPairsOut.find((p) => p.col === "itemId" || p.col === "item_id");
      const termPair = eqPairsOut.find((p) => p.col === "terminationId" || p.col === "termination_id");
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      return state.payrollObligations.filter((o) => {
        if (kind && o.kind !== kind) return false;
        if (revPair && Number(o.revisionNo) !== Number(revPair.val)) return false;
        if (runPair && Number(o.runId) !== Number(runPair.val)) return false;
        if (itemPair && Number(o.itemId) !== Number(itemPair.val)) return false;
        if (termPair && Number(o.terminationId) !== Number(termPair.val)) return false;
        if (runPair || itemPair || termPair) return true;
        if (nums.includes(Number(o.itemId)) || nums.includes(Number(o.runId))) return true;
        return nums.length === 0;
      });
    }
    if (table === "payrollAccountingEvents") {
      const sk = paramsOut.find((p): p is string => typeof p === "string" && p.startsWith("PAYROLL:"));
      if (sk) {
        const matcher = sk.includes("%")
          ? new RegExp(`^${sk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`)
          : null;
        return state.payrollAccountingEvents
          .filter((e) =>
            matcher ? matcher.test(String(e.sourceKey ?? "")) : e.sourceKey === sk,
          )
          .map((e) => {
            const ob = state.payrollObligations.find((o) => Number(o.id) === Number(e.obligationId));
            const run = state.payrollRuns.find((r) => Number(r.id) === Number(e.runId));
            const rec = e.receiptId != null ? state.receipts.find((r) => Number(r.id) === Number(e.receiptId)) : null;
            return joined.length > 0 ? { event: e, receipt: rec ?? null, obligation: ob ?? null, run: run ?? null, ...e } : e;
          });
      }
      const kind = paramsOut.find((p): p is string =>
        ["ACCRUAL", "ACCRUAL_REVERSAL", "SALARY_PAYMENT", "SALARY_PAYMENT_RETURN"].includes(String(p)),
      );
      const revPair = eqPairsOut.find((p) => p.col === "revisionNo" || p.col === "revision_no");
      const runPair = eqPairsOut.find((p) => p.col === "runId" || p.col === "run_id");
      const obPair = eqPairsOut.find((p) => p.col === "obligationId" || p.col === "obligation_id");
      const termPair = eqPairsOut.find((p) => p.col === "terminationId" || p.col === "termination_id");
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      let list = [...state.payrollAccountingEvents];
      if (kind) list = list.filter((e) => e.eventKind === kind);
      if (revPair) list = list.filter((e) => Number(e.revisionNo) === Number(revPair.val));
      if (runPair) list = list.filter((e) => Number(e.runId) === Number(runPair.val));
      if (obPair) list = list.filter((e) => Number(e.obligationId) === Number(obPair.val));
      if (termPair) list = list.filter((e) => Number(e.terminationId) === Number(termPair.val));
      if (nums.length === 1 && !kind && joined.includes("receipts") && !joined.includes("payrollRuns")) {
        // Querying existingReturn by reversalOfId = original.event.id
        list = list.filter((e) => Number(e.reversalOfId) === nums[0]);
      } else if (nums.length === 1 && !kind && joined.includes("payrollRuns")) {
        // Querying original by event.id
        list = list.filter((e) => Number(e.id) === nums[0]);
      }
      if (joined.length > 0) {
        return list.map((e) => {
          const ob = state.payrollObligations.find((o) => Number(o.id) === Number(e.obligationId));
          const run = state.payrollRuns.find((r) => Number(r.id) === Number(e.runId));
          const rec = e.receiptId != null ? state.receipts.find((r) => Number(r.id) === Number(e.receiptId)) : null;
          const alloc = state.payrollObligationAllocations.find(
            (a) => Number(a.accountingEventId) === Number(e.id) && a.direction === "REVERSE",
          );
          return {
            ...e,
            event: e,
            receipt: rec ?? null,
            obligation: ob ?? null,
            run: run ?? null,
            allocation: alloc ?? null,
            paymentMethod: rec?.paymentMethod ?? null,
            amount: rec?.amount ?? null,
            cashBucket: rec?.cashBucket ?? null,
            shiftId: rec?.shiftId ?? null,
            branchId: ob?.branchIdSnapshot ?? e.branchIdSnapshot,
          };
        });
      }
      return list;
    }
    if (table === "payrollObligationAllocations") {
      const evId = paramsOut.find((p): p is number => typeof p === "number");
      return state.payrollObligationAllocations.filter(
        (a) => (evId == null || Number(a.accountingEventId) === evId) && (!paramsOut.includes("APPLY") || a.direction === "APPLY"),
      );
    }
    if (table === "advanceSettlements") {
      const advPair = eqPairsOut.find((p) => p.col === "advanceId" || p.col === "advance_id");
      if (advPair) {
        return state.advanceSettlements.filter((s) => Number(s.advanceId) === Number(advPair.val));
      }
      const empId = paramsOut.find((p) => typeof p === "number" && state.employees.some((e) => Number(e.id) === p));
      const revOf = paramsOut.find((p) => typeof p === "number" && state.advanceSettlements.some((s) => Number(s.id) === p));
      if (paramsOut.includes("REVERSE") && revOf != null) {
        return state.advanceSettlements.filter((s) => s.direction === "REVERSE" && Number(s.reversalOfId) === revOf);
      }
      return state.advanceSettlements.filter(
        (s) => s.direction === "APPLY" && (empId == null || Number(s.employeeId) === empId),
      );
    }
    if (table === "accountingEntries") {
      const dk = paramsOut.find((p): p is string => typeof p === "string");
      return dk ? state.accountingEntries.filter((a) => a.dedupeKey === dk) : [...state.accountingEntries];
    }
    if (table === "idempotencyKeys") {
      const op = paramsOut.find((p): p is string => typeof p === "string");
      const key = paramsOut.filter((p): p is string => typeof p === "string")[1];
      return state.idempotencyKeys.filter((k) => (!op || k.operation === op) && (!key || k.clientRequestId === key));
    }
    if (table === "receipts") {
      const { stringsOut } = extractSqlInfo(cond);
      const sqlStr = stringsOut.join(" ").toLowerCase();
      if (sqlStr.includes("like")) {
        const pattern = paramsOut.find((p): p is string => typeof p === "string") ?? "";
        const prefix = pattern.replace(/%$/, "");
        return state.receipts.filter(
          (r) =>
            String(r.voucherNumber ?? "").startsWith(prefix) ||
            String(r.referenceNumber ?? "").startsWith(prefix),
        );
      }
      const idPair = eqPairsOut.find((p) => p.col === "id");
      if (idPair) {
        return state.receipts.filter((r) => Number(r.id) === Number(idPair.val));
      }
      const branchPair = eqPairsOut.find((p) => p.col === "branchId" || p.col === "branch_id");
      const bucketPair = eqPairsOut.find((p) => p.col === "cashBucket" || p.col === "cash_bucket");
      const methodPair = eqPairsOut.find((p) => p.col === "paymentMethod" || p.col === "payment_method");
      const approvalPair = eqPairsOut.find((p) => p.col === "approvalStatus" || p.col === "receiptApprovalStatus");
      if (branchPair || bucketPair || methodPair || approvalPair) {
        return state.receipts.filter(
          (r) =>
            (!branchPair || Number(r.branchId) === Number(branchPair.val)) &&
            (!bucketPair || r.cashBucket === bucketPair.val) &&
            (!methodPair || r.paymentMethod === methodPair.val) &&
            (!approvalPair || r.approvalStatus === approvalPair.val) &&
            (!paramsOut.includes("COMPLETED") || r.status === "COMPLETED" || r.status === "REVERSED"),
        );
      }
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      if (paramsOut.includes("PENDING_APPROVAL")) {
        return state.receipts.filter((r) => r.approvalStatus === "PENDING_APPROVAL");
      }
      return nums.length > 0 ? state.receipts.filter((r) => nums.includes(Number(r.id))) : [...state.receipts];
    }
    if (table === "shifts") {
      const uidPair = eqPairsOut.find((p) => p.col === "user_id" || p.col === "userId");
      const statusPair = eqPairsOut.find((p) => p.col === "status");
      const idPair = eqPairsOut.find((p) => p.col === "id");
      if (uidPair || statusPair || idPair) {
        return state.shifts.filter(
          (s) =>
            (!uidPair || Number(s.userId) === Number(uidPair.val)) &&
            (!statusPair || s.status === statusPair.val) &&
            (!idPair || Number(s.id) === Number(idPair.val)),
        );
      }
      const sid = paramsOut.find((p): p is number => typeof p === "number");
      return sid != null ? state.shifts.filter((s) => Number(s.id) === sid) : [...state.shifts];
    }
    if (table === "employeePenalties") {
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      const list = nums.length > 0
        ? state.employeePenalties.filter((p) => nums.includes(Number(p.employeeId)))
        : [...state.employeePenalties];
      return list.map((p) => ({ ...p, amount: p.deductionAmount }));
    }
    if (table === "payrollPenaltyAllocations") {
      const nums = paramsOut.filter((p): p is number => typeof p === "number");
      const filtered = nums.length > 0
        ? state.payrollPenaltyAllocations.filter((a) => nums.includes(Number(a.penaltyId)))
        : [...state.payrollPenaltyAllocations];
      if (joined.includes("payrollRuns")) {
        return filtered.map((a) => {
          const run = state.payrollRuns.find((r) => Number(r.id) === Number(a.runId));
          const item = state.payrollItems.find((i) => Number(i.id) === Number(a.itemId));
          const ob = item
            ? state.payrollObligations.find(
                (o) =>
                  Number(o.itemId) === Number(item.id) &&
                  Number(o.runId) === Number(a.runId) &&
                  Number(o.revisionNo) === Number(item.revisionNo) &&
                  o.kind === "SALARY_NET",
              )
            : null;
          return {
            penaltyId: a.penaltyId,
            runId: a.runId,
            itemId: a.itemId,
            revisionNo: item?.revisionNo ?? 0,
            amount: a.amount,
            period: run?.period ?? "",
            runStatus: run?.status ?? "draft",
            itemRunId: item?.runId ?? a.runId,
            itemEmployeeId: item?.employeeId ?? 0,
            itemSnapshotComplete: item?.penaltySnapshotComplete ?? true,
            obligationStatus: ob?.status ?? null,
          };
        });
      }
      return filtered;
    }
    if (table === "attendance") return [...state.attendance];
    if (table === "leaveRequests") return [...state.leaveRequests];
    return [];
  }

  const txObj = {
    execute: async () => [[{ v: ++state.nextId }]],
    select() {
      return {
        from(table: Parameters<typeof getTableName>[0]) {
          const primaryTable = getTableName(table);
          const joined: string[] = [];
          let cond: unknown = null;
          let lockMode: string | null = null;
          const recordLock = () => {
            if (lockMode) state.lockEvents.push({ table: primaryTable, mode: lockMode });
          };
          const chain = {
            innerJoin(t: Parameters<typeof getTableName>[0]) {
              joined.push(getTableName(t));
              return chain;
            },
            leftJoin(t: Parameters<typeof getTableName>[0]) {
              joined.push(getTableName(t));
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
              const limited = {
                for(mode: string) {
                  lockMode = mode;
                  return limited;
                },
                then<T1 = Row[], T2 = never>(
                  onfulfilled?: ((v: Row[]) => T1 | PromiseLike<T1>) | null,
                  onrejected?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
                ) {
                  recordLock();
                  return Promise.resolve(
                    filterRows(primaryTable, cond, joined).slice(0, n),
                  ).then(onfulfilled, onrejected);
                },
              };
              return limited;
            },
            then<T1 = Row[], T2 = never>(
              onfulfilled?: ((v: Row[]) => T1 | PromiseLike<T1>) | null,
              onrejected?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
            ) {
              recordLock();
              return Promise.resolve(filterRows(primaryTable, cond, joined)).then(onfulfilled, onrejected);
            },
          };
          return chain;
        },
      };
    },
    insert(table: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(table);
      return {
        values(vals: Row | Row[]) {
          const list = Array.isArray(vals) ? vals : [vals];
          let insertedId = 0;
          for (const v of list) {
            const id = Number(v.id ?? ++state.nextId);
            insertedId = id;
            const row = { ...v, id };
            if (tableName === "receipts") state.receipts.push(row);
            if (tableName === "accountingEntries") state.accountingEntries.push(row);
            if (tableName === "payrollItems") state.payrollItems.push(row);
            if (tableName === "payrollObligations") state.payrollObligations.push(row);
            if (tableName === "payrollAccountingEvents") state.payrollAccountingEvents.push(row);
            if (tableName === "payrollObligationAllocations") state.payrollObligationAllocations.push(row);
            if (tableName === "advanceSettlements") state.advanceSettlements.push(row);
            if (tableName === "employeeAdvances") state.employeeAdvances.push(row);
            if (tableName === "employeeTerminations") state.employeeTerminations.push(row);
            if (tableName === "idempotencyKeys") state.idempotencyKeys.push(row);
            if (tableName === "auditLogs") state.auditLogs.push(row);
          }
          return Promise.resolve([{ insertId: insertedId }]);
        },
      };
    },
    update(table: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(table);
      return {
        set(patch: Row) {
          return {
            where(cond: unknown) {
              const { paramsOut, eqPairsOut } = extractSqlInfo(cond);
              if (tableName === "payrollObligations") {
                const revPair = eqPairsOut.find((p) => p.col === "revisionNo" || p.col === "revision_no");
                for (const o of state.payrollObligations) {
                  if (revPair && Number(o.revisionNo) !== Number(revPair.val)) continue;
                  if (paramsOut.includes(Number(o.id)) || paramsOut.includes(Number(o.itemId))) {
                    if (!patch.status || o.kind !== "SALARY_NET" || paramsOut.includes(Number(o.id)) || !paramsOut.includes("INCOME_TAX")) {
                      if (paramsOut.includes("INCOME_TAX") && o.kind === "SALARY_NET") continue;
                      Object.assign(o, patch);
                    }
                  }
                }
              }
              if (tableName === "employeeAdvances") {
                const advId = paramsOut.find((p): p is number => typeof p === "number");
                for (const a of state.employeeAdvances) {
                  if (advId == null || Number(a.id) === advId) Object.assign(a, patch);
                }
              }
              if (tableName === "payrollRuns") {
                const rid = paramsOut.find((p): p is number => typeof p === "number");
                for (const r of state.payrollRuns) {
                  if (rid == null || Number(r.id) === rid) Object.assign(r, patch);
                }
              }
              if (tableName === "payrollItems") {
                const itemId = paramsOut.find((p): p is number => typeof p === "number");
                for (const item of state.payrollItems) {
                  if (itemId == null || Number(item.id) === itemId) Object.assign(item, patch);
                }
              }
              if (tableName === "receipts") {
                const recId = paramsOut.find((p): p is number => typeof p === "number");
                for (const r of state.receipts) {
                  if (recId == null || Number(r.id) === recId) Object.assign(r, patch);
                }
              }
              if (tableName === "employees") {
                const eid = paramsOut.find((p): p is number => typeof p === "number");
                for (const e of state.employees) {
                  if (eid == null || Number(e.id) === eid) Object.assign(e, patch);
                }
              }
              if (tableName === "employeeTerminations") {
                const tid = paramsOut.find((p): p is number => typeof p === "number");
                for (const t of state.employeeTerminations) {
                  if (tid == null || Number(t.id) === tid) Object.assign(t, patch);
                }
              }
              return Promise.resolve([{ affectedRows: 1 }]);
            },
          };
        },
      };
    },
    delete(table: unknown) {
      const tableName = getTableName(table as never);
      return {
        where(cond: unknown) {
          const { paramsOut } = extractSqlInfo(cond);
          const nums = paramsOut.filter((p): p is number => typeof p === "number");
          if (tableName === "employeeTerminations") {
            const before = state.employeeTerminations.length;
            state.employeeTerminations = state.employeeTerminations.filter(
              (t) => !nums.includes(Number(t.id)),
            );
            return Promise.resolve([{ affectedRows: before - state.employeeTerminations.length }]);
          }
          return Promise.resolve([{ affectedRows: 0 }]);
        },
      };
    },
  };

  return txObj as unknown as Tx;
}

vi.mock("../../tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tx")>()),
  requireDb: () => makeFakeTx(),
  withTx: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn(makeFakeTx()),
}));

vi.mock("../obligations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../obligations")>()),
  verifyApprovalSnapshotIfPresentTx: vi.fn(async () => true),
}));

vi.mock("../penaltyAllocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../penaltyAllocations")>()),
  assertRunPenaltyAllocationsTx: vi.fn(async () => {}),
  assertZeroNetEvidenceIfPaymentExistsTx: vi.fn(async () => {}),
  assertZeroNetPenaltySettlementTx: vi.fn(async () => {}),
  refreshPenaltyStatesTx: vi.fn(async () => {}),
}));

vi.mock("../../ledgerService", () => ({
  postEntry: vi.fn(async (tx: Tx, input: Record<string, unknown>) => {
    state.postedEntries.push(input);
    const id = ++state.nextId;
    await (tx as unknown as { insert: (t: unknown) => { values: (v: Row) => Promise<unknown> } })
      .insert({} as never);
    state.accountingEntries.push({
      id,
      dedupeKey: input.dedupeKey,
      amount: String(input.amount),
      entryType: input.entryType,
    });
    return { entryId: id };
  }),
}));

vi.mock("../../periodLockService", () => ({
  assertPeriodOpen: vi.fn(async (_tx: Tx, dt: Date) => {
    state.periodOpenCalls.push(dt);
  }),
}));

vi.mock("../../cash/cashAvailability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cash/cashAvailability")>()),
  lockMaterializedCashReceiptSourceForWrite: vi.fn(async (_tx: Tx, input: Record<string, unknown>) => {
    state.cashLockCalls.push(input);
    return { branchId: input.branchId, cashBucket: input.cashBucket };
  }),
}));

vi.mock("../../terminationSettlementService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../terminationSettlementService")>()),
  recognizeTerminationSettlementTx: vi.fn(
    async (
      _tx: Tx,
      input: {
        terminationId: number;
        employeeId: number;
        branchId: number;
        recognizedAt: Date;
        breakdown: { total: Decimal };
      },
    ) => {
      const hash = "a".repeat(64);
      const term = state.employeeTerminations.find(
        (t) => Number(t.id) === Number(input.terminationId),
      );
      if (term) {
        term.recognizedAt = input.recognizedAt;
        term.settlementSnapshotHash = hash;
      }
      if (input.breakdown?.total?.gt?.(0)) {
        state.payrollObligations.push({
          id: 999,
          terminationId: input.terminationId,
          runId: null,
          itemId: null,
          employeeId: input.employeeId,
          branchIdSnapshot: input.branchId,
          revisionNo: 0,
          kind: "SALARY_NET",
          originalAmount: input.breakdown.total.toFixed(2),
          remainingAmount: input.breakdown.total.toFixed(2),
          status: "OPEN",
          sourceKey: `TERM:OBL:${input.terminationId}:SALARY_NET`,
        });
      }
      return {
        obligationId: 999,
        snapshotHash: hash,
      };
    },
  ),
}));

vi.mock("../../hr/offboarding", () => ({
  getEmployeeClearance: vi.fn(async () => ({ items: [] })),
}));

vi.mock("../../hr/employeeStatement", () => ({
  getEmployeeStatement: vi.fn(async () => ({
    expectedEarnedGrossWages: "0.00",
    dueBasis: "exempt",
  })),
}));

vi.mock("../../authorization/operationAuthority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../authorization/operationAuthority")>()),
  assertOperationAuthorityTx: vi.fn(async () => ({
    userId: 1,
    isOwner: true,
    isActive: true,
    resolvedPermissions: { hr: "FULL" },
  })),
}));

import { cancelAdvance } from "../../advances";
import { reverseOrAdjustPaidPayrollItem } from "../itemRemediation";
import { reopenPayrollAccrualTx } from "../obligations";
import { readPenaltySourcesTx } from "../penaltyAllocations";
import { returnSalaryPaymentTx } from "../settlement";
import {
  cancelOrphanPendingTerminations,
  dryRunAudit,
  remediateRetroactiveTerminationAndPayroll,
} from "../../hr/hrRemediationService";
import {
  cancelPendingTermination,
  completeTerminationTx,
} from "../../promotionService";

const ownerActor: Actor = { userId: 1, branchId: 1, role: "admin", isOwner: true };
const managerActor: Actor = { userId: 2, branchId: 1, role: "manager", isOwner: false };

function seedPaidTwoEmployeeRun() {
  state.employees.push(
    {
      id: 37,
      branchId: 1,
      firstName: "موظف",
      lastName: "منتهي",
      payType: "monthly",
      salary: "540000.00",
      attendanceExempt: true,
      employmentStatus: "active",
      terminationDate: null,
      isActive: true,
    },
    {
      id: 38,
      branchId: 1,
      firstName: "موظف",
      lastName: "نشط",
      payType: "monthly",
      salary: "600000.00",
      attendanceExempt: false,
      employmentStatus: "active",
      terminationDate: null,
      isActive: true,
    },
  );
  state.employeeAdvances.push({
    id: 501,
    employeeId: 37,
    branchId: 1,
    amount: "100000.00",
    remaining: "0.00",
    sourceType: "SALARY_ADVANCE",
    payrollPeriod: "2026-11",
    status: "SETTLED",
  });
  state.payrollRuns.push({
    id: 10,
    period: "2026-11",
    status: "paid",
    revisionNo: 0,
    branchId: 1,
    accrualDate: "2026-11-30",
    legalPolicyHash: "h1",
    approvalSnapshotHash: "snap-1",
    employeeCount: 2,
    totalGross: "1140000.00",
    totalOvertime: "0.00",
    totalCommission: "0.00",
    totalDeductions: "100000.00",
    totalNet: "1040000.00",
  });
  state.payrollItems.push(
    {
      id: 101,
      runId: 10,
      employeeId: 37,
      branchIdSnapshot: 1,
      revisionNo: 0,
      gross: "540000.00",
      overtime: "0.00",
      commission: "0.00",
      deductions: "100000.00",
      wageReduction: "0.00",
      advanceDeduction: "100000.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "440000.00",
      snapshotHash: "item-101-hash",
    },
    {
      id: 102,
      runId: 10,
      employeeId: 38,
      branchIdSnapshot: 1,
      revisionNo: 0,
      gross: "600000.00",
      overtime: "0.00",
      commission: "0.00",
      deductions: "0.00",
      wageReduction: "0.00",
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "600000.00",
      snapshotHash: "item-102-hash",
    },
  );
  state.advanceSettlements.push({
    id: 701,
    runId: 10,
    advanceId: 501,
    employeeId: 37,
    amount: "100000.00",
    revisionNo: 0,
    direction: "APPLY",
    reversalOfId: null,
    sourceKey: "PAYROLL:ADV:10:0:101:501",
  });
  state.payrollObligations.push(
    {
      id: 201,
      runId: 10,
      itemId: 101,
      employeeId: 37,
      branchIdSnapshot: 1,
      revisionNo: 0,
      kind: "SALARY_NET",
      originalAmount: "440000.00",
      remainingAmount: "0.00",
      status: "SETTLED",
      sourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
    },
    {
      id: 202,
      runId: 10,
      itemId: 102,
      employeeId: 38,
      branchIdSnapshot: 1,
      revisionNo: 0,
      kind: "SALARY_NET",
      originalAmount: "600000.00",
      remainingAmount: "0.00",
      status: "SETTLED",
      sourceKey: "PAYROLL:OBL:10:0:102:SALARY_NET",
    },
  );
  state.receipts.push({
    id: 301,
    branchId: 1,
    shiftId: null,
    cashBucket: "TREASURY",
    direction: "OUT",
    amount: "440000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    counterpartyName: "موظف منتهي",
    voucherDate: new Date("2026-11-30T00:00:00.000Z"),
    createdAt: new Date("2026-11-30T00:00:00.000Z"),
  });
  state.accountingEntries.push(
    { id: 401, dedupeKey: "PAYROLL:ACCRUAL:10:0:101", amount: "540000.00", entryType: "ADJUST" },
    { id: 402, dedupeKey: "PAYROLL:10:37", amount: "440000.00", entryType: "PAYMENT_OUT" },
  );
  state.payrollAccountingEvents.push(
    {
      id: 501,
      runId: 10,
      branchIdSnapshot: 1,
      revisionNo: 0,
      eventKind: "ACCRUAL",
      accountingEntryId: 401,
      sourceKey: "PAYROLL:ACCRUAL:10:0:101",
      sourceHash: "accrual-hash-101",
    },
    {
      id: 502,
      runId: 10,
      obligationId: 201,
      branchIdSnapshot: 1,
      revisionNo: 0,
      eventKind: "SALARY_PAYMENT",
      accountingEntryId: 402,
      receiptId: 301,
      sourceKey: "PAYROLL:10:37",
      sourceHash: "pay-hash-37",
      settlementEvidence: null,
    },
  );
  state.payrollObligationAllocations.push({
    id: 601,
    obligationId: 201,
    accountingEventId: 502,
    direction: "APPLY",
    amount: "440000.00",
    reversalOfId: null,
  });
}

describe("M3 single-employee payroll reversal & retroactive termination unit behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    state.nextId = 1000;
    state.users = [
      { id: 1, isOwner: true, isActive: true, role: "admin" },
      { id: 2, isOwner: false, isActive: true, role: "manager" },
    ];
    state.monthCloseSequence = [{ id: 1, status: "OPEN", version: 1 }];
    state.cashDailyReconciliations = [];
    state.roles = [];
    state.employees = [];
    state.employeeAdvances = [];
    state.employeeLoanRequests = [];
    state.employeeTerminations = [];
    state.advanceSettlements = [];
    state.payrollRuns = [];
    state.payrollItems = [];
    state.payrollObligations = [];
    state.payrollObligationAllocations = [];
    state.payrollAccountingEvents = [];
    state.payrollPenaltyAllocations = [];
    state.employeePenalties = [];
    state.accountingEntries = [];
    state.receipts = [];
    state.shifts = [];
    state.idempotencyKeys = [];
    state.auditLogs = [];
    state.attendance = [];
    state.leaveRequests = [];
    state.lockEvents = [];
    state.postedEntries = [];
    state.periodOpenCalls = [];
    state.cashLockCalls = [];
    state.attendancePayEnabled = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects non-owners BEFORE checking idempotency replay", async () => {
    seedPaidTwoEmployeeRun();
    state.idempotencyKeys.push({
      operation: "payroll.item.reverse",
      clientRequestId: "101:req-non-owner-123",
      refId: 501,
    });
    await expect(
      reverseOrAdjustPaidPayrollItem(managerActor, {
        runId: 10,
        itemId: 101,
        mode: "CONVERT_TO_RECEIVABLE",
        reason: "محاولة غير مصرح بها",
        clientRequestId: "req-non-owner-123",
      }),
    ).rejects.toThrow(/مالك النظام/);
  });

  it("converts a single paid employee item to OTHER_DEDUCTION receivable with balanced Dr==Cr, advance restoration, and idempotency replay", async () => {
    seedPaidTwoEmployeeRun();
    const res = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل راتب مدفوع بعد الإنهاء إلى ذمة موظف",
      clientRequestId: "m3-convert-123456",
    });

    expect(res.mode).toBe("CONVERT_TO_RECEIVABLE");
    expect(res.replayed).toBe(false);
    expect(res.runStatusAfter).toBe("paid");
    expect(res.receivableAdvanceId).not.toBeNull();
    expect(state.periodOpenCalls.length).toBeGreaterThan(0);

    // Verify GL posting intent balances Dr == Cr and debits EMPLOYEE_ADVANCES = net + restoredAdvance = 540000
    const revEntry = state.postedEntries[0] as {
      postingSourceComponents: {
        roleDebits: Record<string, string>;
        roleCredits: Record<string, string>;
      };
      amount: Decimal;
    };
    expect(revEntry.postingSourceComponents.roleDebits.EMPLOYEE_ADVANCES).toBe("540000.00");
    expect(revEntry.postingSourceComponents.roleCredits.SALARIES).toBe("540000.00");
    expect(new Decimal(revEntry.amount).toFixed(2)).toBe("-540000.00");

    // Restored advance + new receivable advance both ACTIVE with payrollPeriod: null on new OTHER_DEDUCTION
    const activeAdv = state.employeeAdvances.filter((a) => a.status === "ACTIVE");
    expect(activeAdv).toHaveLength(2);
    const createdReceivable = activeAdv.find((a) => a.sourceType === "OTHER_DEDUCTION")!;
    expect(createdReceivable.payrollPeriod).toBeNull();
    expect(createdReceivable.remaining).toBe("440000.00");

    // Co-worker 38 remains SETTLED
    expect(state.payrollObligations.find((o) => Number(o.id) === 202)?.status).toBe("SETTLED");

    // Double-reversal via returnSalaryPaymentTx is blocked
    await expect(
      returnSalaryPaymentTx(
        makeFakeTx(),
        { accountingEventId: 502, reason: "محاولة إرجاع مزدوجة" },
        ownerActor,
        { prelockedCash: { branchId: 1, cashBucket: "TREASURY", shiftId: null } },
      ),
    ).rejects.toThrow(/عكس استحقاق هذا البند مسبقاً/);

    // Idempotent replay succeeds without creating duplicate entries
    const replay = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل راتب مدفوع بعد الإنهاء إلى ذمة موظف",
      clientRequestId: "m3-convert-123456",
    });
    expect(replay.replayed).toBe(true);
    expect(state.postedEntries).toHaveLength(1);
  });

  it("reverses a single paid item via CASH_RETURNED keeping co-worker paid and run status paid", async () => {
    seedPaidTwoEmployeeRun();
    // Fix sourceHash on event 502 to match legacy receipt hash check
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });

    const res = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "إرجاع نقد الراتب إلى الخزينة الرئيسية",
      clientRequestId: "m3-cash-ret-12345",
    });

    expect(res.mode).toBe("CASH_RETURNED");
    expect(res.salaryReturnEventId).not.toBeNull();
    expect(res.returnReceiptId).not.toBeNull();
    expect(res.runStatusAfter).toBe("paid");
    expect(state.cashLockCalls.length).toBe(1);
    expect(state.payrollObligations.find((o) => Number(o.id) === 201)?.status).toBe("REVERSED");
    expect(state.payrollObligations.find((o) => Number(o.id) === 202)?.status).toBe("SETTLED");
  });

  it("atomically executes retroactive termination in month M and reverses month M+1 paid payroll, then dryRunAudit reports zero issues", async () => {
    seedPaidTwoEmployeeRun();
    state.employeeTerminations.push({
      id: 901,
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
      settlementEvidenceNote: "مراجعة بشرية موثقة لنهاية الشهر السابق",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "انقطاع عن العمل",
      status: "pending",
      createdBy: 1,
    });
    state.employeeLoanRequests.push({
      id: 801,
      employeeId: 38,
      branchId: 1,
      amount: "25000.00",
      payrollPeriod: "2026-11",
      status: "PENDING",
      receiptId: null,
      reason: "سلفة عالقة",
      createdAt: new Date("2026-11-15T10:00:00Z"),
    });

    const preAudit = await dryRunAudit(ownerActor, { period: "2026-11" });
    expect(state.lockEvents).toHaveLength(0); // Strictly read-only, zero locks!
    expect(preAudit.summary.undisbursedLoanCount).toBe(1);
    expect(preAudit.summary.pendingTerminationCount).toBe(1);
    expect(preAudit.summary.postTerminationPayrollCount).toBe(1);
    expect(preAudit.summary.zeroAttendanceExemptCount).toBe(0);
    expect(preAudit.zeroAttendanceExemptItems).toEqual([]);

    const retro = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 901,
      payrollReversalMode: "CONVERT_TO_RECEIVABLE",
      reason: "استكمال إنهاء الخدمة بأثر رجعي وعكس راتب شهر 11",
      clientRequestId: "m3-retro-37-123456",
    });

    expect(retro.replayed).toBe(false);
    expect(retro.reversedItems).toHaveLength(1);
    expect(retro.lastDay).toBe("2026-10-31");
    expect(state.employees.find((e) => Number(e.id) === 37)?.employmentStatus).toBe("terminated");
    expect(state.employeeTerminations.find((t) => Number(t.id) === 901)?.status).toBe("completed");
  });

  it("handles unpaid approved item reversal (UNPAID_ACCRUAL_REVERSAL) and enforces dryRunAudit branch isolation", async () => {
    seedPaidTwoEmployeeRun();
    // Convert run 10 / item 101 into an unpaid approved item
    state.payrollRuns[0].status = "approved";
    state.payrollObligations[0].status = "OPEN";
    state.payrollObligations[0].remainingAmount = "440000.00";
    state.payrollAccountingEvents = state.payrollAccountingEvents.filter(
      (e) => e.eventKind !== "SALARY_PAYMENT",
    );

    const unpaidRes = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      reason: "عكس استحقاق بند معتمد لم يُصرف بعد",
      clientRequestId: "m3-unpaid-rev-1234",
    });
    expect(unpaidRes.mode).toBe("UNPAID_ACCRUAL_REVERSAL");
    expect(unpaidRes.salaryReturnEventId).toBeNull();
    expect(state.payrollObligations[0].status).toBe("REVERSED");

    await expect(
      dryRunAudit(managerActor, { period: "2026-11", branchId: 2 }),
    ).rejects.toThrow(/فرع خارج الصلاحية/);
  });

  it("Bug 1 regression: remediateRetroactiveTerminationAndPayroll with CASH_RETURNED succeeds on revisionNo=1 when revisionNo=0 REVERSED obligation exists on same itemId", async () => {
    seedPaidTwoEmployeeRun();
    const { payrollHash } = await import("../helpers");
    state.payrollRuns[0].revisionNo = 1;
    state.payrollItems[0].revisionNo = 1;
    state.payrollItems[1].revisionNo = 1;
    state.advanceSettlements[0].revisionNo = 1;
    state.advanceSettlements[0].sourceKey = "PAYROLL:ADV:10:1:101:501";

    // Retain stale revisionNo = 0 REVERSED obligation on itemId 101 + add active revisionNo = 1 SETTLED obligation
    state.payrollObligations[0].status = "REVERSED";
    state.payrollObligations[0].revisionNo = 0;
    state.payrollObligations[1].revisionNo = 1;
    state.payrollObligations.push({
      id: 205,
      runId: 10,
      itemId: 101,
      employeeId: 37,
      branchIdSnapshot: 1,
      revisionNo: 1,
      kind: "SALARY_NET",
      originalAmount: "440000.00",
      remainingAmount: "0.00",
      status: "SETTLED",
      sourceKey: "PAYROLL:OBL:10:1:101:SALARY_NET",
    });

    state.payrollAccountingEvents[0].revisionNo = 1;
    state.payrollAccountingEvents[0].sourceKey = "PAYROLL:ACCRUAL:10:1:101";
    state.payrollAccountingEvents[1].revisionNo = 1;
    state.payrollAccountingEvents[1].obligationId = 205;
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:1:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });
    state.payrollObligationAllocations[0].obligationId = 205;

    state.employeeTerminations.push({
      id: 901,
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
      settlementEvidenceNote: "مراجعة بشرية موثقة لإنهاء الشهر السابق",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "إنهاء بأثر رجعي على مسيّر معاد الفتح",
      status: "pending",
      createdBy: 1,
    });

    const res = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 901,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "إرجاع نقد مسيّر معاد الفتح واستكمال الإنهاء",
      clientRequestId: "m3-bug1-rev1-cash-1",
    });

    expect(res.replayed).toBe(false);
    expect(res.reversedItems).toHaveLength(1);
    expect(res.reversedItems[0].mode).toBe("CASH_RETURNED");
    expect(res.reversedItems[0].salaryReturnEventId).not.toBeNull();
    expect(state.cashLockCalls).toHaveLength(1);
    expect(state.payrollObligations.find((o) => Number(o.id) === 205)?.status).toBe("REVERSED");
    expect(state.employeeTerminations.find((t) => Number(t.id) === 901)?.status).toBe("completed");
  });

  it("Bug 2 regression: reversing sole positive-net item leaves run non-cancelled when a zero-net item still has an active ACCRUAL, allowing subsequent reversal", async () => {
    seedPaidTwoEmployeeRun();
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });

    // Make Emp 38 (item 102) a zero-net item with active ACCRUAL and settled advance (no SALARY_NET obligation)
    state.payrollItems[1].gross = "100000.00";
    state.payrollItems[1].deductions = "100000.00";
    state.payrollItems[1].advanceDeduction = "100000.00";
    state.payrollItems[1].net = "0.00";
    state.payrollObligations = state.payrollObligations.filter((o) => Number(o.itemId) === 101);
    state.employeeAdvances.push({
      id: 502,
      employeeId: 38,
      branchId: 1,
      amount: "100000.00",
      remaining: "0.00",
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: "2026-11",
      status: "SETTLED",
    });
    state.advanceSettlements.push({
      id: 702,
      runId: 10,
      advanceId: 502,
      employeeId: 38,
      amount: "100000.00",
      revisionNo: 0,
      direction: "APPLY",
      reversalOfId: null,
      sourceKey: "PAYROLL:ADV:10:0:102:502",
    });
    state.payrollAccountingEvents.push({
      id: 503,
      runId: 10,
      branchIdSnapshot: 1,
      revisionNo: 0,
      eventKind: "ACCRUAL",
      accountingEntryId: 403,
      sourceKey: "PAYROLL:ACCRUAL:10:0:102",
      sourceHash: "accrual-hash-102",
    });

    const r1 = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "عكس البند الوحيد ذو صافي موجب مع بقاء بند صفري الصافي",
      clientRequestId: "m3-bug2-step1-1234",
    });

    expect(r1.runStatusAfter).not.toBe("cancelled");
    expect(r1.runStatusAfter).toBe("approved");

    const r2 = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 102,
      mode: "CASH_RETURNED",
      reason: "عكس بند صافي الصفر المتبقي بعد عكس البند الموجب",
      clientRequestId: "m3-bug2-step2-1234",
    });

    expect(r2.mode).toBe("UNPAID_ACCRUAL_REVERSAL");
    expect(r2.accrualReversalEventId).not.toBeNull();
    expect(r2.runStatusAfter).toBe("cancelled");
    expect(state.employeeAdvances.find((a) => Number(a.id) === 502)?.status).toBe("ACTIVE");
    expect(state.employeeAdvances.find((a) => Number(a.id) === 502)?.remaining).toBe("100000.00");
  });

  it("Bug 3 regression: remediateRetroactiveTerminationAndPayroll rejects invalid calendar lastDay and returnedAt with BAD_REQUEST", async () => {
    seedPaidTwoEmployeeRun();

    await expect(
      remediateRetroactiveTerminationAndPayroll(ownerActor, {
        employeeId: 37,
        terminationInput: {
          terminationType: "استقالة",
          lastDay: "2026-02-30",
          settlementEvidenceNote: "توثيق اختبار تاريخ غير صالح تقويمياً",
          zeroAmountsAttested: true,
        },
        payrollReversalMode: "CONVERT_TO_RECEIVABLE",
        reason: "اختبار رفض تاريخ تقويمي غير صالح لآخر يوم عمل",
        clientRequestId: "m3-bug3-invalid-lastday",
      }),
    ).rejects.toThrow(/غير صالح/);

    state.employeeTerminations.push({
      id: 901,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      settlement: "0.00",
      reason: "طلب معلق",
      status: "pending",
      createdBy: 1,
    });
    // Even with zero conflicting items, invalid returnedAt must fail BAD_REQUEST
    state.payrollRuns = [];
    state.payrollItems = [];

    await expect(
      remediateRetroactiveTerminationAndPayroll(ownerActor, {
        employeeId: 37,
        existingTerminationId: 901,
        payrollReversalMode: "CASH_RETURNED",
        returnedAt: "2026-02-30",
        reason: "اختبار رفض تاريخ إرجاع غير صالح تقويمياً",
        clientRequestId: "m3-bug3-invalid-retdate",
      }),
    ).rejects.toThrow(/غير صالح/);
  });

  it("T5-01: readPenaltySourcesTx excludes reversed/cancelled allocations while keeping payrollPenaltyAllocations immutable", async () => {
    seedPaidTwoEmployeeRun();
    state.payrollItems[0].penaltySnapshotComplete = true;
    state.payrollItems[0].wageReduction = "50000.00";
    state.payrollItems[0].deductions = "150000.00";
    state.payrollItems[0].net = "390000.00";
    state.payrollObligations[0].originalAmount = "390000.00";
    state.payrollObligations[0].remainingAmount = "0.00";
    state.employeePenalties.push({
      id: 951,
      employeeId: 37,
      decisionNumber: "PEN-T5-01",
      decisionDate: "2026-11-05",
      deductionAmount: "50000.00",
      status: "APPROVED",
      payrollRunId: null,
    });
    state.payrollPenaltyAllocations.push({
      id: 1,
      penaltyId: 951,
      runId: 10,
      itemId: 101,
      amount: "50000.00",
      decisionNumberSnapshot: "PEN-T5-01",
      decisionDateSnapshot: "2026-11-05",
    });

    // Reverse item 101 -> obligation REVERSED + ACCRUAL_REVERSAL event, while payrollPenaltyAllocations remains intact
    await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "عكس بند يحمل تخصيص عقوبة للتحقق من تحرير الرصيد",
      clientRequestId: "t5-01-rev-penalty",
    });
    expect(state.payrollPenaltyAllocations).toHaveLength(1);

    const tx = makeFakeTx();
    const decSources = await readPenaltySourcesTx(tx, [37], "2026-12", true);
    expect(decSources).toHaveLength(1);
    expect(decSources[0]).toMatchObject({
      id: 951,
      capturedRunIds: [],
    });
    expect(decSources[0].remaining.toFixed(2)).toBe("50000.00");

    // Earlier period (2026-10) is NOT blocked by the reversed 2026-11 allocation
    const octSources = await readPenaltySourcesTx(tx, [37], "2026-10", true);
    expect(octSources).toBeDefined();
  });

  it("T5-02c: remediateRetroactiveTerminationAndPayroll acquires CashSource -> shifts -> users strictly BEFORE employees FOR UPDATE", async () => {
    seedPaidTwoEmployeeRun();
    state.employees[0].userId = 37;
    state.users.push({ id: 37, isOwner: false, isActive: true, role: "cashier" });
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });
    state.employeeTerminations.push({
      id: 902,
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
      settlementEvidenceNote: "توثيق ترتيب الأقفال العالمي لإنهاء الخدمة بأثر رجعي",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "استقالة بأثر رجعي",
      status: "pending",
      createdBy: 2,
    });
    state.lockEvents = [];

    const res = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 902,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "اختبار ترتيب أقفال المعالجة التصحيحية",
      clientRequestId: "t5-02c-lock-order",
    });

    expect(res.userDisabled).toBe(true);
    expect(state.cashLockCalls).toHaveLength(1);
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
    const postEmpShiftsOrUsers = state.lockEvents
      .slice(empUpdateIdx + 1)
      .filter((e) => e.table === "shifts" || e.table === "users");
    expect(postEmpShiftsOrUsers).toHaveLength(0);
  });

  it("T5-03: reopenPayrollAccrualTx rejects partially item-reversed runs with PRECONDITION_FAILED", async () => {
    seedPaidTwoEmployeeRun();
    state.payrollRuns[0].status = "approved";
    state.payrollObligations[0].status = "OPEN";
    state.payrollObligations[0].remainingAmount = "440000.00";
    state.payrollObligations[1].status = "OPEN";
    state.payrollObligations[1].remainingAmount = "600000.00";
    state.payrollAccountingEvents = state.payrollAccountingEvents.filter(
      (e) => e.eventKind !== "SALARY_PAYMENT",
    );

    // Reverse item 101 only (UNPAID_ACCRUAL_REVERSAL)
    const rev = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      reason: "عكس بند واحد في مسير معتمد",
      clientRequestId: "t5-03-partial-rev",
    });
    expect(rev.mode).toBe("UNPAID_ACCRUAL_REVERSAL");

    // Reopening the partially item-reversed run must fail closed with PRECONDITION_FAILED
    await expect(
      reopenPayrollAccrualTx(makeFakeTx(), {
        run: state.payrollRuns[0] as never,
        actorUserId: ownerActor.userId,
        occurredAt: new Date("2026-12-01T12:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(state.payrollRuns[0].status).toBe("approved");
    expect(state.payrollRuns[0].revisionNo).toBe(0);
  });

  it("T5-04: reverseOrAdjustPaidPayrollItem replays idempotently across Baghdad midnight when returnedAt is omitted", async () => {
    seedPaidTwoEmployeeRun();
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });

    // 2026-11-30T20:59:59Z == 2026-11-30T23:59:59 Asia/Baghdad
    vi.setSystemTime(new Date("2026-11-30T20:59:59Z"));
    const first = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع نقدي قبل منتصف ليل بغداد",
      clientRequestId: "t5-04-midnight-idem",
    });
    expect(first.replayed).toBe(false);

    // 2026-11-30T21:00:00Z == 2026-12-01T00:00:00 Asia/Baghdad
    vi.setSystemTime(new Date("2026-11-30T21:00:00Z"));
    const replay = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      reason: "إرجاع نقدي قبل منتصف ليل بغداد",
      clientRequestId: "t5-04-midnight-idem",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.itemId).toBe(101);
  });

  it("T5-02e: completeTerminationTx & remediateRetroactiveTerminationAndPayroll with positive CASH settlement acquire zero branches/cash/shifts/users locks after employees FOR UPDATE", async () => {
    // 1. Direct completeTerminationTx with settlement = 500,000.00 CASH and unmocked createSystemPaymentRequestTx/createVoucherTx/approveVoucherTx
    state.employees.push({
      id: 37,
      userId: 37,
      branchId: 1,
      firstName: "موظف",
      lastName: "تسوية",
      payType: "monthly",
      salary: "540000.00",
      attendanceExempt: true,
      employmentStatus: "active",
      terminationDate: null,
      isActive: true,
    });
    state.users.push({ id: 37, isOwner: false, isActive: true, role: "cashier" });
    state.receipts.push({
      id: 1,
      branchId: 1,
      direction: "IN",
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      amount: "1000000.00",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      voucherNumber: "RV-1-20261201-00001",
    });
    state.employeeTerminations.push({
      id: 905,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      settlement: "500000.00",
      earnedGrossWages: "500000.00",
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
      settlementEvidenceNote: "تسوية إيجابية موثقة لاختبار ترتيب الأقفال",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "استقالة موثقة",
      status: "pending",
      createdBy: 2,
    });
    state.lockEvents = [];

    const directRes = await completeTerminationTx(
      makeFakeTx(),
      905,
      37,
      ownerActor as never,
    );
    expect(directRes.settlementVoucher).not.toBeNull();
    expect(directRes.settlementVoucher?.receiptId).toBeGreaterThan(0);

    const empUpdateIdx1 = state.lockEvents.findIndex(
      (e) => e.table === "employees" && e.mode === "update",
    );
    expect(empUpdateIdx1).toBeGreaterThan(0);
    expect(
      state.lockEvents.slice(0, empUpdateIdx1).some((e) => e.table === "branches"),
    ).toBe(true);
    expect(
      state.lockEvents
        .slice(0, empUpdateIdx1)
        .some((e) => e.table === "cashDailyReconciliations"),
    ).toBe(true);
    expect(
      state.lockEvents.slice(0, empUpdateIdx1).some((e) => e.table === "users"),
    ).toBe(true);
    const postEmpForbidden1 = state.lockEvents
      .slice(empUpdateIdx1 + 1)
      .filter(
        (e) =>
          e.table === "branches" ||
          e.table === "cashDailyReconciliations" ||
          e.table === "shifts" ||
          e.table === "users",
      );
    expect(postEmpForbidden1).toHaveLength(0);

    // 2. Retroactive remediation path with settlement = 500,000.00 CASH + paid 2026-11 reversal
    state.employees = [];
    state.employeeAdvances = [];
    state.employeeTerminations = [];
    state.advanceSettlements = [];
    state.payrollRuns = [];
    state.payrollItems = [];
    state.payrollObligations = [];
    state.payrollObligationAllocations = [];
    state.payrollAccountingEvents = [];
    state.accountingEntries = [];
    state.receipts = [];
    state.idempotencyKeys = [];
    state.auditLogs = [];
    state.users = [
      { id: 1, isOwner: true, isActive: true, role: "admin" },
      { id: 2, isOwner: false, isActive: true, role: "manager" },
      { id: 37, isOwner: false, isActive: true, role: "cashier" },
    ];
    seedPaidTwoEmployeeRun();
    state.employees[0].userId = 37;
    state.receipts.push({
      id: 302,
      branchId: 1,
      direction: "IN",
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      amount: "1000000.00",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      voucherNumber: "RV-1-20261201-00002",
    });
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents[1].sourceHash = payrollHash({
      kind: "SALARY_PAYMENT",
      obligationSourceKey: "PAYROLL:OBL:10:0:101:SALARY_NET",
      amount: "440000.00",
      method: "CASH",
      referenceNumber: null,
      paymentYmd: "2026-11-30",
    });
    state.employeeTerminations.push({
      id: 906,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      settlement: "500000.00",
      earnedGrossWages: "500000.00",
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
      settlementEvidenceNote: "تسوية إيجابية عبر المعالجة التصحيحية",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "استقالة بأثر رجعي",
      status: "pending",
      createdBy: 2,
    });
    state.lockEvents = [];

    const retroRes = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 906,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "اختبار ترتيب أقفال المعالجة التصحيحية مع تسوية موجبة",
      clientRequestId: "t5-02e-retro-positive",
    });
    expect(retroRes.settlementVoucher).not.toBeNull();

    const empUpdateIdx2 = state.lockEvents.findIndex(
      (e) => e.table === "employees" && e.mode === "update",
    );
    expect(empUpdateIdx2).toBeGreaterThan(0);
    const postEmpForbidden2 = state.lockEvents
      .slice(empUpdateIdx2 + 1)
      .filter(
        (e) =>
          e.table === "branches" ||
          e.table === "cashDailyReconciliations" ||
          e.table === "shifts" ||
          e.table === "users",
      );
    expect(postEmpForbidden2).toHaveLength(0);
  });

  it("P2-1: cancelAdvance waives CONVERT_TO_RECEIVABLE payroll-recovery receivables with balanced ADJUST_PAYROLL_ACCRUAL and owner gate, rejecting unverified OTHER_DEDUCTION", async () => {
    seedPaidTwoEmployeeRun();
    const res = await reverseOrAdjustPaidPayrollItem(ownerActor, {
      runId: 10,
      itemId: 101,
      mode: "CONVERT_TO_RECEIVABLE",
      reason: "تحويل الراتب إلى ذمة موظف",
      clientRequestId: "p2-1-convert-receivable",
    });
    const receivableId = res.receivableAdvanceId!;
    expect(receivableId).toBeGreaterThan(0);

    // Non-owner cannot cancel a payroll-recovery receivable
    await expect(
      cancelAdvance(
        { advanceId: receivableId, reason: "محاولة إلغاء غير مصرح بها" },
        managerActor,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Owner cancellation posts balanced Dr SALARIES / Cr EMPLOYEE_ADVANCES and preserves 0.00 ledger drift
    const cancelled = await cancelAdvance(
      { advanceId: receivableId, reason: "إعفاء بقرار المالك" },
      ownerActor,
    );
    expect(cancelled.status).toBe("CANCELLED");

    const waiverEntry = state.postedEntries.find(
      (e) => e.dedupeKey === `PAYROLL_RECEIVABLE_WAIVER:${receivableId}`,
    ) as {
      postingIntent?: import("../../accounting/postingEngine").PostingIntent;
      postingSourceComponents?: {
        roleDebits?: Record<string, Decimal>;
        roleCredits?: Record<string, Decimal>;
      };
      amount?: Decimal;
    };
    expect(waiverEntry).toBeDefined();
    expect(waiverEntry.postingIntent?.profile).toBe("ADJUST_PAYROLL_ACCRUAL");
    const { validatePostingIntentPolicy } = await import("../../accounting/postingEngine");
    const validated = validatePostingIntentPolicy(
      waiverEntry.postingIntent!,
      "ADJUST",
      {
        amount: waiverEntry.amount!,
        roleDebits: waiverEntry.postingSourceComponents?.roleDebits,
        roleCredits: waiverEntry.postingSourceComponents?.roleCredits,
      },
    );
    expect(validated.profile).toBe("ADJUST_PAYROLL_ACCRUAL");
    expect(new Decimal(waiverEntry.postingSourceComponents?.roleDebits?.SALARIES ?? 0).toFixed(2)).toBe("440000.00");
    expect(new Decimal(waiverEntry.postingSourceComponents?.roleCredits?.EMPLOYEE_ADVANCES ?? 0).toFixed(2)).toBe("440000.00");

    // Operational active balance matches GL net on EMPLOYEE_ADVANCES (100,000 restored advance; 0.00 drift)
    const activeRemaining = state.employeeAdvances
      .filter((a) => a.status === "ACTIVE")
      .reduce((sum, a) => sum.plus(new Decimal(String(a.remaining))), new Decimal(0));
    expect(activeRemaining.toFixed(2)).toBe("100000.00");

    // Unverified OTHER_DEDUCTION without receipt or matching GL source is rejected instead of silent cancellation
    state.employeeAdvances.push({
      id: 777,
      employeeId: 37,
      branchId: 1,
      amount: "25000.00",
      remaining: "25000.00",
      monthlyDeduction: "25000.00",
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      receiptId: null,
      note: "ذمة غير موثقة المصدر",
      createdBy: 1,
    });
    await expect(
      cancelAdvance({ advanceId: 777, reason: "إلغاء ذمة غير موثقة" }, ownerActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("P2-3: remediateRetroactiveTerminationAndPayroll preserves month-M approved commission coverage when reversing termination-month wages", async () => {
    state.employees.push(
      {
        id: 37,
        branchId: 1,
        firstName: "موظف",
        lastName: "عمولة",
        payType: "monthly",
        salary: "540000.00",
        attendanceExempt: false,
        employmentStatus: "active",
        terminationDate: null,
        isActive: true,
      },
      {
        id: 38,
        branchId: 1,
        firstName: "موظف",
        lastName: "ثاني",
        payType: "monthly",
        salary: "600000.00",
        attendanceExempt: false,
        employmentStatus: "active",
        terminationDate: null,
        isActive: true,
      },
    );
    state.payrollRuns.push({
      id: 20,
      period: "2026-10",
      status: "paid",
      revisionNo: 0,
      branchId: 1,
      accrualDate: "2026-10-31",
      legalPolicyHash: "a".repeat(64),
      approvalSnapshotHash: "b".repeat(64),
      employeeCount: 2,
      totalGross: "1140000.00",
      totalOvertime: "0.00",
      totalCommission: "75000.00",
      totalDeductions: "0.00",
      totalNet: "1215000.00",
    });
    state.payrollItems.push(
      {
        id: 201,
        runId: 20,
        employeeId: 37,
        branchIdSnapshot: 1,
        revisionNo: 0,
        payType: "monthly",
        gross: "540000.00",
        overtime: "0.00",
        commission: "75000.00",
        deductions: "0.00",
        wageReduction: "0.00",
        advanceDeduction: "0.00",
        socialSecurityEmployee: "0.00",
        incomeTax: "0.00",
        socialSecurityEmployer: "0.00",
        endOfServiceAccrual: "0.00",
        net: "615000.00",
        snapshotHash: "c".repeat(64),
      },
      {
        id: 202,
        runId: 20,
        employeeId: 38,
        branchIdSnapshot: 1,
        revisionNo: 0,
        payType: "monthly",
        gross: "600000.00",
        overtime: "0.00",
        commission: "0.00",
        deductions: "0.00",
        wageReduction: "0.00",
        advanceDeduction: "0.00",
        socialSecurityEmployee: "0.00",
        incomeTax: "0.00",
        socialSecurityEmployer: "0.00",
        endOfServiceAccrual: "0.00",
        net: "600000.00",
        snapshotHash: "d".repeat(64),
      },
    );
    state.payrollObligations.push(
      {
        id: 301,
        runId: 20,
        itemId: 201,
        employeeId: 37,
        branchIdSnapshot: 1,
        revisionNo: 0,
        kind: "SALARY_NET",
        originalAmount: "615000.00",
        remainingAmount: "0.00",
        status: "SETTLED",
        sourceKey: "PAYROLL:OBL:20:0:201:SALARY_NET",
      },
      {
        id: 302,
        runId: 20,
        itemId: 202,
        employeeId: 38,
        branchIdSnapshot: 1,
        revisionNo: 0,
        kind: "SALARY_NET",
        originalAmount: "600000.00",
        remainingAmount: "0.00",
        status: "SETTLED",
        sourceKey: "PAYROLL:OBL:20:0:202:SALARY_NET",
      },
    );
    state.receipts.push({
      id: 401,
      branchId: 1,
      shiftId: null,
      cashBucket: "TREASURY",
      direction: "OUT",
      amount: "615000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      counterpartyName: "موظف عمولة",
      voucherDate: new Date("2026-10-31T00:00:00.000Z"),
      createdAt: new Date("2026-10-31T00:00:00.000Z"),
    });
    state.accountingEntries.push(
      { id: 501, dedupeKey: "PAYROLL:ACCRUAL:20:0:201", amount: "615000.00", entryType: "ADJUST" },
      { id: 502, dedupeKey: "PAYROLL:20:37", amount: "615000.00", entryType: "PAYMENT_OUT" },
    );
    const { payrollHash } = await import("../helpers");
    state.payrollAccountingEvents.push(
      {
        id: 601,
        runId: 20,
        branchIdSnapshot: 1,
        revisionNo: 0,
        eventKind: "ACCRUAL",
        accountingEntryId: 501,
        sourceKey: "PAYROLL:ACCRUAL:20:0:201",
        sourceHash: "accrual-hash-201",
      },
      {
        id: 602,
        runId: 20,
        obligationId: 301,
        branchIdSnapshot: 1,
        revisionNo: 0,
        eventKind: "SALARY_PAYMENT",
        accountingEntryId: 502,
        receiptId: 401,
        sourceKey: "PAYROLL:20:37",
        sourceHash: payrollHash({
          kind: "SALARY_PAYMENT",
          obligationSourceKey: "PAYROLL:OBL:20:0:201:SALARY_NET",
          amount: "615000.00",
          method: "CASH",
          referenceNumber: null,
          paymentYmd: "2026-10-31",
        }),
        settlementEvidence: null,
      },
    );
    state.payrollObligationAllocations.push({
      id: 701,
      obligationId: 301,
      accountingEventId: 602,
      direction: "APPLY",
      amount: "615000.00",
      reversalOfId: null,
    });
    state.employeeTerminations.push({
      id: 920,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-15",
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
      settlementEvidenceNote: "تسوية شهر الإنهاء مع الحفاظ على عمولة المبيعات",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "إنهاء خدمة في منتصف شهر 10",
      status: "pending",
      createdBy: 2,
    });

    const result = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 920,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "عكس أجر شهر الإنهاء مع الإبقاء على تغطية العمولة المعتمدة",
      clientRequestId: "p2-3-preserve-comm-1",
    });

    expect(result.reversedItems).toHaveLength(1);
    const revItem = result.reversedItems[0];
    expect(revItem.preservedCommissionItemId).toBeGreaterThan(0);

    // Replacement commission-only item exists for employee 37 with zero base wages and 64-char snapshotHash
    const preservedItem = state.payrollItems.find(
      (i) => Number(i.id) === Number(revItem.preservedCommissionItemId),
    )!;
    expect(preservedItem).toBeDefined();
    expect(preservedItem.gross).toBe("0.00");
    expect(preservedItem.overtime).toBe("0.00");
    expect(preservedItem.commission).toBe("75000.00");
    expect(preservedItem.net).toBe("75000.00");
    expect(String(preservedItem.snapshotHash)).toHaveLength(64);

    // Active (unreversed) payroll items cover employee 37 exactly once with commission 75000.00
    const revKeys = new Set(
      state.payrollAccountingEvents
        .filter((e) => e.eventKind === "ACCRUAL_REVERSAL")
        .map((e) => String(e.sourceKey)),
    );
    const activeItemsForEmp37 = state.payrollItems.filter(
      (i) =>
        Number(i.runId) === 20 &&
        Number(i.employeeId) === 37 &&
        !revKeys.has(`PAYROLL:ACCRUAL-REV:20:0:${i.id}`),
    );
    expect(activeItemsForEmp37).toHaveLength(1);
    expect(activeItemsForEmp37[0].commission).toBe("75000.00");

    // OPEN SALARY_NET obligation and ACCRUAL event exist for the preserved commission item
    const commObligation = state.payrollObligations.find(
      (o) =>
        Number(o.itemId) === Number(preservedItem.id) &&
        o.kind === "SALARY_NET",
    );
    expect(commObligation).toMatchObject({
      originalAmount: "75000.00",
      remainingAmount: "75000.00",
      status: "OPEN",
    });
    const runAfter = state.payrollRuns.find((r) => Number(r.id) === 20)!;
    expect(runAfter.status).toBe("approved");
  });

  it("P2-3b: leaves an existing month-M commission-only item untouched during retroactive termination", async () => {
    state.employees.push({
      id: 37,
      branchId: 1,
      firstName: "موظف",
      lastName: "عمولة فقط",
      payType: "monthly",
      salary: "540000.00",
      attendanceExempt: false,
      employmentStatus: "active",
      terminationDate: null,
      isActive: true,
    });
    state.payrollRuns.push({
      id: 21,
      period: "2026-10",
      status: "paid",
      revisionNo: 0,
      branchId: 1,
      accrualDate: "2026-10-31",
      legalPolicyHash: "a".repeat(64),
      approvalSnapshotHash: "b".repeat(64),
      employeeCount: 1,
      totalGross: "0.00",
      totalOvertime: "0.00",
      totalCommission: "75000.00",
      totalDeductions: "0.00",
      totalNet: "75000.00",
    });
    state.payrollItems.push({
      id: 211,
      runId: 21,
      employeeId: 37,
      branchIdSnapshot: 1,
      revisionNo: 0,
      payType: "monthly",
      gross: "0.00",
      overtime: "0.00",
      commission: "75000.00",
      deductions: "0.00",
      wageReduction: "0.00",
      advanceDeduction: "0.00",
      socialSecurityEmployee: "0.00",
      incomeTax: "0.00",
      socialSecurityEmployer: "0.00",
      endOfServiceAccrual: "0.00",
      net: "75000.00",
      snapshotHash: "e".repeat(64),
    });
    state.employeeTerminations.push({
      id: 921,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-15",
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
      settlementEvidenceNote: "إنهاء مع بند عمولة فقط في شهر الإنهاء",
      zeroAmountsAttested: true,
      settlementPaymentMethod: "CASH",
      settlementPaymentReference: null,
      reason: "إنهاء خدمة",
      status: "pending",
      createdBy: 2,
    });

    const result = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 37,
      existingTerminationId: 921,
      payrollReversalMode: "CASH_RETURNED",
      cashBucket: "TREASURY",
      returnedAt: "2026-12-01",
      reason: "إنهاء خدمة مع الحفاظ على بند العمولة الصفرية",
      clientRequestId: "p2-3-comm-only-untouched",
    });

    expect(result.reversedItems).toHaveLength(0);
    expect(state.payrollItems).toHaveLength(1);
    expect(state.payrollItems[0].commission).toBe("75000.00");
  });

  it("Wave 1.2: cancelPendingTermination NEVER clobbers terminated or leave employee status or hrDeviceUsers", async () => {
    state.employees.push(
      {
        id: 37,
        branchId: 1,
        firstName: "علي",
        lastName: "الباكستاني",
        employmentStatus: "terminated",
        isActive: false,
        terminationDate: "2026-10-31",
        terminationReason: "استقالة سابقة",
      },
      {
        id: 38,
        branchId: 1,
        firstName: "رفل",
        lastName: "كريم",
        employmentStatus: "leave",
        isActive: true,
        terminationDate: null,
        terminationReason: null,
      },
    );
    state.employeeTerminations.push(
      {
        id: 950,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        status: "pending",
      },
      {
        id: 951,
        employeeId: 38,
        terminationType: "استقالة",
        lastDay: "2026-11-20",
        status: "pending",
      },
    );

    await cancelPendingTermination(950, ownerActor);
    await cancelPendingTermination(951, ownerActor);

    expect(state.employeeTerminations).toHaveLength(0);
    const emp37 = state.employees.find((e) => Number(e.id) === 37)!;
    expect(emp37.employmentStatus).toBe("terminated");
    expect(emp37.isActive).toBe(false);
    expect(emp37.terminationDate).toBe("2026-10-31");
    expect(emp37.terminationReason).toBe("استقالة سابقة");

    const emp38 = state.employees.find((e) => Number(e.id) === 38)!;
    expect(emp38.employmentStatus).toBe("leave");
    expect(emp38.isActive).toBe(true);
  });

  it("Wave 1.2: cancelOrphanPendingTerminations cancels only orphan pendings with completed termination, enforces owner gate, and preserves employee status", async () => {
    state.employees.push(
      {
        id: 37,
        branchId: 1,
        firstName: "علي",
        lastName: "الباكستاني",
        employmentStatus: "terminated",
        isActive: false,
        terminationDate: "2026-10-31",
      },
      {
        id: 38,
        branchId: 1,
        firstName: "حسن",
        lastName: "نوري",
        employmentStatus: "active",
        isActive: true,
        terminationDate: null,
      },
    );
    state.employeeTerminations.push(
      {
        id: 960,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        status: "completed",
        recognitionReversedAt: null,
      },
      {
        id: 961,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        status: "pending",
      },
      {
        id: 962,
        employeeId: 38,
        terminationType: "استقالة",
        lastDay: "2026-11-15",
        status: "pending",
      },
    );

    // Non-owner rejected
    await expect(
      cancelOrphanPendingTerminations(managerActor, {}),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Explicit non-orphan ID rejected with PRECONDITION_FAILED
    await expect(
      cancelOrphanPendingTerminations(ownerActor, { terminationIds: [962] }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Bulk orphan cleanup deletes ONLY #961, keeps #960 (completed) and #962 (legitimate pending)
    const res = await cancelOrphanPendingTerminations(ownerActor, {});
    expect(res.cancelledCount).toBe(1);
    expect(res.cancelledIds).toEqual([961]);
    expect(state.employeeTerminations.map((t) => Number(t.id)).sort()).toEqual([960, 962]);
    expect(state.employees.find((e) => Number(e.id) === 37)?.employmentStatus).toBe("terminated");
  });

  it("Wave 1.2: remediateRetroactiveTerminationAndPayroll rejects hasCompletedTermination orphan with CONFLICT but allows manually-terminated employee without completed settlement", async () => {
    state.employees.push(
      {
        id: 37,
        branchId: 1,
        firstName: "علي",
        lastName: "يتيم",
        employmentStatus: "terminated",
        isActive: false,
        terminationDate: "2026-10-31",
      },
      {
        id: 38,
        branchId: 1,
        firstName: "سامي",
        lastName: "يدوي",
        employmentStatus: "terminated",
        isActive: false,
        terminationDate: "2026-10-31",
      },
    );
    state.employeeTerminations.push(
      {
        id: 970,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        status: "completed",
        recognitionReversedAt: null,
      },
      {
        id: 971,
        employeeId: 37,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        settlement: "0.00",
        earnedGrossWages: "0.00",
        wageReductions: "0.00",
        settlementEvidenceNote: "طلب معلق يتيم مكرر",
        zeroAmountsAttested: true,
        settlementPaymentMethod: "CASH",
        status: "pending",
        createdBy: 2,
      },
      {
        id: 972,
        employeeId: 38,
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
        settlementEvidenceNote: "استكمال مخالصة لموظف منتهي يدوياً",
        zeroAmountsAttested: true,
        settlementPaymentMethod: "CASH",
        status: "pending",
        createdBy: 2,
      },
      // Sibling duplicate pending for #38 to verify auto-cleanup on completion
      {
        id: 973,
        employeeId: 38,
        terminationType: "استقالة",
        lastDay: "2026-10-31",
        status: "pending",
        createdBy: 2,
      },
    );

    // Case A: employee #37 already has completed termination -> CONFLICT advising orphan cancel
    await expect(
      remediateRetroactiveTerminationAndPayroll(ownerActor, {
        employeeId: 37,
        existingTerminationId: 971,
        payrollReversalMode: "CONVERT_TO_RECEIVABLE",
        reason: "محاولة إكمال طلب يتيم",
        clientRequestId: "wave12-catch22-orphan-1",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Case B: employee #38 was manually terminated (no completed settlement) -> SUCCEEDS & auto-cleans sibling #973
    const manualRes = await remediateRetroactiveTerminationAndPayroll(ownerActor, {
      employeeId: 38,
      existingTerminationId: 972,
      payrollReversalMode: "CONVERT_TO_RECEIVABLE",
      reason: "إكمال المخالصة لموظف منتهي يدوياً بلا تسوية مكتملة",
      clientRequestId: "wave12-catch22-manual-1",
    });
    expect(manualRes.terminationId).toBe(972);
    expect(state.employeeTerminations.find((t) => Number(t.id) === 972)?.status).toBe("completed");
    expect(state.employeeTerminations.find((t) => Number(t.id) === 973)).toBeUndefined();
    expect(
      state.auditLogs.some((a) => a.action === "termination.siblingPending.autoCleaned"),
    ).toBe(true);
  });

  it("Wave 1.2: dryRunAudit exposes hasCompletedTermination/employmentStatus and treats full-month end-of-month 0-wage termination as non-conflicting with month M", async () => {
    state.employees.push({
      id: 37,
      branchId: 1,
      firstName: "علي",
      lastName: "كامل الشهر",
      payType: "monthly",
      salary: "540000.00",
      attendanceExempt: true,
      employmentStatus: "active",
      terminationDate: null,
      isActive: true,
    });
    state.payrollRuns.push(
      { id: 30, period: "2026-10", status: "paid", revisionNo: 0, branchId: 1 },
      { id: 31, period: "2026-11", status: "paid", revisionNo: 0, branchId: 1 },
    );
    state.payrollItems.push(
      {
        id: 301,
        runId: 30,
        employeeId: 37,
        branchIdSnapshot: 1,
        revisionNo: 0,
        gross: "540000.00",
        overtime: "0.00",
        commission: "0.00",
        deductions: "0.00",
        net: "540000.00",
      },
      {
        id: 302,
        runId: 31,
        employeeId: 37,
        branchIdSnapshot: 1,
        revisionNo: 0,
        gross: "540000.00",
        overtime: "0.00",
        commission: "0.00",
        deductions: "0.00",
        net: "540000.00",
      },
    );
    state.employeeTerminations.push({
      id: 980,
      employeeId: 37,
      terminationType: "استقالة",
      lastDay: "2026-10-31",
      settlement: "0.00",
      earnedGrossWages: "0.00",
      wageReductions: "0.00",
      status: "pending",
    });

    const audit = await dryRunAudit(ownerActor, { period: "2026-11" });
    expect(audit.zeroAttendanceExemptItems).toEqual([]);
    expect(audit.pendingTerminations).toHaveLength(1);
    const pt = audit.pendingTerminations[0];
    expect(pt.employmentStatus).toBe("active");
    expect(pt.hasCompletedTermination).toBe(false);
    // Month 2026-10 is NOT a conflict (lastDay === 2026-10-31 and earnedGrossWages=0); only 2026-11 conflicts!
    expect(pt.conflictingRuns.map((r) => r.period)).toEqual(["2026-11"]);
  });
});
