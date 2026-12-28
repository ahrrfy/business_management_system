import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { employees, leaveRequests, payrollRuns } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { logAuditTx } from "../auditService";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "../payroll/recomputeDraftItem";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { withTx, type MaybeScopedActor } from "../tx";
import {
  encodeLeaveEncashmentEnvelope,
  LEAVE_ENCASHMENT_TYPE,
  parseLeaveEncashmentEnvelope,
} from "./leaveEncashmentEnvelope";
import { lockHrEmployeeTx, resolveHrActorTx } from "./resourceScope";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./selfDealingGuard";

export interface CancelLeaveEncashmentInput {
  id: number;
  reason?: string | null;
}

export async function cancelLeaveEncashment(
  actor: MaybeScopedActor,
  input: CancelLeaveEncashmentInput,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select({
        id: leaveRequests.id,
        employeeId: leaveRequests.employeeId,
        leaveType: leaveRequests.leaveType,
        reason: leaveRequests.reason,
        branchId: employees.branchId,
      })
      .from(leaveRequests)
      .innerJoin(employees, eq(leaveRequests.employeeId, employees.id))
      .where(eq(leaveRequests.id, input.id))
      .limit(1);

    if (!preview || preview.leaveType !== LEAVE_ENCASHMENT_TYPE) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.leaveEncashment.cancel");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء تعويض الإجازات",
          why: "سجل تعويض الإجازة المطلوب غير موجود",
          doThis: "حدّث الصفحة وتحقّق من السجل قبل إعادة المحاولة",
        }),
      });
    }

    const branchId = Number(preview.branchId ?? actor.branchId ?? 0);
    const previewEnv = parseLeaveEncashmentEnvelope(preview.reason);
    const targetPeriod = previewEnv?.payrollPeriod ?? null;

    if (branchId > 0) {
      await lockBranchMonthCloseGate(tx, branchId);
      // لا يُشترط assertPeriodOpen لإلغاء PAYROLL_ADDITION غير المستوعَب في مسيّر معتمَد/مدفوع
      // لأن الإلغاء بلا أثر محاسبي (يعيد رصيد الإجازة ويحدّث المسودة فقط).
    }

    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.leaveEncashment.cancel",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      Number(preview.employeeId),
      branchId > 0 ? branchId : null,
    );
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرّح بإلغاء تعويض إجازة ذاتي",
      why: "منع تعارض المصالح يحظر تعديل تعويض إجازة يخصّ حساب المنفّذ نفسه لغير المالك",
      doThis: "اطلب من مسؤول موارد بشرية آخر أو من المالك تنفيذ الإلغاء",
    });

    await prelockDraftPayrollRunsForEmployeeTx(
      tx,
      emp.id,
      previewEnv?.payrollRunId != null ? undefined : targetPeriod,
    );

    const [lockedRow] = await tx
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.id, input.id))
      .for("update")
      .limit(1);
    if (!lockedRow || lockedRow.leaveType !== LEAVE_ENCASHMENT_TYPE) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء تعويض الإجازات",
          why: "سجل تعويض الإجازة غير موجود",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }
    if (lockedRow.status !== "approved") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إلغاء تعويض الإجازات",
          why: "هذا التعويض ملغى أو مسترد مسبقاً",
          doThis: "حدّث الصفحة للاطلاع على الحالة الحالية",
        }),
      });
    }

    const env = parseLeaveEncashmentEnvelope(lockedRow.reason);
    if (!env || env.disbursementType !== "PAYROLL_ADDITION") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء تعويض إجازة مصروف نقداً بشكل مباشر",
          why: "التعويض صُرف فعلياً بسند قبض/صرف خزينة مقترن بقيد محاسبي",
          doThis: "لا يُلغى قبل التسوية إلا التعويض المضاف إلى مسودة مسيّر الرواتب",
        }),
      });
    }

    if (env.payrollRunId != null) {
      const [linkedRun] = await tx
        .select({ id: payrollRuns.id, status: payrollRuns.status })
        .from(payrollRuns)
        .where(eq(payrollRuns.id, env.payrollRunId))
        .limit(1);
      if (
        linkedRun &&
        (linkedRun.status === "approved" || linkedRun.status === "paid")
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن إلغاء تعويض إجازة مرتبط بمسيّر معتمَد أو مدفوع",
            why: `التعويض مثبت ضمن مسيّر الرواتب #${linkedRun.id} (${linkedRun.status === "paid" ? "مدفوع" : "معتمَد"})`,
            doThis:
              "استخدم مسار عكس بند الراتب في المسيّر أو أعد فتح المسيّر قبل الإلغاء",
          }),
        });
      }
    }

    const cancelReason = input.reason?.trim() || "إلغاء تعويض إجازة قبل الاعتماد";
    const updatedEnvelope = encodeLeaveEncashmentEnvelope({
      ...env,
      payrollRunId: null,
      cancelledBy: currentActor.userId,
      cancelledAt: new Date().toISOString(),
      cancelReason,
    });

    await tx
      .update(employees)
      .set({
        annualLeaveBalance: sql`${employees.annualLeaveBalance} + ${lockedRow.days}`,
      })
      .where(eq(employees.id, emp.id));

    await tx
      .update(leaveRequests)
      .set({
        status: "rejected",
        reason: updatedEnvelope,
      })
      .where(eq(leaveRequests.id, lockedRow.id));

    if (env.payrollPeriod || env.payrollRunId != null) {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period:
          env.payrollRunId != null ? undefined : (env.payrollPeriod ?? undefined),
        runId: env.payrollRunId ?? undefined,
      });
    }

    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId: branchId > 0 ? branchId : null },
      {
        action: "hrEnterprise.leaveEncashment.cancel",
        entityType: "leaveEncashment",
        entityId: Number(lockedRow.id),
        newValue: {
          employeeId: emp.id,
          restoredDays: Number(lockedRow.days),
          amount: env.amount,
          reason: cancelReason,
        },
      },
    );

    return {
      id: Number(lockedRow.id),
      status: "CANCELLED" as const,
      restoredDays: Number(lockedRow.days),
    };
  });
}

