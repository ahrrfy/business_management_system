import Decimal from "decimal.js";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  fullEmployeeName,
  type PayrollPreflightPendingTermination,
  type PayrollPreflightZeroAttendanceExempt,
} from "@shared/hr";
import {
  employees,
  employeeTerminations,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";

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

/**
 * Product decision (A2): Biometric-exempt fixed-salary employees (`attendanceExempt = true`)
 * must NEVER be flagged as absent or blocked in payroll preflight, payroll approval, or HR remediation.
 * Kept exported as a no-op returning `[]` for backward-compatible caller & API shapes.
 */
export async function findZeroAttendanceExemptEmployeesTx(
  _tx: Tx,
  _period: string,
  _employeesList: ReadonlyArray<ZeroAttendanceCandidateEmployee>,
  _preloaded?: PreloadedZeroAttendanceContext,
): Promise<PayrollPreflightZeroAttendanceExempt[]> {
  return [];
}
