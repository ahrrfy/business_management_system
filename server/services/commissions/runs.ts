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
import { and, asc, desc, eq, gt, inArray, like, lt, ne, or, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import {
  accountingEntries,
  advanceSettlements,
  branches,
  commissionPlans,
  commissionRunApprovalRequests,
  commissionRunLines,
  commissionRuns,
  employeeAdvanceRepaymentRequests,
  employeeAdvances,
  employees,
  payrollItems,
  payrollRuns,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { resolveSelfDealingActorTx } from "../hr/selfDealingGuard";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import {
  markReopenedDraftNeedsRegenerateTx,
  recomputeRunTotals,
} from "../payroll/helpers";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "../payroll/recomputeDraftItem";
import { lockFinancialPostingGate } from "../reports/monthCloseGate";
import { materializeCommissionClawbacksTx } from "./clawbackPosting";
import {
  assertDigitalCommissionPayoutReady,
  getDigitalCommissionPayoutHold,
} from "./digitalReconciliation";
import {
  getStandaloneDisbursedLinesMap,
  STANDALONE_COMMISSION_DISBURSED_MARKER,
} from "./disbursement";
import { OWNER_DEFERRED_COMMISSIONS_MARKER } from "./period";
import {
  PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER,
  UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER,
} from "./plans";
import { assertPeriodOpen } from "../periodLockService";
import { loadEligible } from "./engine";
import { requireDb, withTx, type Actor } from "../tx";

export async function listRuns(scopedBranchId: number | null = null) {
  const db = requireDb();
  const runs = await db.select().from(commissionRuns).orderBy(desc(commissionRuns.period), desc(commissionRuns.id));
  const decorateRuns = async <T extends typeof commissionRuns.$inferSelect>(items: T[]) => {
    const out = [];
    for (const r of items) {
      let standaloneDisbursed = false;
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
      const digitalPayoutHold = standaloneDisbursed
        ? null
        : await getDigitalCommissionPayoutHold(db, r);
      out.push({
        ...r,
        standaloneDisbursed,
        standaloneDisbursedCount,
        positiveLineCount,
        digitalPayoutHold,
        planUpdatedNeedsRecompute:
          r.status === "draft" &&
          (String(r.notes ?? "").includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER) ||
            String(r.notes ?? "").includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER)),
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
      planBasis: commissionPlans.basis,
      branchName: branches.name,
    })
    .from(commissionRunLines)
    .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
    .leftJoin(commissionPlans, eq(commissionPlans.id, commissionRunLines.planId))
    .leftJoin(branches, eq(branches.id, commissionRunLines.branchId))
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
    positiveLines.length > 0 && standaloneDisbursedCount >= positiveLines.length;
  const digitalPayoutHold = standaloneDisbursed
    ? null
    : await getDigitalCommissionPayoutHold(db, run);

  let linkedPayrollStatus: string | null = null;
  if (run.payrollRunId != null) {
    const [pr] = await db
      .select({ status: payrollRuns.status })
      .from(payrollRuns)
      .where(eq(payrollRuns.id, Number(run.payrollRunId)))
      .limit(1);
    linkedPayrollStatus = pr?.status ?? null;
  }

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
    linkedPayrollStatus,
    standaloneDisbursed,
    standaloneDisbursedCount,
    positiveLineCount: positiveLines.length,
    digitalPayoutHold,
    planUpdatedNeedsRecompute:
      run.status === "draft" &&
      (String(run.notes ?? "").includes(PLAN_UPDATED_NEEDS_RECOMPUTE_MARKER) ||
        String(run.notes ?? "").includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER)),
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
  const allEligible = await loadEligible(tx, run.period);
  if (allEligible.length > 0) {
    const activeEmps = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          inArray(
            employees.id,
            allEligible.map((e) => e.employeeId),
          ),
          ne(employees.employmentStatus, "terminated"),
        ),
      );
    const activeIds = new Set(activeEmps.map((e) => Number(e.id)));
    const coveredIds = new Set(previewLines.map((l) => Number(l.employeeId)));
    const missingIds = Array.from(activeIds).filter((eid) => !coveredIds.has(eid));
    if (missingIds.length > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد تشغيلة عمولات ناقصة الفروع",
          why: `المسودة الحالية لا تشمل ${missingIds.length} موظفاً مؤهلاً للعمولة في فروع أخرى (أُنشئت بحساب فرعي جزئي)`,
          doThis: "أعد احتساب تشغيلة العمولات على مستوى الشركة بالكامل ثم اعتمدها",
        }),
      });
    }
  }
  const [olderDraft] = await tx
    .select({ id: commissionRuns.id, period: commissionRuns.period })
    .from(commissionRuns)
    .where(and(eq(commissionRuns.status, "draft"), lt(commissionRuns.period, run.period)))
    .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
    .limit(1);
  if (olderDraft) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن اعتماد تشغيلة عمولات قبل إغلاق التشغيلات الأقدم",
        why: `توجد تشغيلة أقدم لشهر ${olderDraft.period} (#${olderDraft.id}) لا تزال مسودة، والترحيل السالب يعتمد على الأسطر المعتمدة للأشهر السابقة`,
        doThis: `اعتمد أو احذف تشغيلة شهر ${olderDraft.period} أولاً ثم أعد احتساب شهر ${run.period} قبل اعتماده`,
      }),
    });
  }
  const [laterApproved] = await tx
    .select({ id: commissionRuns.id, period: commissionRuns.period })
    .from(commissionRuns)
    .where(and(eq(commissionRuns.status, "approved"), gt(commissionRuns.period, run.period)))
    .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
    .limit(1);
  if (laterApproved) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن اعتماد تشغيلة عمولات لشهر يسبق تشغيلة معتمدة لاحقة",
        why: `توجد تشغيلة عمولات معتمدة لشهر لاحق (${laterApproved.period}) بُني ترحيلها السالب على الأشهر السابقة`,
        doThis: `أعد فتح تشغيلة شهر ${laterApproved.period} أولاً ثم اعتمد شهر ${run.period} وأعد احتساب اللاحق`,
      }),
    });
  }
  if (String(run.notes ?? "").includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تتطلب هذه المسودة إعادة احتساب بعد إعادة فتح تشغيلة أقدم",
        why: `أُعيد فتح تشغيلة عمولات لشهر يسبق ${run.period}، وقد يتغير الترحيل السالب لهذه التشغيلة بعد تعديل الشهر السابق`,
        doThis: "أعد احتساب هذه التشغيلة على مستوى الشركة لتحديث الترحيل السالب ثم اعتمدها",
      }),
    });
  }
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
      runVersion: Number(run.version),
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

