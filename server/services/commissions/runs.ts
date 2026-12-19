/* ============================================================================
 * دورة حياة تشغيلات العمولة (S3): قراءة + اعتماد نهائي + حذف مسودة لم تدخل الحوكمة.
 *
 * الحالات: draft → approved فقط — «الدفع» ليس هنا: مسيّر الرواتب يلتقط التشغيلة
 * المعتمدة لنفس الشهر (S4) ويثبّت payrollRunId (فكّه التلقائي بحذف مسودة المسيّر
 * عبر ON DELETE SET NULL).
 *
 * SOD (مرآة الرواتب): المعتمِد ≠ المحتسِب (createdBy) — FORBIDDEN وإلا.
 * حارس الرواتب: لا اعتماد وثمة مسيّر معتمد/مدفوع للشهر نفسه (فات قطار الالتقاط —
 * يُعاد المسيّر مسودةً أولاً)؛ مسيّر «مسودة» قائم ⇒ الاعتماد يمرّ مع علم
 * requiresPayrollRegeneration كي تنبّه الواجهة لإعادة توليده.
 * الاعتماد append-only: لا يعود لمسودة، ودليل طلب/قرار الاعتماد يمنع حذف الرأس.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import {
  commissionPlans,
  commissionRunApprovalRequests,
  commissionRunLines,
  commissionRuns,
  employees,
  payrollRuns,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { money } from "../money";
import { prelockDraftPayrollRunsForEmployeeTx } from "../payroll/recomputeDraftItem";
import { lockFinancialPostingGate } from "../reports/monthCloseGate";
import { materializeCommissionClawbacksTx } from "./clawbackPosting";
import { assertDigitalCommissionPayoutReady } from "./digitalReconciliation";
import {
  getStandaloneDisbursedLinesMap,
  STANDALONE_COMMISSION_DISBURSED_MARKER,
} from "./disbursement";
import { OWNER_DEFERRED_COMMISSIONS_MARKER } from "./payrollReadiness";
import { assertPeriodOpen } from "../periodLockService";
import { requireDb, withTx, type Actor } from "../tx";

export async function listRuns(scopedBranchId: number | null = null) {
  const db = requireDb();
  const runs = await db.select().from(commissionRuns).orderBy(desc(commissionRuns.period), desc(commissionRuns.id));
  const decorateRuns = async <T extends typeof commissionRuns.$inferSelect>(items: T[]) => {
    const out = [];
    for (const r of items) {
      let standaloneDisbursed = String(r.notes ?? "").includes(
        STANDALONE_COMMISSION_DISBURSED_MARKER,
      );
      let standaloneDisbursedCount = 0;
      let positiveLineCount = 0;
      if (r.status === "approved" && r.payrollRunId == null) {
        const pos = await db
          .select({ id: commissionRunLines.id })
          .from(commissionRunLines)
          .where(
            and(
              eq(commissionRunLines.runId, Number(r.id)),
              sql`${commissionRunLines.commissionAmount} > 0`,
            ),
          );
        positiveLineCount = pos.length;
        const paidMap = await getStandaloneDisbursedLinesMap(db, Number(r.id));
        standaloneDisbursedCount = pos.filter((l) => paidMap.has(Number(l.id))).length;
        if (positiveLineCount > 0 && standaloneDisbursedCount >= positiveLineCount) {
          standaloneDisbursed = true;
        }
      }
      out.push({
        ...r,
        standaloneDisbursed,
        standaloneDisbursedCount,
        positiveLineCount,
      });
    }
    return out;
  };
  if (scopedBranchId == null || runs.length === 0) return decorateRuns(runs);
  const scopedTotals = await db
    .select({
      runId: commissionRunLines.runId,
      employeeCount: sql<number>`COUNT(*)`,
      totalBaseSales: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseSales}), 0) AS CHAR)`,
      totalBaseReturns: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseReturns}), 0) AS CHAR)`,
      totalCommission: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.commissionAmount}), 0) AS CHAR)`,
    })
    .from(commissionRunLines)
    .where(eq(commissionRunLines.branchId, scopedBranchId))
    .groupBy(commissionRunLines.runId);
  const byRun = new Map(scopedTotals.map((row) => [Number(row.runId), row]));
  return decorateRuns(
    runs.flatMap((run) => {
      const totals = byRun.get(Number(run.id));
      return totals
        ? [{
            ...run,
            employeeCount: Number(totals.employeeCount),
            totalBaseSales: totals.totalBaseSales,
            totalBaseReturns: totals.totalBaseReturns,
            totalCommission: totals.totalCommission,
          }]
        : [];
    }),
  );
}

export async function getRun(id: number, scopedBranchId: number | null = null) {
  const db = requireDb();
  const [run] = await db.select().from(commissionRuns).where(eq(commissionRuns.id, id)).limit(1);
  if (!run) return null;
  const lines = await db
    .select({
      id: commissionRunLines.id,
      employeeId: commissionRunLines.employeeId,
      userId: commissionRunLines.userId,
      branchId: commissionRunLines.branchId,
      baseSales: commissionRunLines.baseSales,
      baseReturns: commissionRunLines.baseReturns,
      baseConsignDeduction: commissionRunLines.baseConsignDeduction,
      carryIn: commissionRunLines.carryIn,
      effectiveBase: commissionRunLines.effectiveBase,
      carryOut: commissionRunLines.carryOut,
      targetAmount: commissionRunLines.targetAmount,
      achievementPct: commissionRunLines.achievementPct,
      planId: commissionRunLines.planId,
      tierIndex: commissionRunLines.tierIndex,
      ratePct: commissionRunLines.ratePct,
      fixedBonus: commissionRunLines.fixedBonus,
      commissionAmount: commissionRunLines.commissionAmount,
      detail: commissionRunLines.detail,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      planName: commissionPlans.name,
    })
    .from(commissionRunLines)
    .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
    .leftJoin(commissionPlans, eq(commissionPlans.id, commissionRunLines.planId))
    .where(
      and(
        eq(commissionRunLines.runId, id),
        scopedBranchId == null ? undefined : eq(commissionRunLines.branchId, scopedBranchId),
      ),
    )
    .orderBy(desc(commissionRunLines.commissionAmount), commissionRunLines.id);

  if (scopedBranchId != null && lines.length === 0) return null;
  const scopedTotals = scopedBranchId == null
    ? null
    : (await db
        .select({
          employeeCount: sql<number>`COUNT(*)`,
          totalBaseSales: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseSales}), 0) AS CHAR)`,
          totalBaseReturns: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.baseReturns}), 0) AS CHAR)`,
          totalCommission: sql<string>`CAST(COALESCE(SUM(${commissionRunLines.commissionAmount}), 0) AS CHAR)`,
        })
        .from(commissionRunLines)
        .where(and(eq(commissionRunLines.runId, id), eq(commissionRunLines.branchId, scopedBranchId))))[0];

  const standaloneMap =
    run.status === "approved" && run.payrollRunId == null
      ? await getStandaloneDisbursedLinesMap(db, Number(run.id))
      : new Map();
  const positiveLines = lines.filter((l) => money(l.commissionAmount).gt(0));
  const standaloneDisbursedCount = positiveLines.filter((l) =>
    standaloneMap.has(Number(l.id)),
  ).length;
  const standaloneDisbursed =
    String(run.notes ?? "").includes(STANDALONE_COMMISSION_DISBURSED_MARKER) ||
    (positiveLines.length > 0 && standaloneDisbursedCount >= positiveLines.length);

  return {
    ...run,
    ...(scopedTotals
      ? {
          employeeCount: Number(scopedTotals.employeeCount),
          totalBaseSales: scopedTotals.totalBaseSales,
          totalBaseReturns: scopedTotals.totalBaseReturns,
          totalCommission: scopedTotals.totalCommission,
        }
      : {}),
    standaloneDisbursed,
    standaloneDisbursedCount,
    positiveLineCount: positiveLines.length,
    lines: lines.map((l) => ({
      ...l,
      employeeName: fullEmployeeName(l),
      standaloneReceipt: standaloneMap.get(Number(l.id)) ?? null,
    })),
  };
}

function assertCompanyScope(scopedBranchId: number | null): void {
  if (scopedBranchId != null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "تغيير حالة تشغيلة العمولات إجراء مركزي على مستوى الشركة.",
    });
  }
}

export interface ApproveResult {
  id: number;
  period: string;
  status: "approved";
  /** يوجد مسيّر رواتب «مسودة» للشهر نفسه — أعد توليده كي يلتقط العمولة. */
  requiresPayrollRegeneration: boolean;
}

