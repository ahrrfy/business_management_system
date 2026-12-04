import { TRPCError } from "@trpc/server";
import { and, eq, inArray, or } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  auditLogs,
  employeeContracts,
  employeePromotions,
  employees,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { baghdadToday } from "../businessDay";
import {
  WAGE_FIELD_LABELS,
  wageProfileDiff,
  wageProfileOf,
  type WageProfile,
} from "./wageProfile";
import { findAttendanceCorrection, HISTORICAL_ATTENDANCE_CORRECTION, type AttendanceCorrectionEvidence } from "./payrollHistoricalAttendanceCorrection";

export type PayrollWageRow = Pick<
  typeof employees.$inferSelect,
  | "id"
  | "payType"
  | "salary"
  | "allowances"
  | "workSchedule"
  | "dayRates"
  | "attendanceExempt"
> & {
  hireDate?: string | Date | null;
};
type WageKey = keyof WageProfile;
const WAGE_KEYS: WageKey[] = [
  "payType",
  "salary",
  "allowances",
  "workSchedule",
  "dayRates",
  "attendanceExempt",
];
type Event = {
  day: string;
  id: number;
  source: "contract" | "promotion" | "admin";
  values: Partial<WageProfile>;
  before?: Partial<WageProfile>;
  end?: string | null;
  applied?: boolean;
  pending?: boolean;
};
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
function object(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function contractId(value: unknown): string | undefined {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^[1-9]\d*$/.test(value))
  )
    return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
}
function profile(value: unknown): WageProfile | undefined {
  const row = object(value);
  if (!row || !WAGE_KEYS.every((key) => Object.hasOwn(row, key)))
    return undefined;
  return wageProfileOf(row);
}
function missing(employeeId: number, asOf: string, field: string): never {
  const label =
    WAGE_FIELD_LABELS[field as WageKey] ??
    (field === "contract interval" ? "تواريخ العقد" : "بصمة أجر الترقية");
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: appErrorMessage({
      what: `تعذّر إثبات أساس أجر الموظف #${employeeId} للفترة ${asOf.slice(0, 7)}`,
      why: `السجل التاريخي للحقل (${label}) ناقص أو متعارض مع الأجر المطبق ولا يسمح باحتساب أجر سابق موثوق`,
      doThis:
        "راجع العقود والترقيات وتغييرات الأجر المعتمدة وأكمل دليل الأساس التاريخي قبل توليد المسيّر",
    }),
  });
}
function latest(
  events: Event[],
  field: WageKey,
  employeeId: number,
  asOf: string,
) {
  const sorted = events
    .filter((event) => Object.hasOwn(event.values, field))
    .sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
  for (let i = 1; i < sorted.length; i++) {
    if (
      sorted[i].day === sorted[i - 1].day &&
      sorted[i].source !== sorted[i - 1].source &&
      !same(sorted[i].values[field], sorted[i - 1].values[field])
    )
      missing(employeeId, asOf, field);
  }
  return sorted;
}

