import Decimal from "decimal.js";
import { and, asc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { hasUnclosedAttendancePunch } from "@shared/attendanceHours";
import {
  fullEmployeeName,
  type PayrollPreflightPendingTermination,
  type PayrollPreflightZeroAttendanceExempt,
} from "@shared/hr";
import {
  attendance,
  employees,
  employeeTerminations,
  hrAttendanceSettings,
  leaveRequests,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  computeAttendancePay,
  DEFAULT_WORK_SCHEDULE,
  type WorkSchedule,
} from "../hr/attendancePay";
import { money } from "../money";
import { expandSpans, periodAccrualDate } from "./helpers";

export interface ZeroAttendanceCandidateEmployee {
  id: number;
  payType: string;
  salary: string | number | null;
  firstName: string | null;
  fatherName?: string | null;
  grandfatherName?: string | null;
  lastName: string | null;
  hireDate: string | Date | null;
  terminationDate: string | Date | null;
  employmentStatus?: string | null;
  workSchedule: unknown;
  dayRates: unknown;
  attendanceExempt: boolean | number | null;
}

export interface PreloadedZeroAttendanceContext {
  attendancePayEnabled: boolean;
  payFrom: string | null;
  maxDailyHours: number;
  dailyAttendance: Map<number, Map<string, Decimal>>;
  openAttendance: Map<number, Set<string>>;
  paidLeaveSpans: Map<number, Array<{ from: string; to: string }>>;
  unpaidLeaveSpans: Map<number, Array<{ from: string; to: string }>>;
}

function toYmd(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : null;
}

export async function listPendingTerminationsForPeriodTx(
  tx: Tx,
  periodEndYmd: string,
  options?: {
    employeeIds?: number[];
    branchId?: number | null;
    lockShare?: boolean;
    employeesAlreadyLocked?: boolean;
  },
): Promise<PayrollPreflightPendingTermination[]> {
  if (options?.employeeIds && options.employeeIds.length === 0) {
    return [];
  }
  const uniqueEmployeeIds = options?.employeeIds
    ? Array.from(new Set(options.employeeIds.map(Number))).sort((a, b) => a - b)
    : undefined;
  const monthStart = `${periodEndYmd.slice(0, 7)}-01`;
  const empConds = [
    sql`(${employees.hireDate} IS NULL OR ${employees.hireDate} <= ${periodEndYmd})`,
    sql`(${employees.terminationDate} IS NULL OR ${employees.terminationDate} >= ${monthStart})`,
    sql`(${employees.employmentStatus} <> 'terminated' OR ${employees.terminationDate} IS NOT NULL)`,
    options?.branchId != null
      ? eq(employees.branchId, options.branchId)
      : undefined,
    uniqueEmployeeIds && uniqueEmployeeIds.length > 0
      ? inArray(employees.id, uniqueEmployeeIds)
      : undefined,
  ].filter(Boolean);

  // Lock employees in ascending id order BEFORE employeeTerminations (matching
  // completeTerminationTx's employees -> employeeTerminations lock order).
  // Never join employees inside a locking employeeTerminations query.
  const empQuery = tx
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
    })
    .from(employees)
    .where(and(...empConds))
    .orderBy(asc(employees.id));

  const eligibleEmployees =
    options?.lockShare && !options?.employeesAlreadyLocked
      ? await empQuery.for("share")
      : await empQuery;
  if (eligibleEmployees.length === 0) {
    return [];
  }

  const empMap = new Map(
    eligibleEmployees.map((emp) => [Number(emp.id), emp]),
  );
  const eligibleEmployeeIds = Array.from(empMap.keys()).sort((a, b) => a - b);

  const termQuery = tx
    .select({
      terminationId: employeeTerminations.id,
      employeeId: employeeTerminations.employeeId,
      lastDay: employeeTerminations.lastDay,
    })
    .from(employeeTerminations)
    .where(
      and(
        eq(employeeTerminations.status, "pending"),
        lte(employeeTerminations.lastDay, periodEndYmd),
        inArray(employeeTerminations.employeeId, eligibleEmployeeIds),
      ),
    )
    .orderBy(asc(employeeTerminations.employeeId), asc(employeeTerminations.id));

  const rows = options?.lockShare ? await termQuery.for("share") : await termQuery;
  return rows.map((row) => {
    const emp = empMap.get(Number(row.employeeId));
    return {
      terminationId: Number(row.terminationId),
      employeeId: Number(row.employeeId),
      employeeName: emp ? fullEmployeeName(emp) : `#${row.employeeId}`,
      lastDay: String(row.lastDay).slice(0, 10),
    };
  });
}