export interface ReopenCommissionRunResult {
  id: number;
  period: string;
  status: "draft";
  version: number;
  cancelledClawbackAdvanceIds: number[];
  requiresPayrollRegeneration: boolean;
}

/**
 * إعادة فتح تشغيلة عمولات معتمدة إلى مسودة (Owner-gated + audited):
 * - مسموحة فقط عندما لا تكون التشغيلة ملتقطة في مسيّر رواتب معتمد أو مدفوع،
 *   وبلا أي سند صرف مستقل فعّال (يُطلب عكس الصرف المستقل أولاً).
 * - إذا وُجدت ذمم استرداد عكسي للعمولة (COMMISSION_CLAWBACK) ما تزال نشطة وغير مستقطعة،
 *   يُلغى أثرها المحاسبي والوظيفي ذرّياً داخل نفس المعاملة (Dr SALARIES / Cr EMPLOYEE_ADVANCES)
 *   مع إعادة احتساب مسودة الرواتب إن وُجدت.
 * - تُحدِّث الحالة إلى draft مع رفع version + 1 وتسجيل دليل تدقيق كامل في auditLogs.
 */
export async function reopenOrReverseRun(
  runId: number,
  actor: Actor,
  reason: string,
  scopedBranchId: number | null = null,
): Promise<ReopenCommissionRunResult> {
  assertCompanyScope(scopedBranchId);
  const cleanReason = reason?.trim().replace(/\s+/g, " ") ?? "";
  if (cleanReason.length < 3 || cleanReason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إعادة فتح تشغيلة العمولات مطلوب",
        why: "يجب توثيق سبب واضح بين 3 و500 محرف في سجل التدقيق قبل إعادة الفتح",
        doThis: "أدخل سبب إعادة الفتح ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    if (!verifiedActor.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "إعادة فتح تشغيلة العمولات المعتمدة محصور بمالك النظام النشط",
          why: "التراجع عن اعتماد كشف عمولات شركة وإعادته لمسودة إجراء حوكمة مركزي يتطلب صلاحية المالك حصراً",
          doThis: "اطلب من مالك النظام النشط مراجعة السبب وتنفيذ إعادة الفتح",
        }),
      });
    }

    const [preview] = await tx
      .select({
        id: commissionRuns.id,
        period: commissionRuns.period,
        payrollRunId: commissionRuns.payrollRunId,
      })
      .from(commissionRuns)
      .where(eq(commissionRuns.id, runId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إعادة فتح تشغيلة العمولات",
          why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${runId}`,
          doThis: "حدّث قائمة التشغيلات واختر تشغيلة معتمدة قائمة",
        }),
      });
    }

    await lockFinancialPostingGate(tx);

    // معاينة ذمم الاسترداد العكسي لترتيب الأقفال مع مسودات الرواتب
    const previewClawbackEntries = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(like(accountingEntries.dedupeKey, `COMMISSION_CLAWBACK:${runId}:%`));
    const previewEntryIds = previewClawbackEntries.map((e) => Number(e.id));
    const previewAdvances = await tx
      .select({ id: employeeAdvances.id, employeeId: employeeAdvances.employeeId })
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.sourceType, "OTHER_DEDUCTION"),
          ne(employeeAdvances.status, "CANCELLED"),
          previewEntryIds.length > 0
            ? or(
                inArray(employeeAdvances.sourceEntryId, previewEntryIds),
                like(employeeAdvances.note, `%(COMMISSION_CLAWBACK)%#${runId} /%`),
              )
            : like(employeeAdvances.note, `%(COMMISSION_CLAWBACK)%#${runId} /%`),
        ),
      );
    const previewDraftPayrollEmpIds =
      preview.payrollRunId != null
        ? (
            await tx
              .select({ employeeId: payrollItems.employeeId })
              .from(payrollItems)
              .where(eq(payrollItems.runId, Number(preview.payrollRunId)))
          ).map((r) => Number(r.employeeId))
        : [];
    const affectedEmpIds = Array.from(
      new Set([
        ...previewAdvances.map((a) => Number(a.employeeId)),
        ...previewDraftPayrollEmpIds,
      ]),
    ).sort((a, b) => a - b);
    if (affectedEmpIds.length > 0) {
      await tx
        .select({ id: employees.id })
        .from(employees)
        .where(inArray(employees.id, affectedEmpIds))
        .orderBy(asc(employees.id))
        .for("update");
      for (const empId of affectedEmpIds) {
        await prelockDraftPayrollRunsForEmployeeTx(tx, empId, preview.period);
      }
    }

    // Global lock order: payrollRuns(period) -> commissionRuns
    const [payroll] = await tx
      .select({
        id: payrollRuns.id,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
      })
      .from(payrollRuns)
      .where(eq(payrollRuns.period, preview.period))
      .for("update")
      .limit(1);

    const [run] = await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.id, runId))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إعادة فتح تشغيلة العمولات",
          why: `تشغيلة العمولات #${runId} لم تعد موجودة بعد القفل`,
          doThis: "حدّث قائمة التشغيلات وتحقق من السجل المطلوب",
        }),
      });
    }
    if (run.status !== "approved") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن إعادة فتح تشغيلة عمولات غير معتمدة",
          why: `التشغيلة لشهر ${run.period} هي بالفعل بحالة مسودة ولا تحتاج لإعادة فتح`,
          doThis: "حدّث الشاشة وتابع تعديل المسودة أو إعادة احتسابها مباشرة",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date(`${run.period}-01`));

    // ٠) حارس الاعتمادية التتابعية (carry-in/carry-out): لا يُعاد فتح تشغيلة أقدم مع وجود تشغيلات لاحقة معتمدة
    const downstreamRuns = await tx
      .select({
        id: commissionRuns.id,
        period: commissionRuns.period,
        status: commissionRuns.status,
        notes: commissionRuns.notes,
      })
      .from(commissionRuns)
      .where(gt(commissionRuns.period, run.period))
      .orderBy(asc(commissionRuns.period), asc(commissionRuns.id))
      .for("update");
    const approvedDownstream = downstreamRuns.filter((d) => d.status === "approved");
    if (approvedDownstream.length > 0) {
      const periodsList = approvedDownstream.map((d) => d.period).join("، ");
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إعادة فتح تشغيلة عمولات قبل فك اعتماد التشغيلات اللاحقة",
          why: `توجد تشغيلات عمولات معتمدة لاحقة (${periodsList}) بُني ترحيلها السالب على نتائج شهر ${run.period}`,
          doThis: "أعد فتح التشغيلات المعتمدة اللاحقة بالترتيب العكسي أولاً ثم أعد فتح هذه التشغيلة",
        }),
      });
    }

    // ١) حارس الالتقاط في مسيّر رواتب معتمد أو مدفوع
    let requiresPayrollRegeneration = false;
    let draftPayrollToClear: { id: number; revisionNo: number } | null = null;
    if (run.payrollRunId != null) {
      const [capturedPayroll] =
        payroll && Number(payroll.id) === Number(run.payrollRunId)
          ? [payroll]
          : await tx
              .select({
                id: payrollRuns.id,
                status: payrollRuns.status,
                revisionNo: payrollRuns.revisionNo,
              })
              .from(payrollRuns)
              .where(eq(payrollRuns.id, Number(run.payrollRunId)))
              .for("update")
              .limit(1);
      if (
        capturedPayroll &&
        (capturedPayroll.status === "approved" || capturedPayroll.status === "paid")
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن إعادة فتح تشغيلة عمولات مُلتقطة في مسيّر رواتب معتمد أو مدفوع",
            why: `التشغيلة مرتبطة بمسيّر الرواتب #${capturedPayroll.id} بحالة ${capturedPayroll.status === "paid" ? "مدفوع" : "معتمد"}`,
            doThis: "أعد مسيّر الرواتب إلى مسودة أولاً أو احذف مسودة المسيّر قبل إعادة فتح العمولات",
          }),
        });
      }
      if (capturedPayroll?.status === "draft") {
        requiresPayrollRegeneration = true;
        draftPayrollToClear = {
          id: Number(capturedPayroll.id),
          revisionNo: Number(capturedPayroll.revisionNo ?? 0),
        };
      }
    }

    // ٢) حارس الصرف المستقل الفعّال
    const activeStandalone = await getStandaloneDisbursedLinesMap(tx, runId);
    if (activeStandalone.size > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إعادة فتح تشغيلة عمولات لها سندات صرف مستقلة فعّالة",
          why: `يوجد ${activeStandalone.size} سند صرف مستقل فعّال لم يُعكس بعد لهذه التشغيلة`,
          doThis: "نفّذ «عكس الصرف المستقل» أولاً ثم أعد فتح التشغيلة للمراجعة",
        }),
      });
    }

    // ٣) التحقق من ذمم الاسترداد العكسي (COMMISSION_CLAWBACK) وإلغاؤها ذرّياً إن كانت غير مستقطعة
    const lockedClawbackEntries = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(like(accountingEntries.dedupeKey, `COMMISSION_CLAWBACK:${runId}:%`));
    const lockedEntryIds = lockedClawbackEntries.map((e) => Number(e.id));
    const clawbackAdvances = await tx
      .select()
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.sourceType, "OTHER_DEDUCTION"),
          ne(employeeAdvances.status, "CANCELLED"),
          lockedEntryIds.length > 0
            ? or(
                inArray(employeeAdvances.sourceEntryId, lockedEntryIds),
                like(employeeAdvances.note, `%(COMMISSION_CLAWBACK)%#${runId} /%`),
              )
            : like(employeeAdvances.note, `%(COMMISSION_CLAWBACK)%#${runId} /%`),
        ),
      )
      .for("update");

    const cancelledClawbackAdvanceIds: number[] = [];
    if (clawbackAdvances.length > 0) {
      const advIds = clawbackAdvances.map((a) => Number(a.id));
      const advEmpIds = Array.from(new Set(clawbackAdvances.map((a) => Number(a.employeeId))));
      const [settlements, repayments] = await Promise.all([
        tx
          .select({
            advanceId: advanceSettlements.advanceId,
            direction: advanceSettlements.direction,
            amount: advanceSettlements.amount,
          })
          .from(advanceSettlements)
          .where(inArray(advanceSettlements.advanceId, advIds)),
        tx
          .select({
            targetAdvanceId: employeeAdvanceRepaymentRequests.targetAdvanceId,
            employeeId: employeeAdvanceRepaymentRequests.employeeId,
            status: employeeAdvanceRepaymentRequests.status,
          })
          .from(employeeAdvanceRepaymentRequests)
          .where(
            or(
              and(
                inArray(employeeAdvanceRepaymentRequests.targetAdvanceId, advIds),
                eq(employeeAdvanceRepaymentRequests.status, "PENDING"),
              ),
              and(
                inArray(employeeAdvanceRepaymentRequests.employeeId, advEmpIds),
                eq(employeeAdvanceRepaymentRequests.status, "PENDING"),
              ),
            ),
          ),
      ]);

      for (const adv of clawbackAdvances) {
        const advId = Number(adv.id);
        const origAmt = round2(money(adv.amount));
        const remAmt = round2(money(adv.remaining));
        const netSettled = settlements
          .filter((s) => Number(s.advanceId) === advId)
          .reduce(
            (sum, s) =>
              s.direction === "REVERSE"
                ? sum.minus(money(s.amount))
                : sum.plus(money(s.amount)),
            money(0),
          );
        const hasActiveSettlement = round2(netSettled).gt(0);
        const hasPendingRepayment = repayments.some(
          (r) =>
            r.status === "PENDING" &&
            (Number(r.targetAdvanceId) === advId ||
              (r.targetAdvanceId == null &&
                Number(r.employeeId) === Number(adv.employeeId))),
        );
        if (
          adv.status !== "ACTIVE" ||
          !remAmt.eq(origAmt) ||
          hasActiveSettlement ||
          hasPendingRepayment
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن إعادة فتح التشغيلة لوجود استرداد عكسي مستقطع أو مُسوّى بالفعل",
              why: `ذمة استرداد العمولة #${advId} للموظف #${adv.employeeId} لم تعد بكامل رصيدها النشط أو ارتبطت بتسوية/سداد`,
              doThis: "راجع ذمم الموظف وتسويات الرواتب قبل أي تعديل على هذه التشغيلة",
            }),
          });
        }
      }

      const cancelledAt = new Date();
      for (const adv of clawbackAdvances) {
        const advId = Number(adv.id);
        const waiverAmount = round2(money(adv.amount));
        if (waiverAmount.gt(0)) {
          const postingSourceComponents = {
            roleDebits: { SALARIES: waiverAmount },
            roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
          };
          const postingIntent = createPostingIntent(
            "ADJUST_PAYROLL_ACCRUAL",
            "ADJUST",
            [
              debitLine("SALARIES", waiverAmount),
              creditLine("EMPLOYEE_ADVANCES", waiverAmount),
            ],
            postingSourceComponents,
          );
          await postEntry(tx, {
            entryType: "ADJUST",
            branchId: Number(adv.branchId),
            dedupeKey: `COMMISSION_CLAWBACK_WAIVER:${advId}`,
            amount: waiverAmount,
            notes:
              `عكس ذمة استرداد عمولة عند إعادة فتح تشغيلة ${run.period} (#${runId}) — استقطاع #${advId}: ${cleanReason}`.slice(
                0,
                255,
              ),
            createdBy: actor.userId,
            postingIntent,
            postingSourceComponents,
          });
        }
        await tx
          .update(employeeAdvances)
          .set({
            status: "CANCELLED",
            remaining: "0.00",
            cancelledAt,
          })
          .where(eq(employeeAdvances.id, advId));
        cancelledClawbackAdvanceIds.push(advId);
        await recomputeDraftPayrollItemTx(tx, {
          employeeId: Number(adv.employeeId),
          period: run.period,
          employeeAlreadyLocked: affectedEmpIds.includes(Number(adv.employeeId)),
        });
      }
    }

    // ٤) تصفير العمولات الملتقطة وإعادة احتساب بنود مسودة المسيّر ذرّياً قبل فك الربط
    if (draftPayrollToClear) {
      const draftCommissionItems = await tx
        .select({
          id: payrollItems.id,
          employeeId: payrollItems.employeeId,
          commission: payrollItems.commission,
        })
        .from(payrollItems)
        .where(
          and(
            eq(payrollItems.runId, draftPayrollToClear.id),
            eq(payrollItems.revisionNo, draftPayrollToClear.revisionNo),
          ),
        )
        .for("update");
      let clearedAnyCommission = false;
      for (const it of draftCommissionItems) {
        if (!money(it.commission).isZero()) {
          await tx
            .update(payrollItems)
            .set({ commission: "0.00" })
            .where(eq(payrollItems.id, Number(it.id)));
          await recomputeDraftPayrollItemTx(tx, {
            employeeId: Number(it.employeeId),
            runId: draftPayrollToClear.id,
            itemId: Number(it.id),
            employeeAlreadyLocked: affectedEmpIds.includes(Number(it.employeeId)),
          });
          clearedAnyCommission = true;
        }
      }
      if (clearedAnyCommission) {
        await recomputeRunTotals(tx, draftPayrollToClear.id);
      }
      await markReopenedDraftNeedsRegenerateTx(tx, run.period);
    }

    const cleanedNotes = run.notes
      ? run.notes
          .split(/\s*\|\s*/)
          .filter(
            (part) =>
              part.trim() &&
              !part.includes(STANDALONE_COMMISSION_DISBURSED_MARKER),
          )
          .join(" | ") || null
      : null;

    const nextVersion = Number(run.version) + 1;
    await tx
      .update(commissionRuns)
      .set({
        status: "draft",
        approvedBy: null,
        approvedAt: null,
        payrollRunId: null,
        notes: cleanedNotes,
        version: nextVersion,
      })
      .where(eq(commissionRuns.id, runId));

    for (const draftDownstream of downstreamRuns) {
      if (draftDownstream.status !== "draft") continue;
      const curNotes = String(draftDownstream.notes ?? "").trim();
      if (!curNotes.includes(UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER)) {
        const nextNotes = curNotes
          ? `${curNotes} | ${UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER}`
          : UPSTREAM_REOPENED_NEEDS_RECOMPUTE_MARKER;
        await tx
          .update(commissionRuns)
          .set({ notes: nextNotes })
          .where(eq(commissionRuns.id, Number(draftDownstream.id)));
      }
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action: "commissions.runReopen",
        entityType: "commissionRun",
        entityId: runId,
        oldValue: {
          period: run.period,
          status: run.status,
          version: Number(run.version),
          approvedBy: run.approvedBy,
          approvedAt: run.approvedAt,
          payrollRunId: run.payrollRunId,
          totalCommission: run.totalCommission,
        },
        newValue: {
          period: run.period,
          status: "draft",
          version: nextVersion,
          reason: cleanReason,
          cancelledClawbackAdvanceIds,
          requiresPayrollRegeneration,
        },
      },
    );

    return {
      id: runId,
      period: run.period,
      status: "draft" as const,
      version: nextVersion,
      cancelledClawbackAdvanceIds,
      requiresPayrollRegeneration,
    };
  });
}