export interface ApproveRunInTxOptions {
  /** يُستدعى بعد قفل payroll(period) ثم commissionRun وقبل أي أثر. */
  beforeApply?: (run: typeof commissionRuns.$inferSelect) => Promise<void>;
}

export async function approveRunInTx(
  tx: Tx,
  id: number,
  actor: Actor,
  scopedBranchId: number | null = null,
  options: ApproveRunInTxOptions = {},
): Promise<ApproveResult> {
  assertCompanyScope(scopedBranchId);
  const [preview] = await tx
    .select({ period: commissionRuns.period })
    .from(commissionRuns)
    .where(eq(commissionRuns.id, id))
    .limit(1);
  if (!preview) throw new TRPCError({ code: "NOT_FOUND", message: "التشغيلة غير موجودة." });

  // C-05: معاينة الأسطر ذات الصافي السالب لقفل الموظفين والمسودات وفق ترتيب الأقفال الكلي (Step 1 -> Step 4 -> Step 6 -> Step 7)
  const previewLines = await tx
    .select({
      employeeId: commissionRunLines.employeeId,
      commissionAmount: commissionRunLines.commissionAmount,
    })
    .from(commissionRunLines)
    .where(eq(commissionRunLines.runId, id));
  const previewNegativeEmpIds = Array.from(
    new Set(
      previewLines
        .filter((l) => money(l.commissionAmount).lt(0))
        .map((l) => Number(l.employeeId)),
    ),
  ).sort((a, b) => a - b);

  const empBranchById = new Map<number, number | null>();
  if (previewNegativeEmpIds.length > 0) {
    await lockFinancialPostingGate(tx);
    const lockedEmps = await tx
      .select({ id: employees.id, branchId: employees.branchId })
      .from(employees)
      .where(inArray(employees.id, previewNegativeEmpIds))
      .orderBy(asc(employees.id))
      .for("update");
    for (const emp of lockedEmps) {
      empBranchById.set(
        Number(emp.id),
        emp.branchId != null ? Number(emp.branchId) : null,
      );
    }
    for (const empId of previewNegativeEmpIds) {
      await prelockDraftPayrollRunsForEmployeeTx(tx, empId, preview.period);
    }
  }

  // Global lock order shared with payroll approval: payroll(period) → commission.
  // The unique payroll period index also gap-locks a missing run.
  const [payroll] = await tx
    .select({ id: payrollRuns.id, status: payrollRuns.status, notes: payrollRuns.notes })
    .from(payrollRuns)
    .where(eq(payrollRuns.period, preview.period))
    .for("update")
    .limit(1);
  const [run] = await tx
    .select()
    .from(commissionRuns)
    .where(eq(commissionRuns.id, id))
    .for("update")
    .limit(1);
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "التشغيلة غير موجودة." });
  if (run.period !== preview.period) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت فترة تشغيلة العمولات أثناء الاعتماد." });
  }
  if (run.status !== "draft") throw new TRPCError({ code: "CONFLICT", message: "التشغيلة معتمدة فعلاً." });
  if (!actor.isOwner && run.createdBy != null && Number(run.createdBy) === actor.userId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "المعتمد يجب ان يختلف عن من احتسب التشغيلة (فصل مهام)." });
  }
  if (!actor.isOwner) {
    const lineMakers = await tx
      .select({ detail: commissionRunLines.detail })
      .from(commissionRunLines)
      .where(eq(commissionRunLines.runId, id));
    const actorComputedAnySlice = lineMakers.some((row) => {
      const det = row.detail as { computedByUserId?: unknown } | null;
      return det?.computedByUserId != null && Number(det.computedByUserId) === actor.userId;
    });
    if (actorComputedAnySlice) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "محتسب التشغيلة او احد فروعها لا يراجع اعتمادها",
          why: "سجل التدقيق يثبت مشاركة حسابك في احتساب اسطر احد فروع هذه التشغيلة (فصل مهام)",
          doThis: "اطلب من مدير او مراجع مستقل اعتماد تشغيلة العمولات على مستوى الشركة",
        }),
      });
    }
  }
  const payrollDeferredCommissions =
    payroll != null &&
    String(payroll.notes ?? "").includes(OWNER_DEFERRED_COMMISSIONS_MARKER);
  if (payroll && payroll.status !== "draft" && !payrollDeferredCommissions) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `مسيّر رواتب ${run.period} ${payroll.status === "paid" ? "مدفوع" : "معتمد"} فعلاً — فات قطار الالتقاط. أعد المسيّر إلى مسودة أولاً ثم أعد توليده بعد اعتماد العمولات.`,
    });
  }
  // حارس إقفال الفترة المالية العامّة (مرآة recomputeMonthRates في attendanceService): الفحص أعلاه
  // يغطي فقط وجود صفّ payrollRuns لنفس الشهر — شهرٌ مُقفَل بلا مسيّرٍ أصلاً (قفلٌ قديم أو شهرٌ
  // صفريّ الموظفين) يمرّ منه. الاعتماد append-only (لا unapproveRun فعليّ) فلا رجوع لو فات.
  await assertPeriodOpen(tx, new Date(`${run.period}-01`));

  await assertDigitalCommissionPayoutReady(tx, run);
  await options.beforeApply?.(run);

  const lockedRunLines = await tx
    .select({
      id: commissionRunLines.id,
      employeeId: commissionRunLines.employeeId,
      branchId: commissionRunLines.branchId,
      commissionAmount: commissionRunLines.commissionAmount,
    })
    .from(commissionRunLines)
    .where(eq(commissionRunLines.runId, id))
    .orderBy(asc(commissionRunLines.id));
  const negativeLines = lockedRunLines
    .filter((l) => money(l.commissionAmount).lt(0))
    .map((l) => ({
      id: Number(l.id),
      employeeId: Number(l.employeeId),
      branchId: l.branchId != null ? Number(l.branchId) : null,
      commissionAmount: String(l.commissionAmount),
    }));
  if (
    negativeLines.some(
      (nl) => !previewNegativeEmpIds.includes(nl.employeeId),
    )
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّرت أسطر تشغيلة العمولات أثناء الاعتماد",
        why: "تم تعديل الأسطر ذات الصافي السالب بالتزامن مع طلب الاعتماد",
        doThis: "حدّث الصفحة وأعد المحاولة",
      }),
    });
  }

  await tx
    .update(commissionRuns)
    .set({ status: "approved", approvedBy: actor.userId, approvedAt: new Date() })
    .where(eq(commissionRuns.id, id));

  if (negativeLines.length > 0) {
    await materializeCommissionClawbacksTx(tx, {
      runId: id,
      period: run.period,
      negativeLines,
      empBranchById,
      actorUserId: actor.userId,
    });
  }

  return {
    id,
    period: run.period,
    status: "approved" as const,
    requiresPayrollRegeneration: payroll?.status === "draft",
  };
}