export async function findZeroAttendanceExemptEmployeesTx(
  tx: Tx,
  period: string,
  employeesList: ReadonlyArray<ZeroAttendanceCandidateEmployee>,
  preloaded?: PreloadedZeroAttendanceContext,
): Promise<PayrollPreflightZeroAttendanceExempt[]> {
  const exemptCandidates = employeesList.filter(
    (e) =>
      e.payType === "monthly" &&
      Boolean(e.attendanceExempt) &&
      !(e.employmentStatus === "terminated" && !e.terminationDate),
  );
  if (exemptCandidates.length === 0) return [];

  let attendancePayEnabled: boolean;
  let payFrom: string | null;
  let maxDailyHours: number;

  if (preloaded) {
    attendancePayEnabled = preloaded.attendancePayEnabled;
    payFrom = preloaded.payFrom;
    maxDailyHours = preloaded.maxDailyHours;
  } else {
    const [attSettings] = await tx
      .select()
      .from(hrAttendanceSettings)
      .where(eq(hrAttendanceSettings.id, 1))
      .limit(1);
    attendancePayEnabled = !!attSettings?.attendancePayEnabled;
    payFrom = attSettings?.attendancePayFrom
      ? String(attSettings.attendancePayFrom).slice(0, 10)
      : null;
    maxDailyHours = Number(attSettings?.maxDailyHours ?? 12);
  }

  if (!attendancePayEnabled) return [];

  const monthStart = `${period}-01`;
  const periodEndYmd = periodAccrualDate(period);
  const exemptIds = Array.from(
    new Set(exemptCandidates.map((e) => Number(e.id))),
  );

  let dailyAttendance = preloaded?.dailyAttendance;
  let openAttendance = preloaded?.openAttendance;
  let paidLeaveSpans = preloaded?.paidLeaveSpans;
  let unpaidLeaveSpans = preloaded?.unpaidLeaveSpans;

  if (
    !dailyAttendance ||
    !openAttendance ||
    !paidLeaveSpans ||
    !unpaidLeaveSpans
  ) {
    dailyAttendance = new Map<number, Map<string, Decimal>>();
    openAttendance = new Map<number, Set<string>>();
    paidLeaveSpans = new Map<number, Array<{ from: string; to: string }>>();
    unpaidLeaveSpans = new Map<number, Array<{ from: string; to: string }>>();

    const attRows = await tx
      .select({
        employeeId: attendance.employeeId,
        date: attendance.attendanceDate,
        status: attendance.status,
        hours: attendance.hours,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        needsReview: attendance.needsReview,
        reviewReason: attendance.reviewReason,
        notes: attendance.notes,
      })
      .from(attendance)
      .where(
        and(
          inArray(attendance.employeeId, exemptIds),
          sql`DATE_FORMAT(${attendance.attendanceDate}, '%Y-%m') = ${period}`,
          inArray(attendance.status, ["PRESENT", "LATE", "LEAVE"]),
        ),
      );

    for (const r of attRows) {
      const k = Number(r.employeeId);
      const ymd = String(r.date).slice(0, 10);
      if (r.status === "LEAVE") {
        const arr = paidLeaveSpans.get(k) ?? [];
        arr.push({ from: ymd, to: ymd });
        paidLeaveSpans.set(k, arr);
        continue;
      }
      const m = dailyAttendance.get(k) ?? new Map<string, Decimal>();
      m.set(ymd, money(r.hours ?? 0));
      dailyAttendance.set(k, m);
      if (hasUnclosedAttendancePunch(r)) {
        const o = openAttendance.get(k) ?? new Set<string>();
        o.add(ymd);
        openAttendance.set(k, o);
      }
    }

    const leaveRows = await tx
      .select({
        employeeId: leaveRequests.employeeId,
        paid: leaveRequests.paid,
        fromDate: leaveRequests.fromDate,
        toDate: leaveRequests.toDate,
      })
      .from(leaveRequests)
      .where(
        and(
          inArray(leaveRequests.employeeId, exemptIds),
          ne(leaveRequests.leaveType, "LEAVE_ENCASHMENT"),
          eq(leaveRequests.status, "approved"),
          sql`${leaveRequests.fromDate} <= ${periodEndYmd} AND ${leaveRequests.toDate} >= ${monthStart}`,
        ),
      );

    for (const r of leaveRows) {
      const k = Number(r.employeeId);
      const span = {
        from: String(r.fromDate).slice(0, 10),
        to: String(r.toDate).slice(0, 10),
      };
      if (r.paid) {
        const arr = paidLeaveSpans.get(k) ?? [];
        arr.push(span);
        paidLeaveSpans.set(k, arr);
      } else {
        const arr = unpaidLeaveSpans.get(k) ?? [];
        arr.push(span);
        unpaidLeaveSpans.set(k, arr);
      }
    }
  }

  const flagged: PayrollPreflightZeroAttendanceExempt[] = [];
  for (const e of exemptCandidates) {
    const empId = Number(e.id);
    const hireDate = toYmd(e.hireDate);
    const termDate = toYmd(e.terminationDate);
    const employmentStart =
      hireDate && hireDate > monthStart ? hireDate : monthStart;
    const employmentEnd =
      termDate && termDate < periodEndYmd ? termDate : periodEndYmd;

    const pay = computeAttendancePay({
      salary: money(e.salary ?? 0),
      employmentStart,
      employmentEnd,
      schedule:
        e.workSchedule && typeof e.workSchedule === "object"
          ? (e.workSchedule as WorkSchedule)
          : DEFAULT_WORK_SCHEDULE,
      dayRates:
        e.dayRates && typeof e.dayRates === "object"
          ? (e.dayRates as Record<string, number>)
          : null,
      payType: e.payType,
      attendedHoursByDate: dailyAttendance.get(empId) ?? new Map(),
      openDates: openAttendance.get(empId) ?? new Set(),
      paidLeaveDates: expandSpans(
        paidLeaveSpans.get(empId) ?? [],
        employmentStart,
        employmentEnd,
      ),
      unpaidLeaveDates: expandSpans(
        unpaidLeaveSpans.get(empId) ?? [],
        employmentStart,
        employmentEnd,
      ),
      payFrom,
      monthStart,
      monthEnd: periodEndYmd,
      maxDailyHours,
    });

    if (
      Number(pay.payableHours) - Number(pay.shortMonthHours) === 0 &&
      Number(pay.restWorkedHours) === 0 &&
      pay.absentDays > 0 &&
      pay.openDays === 0
    ) {
      flagged.push({
        employeeId: empId,
        employeeName: fullEmployeeName(e),
        scheduledHours: pay.scheduledHours,
        absentDays: pay.absentDays,
      });
    }
  }

  return flagged;
}