export async function deleteDraft(
  id: number,
  scopedBranchId: number | null = null,
  actor?: Actor,
): Promise<{ deleted: true; period: string; clearedHistoricalRequestCount: number }> {
  assertCompanyScope(scopedBranchId);
  return withTx(async (tx) => {
    const [run] = await tx.select().from(commissionRuns).where(eq(commissionRuns.id, id)).for("update");
    if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "التشغيلة غير موجودة." });
    if (run.status !== "draft") {
      throw new TRPCError({ code: "CONFLICT", message: "لا تُحذف تشغيلة معتمدة." });
    }
    const existingRequests = await tx
      .select({
        id: commissionRunApprovalRequests.id,
        status: commissionRunApprovalRequests.status,
        scopeBranchId: commissionRunApprovalRequests.scopeBranchId,
        requestedBy: commissionRunApprovalRequests.requestedBy,
        reviewedBy: commissionRunApprovalRequests.reviewedBy,
        reason: commissionRunApprovalRequests.reason,
        reviewNote: commissionRunApprovalRequests.reviewNote,
      })
      .from(commissionRunApprovalRequests)
      .where(eq(commissionRunApprovalRequests.runId, id))
      .for("update");

    const blockingRequest = existingRequests.find(
      (r) => r.status === "PENDING" || r.status === "APPROVED",
    );
    if (blockingRequest) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "لا تُحذف تشغيلة لها طلب اعتماد معلّق أو معتمد؛ دليل الحوكمة دائم وغير قابل للمحو.",
      });
    }

    const clearedHistoricalRequestCount = existingRequests.length;
    if (clearedHistoricalRequestCount > 0) {
      if (actor) {
        await logAuditTx(
          tx,
          { userId: actor.userId, branchId: actor.branchId },
          {
            action: "commissions.runDeleteCleanedRequests",
            entityType: "commissionRun",
            entityId: id,
            oldValue: {
              period: run.period,
              clearedRequests: existingRequests,
            },
            newValue: { deleted: true },
          },
        );
      }
      await tx
        .delete(commissionRunApprovalRequests)
        .where(
          and(
            eq(commissionRunApprovalRequests.runId, id),
            inArray(commissionRunApprovalRequests.status, ["REJECTED", "STALE"]),
          ),
        );
    }

    await tx.delete(commissionRunLines).where(eq(commissionRunLines.runId, id));
    await tx.delete(commissionRuns).where(eq(commissionRuns.id, id));
    return {
      deleted: true as const,
      period: run.period,
      clearedHistoricalRequestCount,
    };
  });
}
