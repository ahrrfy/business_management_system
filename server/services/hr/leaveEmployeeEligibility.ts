import { and, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName, type HrWorkSchedule } from "@shared/hr";
import { employees } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { requireDb } from "../tx";

export async function lockLeaveEligibleEmployeeTx(tx: Tx, employeeId: number) {
  const [emp] = await tx
    .select({
      id: employees.id,
      branchId: employees.branchId,
      employmentStatus: employees.employmentStatus,
      workSchedule: employees.workSchedule,
    })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .for("update")
    .limit(1);
  if (!emp) return null;
  if (emp.employmentStatus === "terminated") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تسجيل اجازة لموظف منتهي الخدمة",
        why: "حالة التوظيف الحالية للموظف هي منتهي الخدمة ولا تقبل طلبات اجازة جديدة",
        doThis: "اختر موظفا على راس العمل او اعد تفعيل خدمة الموظف رسميا اولا",
      }),
    });
  }
  return {
    id: emp.id,
    branchId: emp.branchId,
    workSchedule: emp.workSchedule,
  };
}

export async function queryLeaveEligibleEmployeeBalances(scopedBranchId?: number | null) {
  const db = requireDb();
  const rows = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      employmentStatus: employees.employmentStatus,
      workSchedule: employees.workSchedule,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      department: employees.department,
      annualLeaveBalance: employees.annualLeaveBalance,
      sickLeaveBalance: employees.sickLeaveBalance,
    })
    .from(employees)
    .where(
      and(
        eq(employees.isActive, true),
        inArray(employees.employmentStatus, ["active", "leave"]),
        scopedBranchId != null ? eq(employees.branchId, scopedBranchId) : undefined,
      ),
    )
    .orderBy(employees.firstName);

  return rows.map((r) => ({
    id: r.id,
    name: fullEmployeeName(r),
    position: r.position,
    employmentStatus: r.employmentStatus,
    workSchedule:
      r.workSchedule && typeof r.workSchedule === "object"
        ? (r.workSchedule as HrWorkSchedule)
        : null,
    colorTag: r.colorTag,
    photoUrl: r.photoUrl,
    department: r.department,
    annualLeaveBalance: Number(r.annualLeaveBalance ?? 0),
    sickLeaveBalance: Number(r.sickLeaveBalance ?? 0),
  }));
}
