import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { commissionRuns, employees } from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { loadEligible } from "./engine";
import {
  getDigitalCommissionPayoutHold,
  digitalCommissionPayoutHoldMessage,
  type DigitalCommissionPayoutHold,
} from "./digitalReconciliation";

export interface CommissionPayrollReadiness {
  digitalPayoutHold?: DigitalCommissionPayoutHold | null;
  required: boolean;
  eligibleEmployeeCount: number;
  /** عدد الموظفين النشطين (غير المفصولين) الذين يحتاجون احتساب/اعتماد عمولاتهم. */
  activeEligibleCount: number;
  /** عدد الموظفين المفصولين ضمن القائمة — لا يجوز أن يحظروا مسيّر رواتب بقية الموظفين أبداً. */
  terminatedOnlyCount: number;
  runId: number | null;
  status: "draft" | "approved" | null;
  ready: boolean;
  /** من احتسب التشغيلة — لا يجوز أن يعتمد طلبها (فصل مهام)، تُستهلَك لبانر الرواتب الاستباقي. */
  runCreatedBy: number | null;
  /** مسيّر الرواتب الذي التقط هذه التشغيلة المعتمدة فعلياً، إن وُجد. */
  capturedPayrollRunId: number | null;
}

async function commissionPayrollReadiness(
  runner: DB | Tx,
  period: string,
  lock: boolean,
): Promise<CommissionPayrollReadiness> {
  let query = runner
    .select({
      id: commissionRuns.id,
      period: commissionRuns.period,
      computedAt: commissionRuns.computedAt,
      status: commissionRuns.status,
      createdBy: commissionRuns.createdBy,
      payrollRunId: commissionRuns.payrollRunId,
    })
    .from(commissionRuns)
    .where(eq(commissionRuns.period, period))
    .limit(1);
  const rows = lock ? await query.for("update") : await query;
  const run = rows[0] ?? null;
  const eligible = await loadEligible(runner, period);

  // ضمان عدم تعطل الرواتب بسبب موظفين مفصولين فقط (قرار المالك: لا تضارب بين العمولات وسريان الرواتب).
  let activeEligibleCount = 0;
  let terminatedOnlyCount = 0;
  if (eligible.length > 0) {
    const empStatuses = await runner
      .select({ id: employees.id, status: employees.employmentStatus })
      .from(employees)
      .where(
        and(
          inArray(
            employees.id,
            eligible.map((e) => e.employeeId),
          ),
        ),
      );
    const statusById = new Map(empStatuses.map((s) => [Number(s.id), s.status]));
    for (const e of eligible) {
      if (statusById.get(e.employeeId) === "terminated") terminatedOnlyCount++;
      else activeEligibleCount++;
    }
  }

  const required = activeEligibleCount > 0;
  const digitalPayoutHold = run
    ? await getDigitalCommissionPayoutHold(runner, run)
    : null;
  return {
    digitalPayoutHold,
    required,
    eligibleEmployeeCount: eligible.length,
    activeEligibleCount,
    terminatedOnlyCount,
    runId: run == null ? null : Number(run.id),
    status: run?.status ?? null,
    ready: !digitalPayoutHold && (!required || run?.status === "approved"),
    runCreatedBy: run?.createdBy == null ? null : Number(run.createdBy),
    capturedPayrollRunId:
      run?.payrollRunId == null ? null : Number(run.payrollRunId),
  };
}

/** وسم محفوظ في ملاحظات مسيّر الرواتب يثبت قرار المالك الصريح بتأجيل العمولات وصرف الرواتب الأساسية منفصلة. */
export const OWNER_DEFERRED_COMMISSIONS_MARKER = "[COMMISSIONS_DEFERRED_BY_OWNER]";

/** قراءة بلا قفل لتقرير جاهزية إقفال الشهر. */
export function getCommissionPayrollReadiness(runner: DB | Tx, period: string) {
  return commissionPayrollReadiness(runner, period, false);
}

/**
 * يُستدعى بعد قفل payrollRuns وقبل اعتماد/دفع المسيّر. قفل period الفريد يمنع سباق
 * إنشاء تشغيلة عمولة بعد عبور الحارس، ويحافظ على payroll → commission كترتيب ثابت.
 */
export async function assertCommissionArtifactReadyForPayrollTx(
  tx: Tx,
  period: string,
  options?: { allowUnapprovedCommissionsForOwner?: boolean },
) {
  const readiness = await commissionPayrollReadiness(tx, period, true);
  if (readiness.digitalPayoutHold) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: digitalCommissionPayoutHoldMessage(period),
    });
  }
  if (!readiness.ready && !options?.allowUnapprovedCommissionsForOwner) {
    const state = readiness.status == null ? "مفقودة" : "مسودة غير معتمدة";
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        `تشغيلة عمولات ${period} ${state} مع وجود ${readiness.activeEligibleCount} موظف نشط ذي خطة فعالة؛ ` +
        "احتسبها واعتمدها، أو استمر بصرف الرواتب الأساسية منفصلة عن العمولات باعتماد المالك.",
    });
  }
  return readiness;
}