/**
 * يُفكّ ارتباط تعويضات الإجازات المضافة للمسيّر عند حذف المسودة أو إعادة فتح المسيّر،
 * دون استرجاع الرصيد (كي يعيد المسار التقاطها في التوليد/المراجعة التالية أو يسمح بإلغائها صراحةً).
 */
export async function unlinkPayrollRunLeaveEncashmentsTx(
  tx: Tx,
  runId: number,
): Promise<void> {
  const rows = await tx
    .select({
      id: leaveRequests.id,
      reason: leaveRequests.reason,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
        eq(leaveRequests.status, "approved"),
      ),
    )
    .orderBy(asc(leaveRequests.id))
    .for("update");

  for (const row of rows) {
    const env = parseLeaveEncashmentEnvelope(row.reason);
    if (!env || env.disbursementType !== "PAYROLL_ADDITION") continue;
    if (Number(env.payrollRunId) !== Number(runId)) continue;
    await tx
      .update(leaveRequests)
      .set({
        reason: encodeLeaveEncashmentEnvelope({
          ...env,
          payrollRunId: null,
        }),
      })
      .where(eq(leaveRequests.id, row.id));
  }
}

/**
 * عند عكس استحقاق بند راتب معتمَد/مدفوع في `itemRemediation.ts`، تُستردّ أيام تعويض الإجازة
 * المرتبطة بذلك المسيّر إلى `employees.annualLeaveBalance` ويُوسم سجل التعويض بأنه مسترد/ملغى.
 * ملاحظة ترتيب الأقفال: المتصل في `reversePayrollItemTx` يكون قد قفل `employees FOR UPDATE` مسبقاً.
 */
export async function restorePayrollItemLeaveEncashmentsTx(
  tx: Tx,
  params: {
    runId: number;
    employeeId: number;
    actorUserId: number;
    reason: string;
  },
): Promise<{ restoredEncashmentIds: number[]; restoredDays: number }> {
  const rows = await tx
    .select({
      id: leaveRequests.id,
      days: leaveRequests.days,
      reason: leaveRequests.reason,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, params.employeeId),
        eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
        eq(leaveRequests.status, "approved"),
      ),
    )
    .orderBy(asc(leaveRequests.id))
    .for("update");

  let restoredDays = 0;
  const restoredEncashmentIds: number[] = [];
  for (const row of rows) {
    const env = parseLeaveEncashmentEnvelope(row.reason);
    if (!env || env.disbursementType !== "PAYROLL_ADDITION") continue;
    if (Number(env.payrollRunId) !== Number(params.runId)) continue;

    restoredDays += Number(row.days);
    restoredEncashmentIds.push(Number(row.id));
    await tx
      .update(leaveRequests)
      .set({
        status: "rejected",
        reason: encodeLeaveEncashmentEnvelope({
          ...env,
          payrollRunId: null,
          cancelledBy: params.actorUserId,
          cancelledAt: new Date().toISOString(),
          cancelReason: `استرداد تلقائي إثر عكس بند مسيّر #${params.runId}: ${params.reason}`.slice(
            0,
            240,
          ),
        }),
      })
      .where(eq(leaveRequests.id, row.id));
  }

  if (restoredDays > 0) {
    await tx
      .update(employees)
      .set({
        annualLeaveBalance: sql`${employees.annualLeaveBalance} + ${restoredDays}`,
      })
      .where(eq(employees.id, params.employeeId));
  }

  return { restoredEncashmentIds, restoredDays };
}
