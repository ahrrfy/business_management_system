import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { baghdadCurrentMonth } from "@shared/hr";
import Decimal from "decimal.js";
import { auditLogs, employees } from "../../../drizzle/schema";
import { logAuditTx } from "../auditService";
import { recordIdempotencyKey } from "../idempotency";
import { isDupEntry } from "@shared/errorMap.ar";
import { withTx, type Actor, type MaybeScopedActor } from "../tx";
import { round2 } from "../money";

export interface AccrueMonthlyLeaveResult {
  month: string;
  employeesAccrued: number;
  daysPerEmployee: string;
  totalDaysAccrued: string;
  missingHireDateCount: number;
  missingHireDateEmployeeIds: number[];
}

/**
 * احتساب وتدوير رصيد الإجازات السنوية الشهري لجميع الموظفين المستحقين
 * وفق المادة 67 من قانون العمل العراقي رقم 37 لسنة 2015:
 * الفرق بين الاستحقاق التراكمي المقرب للشهر الحالي والسابق يحفظ 20 يوماً في السنة.
 */
export async function accrueMonthlyLeave(
  arg1: string | MaybeScopedActor,
  arg2?: MaybeScopedActor | { month: string },
): Promise<AccrueMonthlyLeaveResult> {
  let month: string;
  let actor: MaybeScopedActor;

  if (typeof arg1 === "string") {
    month = arg1;
    actor = arg2 as MaybeScopedActor;
  } else {
    actor = arg1;
    month = (arg2 as { month: string }).month;
  }

  const monthRegex = /^\d{4}-(0[1-9]|1[0-2])$/;
  if (!monthRegex.test(month)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "صيغة الشهر غير صالحة",
        why: `الشهر المدخل (${month}) لا يطابق الصيغة المطلوبة YYYY-MM`,
        doThis: "حدد شهرا صالحا مثل 2026-09",
      }),
    });
  }
  const currentMonth = baghdadCurrentMonth();
  if (month > currentMonth) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن تدوير اجازات لشهر مستقبلي",
        why: `شهر الاستحقاق المطلوب (${month}) يقع بعد الشهر الجاري بتوقيت بغداد (${currentMonth})`,
        doThis: `اختر الشهر الجاري (${currentMonth}) او شهرا سابقا انقضى فعليا`,
      }),
    });
  }

  return withTx(async (tx) => {
    // 1. فحص عدم التكرار الذري عبر جدول idempotencyKeys الفريد لمنع الازدواج تحت التزامن
    try {
      await recordIdempotencyKey(tx, "leave.accrueMonth", month, 0, month);
    } catch (err) {
      if (isDupEntry(err)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تم احتساب إجازات هذا الشهر مسبقاً",
            why: `تم تدوير واحتساب رصيد الإجازات السنوية لشهر (${month}) بالفعل`,
            doThis: "لا يمكن إعادة احتساب نفس الشهر مرتين منعاً لازدواج أرصدة الإجازات",
          }),
        });
      }
      throw err;
    }

    // 2. فحص التوافق التاريخي مع سجل التدقيق للشهور السابقة
    const [existing] = await tx
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, "leave.accrueMonth"),
          eq(auditLogs.entityId, month),
        ),
      )
      .limit(1)
      .for("update");

    if (existing) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تم احتساب إجازات هذا الشهر مسبقاً",
          why: `تم تدوير واحتساب رصيد الإجازات السنوية لشهر (${month}) بالفعل ومسجّل في سجل التدقيق #${existing.id}`,
          doThis: "لا يمكن إعادة احتساب نفس الشهر مرتين منعاً لازدواج أرصدة الإجازات",
        }),
      });
    }

    // 3. تحديد آخر يوم في الشهر لفحص تاريخ التعيين
    const [yearStr, monthStr] = month.split("-");
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10);
    const accrualDays = round2(new Decimal(20).mul(monthNum).div(12))
      .minus(round2(new Decimal(20).mul(monthNum - 1).div(12)));
    const lastDayNum = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const monthLastDay = `${month}-${String(lastDayNum).padStart(2, "0")}`;

    // 4. جلب وقفل الموظفين المستحقين النشطين
    // الشروط: employmentStatus = 'active' AND isActive = true AND hireDate <= monthLastDay
    const eligibleEmployees = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        hireDate: employees.hireDate,
        annualLeaveBalance: employees.annualLeaveBalance,
      })
      .from(employees)
      .where(
        and(
          inArray(employees.employmentStatus, ["active", "leave"]),
          eq(employees.isActive, true),
          or(isNull(employees.hireDate), lte(employees.hireDate, monthLastDay)),
        ),
      )
      .for("update");

    if (eligibleEmployees.length > 0) {
      await tx
        .update(employees)
        .set({
          annualLeaveBalance: sql`COALESCE(${employees.annualLeaveBalance}, 0) + ${accrualDays.toFixed(2)}`,
        })
        .where(
          inArray(employees.id, eligibleEmployees.map(employee => employee.id)),
        );
    }

    const totalDaysAccrued = accrualDays.mul(eligibleEmployees.length);
    const missingHireDateEmployeeIds = eligibleEmployees
      .filter((e) => !e.hireDate)
      .map((e) => Number(e.id));

    await logAuditTx(
      tx,
      { userId: actor?.userId ?? null, branchId: actor?.branchId ?? null },
      {
        action: "leave.accrueMonth",
        entityType: "leaveAccrual",
        entityId: month,
        newValue: {
          month,
          employeesAccrued: eligibleEmployees.length,
          daysPerEmployee: accrualDays.toString(),
          totalDaysAccrued: totalDaysAccrued.toString(),
          employeeIds: eligibleEmployees.map((e) => e.id),
          missingHireDateCount: missingHireDateEmployeeIds.length,
          missingHireDateEmployeeIds,
        },
      },
    );

    return {
      month,
      employeesAccrued: eligibleEmployees.length,
      daysPerEmployee: accrualDays.toString(),
      totalDaysAccrued: totalDaysAccrued.toString(),
      missingHireDateCount: missingHireDateEmployeeIds.length,
      missingHireDateEmployeeIds,
    };
  });
}
