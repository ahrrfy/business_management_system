import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { hasUnclosedAttendancePunch } from "@shared/attendanceHours";
import { appErrorMessage } from "@shared/errors";
import {
  attendance,
  employeePenalties,
  employees,
  hrAttendancePunches,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { expandSpans, periodAccrualDate } from "./helpers";

/**
 * SP-03: فحص سلطوي مباشر من قاعدة البيانات للبصمات المفتوحة (دخول بلا انصراف أو بصمة جهاز غير مطوية)
 * خلال نافذة عمل الموظف في الشهر (مع استثناء أيام الإيقاف المؤقت عن العمل)، بدلاً من الاعتماد الهش على نص الملاحظة.
 */
export async function assertNoOpenAttendanceForEmployeesTx(
  tx: Tx,
  employeeIds: number[],
  period: string,
  whatMessage: string,
): Promise<void> {
  const uniqueIds = Array.from(
    new Set(employeeIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)),
  ).sort((a, b) => a - b);
  if (uniqueIds.length === 0) return;

  const periodStart = `${period}-01`;
  const periodEnd = periodAccrualDate(period);

  const [empRows, suspRows, attRows, rawOpenPunch] = await Promise.all([
    tx
      .select({
        id: employees.id,
        hireDate: employees.hireDate,
        terminationDate: employees.terminationDate,
        attendanceExempt: employees.attendanceExempt,
      })
      .from(employees)
      .where(inArray(employees.id, uniqueIds)),
    tx
      .select({
        employeeId: employeePenalties.employeeId,
        suspensionFrom: employeePenalties.suspensionFrom,
        suspensionTo: employeePenalties.suspensionTo,
      })
      .from(employeePenalties)
      .where(
        and(
          inArray(employeePenalties.employeeId, uniqueIds),
          eq(employeePenalties.penaltyType, "SUSPENSION"),
          inArray(employeePenalties.status, ["APPROVED", "APPLIED"]),
          isNotNull(employeePenalties.suspensionFrom),
          isNotNull(employeePenalties.suspensionTo),
          sql`${employeePenalties.suspensionFrom} <= ${periodEnd}`,
          sql`${employeePenalties.suspensionTo} >= ${periodStart}`,
        ),
      )
      .orderBy(asc(employeePenalties.id)),
    tx
      .select({
        employeeId: attendance.employeeId,
        date: attendance.attendanceDate,
        status: attendance.status,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        needsReview: attendance.needsReview,
        reviewReason: attendance.reviewReason,
        notes: attendance.notes,
      })
      .from(attendance)
      .where(
        and(
          inArray(attendance.employeeId, uniqueIds),
          sql`DATE_FORMAT(${attendance.attendanceDate}, '%Y-%m') = ${period}`,
          inArray(attendance.status, ["PRESENT", "LATE"]),
        ),
      ),
    tx
      .select({
        id: hrAttendancePunches.id,
        employeeId: hrAttendancePunches.employeeId,
      })
      .from(hrAttendancePunches)
      .innerJoin(employees, eq(hrAttendancePunches.employeeId, employees.id))
      .where(
        and(
          inArray(hrAttendancePunches.employeeId, uniqueIds),
          eq(employees.attendanceExempt, false),
          isNull(hrAttendancePunches.processedAt),
          sql`${hrAttendancePunches.punchAt} LIKE ${`${period}%`}`,
        ),
      )
      .limit(1),
  ]);

  const exemptEmpIds = new Set<number>();
  const empWindowById = new Map<number, { start: string; end: string }>();
  for (const e of empRows) {
    if (e.attendanceExempt) {
      exemptEmpIds.add(Number(e.id));
      continue;
    }
    const hireStr = e.hireDate ? String(e.hireDate).slice(0, 10) : null;
    const termStr = e.terminationDate
      ? String(e.terminationDate).slice(0, 10)
      : null;
    empWindowById.set(Number(e.id), {
      start: hireStr && hireStr > periodStart ? hireStr : periodStart,
      end: termStr && termStr < periodEnd ? termStr : periodEnd,
    });
  }

  const suspSpansByEmp = new Map<number, Array<{ from: string; to: string }>>();
  for (const sr of suspRows) {
    if (!sr.suspensionFrom || !sr.suspensionTo) continue;
    const empId = Number(sr.employeeId);
    const list = suspSpansByEmp.get(empId) ?? [];
    list.push({
      from: String(sr.suspensionFrom).slice(0, 10),
      to: String(sr.suspensionTo).slice(0, 10),
    });
    suspSpansByEmp.set(empId, list);
  }

  for (const r of attRows) {
    const empId = Number(r.employeeId);
    if (exemptEmpIds.has(empId)) continue;
    const ymd = String(r.date).slice(0, 10);
    const win = empWindowById.get(empId) ?? { start: periodStart, end: periodEnd };
    if (ymd < win.start || ymd > win.end) continue;
    const suspDates = expandSpans(
      suspSpansByEmp.get(empId) ?? [],
      periodStart,
      periodEnd,
    );
    if (suspDates.has(ymd)) continue;
    if (hasUnclosedAttendancePunch(r)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: whatMessage,
          why: `لوجود بصمات حضور مفتوحة (دخول بلا انصراف) لم تُحسم بعد للموظف #${empId} بتاريخ ${ymd}`,
          doThis: "صحّح أوقات الانصراف في سجل الحضور وأعد توليد المسودة أولاً.",
        }),
      });
    }
  }

  if (
    rawOpenPunch.length > 0 &&
    rawOpenPunch[0]?.employeeId != null &&
    !exemptEmpIds.has(Number(rawOpenPunch[0].employeeId))
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: whatMessage,
        why: `لوجود بصمات جهاز خام غير مطوية في شهر ${period} للموظف #${rawOpenPunch[0].employeeId}`,
        doThis: "أتمّ طيّ ومراجعة بصمات الحضور وأعد توليد المسودة أولاً.",
      }),
    });
  }
}