/** Project only fields displaced by a proven later applied event. Never rewrites employees. */
export async function projectPayrollWageBasisTx<T extends PayrollWageRow>(
  tx: Tx,
  rows: T[],
  asOf: string,
): Promise<Array<T & { payrollAttendanceCorrection?: AttendanceCorrectionEvidence }>> {
  if (!rows.length) return rows;
  const ids = rows.map((row) => row.id);
  const contracts = await tx
    .select()
    .from(employeeContracts)
    .where(inArray(employeeContracts.employeeId, ids));
  const promotions = await tx
    .select()
    .from(employeePromotions)
    .where(
      and(
        inArray(employeePromotions.employeeId, ids),
        eq(employeePromotions.status, "approved"),
      ),
    );
  const contractIds = contracts.map((row) => String(row.id));
  const audits = await tx
    .select()
    .from(auditLogs)
    .where(
      or(
        and(
          eq(auditLogs.action, "employee.update"),
          eq(auditLogs.entityType, "employee"),
          inArray(auditLogs.entityId, ids.map(String)),
        ),
        and(
          eq(auditLogs.action, HISTORICAL_ATTENDANCE_CORRECTION),
          eq(auditLogs.entityType, "payrollAttendanceExemption"),
          inArray(auditLogs.entityId, ids.map(String)),
        ),
        ...(contractIds.length
          ? [
              and(
                inArray(auditLogs.action, [
                  "employeeContract.activate",
                  "employeeContract.terminate",
                ]),
                inArray(auditLogs.entityId, contractIds),
              ),
            ]
          : []),
      ),
    )
    .orderBy(auditLogs.id);
  const activation = new Map(
    audits
      .filter((row) => row.action === "employeeContract.activate")
      .map((row) => [row.entityId, row]),
  );
  const knownContracts = new Map(
    contracts.map((contract) => [String(contract.id), contract]),
  );
  const cancelled = new Set<string>();
  for (const audit of audits.filter(
    (row) => row.action === "employeeContract.terminate",
  )) {
    const parentId = contractId(audit.entityId);
    const parent = parentId == null ? undefined : knownContracts.get(parentId);
    const value = object(audit.newValue);
    if (!parent || !parentId || value?.status !== "TERMINATED") continue;
    if (value.mode === "CANCEL_SCHEDULED") cancelled.add(parentId);
    if (!Array.isArray(value.cancelledPendingContractIds)) continue;
    for (const candidate of value.cancelledPendingContractIds) {
      const id = contractId(candidate);
      const child = id == null ? undefined : knownContracts.get(id);
      if (
        id &&
        id !== parentId &&
        child?.employeeId === parent.employeeId &&
        child.status === "TERMINATED"
      )
        cancelled.add(id);
    }
  }

  return rows.map((row) => {
    const correction = findAttendanceCorrection(audits, row.id, asOf.slice(0, 7));
    const events: Event[] = [];
    for (const c of contracts.filter(
      (c) =>
        c.employeeId === row.id &&
        c.approvedById != null &&
        c.approvedAt != null &&
        !cancelled.has(String(c.id)) &&
        (c.status !== "DRAFT" ||
          (asOf < `${baghdadToday().slice(0, 7)}-01` &&
            c.startDate <= asOf &&
            (c.endDate == null || c.endDate >= asOf))),
    )) {
      if (c.endDate != null && c.endDate < c.startDate) {
        if (
          c.startDate > asOf &&
          (c.status === "ACTIVE" || c.status === "RENEWED")
        )
          missing(row.id, asOf, "contract interval");
        continue;
      }
      const values: Partial<WageProfile> = {};
      if (c.basicSalary != null) values.salary = c.basicSalary;
      if (c.allowances != null) values.allowances = c.allowances;
      const proof = activation.get(String(c.id));
      const before = profile(object(proof?.oldValue)?.wage);
      events.push({
        day: c.startDate,
        end: c.endDate,
        id: c.id,
        source: "contract",
        values,
        before,
        applied:
          proof != null ||
          c.status === "ACTIVE" ||
          c.status === "EXPIRED" ||
          c.status === "RENEWED" ||
          c.status === "TERMINATED",
        pending: c.status === "DRAFT",
      });
    }
    for (const p of promotions.filter(
      (p) => p.employeeId === row.id && p.appliedAt != null,
    )) {
      const from = profile(p.fromWage);
      const to = profile(p.toWage);
      const values: Partial<WageProfile> = {};
      if (to) {
        for (const key of from ? wageProfileDiff(from, to) : WAGE_KEYS)
          Object.assign(values, { [key]: to[key] });
      } else if (p.toWage != null) {
        if (p.effectiveDate > asOf) missing(row.id, asOf, "promotion snapshot");
        continue;
      } else if (p.toSalary != null) values.salary = p.toSalary;
      events.push({
        day: p.effectiveDate,
        id: p.id,
        source: "promotion",
        values,
      });
    }
    for (const a of audits.filter(
      (a) => a.action === "employee.update" && a.entityId === String(row.id),
    )) {
      const after = profile(object(a.newValue)?.wage);
      const before = profile(a.oldValue);
      if (!after) continue;
      const values: Partial<WageProfile> = {};
      for (const key of before ? wageProfileDiff(before, after) : WAGE_KEYS)
        Object.assign(values, { [key]: after[key] });
      events.push({
        day: baghdadToday(a.createdAt),
        id: a.id,
        source: "admin",
        values,
        before,
      });
    }

    const current = wageProfileOf(row);
    const patch: Record<string, unknown> = {};
    for (const field of WAGE_KEYS) {
      const future = latest(
        events.filter(
          (event) =>
            event.day > asOf && (event.source !== "contract" || event.applied),
        ),
        field,
        row.id,
        asOf,
      );
      const pending = events.some(
        (event) => event.pending && Object.hasOwn(event.values, field),
      );
      if (!future.length && !pending) {
        if (field === "attendanceExempt" && correction) missing(row.id, asOf, field);
        continue;
      }
      const anchors = latest(
        events.filter(
          (event) =>
            event.day <= asOf &&
            (event.source !== "contract" ||
              event.end == null ||
              event.end >= asOf),
        ),
        field,
        row.id,
        asOf,
      );
      const firstFuture = future[0];
      const attestedCorrectionBridgesFirstFuture =
        anchors.length === 0 &&
        field === "attendanceExempt" &&
        correction != null &&
        firstFuture?.source === "admin" &&
        firstFuture.id === correction.sourceAuditId &&
        firstFuture.before != null &&
        Object.hasOwn(firstFuture.before, field) &&
        future.every((event) => event.source !== "promotion");
      if (!anchors.length && !attestedCorrectionBridgesFirstFuture)
        missing(row.id, asOf, field);
      const basis = anchors.length
        ? anchors.at(-1)!.values[field]
        : firstFuture!.before![field];
      let expected = basis;
      if (anchors.at(-1)?.pending && future.length) {
        const before = future[0].before;
        if (!before || !Object.hasOwn(before, field))
          missing(row.id, asOf, field);
        expected = before[field];
      }
      for (const event of future) {
        if (
          (event.source === "contract" || event.source === "admin") &&
          !event.before
        )
          missing(row.id, asOf, field);
        if (event.before && !same(event.before[field], expected))
          missing(row.id, asOf, field);
        expected = event.values[field];
      }
      if (future.length && !same(expected, current[field]))
        missing(row.id, asOf, field);
      if (field === "attendanceExempt" && correction) {
        if ((patch.payType ?? current.payType) !== "monthly" || anchors.length || firstFuture?.source !== "admin" || firstFuture.id !== correction.sourceAuditId)
          missing(row.id, asOf, field);
        patch[field] = true;
      } else patch[field] = basis;
    }
    return { ...row, ...patch, ...(correction ? { payrollAttendanceCorrection: correction } : {}) } as T & { payrollAttendanceCorrection?: AttendanceCorrectionEvidence };
  });
}

