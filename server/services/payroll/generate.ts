import { assertDigitalCommissionPayoutReady } from "../commissions/digitalReconciliation";
import {
  getStandaloneDisbursedLinesMap,
  STANDALONE_COMMISSION_DISBURSED_MARKER,
} from "../commissions/disbursement";
import { OWNER_DEFERRED_COMMISSIONS_MARKER } from "../commissions/payrollReadiness";
// توليد مسيّر الرواتب الشهري (draft) — الدالّة الذرّية الرئيسية: رأس + بند لكل موظف غير منتهي
// الخدمة (نشط/في إجازة)، بالتقاط تشغيلة العمولات المعتمدة لنفس الشهر، تطبيق المكوّنات القانونية،
// استقطاع السلفة المقترح، وخصم الإجازة بلا راتب (أو نموذج الأجر بالحضور عند تفعيله).
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { hasUnclosedAttendancePunch } from "@shared/attendanceHours";
import { PAYROLL_ITEM_ATTENTION_PREFIX, fullEmployeeName, type PayrollPreflightPendingTermination } from "@shared/hr";
import {
  attendance,
  commissionRunLines,
  commissionRuns,
  employeeAdvances,
  employeePenalties,
  employees,
  employeeSpotBonuses,
  employeeTerminations,
  hrAttendancePunches,
  hrAttendanceSettings,
  leaveRequests,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { logger } from "../../logger";
import { processPendingFolds } from "../hrDevices";
import {
  listPendingAdvanceReceiptsForPeriodTx,
  listUnmaterializedLoanRequestsForPeriodTx,
} from "../advances";
import {
  computeDueAdvanceAmountForPeriod,
  filterDisbursedActiveAdvancesTx,
} from "../advances";
import { healAndRefoldMonthAttendance, recomputeMonthRates } from "../attendanceService";
import { computeAttendancePay, DEFAULT_WORK_SCHEDULE, hoursForDay, type AttendancePayResult, type WorkSchedule } from "../hr/attendancePay";
import { money, round2, toDbMoney } from "../money";
import { computeLegalComponents, getPayrollLegalSettings } from "../payrollLegalService";
import { assertPeriodOpen } from "../periodLockService";
import { applyDuePromotions } from "../promotionService";
import { applyDueEmployeeTransfersTx } from "../employeeTransferService";
import { applyDueEmployeeContracts } from "../employeeContractService";
import {
  projectIntraMonthWageSegmentsTx,
  resolveEmployeeWageOnDate,
} from "../hr/payrollWageBasis";
import { type Actor, requireDb, withTx } from "../tx";
import { isTransactionFatalError } from "../../lib/txFatalError";
import { baghdadToday } from "../businessDay";
import {
  assertPeriod,
  computeEmployeePenaltyDailyRate,
  computeNet,
  countDaysWithin,
  expandSpans,
  recomputeRunTotals,
  resolvePenaltyDeductionCap,
} from "./helpers";
import { getRun } from "./queries";
import { encodeTerminationWageCoverage } from "./terminationCoverage";
import { buildPayrollLegalPolicyEvidence } from "./legalSnapshot";
import { logAuditTx } from "../auditService";
import { allocatePenaltyCap, findLaterActivePenaltyAllocationTx, readPenaltySourcesTx, refreshPenaltyStatesTx, savePenaltyAllocationsTx } from "./penaltyAllocations";
import {
  findZeroAttendanceExemptEmployeesTx,
  listPendingTerminationsForPeriodTx,
} from "./readinessChecks";
import {
  encodeLeaveEncashmentEnvelope,
  LEAVE_ENCASHMENT_TYPE,
  parseLeaveEncashmentEnvelope,
} from "../hr/leaveEncashmentEnvelope";
import { projectAttendanceWage } from "../attendanceService";

export interface GeneratePayrollOptions {
  allowStaleAttendance?: boolean;
  staleAttendanceReason?: string;
  deferCommissions?: boolean;
}

export async function generatePayroll(
  period: string,
  actor: Actor & { role?: string | null; isOwner?: boolean | null },
  options?: GeneratePayrollOptions,
) {
  const p = assertPeriod(period);
  /*
   * حارس الشهر المستقبليّ: `applyDuePromotions` تُطبّق الترقيات المؤجَّلة التي بلغ تاريخُها
   * نهاية الفترة — **بأثرٍ دائم على employees.salary**. فخطأٌ مطبعيّ في الشهر (2027-08 بدل
   * 2026-08) كان يُقدّم زياداتٍ مؤجَّلةً سنةً كاملة، وحذفُ المسودّة لا يتراجع عنها.
   * الشهر الجاري هو أقصى ما يُولَّد؛ ما بعده لا معنى له تشغيلياً أصلاً.
   */
  const currentPeriod = baghdadToday().slice(0, 7);
  if (p > currentPeriod) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `لا يُولَّد مسيّر لشهر لم يبدأ بعد (${p}). أقصى شهر متاح: ${currentPeriod}.`,
    });
  }

  const db = requireDb();
  const [year, month] = p.split("-").map(Number);
  const periodEndYmd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const todayYmd = baghdadToday();
  const liveTransferCutoffYmd =
    periodEndYmd <= todayYmd ? periodEndYmd : todayYmd;
  let preflightCorrections: Map<number, string> | undefined;
  const [preExists] = await db
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
    })
    .from(payrollRuns)
    .where(eq(payrollRuns.period, p))
    .limit(1);
  const canRunPreflightFold =
    !preExists ||
    (preExists.status === "draft" && Number(preExists.revisionNo ?? 0) > 0);
  if (canRunPreflightFold) {
    await assertPeriodOpen(db as never, new Date(`${p}-01`));
    // Reject an unprovable historical wage before independent attendance healing can write rates.
    const preflightProjection = await withTx(async (tx) => {
      const covered = await tx.select({ employeeId: employeeTerminations.employeeId })
        .from(employeeTerminations).where(and(
          eq(employeeTerminations.status, "completed"),
          isNotNull(employeeTerminations.recognizedAt),
          isNull(employeeTerminations.recognitionReversedAt),
          sql`DATE_FORMAT(${employeeTerminations.lastDay}, '%Y-%m') = ${p}`,
        ));
      const coveredIds = new Set(covered.map((row) => Number(row.employeeId)));
      const wageRows = (await tx.select({
        id: employees.id, hireDate: employees.hireDate, payType: employees.payType, salary: employees.salary,
        allowances: employees.allowances, workSchedule: employees.workSchedule,
        dayRates: employees.dayRates, attendanceExempt: employees.attendanceExempt,
      }).from(employees).where(and(
        sql`(${employees.hireDate} IS NULL OR ${employees.hireDate} <= ${periodEndYmd})`,
        sql`(${employees.terminationDate} IS NULL OR ${employees.terminationDate} >= ${`${p}-01`})`,
        sql`(${employees.employmentStatus} <> 'terminated' OR ${employees.terminationDate} IS NOT NULL)`,
      ))).filter((row) => !coveredIds.has(Number(row.id)));
      const { projectedEndRows: projected, segmentsByEmployee } =
        await projectIntraMonthWageSegmentsTx(tx, wageRows, `${p}-01`, periodEndYmd);
      preflightCorrections = new Map(projected.filter((row) => row.payrollAttendanceCorrection).map((row) => [row.id, JSON.stringify(row.payrollAttendanceCorrection)]));
      return {
        projectedWages: new Map(projected.map((row) => [row.id, row])),
        segmentsByEmployee,
      };
    });
    // طيّ كافة البصمات المعلقة وتصحيح وطيّ سجلات الشهر قبل توليد المسيّر:
    // فشل الطيّ أو التصحيح يوقف التوليد بأمان (Fail-Closed) ما لم يُمرّر تجاوز موثّق من المالك/الأدمن
    // (ومع إعادة رمي أخطاء اتصال/قفل MySQL القاتلة دائماً بلا تجاوز).
    const canOverrideStaleAttendance =
      Boolean(options?.allowStaleAttendance) &&
      Boolean(options?.staleAttendanceReason && options.staleAttendanceReason.trim().length >= 10) &&
      (Boolean(actor.isOwner) || actor.role === "admin");

    try {
      await processPendingFolds();
    } catch (err) {
      if (isTransactionFatalError(err)) throw err;
      logger.warn({ err, period }, "payroll: تعذّر استكمال طيّ البصمات المعلقة قبل التوليد");
      if (!canOverrideStaleAttendance) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "[STALE_ATTENDANCE_SYNC_FAILED] تعذّر استكمال طيّ البصمات المعلقة قبل توليد الرواتب",
            why: "توقف طيّ بصمات أجهزة الحضور وقد تكون ساعات الشهر غير محدثة",
            doThis: "راجع سجل أجهزة البصمة وأعد المحاولة، أو فعّل التجاوز الموثّق للمالك مع ذكر السبب",
          }),
        });
      }
    }
    try {
      await healAndRefoldMonthAttendance(p, {
        projectedWages: preflightProjection.projectedWages,
        wageSegmentsByEmployee: preflightProjection.segmentsByEmployee,
      });
    } catch (err) {
      if (isTransactionFatalError(err)) throw err;
      logger.warn({ err, period }, "payroll: تعذّر استكمال تصحيح وطيّ سجلات الحضور قبل التوليد");
      if (!canOverrideStaleAttendance) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "[STALE_ATTENDANCE_SYNC_FAILED] تعذّر استكمال تصحيح وطيّ سجلات الحضور قبل توليد الرواتب",
            why: "تعذّرت إعادة احتساب سجلات الحضور للشهر قبل بناء مسوّدة المسيّر",
            doThis: "راجع سجلات الحضور للشهر وأعد المحاولة، أو فعّل التجاوز الموثّق للمالك مع ذكر السبب",
          }),
        });
      }
    }
  }

  return withTx(async (tx) => {
    // رفض التكرار لمسيّر جديد أو معتمد؛ أمّا المسودة المُعاد فتحها من اعتماد سابق (revisionNo > 0 ولها تاريخ محاسبي يمنع حذفها)
    // فتُعاد صياغة بنودها وروابطها في موضعها على نفس runId وrevisionNo دون كسر سجل payrollAccountingEvents.
    const [exists] = await tx
      .select({
        id: payrollRuns.id,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
      })
      .from(payrollRuns)
      .where(eq(payrollRuns.period, p))
      .for("update")
      .limit(1);
    let reopenedDraftRunId: number | null = null;
    let targetRevisionNo = 0;
    const reusableItemIdByEmp = new Map<number, number>();
    const referencedReopenedItemIds = new Set<number>();
    const historicalRevisionByRefItemId = new Map<number, number>();
    let allExistingReopenedItemIds: number[] = [];
    if (exists) {
      const isReopenedDraft =
        exists.status === "draft" && Number(exists.revisionNo) > 0;
      if (!isReopenedDraft) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `يوجد مسيّر رواتب لشهر ${p} بالفعل`,
        });
      }
      reopenedDraftRunId = Number(exists.id);
      targetRevisionNo = Number(exists.revisionNo);
      const existingReopenedItems = await tx
        .select({
          id: payrollItems.id,
          employeeId: payrollItems.employeeId,
        })
        .from(payrollItems)
        .where(
          and(
            eq(payrollItems.runId, reopenedDraftRunId),
            eq(payrollItems.revisionNo, targetRevisionNo),
          ),
        )
        .orderBy(asc(payrollItems.id))
        .for("update");
      allExistingReopenedItemIds = existingReopenedItems.map((r) =>
        Number(r.id),
      );
      const obligationRefs = await tx
        .select({
          itemId: payrollObligations.itemId,
          revisionNo: payrollObligations.revisionNo,
        })
        .from(payrollObligations)
        .where(
          and(
            eq(payrollObligations.runId, reopenedDraftRunId),
            isNotNull(payrollObligations.itemId),
          ),
        );
      for (const ref of obligationRefs) {
        if (ref.itemId != null) {
          const itId = Number(ref.itemId);
          const rev = Number(ref.revisionNo);
          referencedReopenedItemIds.add(itId);
          const prevRev = historicalRevisionByRefItemId.get(itId);
          if (prevRev == null || rev > prevRev) {
            historicalRevisionByRefItemId.set(itId, rev);
          }
        }
      }
      // Prefer reusing item IDs that are referenced by historical REVERSED payrollObligations
      for (const row of existingReopenedItems) {
        const empId = Number(row.employeeId);
        const itId = Number(row.id);
        const prev = reusableItemIdByEmp.get(empId);
        if (
          prev == null ||
          (!referencedReopenedItemIds.has(prev) &&
            referencedReopenedItemIds.has(itId))
        ) {
          reusableItemIdByEmp.set(empId, itId);
        }
      }
      const penaltyAllocations = await tx
        .select({ penaltyId: payrollPenaltyAllocations.penaltyId })
        .from(payrollPenaltyAllocations)
        .where(eq(payrollPenaltyAllocations.runId, reopenedDraftRunId))
        .for("update");
      const penaltyIds = penaltyAllocations.map((row) => Number(row.penaltyId));
      if (penaltyIds.length) {
        const later = await findLaterActivePenaltyAllocationTx(tx, penaltyIds, p);
        if (later) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر إعادة بناء مسودة الرواتب المعاد فتحها",
              why: `للعقوبة #${later.penaltyId} تخصيص في مسيّر لاحق (${later.period})`,
              doThis: "راجع المسيّر اللاحق واحذف مسودته أولاً إن كان ذلك مسموحاً",
            }),
          });
        }
      }
      await tx
        .delete(payrollPenaltyAllocations)
        .where(eq(payrollPenaltyAllocations.runId, reopenedDraftRunId));
      await tx
        .update(employeePenalties)
        .set({ payrollRunId: null, status: "APPROVED" })
        .where(eq(employeePenalties.payrollRunId, reopenedDraftRunId));
      await tx
        .update(employeeSpotBonuses)
        .set({ status: "APPROVED", paidAt: null, payrollRunId: null })
        .where(
          and(
            eq(employeeSpotBonuses.payrollRunId, reopenedDraftRunId),
            eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
            inArray(employeeSpotBonuses.status, ["APPROVED", "PAID"]),
          ),
        );
      await tx
        .update(employeeSpotBonuses)
        .set({ payrollRunId: null })
        .where(eq(employeeSpotBonuses.payrollRunId, reopenedDraftRunId));
      await tx
        .update(commissionRuns)
        .set({ payrollRunId: null })
        .where(eq(commissionRuns.payrollRunId, reopenedDraftRunId));
      if (penaltyIds.length) {
        await refreshPenaltyStatesTx(tx, penaltyIds);
      }
      const unreferencedOldItemIds = allExistingReopenedItemIds.filter(
        (itemId) =>
          !referencedReopenedItemIds.has(itemId) &&
          !Array.from(reusableItemIdByEmp.values()).includes(itemId),
      );
      if (unreferencedOldItemIds.length > 0) {
        await tx
          .delete(payrollItems)
          .where(inArray(payrollItems.id, unreferencedOldItemIds));
      }
    }

    // كنسة الترقيات المستحقّة (تدقيق ١٧/٧): تُطبّق الترقيات المعتمَدة المؤجَّلة (effectiveDate مستقبليّ
    // عند الاعتماد) التي بلغ تاريخُها آخرَ يوم في فترة المسيّر — **قبل** قراءة الرواتب أدناه ⇒ تسري
    // الزيادة في شهرها. (لا أثر إن لم توجد ترقياتٌ مستحقّة.)
    const recognizedTerminationWages = await tx
      .select({
        terminationId: employeeTerminations.id,
        employeeId: employeeTerminations.employeeId,
        settlementSnapshotHash: employeeTerminations.settlementSnapshotHash,
        earnedGrossWages: employeeTerminations.earnedGrossWages,
      })
      .from(employeeTerminations)
      .where(
        and(
          eq(employeeTerminations.status, "completed"),
          isNotNull(employeeTerminations.recognizedAt),
          isNull(employeeTerminations.recognitionReversedAt),
          sql`DATE_FORMAT(${employeeTerminations.lastDay}, '%Y-%m') = ${p}`,
        ),
      )
      .orderBy(employeeTerminations.employeeId, employeeTerminations.id)
      .for("share");
    const terminationCoveredEmployeeIds = new Set(
      recognizedTerminationWages.map((row) => Number(row.employeeId)),
    );
    await applyDueEmployeeContracts(tx, periodEndYmd);
    await applyDueEmployeeTransfersTx(tx, liveTransferCutoffYmd);
    await applyDuePromotions(tx, periodEndYmd);

    // كل الموظفين غير منتهي الخدمة (نشطون + في إجازة).
    const emps = (await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        payType: employees.payType,
        salary: employees.salary,
        allowances: employees.allowances,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        hireDate: employees.hireDate,
        terminationDate: employees.terminationDate,
        workSchedule: employees.workSchedule,
        dayRates: employees.dayRates,
        attendanceExempt: employees.attendanceExempt,
      })
      .from(employees)
      .where(
        and(
          sql`(${employees.hireDate} IS NULL OR ${employees.hireDate} <= ${periodEndYmd})`,
          sql`(${employees.terminationDate} IS NULL OR ${employees.terminationDate} >= ${`${p}-01`})`,
          sql`(${employees.employmentStatus} <> 'terminated' OR ${employees.terminationDate} IS NOT NULL)`,
        ),
      )
      .orderBy(employees.id)).filter(
        (employee) => !terminationCoveredEmployeeIds.has(Number(employee.id)),
      );

    // commissions (٦/٧/٢٦): التقاط تشغيلة العمولات **المعتمدة** لنفس الشهر — بند «عمولة» لكل
    // موظف داخل نفس المعاملة (قفل رأس التشغيلة يمنع سباق إلغاء الاعتماد أثناء التوليد).
    // uq_payroll_period + ON DELETE SET NULL على payrollRunId يضمنان الالتقاط مرّة واحدة بالضبط:
    // حذف مسودة المسيّر يفكّ الربط تلقائياً فيلتقطها التوليد التالي بلا ازدواج.
    const deferCommissions = Boolean(options?.deferCommissions);
    const [rawCommissionRun] = deferCommissions
      ? []
      : await tx
          .select()
          .from(commissionRuns)
          .where(and(eq(commissionRuns.period, p), eq(commissionRuns.status, "approved")))
          .for("update");
    let commissionRun: typeof rawCommissionRun | null = null;
    const commissionByEmp = new Map<number, Decimal>();
    if (rawCommissionRun) {
      const standalonePaidMap = await getStandaloneDisbursedLinesMap(
        tx,
        Number(rawCommissionRun.id),
      );
      const isMarkedStandalone = String(rawCommissionRun.notes ?? "").includes(
        STANDALONE_COMMISSION_DISBURSED_MARKER,
      );
      const cLines = await tx
        .select({
          id: commissionRunLines.id,
          employeeId: commissionRunLines.employeeId,
          commissionAmount: commissionRunLines.commissionAmount,
        })
        .from(commissionRunLines)
        .where(eq(commissionRunLines.runId, Number(rawCommissionRun.id)));
      const positiveLines = cLines.filter((l) =>
        money(l.commissionAmount).gt(0),
      );
      const allStandalonePaid =
        isMarkedStandalone ||
        (positiveLines.length > 0 &&
          positiveLines.every((l) => standalonePaidMap.has(Number(l.id))));
      if (!allStandalonePaid) {
        await assertDigitalCommissionPayoutReady(tx, rawCommissionRun);
        if (rawCommissionRun.payrollRunId != null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "تشغيلة العمولات مرتبطة بمسيّر آخر — فكّ الربط أولاً.",
          });
        }
        let capturedAnyRemainingLine = false;
        for (const l of cLines) {
          if (standalonePaidMap.has(Number(l.id))) continue;
          const lineAmt = Decimal.max(0, money(l.commissionAmount));
          commissionByEmp.set(Number(l.employeeId), lineAmt);
          if (lineAmt.gt(0)) capturedAnyRemainingLine = true;
        }
        // Bind payrollRunId whenever any remaining undisbursed lines (or a 0-total run with 0 standalone payouts)
        // are captured into this draft payroll run, preventing concurrent standalone disbursement double-pay.
        if (capturedAnyRemainingLine || standalonePaidMap.size === 0) {
          commissionRun = rawCommissionRun;
        }
      }
    }

    // GAP-03 & SP-01: استعلام المكافآت الفورية المعتمدة للإضافة إلى الراتب (PAYROLL_ADDITION)
    // يشمل الموظفين المشمولين بتسوية إنهاء خدمة وسط الشهر أو المفصولين سابقاً متى كان تاريخ تعيينهم <= نهاية الشهر،
    // مع استبعاد التعيينات المستقبلية التي لم تبدأ بعد.
    const allPeriodHiredEmployees = await tx
      .select({ id: employees.id, hireDate: employees.hireDate })
      .from(employees)
      .where(
        sql`(${employees.hireDate} IS NULL OR ${employees.hireDate} <= ${periodEndYmd})`,
      )
      .orderBy(asc(employees.id));
    const eligiblePayrollEmployeeIds = allPeriodHiredEmployees
      .filter(
        (e) =>
          e.hireDate == null ||
          String(e.hireDate).slice(0, 10) <= periodEndYmd,
      )
      .map((employee) => Number(employee.id));
    const approvedSpotBonuses =
      eligiblePayrollEmployeeIds.length > 0
        ? await tx
            .select({
              id: employeeSpotBonuses.id,
              employeeId: employeeSpotBonuses.employeeId,
              amount: employeeSpotBonuses.amount,
              reason: employeeSpotBonuses.reason,
            })
            .from(employeeSpotBonuses)
            .where(
              and(
                inArray(
                  employeeSpotBonuses.employeeId,
                  eligiblePayrollEmployeeIds,
                ),
                eq(employeeSpotBonuses.status, "APPROVED"),
                eq(
                  employeeSpotBonuses.disbursementType,
                  "PAYROLL_ADDITION",
                ),
                isNull(employeeSpotBonuses.payrollRunId),
                // ذمم قديمة معتمدة لم يلتقطها مسيّر شهرها تبقى مستحقة لأول مسيّر تالٍ؛
                // NULL إرثي يُسترد تحفظياً، بينما اعتماد شهرٍ مستقبلي لا يُعجّل صرفه.
                or(
                  isNull(employeeSpotBonuses.approvedAt),
                  sql`DATE_FORMAT(CONVERT_TZ(${employeeSpotBonuses.approvedAt}, '+00:00', '+03:00'), '%Y-%m') <= ${p}`,
                ),
              ),
            )
            .orderBy(asc(employeeSpotBonuses.id))
            .for("update")
        : [];

    const spotBonusByEmp = new Map<number, { total: Decimal; ids: number[]; reasons: string[] }>();
    for (const b of approvedSpotBonuses) {
      const empId = Number(b.employeeId);
      const bAmt = money(b.amount);
      const curr = spotBonusByEmp.get(empId) ?? { total: new Decimal(0), ids: [], reasons: [] };
      curr.total = curr.total.plus(bAmt);
      curr.ids.push(Number(b.id));
      if (b.reason) curr.reasons.push(b.reason);
      spotBonusByEmp.set(empId, curr);
    }

    // IL-02: استعلام تعويضات الإجازات المعتمدة للإضافة إلى الراتب (PAYROLL_ADDITION)
    const rawLeaveEncashments =
      eligiblePayrollEmployeeIds.length > 0
        ? await tx
            .select({
              id: leaveRequests.id,
              employeeId: leaveRequests.employeeId,
              reason: leaveRequests.reason,
            })
            .from(leaveRequests)
            .where(
              and(
                inArray(leaveRequests.employeeId, eligiblePayrollEmployeeIds),
                eq(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
                eq(leaveRequests.status, "approved"),
              ),
            )
            .orderBy(asc(leaveRequests.id))
            .for("update")
        : [];
    const leaveEncashmentByEmp = new Map<
      number,
      {
        total: Decimal;
        rows: Array<{
          id: number;
          env: NonNullable<ReturnType<typeof parseLeaveEncashmentEnvelope>>;
        }>;
      }
    >();
    for (const encRow of rawLeaveEncashments) {
      const env = parseLeaveEncashmentEnvelope(encRow.reason);
      if (!env || env.disbursementType !== "PAYROLL_ADDITION") continue;
      if (
        env.payrollRunId != null &&
        (reopenedDraftRunId == null ||
          Number(env.payrollRunId) !== Number(reopenedDraftRunId))
      ) {
        continue;
      }
      if (env.payrollPeriod != null && env.payrollPeriod > p) continue;
      const empId = Number(encRow.employeeId);
      const curr = leaveEncashmentByEmp.get(empId) ?? {
        total: new Decimal(0),
        rows: [],
      };
      curr.total = curr.total.plus(money(env.amount));
      curr.rows.push({ id: Number(encRow.id), env });
      leaveEncashmentByEmp.set(empId, curr);
    }

    // اكتمال التسوية: موظف له سطر عمولة أو مكافأة فورية أو تعويض إجازة لكنه خارج قائمة التوليد (فُصل بعد أن باع أو استحق)
    // يُلحق ببند أجرٍ صفري كي تُصرف مستحقاته مرّة واحدة ولا تضيع.
    const listedIds = new Set(emps.map((e) => Number(e.id)));
    const zeroGrossIds = new Set<number>();
    const missingCandidateIds = new Set([
      ...Array.from(commissionByEmp.keys()),
      ...Array.from(spotBonusByEmp.keys()),
      ...Array.from(leaveEncashmentByEmp.keys()),
    ]);
    const missingIds = Array.from(missingCandidateIds).filter(
      (id) =>
        (money(commissionByEmp.get(id) ?? 0).gt(0) ||
          (spotBonusByEmp.get(id)?.total.gt(0) ?? false) ||
          (leaveEncashmentByEmp.get(id)?.total.gt(0) ?? false)) &&
        !listedIds.has(id),
    );
    if (missingIds.length > 0) {
      const extra = await tx
        .select({
          id: employees.id,
          branchId: employees.branchId,
          payType: employees.payType,
          salary: employees.salary,
          allowances: employees.allowances,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          hireDate: employees.hireDate,
          terminationDate: employees.terminationDate,
          workSchedule: employees.workSchedule,
          dayRates: employees.dayRates,
          attendanceExempt: employees.attendanceExempt,
        })
        .from(employees)
        .where(inArray(employees.id, missingIds));
      for (const e of extra) {
        zeroGrossIds.add(Number(e.id));
        emps.push(e);
      }
    }

    // الحارس بعد الاكتمال عمداً: منشأة كلُّ من تبقّى فيها مفصولون ذوو عمولات معتمدة
    // يجب أن تستطيع توليد مسيّر تسويتهم (بنود أجرٍ صفري بعمولة) — كان الحارس المبكر يمنعها.
    if (emps.length === 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يوجد موظفون لتوليد مسيّر لهم" });
    }

    const pendingTerminations = await listPendingTerminationsForPeriodTx(
      tx,
      periodEndYmd,
      { employeeIds: emps.map((e) => Number(e.id)), lockShare: false },
    );
    if (pendingTerminations.length > 0) {
      const summary = pendingTerminations
        .slice(0, 3)
        .map((t) => `${t.employeeName} (آخر يوم: ${t.lastDay})`)
        .join("، ");
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن توليد مسيّر الرواتب",
          why: `توجد ${pendingTerminations.length} إجراءات إنهاء خدمة معلّقة بتاريخ استحقاق ضمن أو قبل شهر ${p}: ${summary}${pendingTerminations.length > 3 ? "…" : ""}`,
          doThis: "أكمل إجراءات إنهاء الخدمة المعلّقة من شاشة الترقيات وإنهاء الخدمة ثم أعد توليد المسيّر",
        }),
      });
    }

    const { projectedEndRows: projected, segmentsByEmployee: wageSegmentsByEmployee } =
      await projectIntraMonthWageSegmentsTx(
        tx,
        emps.filter((employee) => !zeroGrossIds.has(Number(employee.id))),
        `${p}-01`,
        periodEndYmd,
      );
    const currentCorrections = new Map(projected.filter((row) => row.payrollAttendanceCorrection).map((row) => [row.id, JSON.stringify(row.payrollAttendanceCorrection)]));
    if (preflightCorrections && (preflightCorrections.size !== currentCorrections.size ||
        Array.from(preflightCorrections.entries()).some(([id, evidence]) => currentCorrections.get(id) !== evidence)))
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر توليد مسير الرواتب",
        why: "تغيّر إقرار الإعفاء التاريخي أثناء التجهيز",
        doThis: "راجع بيانات الموظف ثم أعد توليد المسير",
      }) });
    const correctionByEmployee = new Map(projected.filter((row) => row.payrollAttendanceCorrection).map((row) => [row.id, row.payrollAttendanceCorrection!]));
    const projectedWages = new Map(projected.map((employee) => [employee.id, employee]));
    const effectiveEmployees = emps.map((employee) => projectedWages.get(employee.id) ?? employee);
    emps.splice(0, emps.length, ...effectiveEmployees);
    // Attendance and the payroll lines must use the same period-specific (and intra-month segment) wage basis.
    await recomputeMonthRates(
      { period: p, skipRunLockCheck: true, projectedWages, wageSegmentsByEmployee },
      tx,
    );

    const monthStart = `${p}-01`;
    const activeSuspensionRows = emps.length
      ? await tx
          .select({
            employeeId: employeePenalties.employeeId,
            suspensionFrom: employeePenalties.suspensionFrom,
            suspensionTo: employeePenalties.suspensionTo,
          })
          .from(employeePenalties)
          .where(
            and(
              inArray(
                employeePenalties.employeeId,
                emps.map((e) => Number(e.id)),
              ),
              eq(employeePenalties.penaltyType, "SUSPENSION"),
              inArray(employeePenalties.status, ["APPROVED", "APPLIED"]),
              isNotNull(employeePenalties.suspensionFrom),
              isNotNull(employeePenalties.suspensionTo),
              sql`${employeePenalties.suspensionFrom} <= ${periodEndYmd}`,
              sql`${employeePenalties.suspensionTo} >= ${monthStart}`,
            ),
          )
          .orderBy(asc(employeePenalties.id))
      : [];
    const suspensionSpans = new Map<
      number,
      Array<{ from: string; to: string }>
    >();
    for (const sr of activeSuspensionRows) {
      if (!sr.suspensionFrom || !sr.suspensionTo) continue;
      const empId = Number(sr.employeeId);
      const arr = suspensionSpans.get(empId) ?? [];
      arr.push({
        from: String(sr.suspensionFrom).slice(0, 10),
        to: String(sr.suspensionTo).slice(0, 10),
      });
      suspensionSpans.set(empId, arr);
    }
    const suspendedDatesByEmp = new Map<number, Set<string>>();
    for (const [empId, spans] of Array.from(suspensionSpans.entries())) {
      suspendedDatesByEmp.set(empId, expandSpans(spans, monthStart, periodEndYmd));
    }

    /*
     * الأجر بالحضور (0138) — معطَّل افتراضياً. عند تفعيله يصير أجرُ الشهريّ محسوباً من
     * ساعات حضوره الفعلية بسعر ساعته (راتبه ÷ ساعات دوامه)، بدل الراتب الثابت بالتناسب.
     * نقرأ الإعداد + أيام الإجازات المعتمدة (مدفوعة/بلا راتب) + ساعات الحضور لكل يوم.
     */
    const [attSettings] = await tx.select().from(hrAttendanceSettings).where(eq(hrAttendanceSettings.id, 1)).limit(1);
    const attendancePayOn = !!attSettings?.attendancePayEnabled;
    // الجدول العامّ أُلغي (0140): لكل موظف جدولُه، ومن لم يُضبط يقع على ثابت الكود.
    const defaultSchedule = DEFAULT_WORK_SCHEDULE;
    const maxDaily = Number(attSettings?.maxDailyHours ?? 12);
    const payFrom = attSettings?.attendancePayFrom ? String(attSettings.attendancePayFrom) : null;

    /*
     * تُجلب الفترات غير المدفوعة أولاً قبل مسح صفوف الحضور حتى لا تندمج صفوف LEAVE
     * الخاصة بإجازات بلا راتب ضمن الإجازات المدفوعة للساعيين أو الشهريين (Critical 1 / SP-02).
     */
    const leaveRows = await tx
      .select({
        employeeId: leaveRequests.employeeId,
        fromDate: leaveRequests.fromDate,
        toDate: leaveRequests.toDate,
      })
      .from(leaveRequests)
      .where(
        and(
          ne(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
          eq(leaveRequests.paid, false),
          eq(leaveRequests.status, "approved"),
          sql`${leaveRequests.fromDate} <= LAST_DAY(${monthStart}) AND ${leaveRequests.toDate} >= ${monthStart}`,
        ),
      );
    const unpaidLeaveSpans = new Map<number, Array<{ from: string; to: string }>>();
    const unpaidLeaveDatesByEmp = new Map<number, Set<string>>();
    for (const r of leaveRows) {
      const k = Number(r.employeeId);
      const arr = unpaidLeaveSpans.get(k) ?? [];
      arr.push({ from: String(r.fromDate), to: String(r.toDate) });
      unpaidLeaveSpans.set(k, arr);
    }
    for (const [empIdKey, spans] of Array.from(unpaidLeaveSpans.entries())) {
      unpaidLeaveDatesByEmp.set(
        empIdKey,
        expandSpans(spans, `${p}-01`, periodEndYmd),
      );
    }

    // مجاميع حضور الشهر لموظفي الساعة (amount + hours) + ساعات الحضور لكل يوم — مع استبعاد أيام الإيقاف المؤقت عن العمل.
    const attMap = new Map<number, { amount: string; hours: string }>();
    const attTotalsAcc = new Map<number, { amount: Decimal; hours: Decimal }>();
    const dailyAttendance = new Map<number, Map<string, Decimal>>();
    /*
     * أيامٌ **مفتوحة** (دخولٌ بلا انصراف أو فترة ثانية مفتوحة) لكل موظف — تُفحص لجميع الموظفين
     * (الشهريين والساعيين) حتى حين يكون `attendancePayOn` معطّلاً للشهريّ.
     */
    const openAttendance = new Map<number, Set<string>>();
    const manualLeaveAttendance: Array<{ employeeId: number; date: string }> = [];
    const creditedHourlyDatesByEmp = new Map<number, Set<string>>();
    const rows = await tx
      .select({
        employeeId: attendance.employeeId,
        date: attendance.attendanceDate,
        status: attendance.status,
        source: attendance.source,
        hours: attendance.hours,
        amount: attendance.amount,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        needsReview: attendance.needsReview,
        reviewReason: attendance.reviewReason,
        notes: attendance.notes,
      })
      .from(attendance)
      .where(sql`DATE_FORMAT(${attendance.attendanceDate}, '%Y-%m') = ${p} AND ${attendance.status} IN ('PRESENT', 'LATE', 'LEAVE')`);
    for (const r of rows) {
      const k = Number(r.employeeId);
      const ymd = String(r.date).slice(0, 10);
      if (suspendedDatesByEmp.get(k)?.has(ymd)) {
        continue;
      }
      if (r.status === "LEAVE") {
        const isUnpaidLeaveDate = unpaidLeaveDatesByEmp.get(k)?.has(ymd) === true;
        const isZeroLeavePlaceholder =
          r.source === "leave" && money(r.hours ?? 0).lte(0);
        if (!isUnpaidLeaveDate && !isZeroLeavePlaceholder) {
          manualLeaveAttendance.push({ employeeId: k, date: ymd });
        }
        if (
          !isUnpaidLeaveDate &&
          money(r.hours ?? 0).gt(0) &&
          money(r.amount ?? 0).gt(0)
        ) {
          const prevAcc = attTotalsAcc.get(k) ?? {
            amount: new Decimal(0),
            hours: new Decimal(0),
          };
          attTotalsAcc.set(k, {
            amount: prevAcc.amount.plus(money(r.amount ?? 0)),
            hours: prevAcc.hours.plus(money(r.hours ?? 0)),
          });
          const credSet = creditedHourlyDatesByEmp.get(k) ?? new Set<string>();
          credSet.add(ymd);
          creditedHourlyDatesByEmp.set(k, credSet);
        }
        continue;
      }
      const credSet = creditedHourlyDatesByEmp.get(k) ?? new Set<string>();
      credSet.add(ymd);
      creditedHourlyDatesByEmp.set(k, credSet);
      const prevAcc = attTotalsAcc.get(k) ?? {
        amount: new Decimal(0),
        hours: new Decimal(0),
      };
      attTotalsAcc.set(k, {
        amount: prevAcc.amount.plus(money(r.amount ?? 0)),
        hours: prevAcc.hours.plus(money(r.hours ?? 0)),
      });
      if (attendancePayOn) {
        const m = dailyAttendance.get(k) ?? new Map<string, Decimal>();
        m.set(ymd, money(r.hours ?? 0));
        dailyAttendance.set(k, m);
      }
      if (hasUnclosedAttendancePunch(r)) {
        const o = openAttendance.get(k) ?? new Set<string>();
        o.add(ymd);
        openAttendance.set(k, o);
      }
    }
    for (const [empId, acc] of Array.from(attTotalsAcc.entries())) {
      attMap.set(empId, {
        amount: toDbMoney(acc.amount),
        hours: acc.hours.toFixed(2),
      });
    }

    // أيام الإجازات المعتمدة **المدفوعة** (تُجلب دائماً لاحتساب أجر إجازة الساعي SP-02 وكذلك مسار الحضور).
    const paidLeaveSpans = new Map<number, Array<{ from: string; to: string }>>();
    {
      const rows = await tx
        .select({ employeeId: leaveRequests.employeeId, fromDate: leaveRequests.fromDate, toDate: leaveRequests.toDate })
        .from(leaveRequests)
        .where(
          and(
            ne(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
            eq(leaveRequests.paid, true),
            eq(leaveRequests.status, "approved"),
            sql`${leaveRequests.fromDate} <= LAST_DAY(${monthStart}) AND ${leaveRequests.toDate} >= ${monthStart}`,
          ),
        );
      for (const r of rows) {
        const k = Number(r.employeeId);
        const arr = paidLeaveSpans.get(k) ?? [];
        arr.push({ from: String(r.fromDate), to: String(r.toDate) });
        paidLeaveSpans.set(k, arr);
      }
      if (attendancePayOn) {
        for (const ml of manualLeaveAttendance) {
          if (unpaidLeaveDatesByEmp.get(ml.employeeId)?.has(ml.date)) continue;
          const arr = paidLeaveSpans.get(ml.employeeId) ?? [];
          arr.push({ from: ml.date, to: ml.date });
          paidLeaveSpans.set(ml.employeeId, arr);
        }
      }
    }

    // ترتيب الأقفال الكلي §1: العقوبات وتخصيصاتها قبل السلف.
    // Reserve exact portions, including a zero marker when this month's cap is exhausted.
    // Previously applied legacy records are deliberately not reconstructed.
    const penaltySources = await readPenaltySourcesTx(tx, emps.map((e) => Number(e.id)), p);

    const rawActiveAdvances = emps.length
      ? await tx
          .select()
          .from(employeeAdvances)
          .where(
            and(
              inArray(
                employeeAdvances.employeeId,
                emps.map((e) => Number(e.id)),
              ),
              eq(employeeAdvances.status, "ACTIVE"),
            ),
          )
          .orderBy(asc(employeeAdvances.id))
      : [];
    const activeAdvances = await filterDisbursedActiveAdvancesTx(
      tx,
      rawActiveAdvances,
    );

    // المكوّنات القانونية العراقية (البند ④): إعدادات مفردة تُقرأ مرّة واحدة داخل المعاملة (لقطة).
    // **كل مكوّن معطَّل افتراضياً** ⇒ computeLegalComponents تُعيد صفراً ⇒ صفر أثر على deductions/net
    // (انحدار صفريّ مُثبَت باختبار). النِّسب/الشرائح يضبطها المالك مع محاسبه القانونيّ.
    const legalSettings = await getPayrollLegalSettings(tx);
    const legalPolicy = buildPayrollLegalPolicyEvidence(legalSettings);

    // رأس المسيّر (مسودة) — المجاميع تُحدَّث بعد إدراج البنود.
    const terminationCoverageNote = encodeTerminationWageCoverage(
      p,
      recognizedTerminationWages.map((row) => {
        if (!row.settlementSnapshotHash) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `لقطة تسوية نهاية الخدمة #${row.terminationId} ناقصة؛ لا يمكن إثبات تغطية أجر الموظف #${row.employeeId}.`,
          });
        }
        return {
          terminationId: Number(row.terminationId),
          employeeId: Number(row.employeeId),
          settlementSnapshotHash: row.settlementSnapshotHash,
          earnedGrossWages: money(row.earnedGrossWages).toFixed(2),
          payrollCommission: money(commissionByEmp.get(Number(row.employeeId)) ?? 0).toFixed(2),
          payrollSpotBonus: round2(spotBonusByEmp.get(Number(row.employeeId))?.total ?? 0).toFixed(2),
        };
      }),
    );
    const initialRunNotes = deferCommissions
      ? terminationCoverageNote
        ? `${terminationCoverageNote} | ${OWNER_DEFERRED_COMMISSIONS_MARKER}`
        : OWNER_DEFERRED_COMMISSIONS_MARKER
      : terminationCoverageNote;
    let runId: number;
    if (reopenedDraftRunId != null) {
      await tx
        .update(payrollRuns)
        .set({
          branchId: actor.branchId ?? null,
          status: "draft",
          snapshotVersion: 3,
          employeeCount: 0,
          totalGross: "0",
          totalOvertime: "0",
          totalDeductions: "0",
          totalNet: "0",
          notes: initialRunNotes,
          legalPolicySnapshot: legalPolicy.snapshot,
          legalPolicyHash: legalPolicy.hash,
          approvalSnapshotHash: null,
          createdBy: actor.userId,
        })
        .where(eq(payrollRuns.id, reopenedDraftRunId));
      runId = reopenedDraftRunId;
    } else {
      const runRes = await tx.insert(payrollRuns).values({
        period: p,
        branchId: actor.branchId ?? null,
        status: "draft",
        snapshotVersion: 3,
        employeeCount: 0,
        totalGross: "0",
        totalOvertime: "0",
        totalDeductions: "0",
        totalNet: "0",
        notes: initialRunNotes,
        legalPolicySnapshot: legalPolicy.snapshot,
        legalPolicyHash: legalPolicy.hash,
        createdBy: actor.userId,
      });
      runId = extractInsertId(runRes);
    }
    const attendancePayByEmp = new Map<number, AttendancePayResult>();
    /**
     * أيامٌ مفتوحة موسومة (دخولٌ بلا انصراف) — تُرافق نتيجة التوليد فتراها الشاشة.
     * ليست استبعاداً: أصحابُها لهم بنودٌ بساعاتهم المؤكَّدة، والوسمُ نداءٌ للتصحيح قبل الاعتماد.
     */
    const attendanceFlagged: Array<{
      employeeId: number;
      employeeName: string;
      openDays: number;
      openDates: string[];
    }> = [];

    const reusedItemIds = new Set<number>();
    for (const e of emps) {
      const monthly = e.payType === "monthly";
      const zeroGross = zeroGrossIds.has(Number(e.id));
      let autoOvertime = new Decimal(0);
      /*
       * هل يسلك هذا الموظف مسارَ الحضور؟ بوّابةٌ **لكل موظف** لا عامّة: المُعفى يبقى على
       * المسار الثابت ولو كان الأجر بالحضور مفعَّلاً للشركة — ويلزمه خصمُ الإجازة القديم
       * (قرار المالك: الإجازات تبقى تعمل للمُعفى). البوّابة العامّة كانت تُسقطه عنه.
       */
      const onAttendancePath = monthly && attendancePayOn && !e.attendanceExempt && !zeroGross;
      const periodStart = `${p}-01`;
      const employmentStart = e.hireDate && e.hireDate > periodStart ? e.hireDate : periodStart;
      const employmentEnd = e.terminationDate && e.terminationDate < periodEndYmd ? e.terminationDate : periodEndYmd;
      const activeDays =
        employmentEnd < employmentStart
          ? 0
          : Math.floor(
              (Date.parse(`${employmentEnd}T00:00:00Z`) - Date.parse(`${employmentStart}T00:00:00Z`)) / 86_400_000,
            ) + 1;
      const daysInPeriod = Number(periodEndYmd.slice(8, 10));
      const employmentRatio = new Decimal(activeDays).div(daysInPeriod);
      const rawEmpSegments = wageSegmentsByEmployee.get(Number(e.id));
      const activeWageSegments =
        !zeroGross && rawEmpSegments && rawEmpSegments.length > 1 && employmentEnd >= employmentStart
          ? rawEmpSegments
              .map((seg) => ({
                from: seg.from > employmentStart ? seg.from : employmentStart,
                to: seg.to < employmentEnd ? seg.to : employmentEnd,
                employee: seg.employee,
              }))
              .filter((seg) => seg.to >= seg.from)
          : [];
      const hasMultiWageSegments = activeWageSegments.length > 1;
      const proratedSegmentAllowances = hasMultiWageSegments
        ? round2(
            activeWageSegments.reduce((sum, seg) => {
              const segDays =
                Math.floor(
                  (Date.parse(`${seg.to}T00:00:00Z`) -
                    Date.parse(`${seg.from}T00:00:00Z`)) /
                    86_400_000,
                ) + 1;
              return sum.plus(
                money(seg.employee.allowances ?? 0)
                  .times(segDays)
                  .div(daysInPeriod),
              );
            }, new Decimal(0)),
          )
        : null;
      const proratedSegmentBasic = hasMultiWageSegments
        ? round2(
            activeWageSegments.reduce((sum, seg) => {
              const segDays =
                Math.floor(
                  (Date.parse(`${seg.to}T00:00:00Z`) -
                    Date.parse(`${seg.from}T00:00:00Z`)) /
                    86_400_000,
                ) + 1;
              return sum.plus(
                money(seg.employee.salary ?? 0)
                  .times(segDays)
                  .div(daysInPeriod),
              );
            }, new Decimal(0)),
          )
        : null;
      const allowances = zeroGross
        ? new Decimal(0)
        : (proratedSegmentAllowances ??
          round2(money(e.allowances ?? 0).times(employmentRatio)));
      let gross: Decimal;
      let hours: string | null;
      if (zeroGross) {
        // تسوية نهائية لمفصولٍ ذي عمولة مستحقة — لا راتب، عمولة فقط.
        gross = new Decimal(0);
        hours = null;
      } else if (onAttendancePath) {
        /*
         * نموذج الحضور: الأجر = ساعات الحضور الفعلية × سعر ساعته (راتبه ÷ ساعات دوامه).
         * الغياب بلا أجر، والإجازة المدفوعة يوم دوامٍ كامل، وبلا راتب لا تُحتسب —
         * ولذلك لا يُطبَّق عليه خصمُ الإجازة القديم أدناه (وإلا خُصمت مرّتين).
         */
        const computeOneSegPay = (
          segEmp: typeof e,
          segFrom: string,
          segTo: string,
          extra?: {
            wholeMonthScheduledHoursOverride?: Decimal;
            hasPriorSegmentPayable?: boolean;
          },
        ): AttendancePayResult =>
          computeAttendancePay({
            salary: money(segEmp.salary ?? 0),
            employmentStart: segFrom,
            employmentEnd: segTo,
            schedule:
              segEmp.workSchedule && typeof segEmp.workSchedule === "object"
                ? (segEmp.workSchedule as WorkSchedule)
                : defaultSchedule,
            dayRates:
              segEmp.dayRates && typeof segEmp.dayRates === "object"
                ? (segEmp.dayRates as Record<string, number>)
                : null,
            payType: segEmp.payType,
            attendedHoursByDate: dailyAttendance.get(Number(e.id)) ?? new Map(),
            openDates: openAttendance.get(Number(e.id)) ?? new Set(),
            paidLeaveDates: expandSpans(
              paidLeaveSpans.get(Number(e.id)) ?? [],
              segFrom,
              segTo,
            ),
            unpaidLeaveDates: expandSpans(
              [
                ...(unpaidLeaveSpans.get(Number(e.id)) ?? []),
                ...(suspensionSpans.get(Number(e.id)) ?? []),
              ],
              segFrom,
              segTo,
            ),
            payFrom,
            monthStart: periodStart,
            monthEnd: periodEndYmd,
            maxDailyHours: maxDaily,
            ...extra,
          });

        const pay: AttendancePayResult = hasMultiWageSegments
          ? (() => {
              const priorSegs = activeWageSegments.slice(0, -1);
              const lastSeg = activeWageSegments[activeWageSegments.length - 1]!;
              const priorPays = priorSegs.map((seg) =>
                computeOneSegPay(seg.employee, seg.from, seg.to),
              );
              const coversFullMonth =
                employmentStart <= periodStart &&
                employmentEnd >= periodEndYmd &&
                lastSeg.to >= periodEndYmd;
              let lastExtra:
                | {
                    wholeMonthScheduledHoursOverride?: Decimal;
                    hasPriorSegmentPayable?: boolean;
                  }
                | undefined;
              if (coversFullMonth) {
                const priorScheduled = priorPays.reduce(
                  (s, pItem) => s.plus(money(pItem.scheduledHours)),
                  new Decimal(0),
                );
                const priorPayable = priorPays.reduce(
                  (s, pItem) => s.plus(money(pItem.payableHours)),
                  new Decimal(0),
                );
                const probeLast = computeOneSegPay(
                  lastSeg.employee,
                  lastSeg.from,
                  lastSeg.to,
                );
                lastExtra = {
                  wholeMonthScheduledHoursOverride: priorScheduled.plus(
                    money(probeLast.scheduledHours),
                  ),
                  hasPriorSegmentPayable: priorPayable.gt(0),
                };
              }
              const lastPay = computeOneSegPay(
                lastSeg.employee,
                lastSeg.from,
                lastSeg.to,
                lastExtra,
              );
              const segPays = [...priorPays, lastPay];
              return {
                ...lastPay,
                scheduledHours: segPays
                  .reduce((s, pItem) => s.plus(money(pItem.scheduledHours)), new Decimal(0))
                  .toFixed(2),
                payableHours: segPays
                  .reduce((s, pItem) => s.plus(money(pItem.payableHours)), new Decimal(0))
                  .toFixed(2),
                shortMonthHours: segPays
                  .reduce((s, pItem) => s.plus(money(pItem.shortMonthHours)), new Decimal(0))
                  .toFixed(2),
                restWorkedHours: segPays
                  .reduce((s, pItem) => s.plus(money(pItem.restWorkedHours)), new Decimal(0))
                  .toFixed(2),
                shortHours: segPays
                  .reduce((s, pItem) => s.plus(money(pItem.shortHours)), new Decimal(0))
                  .toFixed(2),
                basePay: toDbMoney(
                  round2(
                    segPays.reduce(
                      (s, pItem) => s.plus(money(pItem.basePay)),
                      new Decimal(0),
                    ),
                  ),
                ),
                overtimePay: toDbMoney(
                  round2(
                    segPays.reduce(
                      (s, pItem) => s.plus(money(pItem.overtimePay)),
                      new Decimal(0),
                    ),
                  ),
                ),
                absentDays: segPays.reduce((s, pItem) => s + pItem.absentDays, 0),
                unpaidLeaveDays: segPays.reduce(
                  (s, pItem) => s + pItem.unpaidLeaveDays,
                  0,
                ),
                openDays: segPays.reduce((s, pItem) => s + pItem.openDays, 0),
                openDates: Array.from(
                  new Set(segPays.flatMap((pItem) => pItem.openDates)),
                ).sort(),
              };
            })()
          : computeOneSegPay(e, employmentStart, employmentEnd);
        /*
         * حارس «صفر بصمات شهراً كاملاً» (قرار المالك ٣١/٧): لا أحد يغيب الشهر كلَّه ويبقى
         * موظفاً — هذا ربطٌ ناقص بالجهاز أو جهازٌ معطَّل، لا غياب. والفرق بين الحالتين
         * راتبٌ كامل، فالنظام يتوقّف ويسأل بدل أن يُصفّر صامتاً.
         * المُعفى لا يبلغ هنا أصلاً (مساره الثابت أعلاه).
         *
         * ⚠️ الحارس يصطاد الصفرَ **غيرَ المفسَّر** وحده (Codex P1): مَن كانت كلُّ أيامه إجازةً
         * بلا راتبٍ **معتمدة** صفرُه مقصودٌ وموثَّق (absentDays = 0) — فلو أوقفناه لَعطّل
         * إجازةُ موظفٍ واحدٍ توليدَ مسيّر الشركة كلِّها. وكذلك مَن عمل يوم راحته فقط: له
         * بصماتٌ فعلاً وأجرٌ يُدفع، فليس «بلا جهاز».
         */
        if (
          /*
           * يُفحص المستحقّ **قبل** تعويض الشهر القصير (تدقيق ١٧/٨): `payableHours` يشمله،
           * فكان موظفٌ بلا بصمةٍ واحدة في شباط يصير مستحقُّه موجباً (١٦ ساعة) ⇒ يُعمى الحارس
           * ويُصرف له أجرٌ عن شهرٍ لم يحضره. والنواة صارت لا تمنح التعويض بلا مستحقٍّ أصلاً،
           * وهذا الطرح دفاعٌ في العمق فلا يعود الحارس أعمى مهما تغيّرت سياسة التعويض.
           */
          Number(pay.payableHours) - Number(pay.shortMonthHours) === 0 &&
          Number(pay.restWorkedHours) === 0 &&
          pay.absentDays > 0
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              `الموظف «${fullEmployeeName(e as never)}» بلا أي ساعة حضور في ${p} — وهذا غالباً ربطٌ ناقص بجهاز البصمة لا غياباً. ` +
              `اربطه من بطاقته، أو أشّر «راتب ثابت — لا يخضع للحضور» إن كان بلا جهاز (كالمُلّاك)، ثم أعد التوليد.`,
          });
        }
        /*
         * اليوم المفتوح (دخولٌ بلا انصراف) — قرار المالك (٢٢/١٠):
         * منع توليد المسيّر إذا وُجدت بصمة مفتوحة لم تُحسم بعد، بعد محاولة الطيّ الذكيّ للبصمات
         * العابرة لمنتصف الليل، مع تسمية جميع الموظفين والتواريخ المفتوحة في رسالة الخطأ.
         */
        if (pay.openDays > 0) {
          attendanceFlagged.push({
            employeeId: Number(e.id),
            employeeName: fullEmployeeName(e as never),
            openDays: pay.openDays,
            openDates: pay.openDates,
          });
        }
        attendancePayByEmp.set(Number(e.id), pay);
        gross = round2(money(pay.basePay).plus(allowances));
        hours = pay.payableHours;
        // الساعات فوق المقرَّر اليوميّ تدخل بند «الإضافي» تلقائياً (قرار المالك) لا الأساس.
        autoOvertime = money(pay.overtimePay);
      } else if (monthly) {
        const monthlyBasic =
          proratedSegmentBasic ?? round2(money(e.salary ?? 0).times(employmentRatio));
        gross = round2(monthlyBasic.plus(allowances));
        hours = null;
      } else {
        const hourlyOpen = Array.from(openAttendance.get(Number(e.id)) ?? []).filter(
          (d) => d >= employmentStart && d <= employmentEnd,
        );
        if (hourlyOpen.length > 0) {
          attendanceFlagged.push({
            employeeId: Number(e.id),
            employeeName: fullEmployeeName(e as never),
            openDays: hourlyOpen.length,
            openDates: hourlyOpen.sort(),
          });
        }
        const att = attMap.get(Number(e.id));
        let hourlyGross = round2(money(att?.amount ?? 0));
        let hourlyHours = new Decimal(att?.hours ?? 0);
        // SP-02: إن وُجدت إجازة مدفوعة معتمدة للساعي لم يُسجَّل لها صف حضور مدفوع في جدول attendance بعد، تُحتسب ساعاتها وأجرها لمرّة واحدة دون ازدواج
        const empPaidLeaveDates = expandSpans(
          paidLeaveSpans.get(Number(e.id)) ?? [],
          employmentStart,
          employmentEnd,
        );
        const empUnpaidLeaveDates = expandSpans(
          unpaidLeaveSpans.get(Number(e.id)) ?? [],
          employmentStart,
          employmentEnd,
        );
        if (empPaidLeaveDates.size > 0) {
          const empCredited = creditedHourlyDatesByEmp.get(Number(e.id)) ?? new Set<string>();
          const empSuspended = suspendedDatesByEmp.get(Number(e.id)) ?? new Set<string>();
          for (const ymd of Array.from(empPaidLeaveDates).sort()) {
            if (
              empCredited.has(ymd) ||
              empSuspended.has(ymd) ||
              empUnpaidLeaveDates.has(ymd)
            ) {
              continue;
            }
            const dayWageEmp = resolveEmployeeWageOnDate(rawEmpSegments, ymd) ?? e;
            const empSched = (
              dayWageEmp.workSchedule && typeof dayWageEmp.workSchedule === "object"
                ? dayWageEmp.workSchedule
                : defaultSchedule
            ) as WorkSchedule;
            const schedHrs = hoursForDay(empSched, ymd);
            if (schedHrs.lte(0)) continue;
            const projectedLeavePay = projectAttendanceWage({
              employee: dayWageEmp,
              date: ymd,
              hours: schedHrs,
              storedHourlyRate: null,
              status: "LEAVE",
            });
            hourlyGross = round2(hourlyGross.plus(projectedLeavePay.amount));
            hourlyHours = hourlyHours.plus(schedHrs);
          }
        }
        gross = hourlyGross;
        hours = hourlyHours.toFixed(2);
      }
      // C-10 & H-02 & IL-02 (snapshotVersion = 3): حفظ المكافآت الفورية وتعويضات الإجازات في أعمدتها المستقلة
      // دون دمجها في gross حتى لا تبتلعها الإجازة الكاملة ولا تضخّم وعاء نهاية خدمة الساعي.
      const empSpotBonus = spotBonusByEmp.get(Number(e.id));
      const spotBonusTotal = empSpotBonus ? round2(empSpotBonus.total) : new Decimal(0);
      const empLeaveEncashment = leaveEncashmentByEmp.get(Number(e.id));
      const leaveEncashmentTotal = empLeaveEncashment
        ? round2(empLeaveEncashment.total)
        : new Decimal(0);
      const effectiveGross = round2(
        gross.plus(spotBonusTotal).plus(leaveEncashmentTotal),
      );
      const overtime = autoOvertime;
      const commission = commissionByEmp.get(Number(e.id)) ?? new Decimal(0);
      // خصم الإجازة بلا راتب (الشهريّ فقط — الساعيّ يُخصَم بغياب الحضور): المعدّل اليوميّ = الراتب
      // الأساسيّ ÷ ٣٠ (قرار المالك؛ الشائع إقليمياً)، والخصم = المعدّل × أيام الإجازة غير المدفوعة،
      // مقصوصاً عند gross (لا يتجاوز الأجر المكتسَب ولا يمسّ المكافأة الفورية spotBonus).
      const unpaidLeaveDateSet =
        monthly && !zeroGross && !onAttendancePath
          ? expandSpans(
              unpaidLeaveSpans.get(Number(e.id)) ?? [],
              employmentStart,
              employmentEnd,
            )
          : new Set<string>();
      const unpaidLeaveDays =
        monthly && !zeroGross && !onAttendancePath
          ? countDaysWithin(unpaidLeaveSpans.get(Number(e.id)) ?? [], employmentStart, employmentEnd)
          : 0;
      const dailyRate = round2(money(e.salary ?? 0).div(30));
      const fullyOnLeave = activeDays > 0 && unpaidLeaveDays >= activeDays;
      const rawLeaveDeduction =
        unpaidLeaveDays > 0
          ? hasMultiWageSegments
            ? round2(
                Array.from(unpaidLeaveDateSet)
                  .sort()
                  .reduce((sum, ymd) => {
                    const dayEmp = resolveEmployeeWageOnDate(rawEmpSegments, ymd) ?? e;
                    return sum.plus(round2(money(dayEmp.salary ?? 0).div(30)));
                  }, new Decimal(0)),
              )
            : round2(dailyRate.times(unpaidLeaveDays))
          : new Decimal(0);
      const leaveDeduction = fullyOnLeave
        ? gross
        : unpaidLeaveDays > 0
          ? Decimal.min(rawLeaveDeduction, gross)
          : new Decimal(0);
      const empScheduleForSusp =
        e.workSchedule && typeof e.workSchedule === "object"
          ? (e.workSchedule as WorkSchedule)
          : null;
      const netSuspensionDates =
        monthly && !zeroGross && !onAttendancePath
          ? Array.from(
              expandSpans(
                suspensionSpans.get(Number(e.id)) ?? [],
                employmentStart,
                employmentEnd,
              ),
            ).filter((ymd) => {
              if (unpaidLeaveDateSet.has(ymd)) return false;
              const dayEmp = hasMultiWageSegments
                ? (resolveEmployeeWageOnDate(rawEmpSegments, ymd) ?? e)
                : e;
              const sched =
                dayEmp.workSchedule && typeof dayEmp.workSchedule === "object"
                  ? (dayEmp.workSchedule as WorkSchedule)
                  : empScheduleForSusp;
              return !sched || hoursForDay(sched, ymd).gt(0);
            })
          : [];
      const netSuspensionDays = netSuspensionDates.length;
      const suspensionDailyRate = computeEmployeePenaltyDailyRate(
        e,
        periodStart,
      );
      const rawSuspensionDeduction =
        netSuspensionDays > 0
          ? hasMultiWageSegments
            ? round2(
                netSuspensionDates.reduce((sum, ymd) => {
                  const dayEmp = resolveEmployeeWageOnDate(rawEmpSegments, ymd) ?? e;
                  return sum.plus(computeEmployeePenaltyDailyRate(dayEmp, ymd));
                }, new Decimal(0)),
              )
            : round2(suspensionDailyRate.times(netSuspensionDays))
          : new Decimal(0);
      const remainingGrossAfterLeave = Decimal.max(
        0,
        round2(gross.minus(leaveDeduction)),
      );
      const suspensionDeduction =
        netSuspensionDays > 0
          ? Decimal.min(remainingGrossAfterLeave, rawSuspensionDeduction)
          : new Decimal(0);
      const level0WageReduction = round2(
        leaveDeduction.plus(suspensionDeduction),
      );
      const leaveNote = leaveDeduction.gt(0)
        ? fullyOnLeave
          ? `خصم إجازة بلا راتب: ${unpaidLeaveDays} يوم — كامل فترة العمل في الشهر`
          : `خصم إجازة بلا راتب: ${unpaidLeaveDays} يوم (الراتب÷٣٠ = ${toDbMoney(dailyRate)}/يوم)`
        : null;
      const suspensionNote = suspensionDeduction.gt(0)
        ? `إيقاف مؤقت عن العمل: ${netSuspensionDays} يوم (${toDbMoney(suspensionDeduction)} د.ع)`
        : null;
      // المكوّنات القانونية (البند ④): تُحسب بعد تخفيضات المستوى 0 (إجازة + إيقاف) وقبل السلف والعقوبات.
      const basicForLegal = monthly
        ? (proratedSegmentBasic ?? round2(money(e.salary ?? 0).times(employmentRatio)))
        : gross;
      const earnedGross = Decimal.max(
        0,
        round2(effectiveGross.minus(level0WageReduction)),
      );
      const earnedBasic = onAttendancePath
        ? Decimal.max(0, money(attendancePayByEmp.get(Number(e.id))?.basePay ?? 0))
        : Decimal.max(0, round2(basicForLegal.minus(level0WageReduction)));
      const eosDailyRate = round2(basicForLegal.div(30));
      const legal = zeroGross
        ? { socialSecurityEmployee: new Decimal(0), socialSecurityEmployer: new Decimal(0), incomeTax: new Decimal(0), endOfServiceAccrual: new Decimal(0) }
        : computeLegalComponents(legalSettings, { basic: earnedBasic, gross: earnedGross, dailyRate: eosDailyRate });
      const statutoryDeduction = round2(legal.socialSecurityEmployee.plus(legal.incomeTax));

      // شلال الاستقطاع الخماسي الموحّد (المستويات 2..5) مطابقاً لـ recomputeDraftPayrollItemTx
      const absorbableWage = Decimal.max(
        0,
        round2(
          effectiveGross
            .plus(overtime)
            .plus(commission)
            .minus(level0WageReduction)
            .minus(statutoryDeduction),
        ),
      );
      let remainingWage = absorbableWage;
      const empActiveAdvances = activeAdvances.filter(
        (adv) => Number(adv.employeeId) === Number(e.id),
      );
      const salaryAdvanceDue = round2(
        empActiveAdvances
          .filter((adv) => adv.sourceType === "SALARY_ADVANCE")
          .reduce(
            (sum, adv) => sum.plus(computeDueAdvanceAmountForPeriod(adv, p)),
            new Decimal(0),
          ),
      );
      const level2Advance = round2(
        Decimal.min(salaryAdvanceDue, remainingWage),
      );
      remainingWage = Decimal.max(0, round2(remainingWage.minus(level2Advance)));

      const installmentLoanDue = round2(
        empActiveAdvances
          .filter((adv) => adv.sourceType === "INSTALLMENT_LOAN")
          .reduce(
            (sum, adv) => sum.plus(computeDueAdvanceAmountForPeriod(adv, p)),
            new Decimal(0),
          ),
      );
      const level3Loan = round2(Decimal.min(installmentLoanDue, remainingWage));
      remainingWage = Decimal.max(0, round2(remainingWage.minus(level3Loan)));

      const empPenalties = penaltySources.filter((source) => source.employeeId === Number(e.id));
      const rawPenalty = round2(empPenalties.reduce((sum, source) => sum.plus(source.remaining), new Decimal(0)));
      const penaltyCap = resolvePenaltyDeductionCap({
        remainingWage,
        absorbableWage,
        rawPenalty,
        enforceTenPercentPenaltyCap: legalSettings.enforceTenPercentPenaltyCap,
      });
      const penaltyPlan = allocatePenaltyCap(empPenalties, penaltyCap);
      const penaltyDeduction = round2(
        penaltyPlan.reduce((sum, entry) => sum.plus(entry.amount), new Decimal(0)),
      );
      remainingWage = Decimal.max(
        0,
        round2(remainingWage.minus(penaltyDeduction)),
      );

      const otherDeductionDue = round2(
        empActiveAdvances
          .filter((adv) => adv.sourceType === "OTHER_DEDUCTION")
          .reduce(
            (sum, adv) => sum.plus(computeDueAdvanceAmountForPeriod(adv, p)),
            new Decimal(0),
          ),
      );
      const level5Other = round2(
        Decimal.min(otherDeductionDue, remainingWage),
      );
      const advanceDeduction = round2(
        level2Advance.plus(level3Loan).plus(level5Other),
      );
      const storedWageReduction = round2(
        level0WageReduction.plus(penaltyDeduction),
      );
      const deductions = round2(
        storedWageReduction.plus(statutoryDeduction).plus(advanceDeduction),
      );
      const net = Decimal.max(0, computeNet(effectiveGross, overtime, commission, deductions));
      const itemValues = {
        runId,
        snapshotVersion: 3,
        snapshotHash: null,
        // شفافية الأجر بالحضور: الموظف يرى لماذا نقص أجرُه بالضبط (ساعات/أيام لا مبلغاً غامضاً).
        note: (() => {
          const bonusNote = spotBonusTotal.gt(0)
            ? `مكافأة فورية: ${toDbMoney(spotBonusTotal)} د.ع`
            : null;
          const encashmentNote = leaveEncashmentTotal.gt(0)
            ? `تعويض إجازات: ${toDbMoney(leaveEncashmentTotal)} د.ع`
            : null;
          const correctionNote = correctionByEmployee.has(e.id) ? "إعفاء حضور تاريخي موثق" : null;
          const ap = attendancePayByEmp.get(Number(e.id));
          if (!ap) {
            const parts = [
              correctionNote,
              leaveNote,
              suspensionNote,
              bonusNote,
              encashmentNote,
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(" — ").slice(0, 255) : null;
          }
          const parts = [
            `أجر بالحضور: ${ap.payableHours} من ${ap.scheduledHours} ساعة × ${ap.hourlyRate} د.ع/ساعة`,
          ];
          if (ap.absentDays > 0) parts.push(`غياب ${ap.absentDays} يوم`);
          if (ap.unpaidLeaveDays > 0) parts.push(`إجازة بلا راتب ${ap.unpaidLeaveDays} يوم`);
          if (Number(ap.shortHours) > 0) parts.push(`نقص ${ap.shortHours} ساعة`);
          if (bonusNote) parts.push(bonusNote);
          if (encashmentNote) parts.push(encashmentNote);
          if (ap.openDays > 0) {
            const shown = ap.openDates.slice(0, 6);
            const rest = ap.openDates.length - shown.length;
            parts.unshift(
              `${PAYROLL_ITEM_ATTENTION_PREFIX} ${ap.openDays} يوم بلا انصراف (${shown.join("، ")}${rest > 0 ? ` +${rest} أخرى` : ""}) — غير محتسَبة`,
            );
          }
          return parts.join(" — ").slice(0, 255);
        })(),
        employeeId: Number(e.id),
        branchIdSnapshot:
          e.branchId == null
            ? actor.branchId > 0
              ? actor.branchId
              : null
            : Number(e.branchId),
        revisionNo: targetRevisionNo,
        payType: monthly ? "monthly" : "hourly",
        hours,
        gross: toDbMoney(gross),
        spotBonus: toDbMoney(spotBonusTotal),
        leaveEncashment: toDbMoney(leaveEncashmentTotal),
        leaveDeduction: toDbMoney(leaveDeduction),
        suspensionDeduction: toDbMoney(suspensionDeduction),
        contractSalarySnapshot:
          e.salary != null ? toDbMoney(money(e.salary)) : null,
        // مخصّصات لقطة العرض في القسيمة؛ مضمَّنة أصلاً في gross للشهري (gross = أساسي + مخصّصات).
        allowances: toDbMoney(monthly && !zeroGross ? allowances : 0),
        overtime: toDbMoney(overtime),
        commission: toDbMoney(commission),
        deductions: toDbMoney(deductions),
        wageReduction: toDbMoney(storedWageReduction),
        penaltySnapshotComplete: true,
        advanceDeduction: toDbMoney(advanceDeduction),
        // المكوّنات القانونية (البند ④، لقطة): حصّتا الموظف (ضمان+ضريبة) مُتضمَّنتان في deductions أعلاه؛
        // حصّة رب العمل واستحقاق نهاية الخدمة عرضٌ/التزامٌ فقط (خارج deductions/net). كلها صفر عند التعطيل.
        socialSecurityEmployee: toDbMoney(legal.socialSecurityEmployee),
        incomeTax: toDbMoney(legal.incomeTax),
        socialSecurityEmployer: toDbMoney(legal.socialSecurityEmployer),
        endOfServiceAccrual: toDbMoney(legal.endOfServiceAccrual),
        net: toDbMoney(net),
      };
      const existingReusableItemId = reusableItemIdByEmp.get(Number(e.id));
      let savedItemId: number;
      if (existingReusableItemId != null) {
        await tx
          .update(payrollItems)
          .set(itemValues)
          .where(eq(payrollItems.id, existingReusableItemId));
        savedItemId = existingReusableItemId;
        reusedItemIds.add(existingReusableItemId);
      } else {
        const itemResult = await tx.insert(payrollItems).values(itemValues);
        savedItemId = extractInsertId(itemResult);
      }
      await savePenaltyAllocationsTx(tx, runId, savedItemId, penaltyPlan);
      const correction = correctionByEmployee.get(e.id);
      if (correction) await logAuditTx(tx, { userId: actor.userId, branchId: e.branchId }, {
        action: "payroll.attendanceExemption.applied", entityType: "payrollItem",
        entityId: savedItemId,
        newValue: { runId, employeeId: e.id, period: p, attestationAuditId: correction.auditId,
          sourceAuditId: correction.sourceAuditId, sourceHash: correction.sourceHash,
          evidenceHash: correction.evidenceHash, correctionHash: correction.correctionHash },
      });
    }
    if (reopenedDraftRunId != null) {
      const deletableUnusedIds = allExistingReopenedItemIds.filter(
        (itemId) =>
          !reusedItemIds.has(itemId) && !referencedReopenedItemIds.has(itemId),
      );
      if (deletableUnusedIds.length > 0) {
        await tx
          .delete(payrollItems)
          .where(inArray(payrollItems.id, deletableUnusedIds));
      }
      const leftoverReferencedIds = allExistingReopenedItemIds.filter(
        (itemId) =>
          !reusedItemIds.has(itemId) && referencedReopenedItemIds.has(itemId),
      );
      for (const leftoverId of leftoverReferencedIds) {
        const historicalRev = Math.min(
          historicalRevisionByRefItemId.get(leftoverId) ?? targetRevisionNo - 1,
          Math.max(0, targetRevisionNo - 1),
        );
        await tx
          .update(payrollItems)
          .set({ revisionNo: historicalRev })
          .where(eq(payrollItems.id, leftoverId));
      }
    }

    if (attendanceFlagged.length > 0) {
      const details = attendanceFlagged
        .map((f) => {
          const shown = f.openDates.slice(0, 6);
          const rest = f.openDates.length - shown.length;
          return `«${f.employeeName}» (${f.openDays} يوم بلا انصراف: ${shown.join("، ")}${rest > 0 ? ` +${rest} أخرى` : ""})`;
        })
        .join("؛ ");
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `لا يمكن توليد مسيّر رواتب لشهر ${p}`,
          why: `لوجود بصمات حضور مفتوحة (دخول بلا انصراف) لم تُحسم بعد: ${details}`,
          doThis: "صحّح أوقات الانصراف من كشف حضور الموظف أولاً ثم أعد التوليد.",
        }),
      });
    }

    await recomputeRunTotals(tx, runId);

    // ربط الالتقاط داخل نفس المعاملة — أثر تدقيقي ثنائي الاتجاه (التشغيلة تعرف مسيّرها).
    if (commissionRun) {
      await tx.update(commissionRuns).set({ payrollRunId: runId }).where(eq(commissionRuns.id, Number(commissionRun.id)));
    }

    // GAP-03 & IL-02: ربط المكافآت الفورية وتعويضات الإجازات المستحقة برقم المسيّر
    const allAppliedBonusIds = Array.from(spotBonusByEmp.values()).flatMap((b) => b.ids);
    if (allAppliedBonusIds.length > 0) {
      await tx
        .update(employeeSpotBonuses)
        .set({ payrollRunId: runId })
        .where(inArray(employeeSpotBonuses.id, allAppliedBonusIds));
    }
    const allAppliedEncashments = Array.from(
      leaveEncashmentByEmp.values(),
    ).flatMap((entry) => entry.rows);
    for (const enc of allAppliedEncashments) {
      await tx
        .update(leaveRequests)
        .set({
          reason: encodeLeaveEncashmentEnvelope({
            ...enc.env,
            payrollRunId: runId,
          }),
        })
        .where(eq(leaveRequests.id, enc.id));
    }

    // حصر البصمات غير المربوطة بموظف في شهر المسيّر (إن وجدت) للتنبيه الرقابي الشفاف
    const [unmappedRow] = await tx
      .select({ count: sql<string>`COUNT(*)` })
      .from(hrAttendancePunches)
      .where(
        and(
          isNull(hrAttendancePunches.employeeId),
          sql`${hrAttendancePunches.punchAt} LIKE ${`${p}%`}`,
        ),
      );
    const unmappedPunchesCount = Number(unmappedRow?.count ?? 0);

    const generatedEmployeeIds = emps.map((e) => Number(e.id));
    const pendingLoanRequests = await listUnmaterializedLoanRequestsForPeriodTx(
      tx,
      p,
      { employeeIds: generatedEmployeeIds },
    );
    const linkedReceiptIds = new Set(
      pendingLoanRequests
        .map((r) => r.receiptId)
        .filter((rid): rid is number => rid != null),
    );
    const pendingAdvanceReceipts = (
      await listPendingAdvanceReceiptsForPeriodTx(tx, p, {
        employeeIds: generatedEmployeeIds,
      })
    ).filter((r) => !linkedReceiptIds.has(r.receiptId));
    const zeroAttendanceExemptEmployees = attendancePayOn
      ? await findZeroAttendanceExemptEmployeesTx(
          tx,
          p,
          emps.filter((e) => !zeroGrossIds.has(Number(e.id))),
          {
            attendancePayEnabled: attendancePayOn,
            payFrom,
            maxDailyHours: maxDaily,
            dailyAttendance,
            openAttendance,
            paidLeaveSpans,
            unpaidLeaveSpans,
          },
        )
      : [];
    const readinessWarnings = {
      pendingLoanRequests,
      pendingAdvanceReceipts,
      pendingTerminations: [] as PayrollPreflightPendingTermination[],
      zeroAttendanceExemptEmployees,
    };

    return {
      runId,
      attendanceFlagged,
      unmappedPunchesCount,
      readinessWarnings,
    };
  }).then(async ({ runId, attendanceFlagged, unmappedPunchesCount, readinessWarnings }) => {
    const run = await getRun(runId);
    return { ...run, attendanceFlagged, unmappedPunchesCount, readinessWarnings };
  });
}
