import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  fullEmployeeName,
  type PayrollPreflightReadiness,
  type PayrollPreflightTerminatedInDraft,
} from "@shared/hr";
import {
  employees,
  employeeTerminations,
  payrollItems,
  payrollRuns,
} from "../../../drizzle/schema";
import { canCrossBranches, resolveActorBranchId } from "../../lib/branchAuthority";
import {
  listPendingAdvanceReceiptsForPeriodTx,
  listUnmaterializedLoanRequestsForPeriodTx,
} from "../advances";
import { money } from "../money";
import { type Actor, withTx } from "../tx";
import { assertPeriod, periodAccrualDate } from "./helpers";
import {
  findZeroAttendanceExemptEmployeesTx,
  listPendingTerminationsForPeriodTx,
  type ZeroAttendanceCandidateEmployee,
} from "./readinessChecks";

export async function getPayrollPreflightReadiness(
  period: string,
  actor: Actor,
): Promise<PayrollPreflightReadiness> {
  const p = assertPeriod(period);
  const periodEndYmd = periodAccrualDate(p);
  const monthStart = `${p}-01`;
  const branchId = canCrossBranches(actor)
    ? null
    : resolveActorBranchId({
        user: {
          ...actor,
          branchId:
            actor.branchId != null && actor.branchId > 0
              ? actor.branchId
              : null,
        },
      });

  return withTx(async (tx) => {
    const pendingLoanRequests = await listUnmaterializedLoanRequestsForPeriodTx(
      tx,
      p,
      { branchId },
    );
    const linkedReceiptIds = new Set(
      pendingLoanRequests
        .map((r) => r.receiptId)
        .filter((rid): rid is number => rid != null),
    );
    const pendingAdvanceReceipts = (
      await listPendingAdvanceReceiptsForPeriodTx(tx, p, { branchId })
    ).filter((r) => !linkedReceiptIds.has(r.receiptId));

    const [draftRun] = await tx
      .select({ id: payrollRuns.id, revisionNo: payrollRuns.revisionNo })
      .from(payrollRuns)
      .where(and(eq(payrollRuns.period, p), eq(payrollRuns.status, "draft")))
      .limit(1);

    let pendingTerminations;
    let exemptCandidates: ZeroAttendanceCandidateEmployee[];
    const terminatedInDraftEmployees: PayrollPreflightTerminatedInDraft[] = [];

    if (draftRun) {
      const draftItems = await tx
        .select({
          gross: payrollItems.gross,
          overtime: payrollItems.overtime,
          id: employees.id,
          payType: employees.payType,
          salary: employees.salary,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          hireDate: employees.hireDate,
          terminationDate: employees.terminationDate,
          employmentStatus: employees.employmentStatus,
          workSchedule: employees.workSchedule,
          dayRates: employees.dayRates,
          attendanceExempt: employees.attendanceExempt,
        })
        .from(payrollItems)
        .innerJoin(employees, eq(payrollItems.employeeId, employees.id))
        .where(
          and(
            eq(payrollItems.runId, Number(draftRun.id)),
            eq(payrollItems.revisionNo, Number(draftRun.revisionNo)),
            branchId != null ? eq(employees.branchId, branchId) : undefined,
          ),
        );
      for (const item of draftItems) {
        if (!(money(item.gross).gt(0) || money(item.overtime).gt(0))) continue;
        const termDate =
          (item.terminationDate as unknown) instanceof Date
            ? (item.terminationDate as unknown as Date).toISOString().slice(0, 10)
            : item.terminationDate != null
              ? String(item.terminationDate).slice(0, 10)
              : null;
        const isStaleTerminated =
          (item.employmentStatus === "terminated" && !termDate) ||
          (termDate != null && termDate < monthStart);
        if (isStaleTerminated) {
          terminatedInDraftEmployees.push({
            employeeId: Number(item.id),
            employeeName: fullEmployeeName(item),
            terminationDate: termDate,
          });
        }
      }
      const staleTerminatedIds = new Set(
        terminatedInDraftEmployees.map((e) => e.employeeId),
      );
      const draftEmployeeIds = draftItems.map((item) => Number(item.id));
      pendingTerminations = await listPendingTerminationsForPeriodTx(
        tx,
        periodEndYmd,
        { employeeIds: draftEmployeeIds, branchId },
      );
      exemptCandidates = draftItems.filter(
        (item) =>
          money(item.gross).gt(0) && !staleTerminatedIds.has(Number(item.id)),
      );
    } else {
      pendingTerminations = await listPendingTerminationsForPeriodTx(
        tx,
        periodEndYmd,
        { branchId },
      );
      const covered = await tx
        .select({ employeeId: employeeTerminations.employeeId })
        .from(employeeTerminations)
        .where(
          and(
            eq(employeeTerminations.status, "completed"),
            isNotNull(employeeTerminations.recognizedAt),
            isNull(employeeTerminations.recognitionReversedAt),
            sql`DATE_FORMAT(${employeeTerminations.lastDay}, '%Y-%m') = ${p}`,
          ),
        );
      const coveredIds = new Set(covered.map((row) => Number(row.employeeId)));
      const eligible = await tx
        .select({
          id: employees.id,
          payType: employees.payType,
          salary: employees.salary,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          hireDate: employees.hireDate,
          terminationDate: employees.terminationDate,
          employmentStatus: employees.employmentStatus,
          workSchedule: employees.workSchedule,
          dayRates: employees.dayRates,
          attendanceExempt: employees.attendanceExempt,
        })
        .from(employees)
        .where(
          and(
            eq(employees.payType, "monthly"),
            eq(employees.attendanceExempt, true),
            sql`(${employees.hireDate} IS NULL OR ${employees.hireDate} <= ${periodEndYmd})`,
            sql`(${employees.terminationDate} IS NULL OR ${employees.terminationDate} >= ${monthStart})`,
            sql`(${employees.employmentStatus} <> 'terminated' OR ${employees.terminationDate} IS NOT NULL)`,
            branchId != null ? eq(employees.branchId, branchId) : undefined,
          ),
        );
      exemptCandidates = eligible.filter(
        (employee) => !coveredIds.has(Number(employee.id)),
      );
    }

    const zeroAttendanceExemptEmployees =
      await findZeroAttendanceExemptEmployeesTx(tx, p, exemptCandidates);

    return {
      period: p,
      pendingLoanRequests,
      pendingAdvanceReceipts,
      pendingTerminations,
      zeroAttendanceExemptEmployees,
      terminatedInDraftEmployees,
      hasBlockers:
        pendingLoanRequests.length > 0 ||
        pendingAdvanceReceipts.length > 0 ||
        pendingTerminations.length > 0 ||
        zeroAttendanceExemptEmployees.length > 0 ||
        terminatedInDraftEmployees.length > 0,
    };
  });
}