export async function approveRun(
  id: number,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<ApproveResult> {
  return withTx((tx) => approveRunInTx(tx, id, actor, scopedBranchId));
}

export async function unapproveRun(
  id: number,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{ id: number; status: "draft" }> {
  assertCompanyScope(scopedBranchId);
  void id;
  void actor;
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "اعتماد تشغيلة العمولات سجل نهائي غير قابل للإلغاء؛ يلزم مسار عكس مستقل يحفظ الدليل.",
  });
}

export async function deleteDraft(id: number, scopedBranchId: number | null = null): Promise<{ deleted: true; period: string }> {
  assertCompanyScope(scopedBranchId);
  return withTx(async (tx) => {
    const [run] = await tx.select().from(commissionRuns).where(eq(commissionRuns.id, id)).for("update");
    if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "التشغيلة غير موجودة." });
    if (run.status !== "draft") {
      throw new TRPCError({ code: "CONFLICT", message: "لا تُحذف تشغيلة معتمدة." });
    }
    const [approvalEvidence] = await tx
      .select({ id: commissionRunApprovalRequests.id })
      .from(commissionRunApprovalRequests)
      .where(eq(commissionRunApprovalRequests.runId, id))
      .for("update")
      .limit(1);
    if (approvalEvidence) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "لا تُحذف تشغيلة لها سجل طلب/قرار اعتماد؛ دليل الحوكمة دائم وغير قابل للمحو.",
      });
    }
    await tx.delete(commissionRunLines).where(eq(commissionRunLines.runId, id));
    await tx.delete(commissionRuns).where(eq(commissionRuns.id, id));
    return { deleted: true as const, period: run.period };
  });
}