export interface IntraMonthWageSegment<T extends PayrollWageRow = PayrollWageRow> {
  from: string;
  to: string;
  employee: T & { payrollAttendanceCorrection?: AttendanceCorrectionEvidence };
}

function shiftIsoDay(ymd: string, deltaDays: number): string {
  const ms = Date.parse(`${ymd}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function resolveEmployeeWageOnDate<T extends PayrollWageRow>(
  segments: ReadonlyArray<IntraMonthWageSegment<T>> | undefined,
  dateYmd: string,
): (T & { payrollAttendanceCorrection?: AttendanceCorrectionEvidence }) | undefined {
  if (!segments || segments.length === 0) return undefined;
  const hit = segments.find((seg) => dateYmd >= seg.from && dateYmd <= seg.to);
  if (hit) return hit.employee;
  if (dateYmd < segments[0]!.from) return segments[0]!.employee;
  return segments[segments.length - 1]!.employee;
}

/**
 * SP-04: يقسم الشهر إلى شرائح أجرية زمنية متصلة داخل [periodStart, periodEnd] متى دخل عقد عمل جديد
 * أو ترقية معتمدة حيز السريان وسط الشهر (day > periodStart && day <= periodEnd)، دون المساس بالتدقيق
 * الصارم لـ projectPayrollWageBasisTx عند نهاية الشهر.
 */
export async function projectIntraMonthWageSegmentsTx<T extends PayrollWageRow>(
  tx: Tx,
  rows: T[],
  periodStart: string,
  periodEnd: string,
): Promise<{
  projectedEndRows: Array<T & { payrollAttendanceCorrection?: AttendanceCorrectionEvidence }>;
  segmentsByEmployee: Map<number, Array<IntraMonthWageSegment<T>>>;
}> {
  const projectedEndRows = await projectPayrollWageBasisTx(tx, rows, periodEnd);
  const segmentsByEmployee = new Map<number, Array<IntraMonthWageSegment<T>>>();
  if (!rows.length) {
    return { projectedEndRows, segmentsByEmployee };
  }

  const ids = rows.map((r) => r.id);
  const contracts = await tx
    .select()
    .from(employeeContracts)
    .where(inArray(employeeContracts.employeeId, ids));
  const promotions = await tx
    .select()
    .from(employeePromotions)
    .where(
      and(
        inArray(employeePromotions.employeeId, ids),
        eq(employeePromotions.status, "approved"),
      ),
    );
  const contractIds = contracts.map((row) => String(row.id));
  const audits = await tx
    .select()
    .from(auditLogs)
    .where(
      or(
        and(
          eq(auditLogs.action, "employee.update"),
          eq(auditLogs.entityType, "employee"),
          inArray(auditLogs.entityId, ids.map(String)),
        ),
        ...(contractIds.length
          ? [
              and(
                inArray(auditLogs.action, [
                  "employeeContract.activate",
                  "employeeContract.terminate",
                ]),
                inArray(auditLogs.entityId, contractIds),
              ),
            ]
          : []),
      ),
    )
    .orderBy(auditLogs.id);

  const activation = new Map(
    audits
      .filter((row) => row.action === "employeeContract.activate")
      .map((row) => [row.entityId, row]),
  );
  const knownContracts = new Map(
    contracts.map((contract) => [String(contract.id), contract]),
  );
  const cancelled = new Set<string>();
  for (const audit of audits.filter(
    (row) => row.action === "employeeContract.terminate",
  )) {
    const parentId = contractId(audit.entityId);
    const parent = parentId == null ? undefined : knownContracts.get(parentId);
    const value = object(audit.newValue);
    if (!parent || !parentId || value?.status !== "TERMINATED") continue;
    if (value.mode === "CANCEL_SCHEDULED") cancelled.add(parentId);
    if (!Array.isArray(value.cancelledPendingContractIds)) continue;
    for (const candidate of value.cancelledPendingContractIds) {
      const id = contractId(candidate);
      const child = id == null ? undefined : knownContracts.get(id);
      if (
        id &&
        id !== parentId &&
        child?.employeeId === parent.employeeId &&
        child.status === "TERMINATED"
      ) {
        cancelled.add(id);
      }
    }
  }

  for (const endRow of projectedEndRows) {
    const events: Event[] = [];
    for (const c of contracts.filter(
      (c) =>
        c.employeeId === endRow.id &&
        c.approvedById != null &&
        c.approvedAt != null &&
        !cancelled.has(String(c.id)) &&
        c.status !== "DRAFT",
    )) {
      if (c.endDate != null && c.endDate < c.startDate) continue;
      const values: Partial<WageProfile> = {};
      if (c.basicSalary != null) values.salary = c.basicSalary;
      if (c.allowances != null) values.allowances = c.allowances;
      const proof = activation.get(String(c.id));
      const before = profile(object(proof?.oldValue)?.wage);
      events.push({
        day: c.startDate,
        end: c.endDate,
        id: c.id,
        source: "contract",
        values,
        before,
        applied:
          proof != null ||
          c.status === "ACTIVE" ||
          c.status === "EXPIRED" ||
          c.status === "RENEWED" ||
          c.status === "TERMINATED",
      });
    }
    for (const p of promotions.filter(
      (p) => p.employeeId === endRow.id && p.appliedAt != null,
    )) {
      const from = profile(p.fromWage);
      const to = profile(p.toWage);
      const values: Partial<WageProfile> = {};
      if (to) {
        for (const key of from ? wageProfileDiff(from, to) : WAGE_KEYS) {
          Object.assign(values, { [key]: to[key] });
        }
      } else if (p.toSalary != null) {
        values.salary = p.toSalary;
      }
      const before: Partial<WageProfile> | undefined =
        from ??
        (p.fromSalary != null ? { salary: String(p.fromSalary) } : undefined);
      events.push({
        day: p.effectiveDate,
        id: p.id,
        source: "promotion",
        values,
        before,
        applied: true,
      });
    }
    for (const a of audits.filter(
      (a) => a.action === "employee.update" && a.entityId === String(endRow.id),
    )) {
      const after = profile(object(a.newValue)?.wage);
      const before = profile(a.oldValue);
      if (!after) continue;
      const values: Partial<WageProfile> = {};
      for (const key of before ? wageProfileDiff(before, after) : WAGE_KEYS) {
        Object.assign(values, { [key]: after[key] });
      }
      events.push({
        day: baghdadToday(a.createdAt),
        id: a.id,
        source: "admin",
        values,
        before,
        applied: true,
      });
    }

    const empHireYmd = endRow.hireDate
      ? String(endRow.hireDate).slice(0, 10)
      : null;
    const effectiveWindowStart =
      empHireYmd && empHireYmd > periodStart
        ? empHireYmd <= periodEnd
          ? empHireYmd
          : periodEnd
        : periodStart;

    const intraEvents = events
      .filter(
        (ev) =>
          (ev.source === "contract" || ev.source === "promotion") &&
          ev.applied !== false &&
          ev.day > effectiveWindowStart &&
          ev.day <= periodEnd &&
          Object.keys(ev.values).length > 0,
      )
      .sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);

    if (intraEvents.length === 0) {
      segmentsByEmployee.set(endRow.id, [
        { from: effectiveWindowStart, to: periodEnd, employee: endRow },
      ]);
      continue;
    }

    const cutDays = Array.from(new Set(intraEvents.map((ev) => ev.day))).sort();
    const rawRanges: Array<{ from: string; to: string }> = [];
    let cursor = effectiveWindowStart;
    for (const cut of cutDays) {
      const prevEnd = shiftIsoDay(cut, -1);
      if (prevEnd >= cursor) {
        rawRanges.push({ from: cursor, to: prevEnd });
      }
      cursor = cut;
    }
    rawRanges.push({ from: cursor, to: periodEnd });

    const builtSegments: Array<IntraMonthWageSegment<T>> = new Array(
      rawRanges.length,
    );
    builtSegments[rawRanges.length - 1] = {
      from: rawRanges[rawRanges.length - 1]!.from,
      to: rawRanges[rawRanges.length - 1]!.to,
      employee: endRow,
    };

    for (let idx = rawRanges.length - 2; idx >= 0; idx--) {
      const range = rawRanges[idx]!;
      const nextCutDay = rawRanges[idx + 1]!.from;
      const nextSegProfile = wageProfileOf(builtSegments[idx + 1]!.employee);
      const steppedProfile: Record<string, unknown> = { ...nextSegProfile };

      const dayEvents = intraEvents
        .filter((ev) => ev.day === nextCutDay)
        .sort((a, b) => b.id - a.id);

      for (const ev of dayEvents) {
        for (const field of WAGE_KEYS) {
          if (!Object.hasOwn(ev.values, field)) continue;
          const priorAnchors = events
            .filter(
              (cand) =>
                cand.applied !== false &&
                cand.day <= range.to &&
                Object.hasOwn(cand.values, field) &&
                (cand.source !== "contract" ||
                  cand.end == null ||
                  cand.end >= range.to),
            )
            .sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
          if (priorAnchors.length > 0) {
            steppedProfile[field] = priorAnchors.at(-1)!.values[field];
          } else if (ev.before && Object.hasOwn(ev.before, field)) {
            steppedProfile[field] = ev.before[field];
          } else {
            missing(endRow.id, range.to, field);
          }
        }
      }

      builtSegments[idx] = {
        from: range.from,
        to: range.to,
        employee: {
          ...endRow,
          ...(steppedProfile as unknown as WageProfile),
        },
      };
    }

    segmentsByEmployee.set(endRow.id, builtSegments);
  }

  return { projectedEndRows, segmentsByEmployee };
}
