import { TRPCError } from "@trpc/server";
import { and, eq, gt, inArray } from "drizzle-orm";
import {
  commissionRunLines,
  commissionRuns,
  employees,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { loadEligible } from "./engine";
import {
  getDigitalCommissionPayoutHold,
  digitalCommissionPayoutHoldMessage,
  type DigitalCommissionPayoutHold,
} from "./digitalReconciliation";
import {
  getStandaloneDisbursedLinesMap,
} from "./disbursement";
import { OWNER_DEFERRED_COMMISSIONS_MARKER } from "./period";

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
  /** هل صُرفت كافة العمولات الموجبة لهذه التشغيلة عبر مسار صرف العمولات المستقل؟ */
  standaloneDisbursed?: boolean;
  standaloneDisbursedLineCount?: number;
  positiveLineCount?: number;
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
      notes: commissionRuns.notes,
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
  const activeEligibleIds: number[] = [];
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
      else {
        activeEligibleCount++;
        activeEligibleIds.push(Number(e.employeeId));
      }
    }
  }

  let standaloneDisbursed = false;
  let standaloneDisbursedLineCount = 0;
  let positiveLineCount = 0;
  if (run && run.status === "approved" && run.payrollRunId == null) {
    const posLines = await runner
      .select({ id: commissionRunLines.id })
      .from(commissionRunLines)
      .where(
        and(
          eq(commissionRunLines.runId, Number(run.id)),
          gt(commissionRunLines.commissionAmount, "0"),
        ),
      );
    positiveLineCount = posLines.length;
    const paidMap = await getStandaloneDisbursedLinesMap(runner, Number(run.id));
    standaloneDisbursedLineCount = posLines.filter((l) =>
      paidMap.has(Number(l.id)),
    ).length;
    standaloneDisbursed =
      positiveLineCount > 0 &&
      standaloneDisbursedLineCount >= positiveLineCount;
  }

  const required = activeEligibleCount > 0;
  const rawDigitalPayoutHold = run
    ? await getDigitalCommissionPayoutHold(runner, run)
    : null;
  const digitalPayoutHold = standaloneDisbursed ? null : rawDigitalPayoutHold;
  let coversAllActiveEligible = true;
  if (
    run &&
    run.status === "approved" &&
    required &&
    !standaloneDisbursed &&
    !digitalPayoutHold
  ) {
    const runLineEmps = await runner
      .select({ employeeId: commissionRunLines.employeeId })
      .from(commissionRunLines)
      .where(eq(commissionRunLines.runId, Number(run.id)));
    const coveredSet = new Set(runLineEmps.map((r) => Number(r.employeeId)));
    coversAllActiveEligible = activeEligibleIds.every((eid) =>
      coveredSet.has(eid),
    );
  }
  return {
    digitalPayoutHold,
    required,
    eligibleEmployeeCount: eligible.length,
    activeEligibleCount,
    terminatedOnlyCount,
    runId: run == null ? null : Number(run.id),
    status: run?.status ?? null,
    ready:
      standaloneDisbursed ||
      (!digitalPayoutHold &&
        (!required || (run?.status === "approved" && coversAllActiveEligible))),
    runCreatedBy: run?.createdBy == null ? null : Number(run.createdBy),
    capturedPayrollRunId:
      run?.payrollRunId == null ? null : Number(run.payrollRunId),
    standaloneDisbursed,
    standaloneDisbursedLineCount,
    positiveLineCount,
  };
}

export { OWNER_DEFERRED_COMMISSIONS_MARKER };

/** قراءة بلا قفل لتقرير جاهزية إقفال الشهر. */
export function getCommissionPayrollReadiness(runner: DB | Tx, period: string) {
  return commissionPayrollReadiness(runner, period, false);
}

/**
 * يُستدعى بعد قفل payrollRuns وقبل اعتماد/دفع المسيّر. قفل period الفريد يمنع سباق
 * إنشاء تشغيلة عمولة بعد عبور الحارس، ويحافظ على payroll → commission كترتيب ثابت.
 * قرار المالك: عند تأجيل العمولات صراحةً (allowUnapprovedCommissionsForOwner) وعدم التقاطها في المسيّر،
 * لا يجوز لحجز العمولات الرقمية (digitalPayoutHold) تجميد اعتماد أو صرف الرواتب الأساسية.
 */
export async function assertCommissionArtifactReadyForPayrollTx(
  tx: Tx,
  period: string,
  options?: {
    allowUnapprovedCommissionsForOwner?: boolean;
    payrollRunId?: number;
  },
) {
  const readiness = await commissionPayrollReadiness(tx, period, true);
  const capturedByThisRun =
    options?.payrollRunId != null &&
    readiness.capturedPayrollRunId != null &&
    Number(readiness.capturedPayrollRunId) === Number(options.payrollRunId);

  if (readiness.standaloneDisbursed && !capturedByThisRun) {
    return readiness;
  }
  if (options?.allowUnapprovedCommissionsForOwner && !capturedByThisRun) {
    return readiness;
  }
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
