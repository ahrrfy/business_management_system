import { TRPCError } from "@trpc/server";
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import {
  attendance,
  commissionRunLines,
  commissionRuns,
  employeeAdvances,
  employeeLoanRequests,
  employees,
  employeeSpotBonuses,
  payrollItems,
  payrollRuns,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { computeDueAdvanceAmountForPeriod } from "./advances";
import { baghdadToday } from "./businessDay";
import { getEmployeeStatement } from "./hr/employeeStatement";
import { money, round2, toDbMoney } from "./money";
import {
  computeLegalComponents,
  getPayrollLegalSettings,
  getPayrollLegalSettingsForUpdate,
} from "./payrollLegalService";
import {
  countScheduledDaysWithin,
  effectivePayrollItemGross,
  expandSpans,
  periodAccrualDate,
  resolvePenaltyDeductionCap,
} from "./payroll/helpers";
import { assertPeriodOpen } from "./periodLockService";
import { withTx } from "./tx";
import { readPenaltySourcesTx } from "./payroll/penaltyAllocations";

export interface EmployeeAdvanceCapacity {
  employeeId: number;
  branchId: number;
  period: string;
  asOf: string;
  earnedCompensation: string;
  approvedAdditions: string;
  mandatoryDeductions: string;
  existingSalaryAdvances: string;
  otherEmployeeDeductions: string;
  reservedRequests: string;
  maxAvailable: string;
  blocked: boolean;
  blockers: string[];
  warnings: string[];
  excludedAttendanceDates: string[];
}

/** Internal rejection evidence; it deliberately contains no invented monetary values. */
export interface FinalizedPayrollCapacityBlock {
  kind: "FINALIZED_PAYROLL";
  employeeId: number;
  branchId: number;
  period: string;
  asOf: string;
  /** A finalized payroll makes the maximum available advance zero. */
  maxAvailable: "0.00";
  blocked: true;
  blockers: [string];
}
export type EmployeeAdvanceCapacityResult = EmployeeAdvanceCapacity | FinalizedPayrollCapacityBlock;

export interface CapacityOptions {
  employeeId: number;
  scopedBranchId?: number | null;
  period?: string;
  asOf?: string;
  excludeRequestId?: number;
  lock?: boolean;
}

const ZERO = new Decimal(0);

function isNowaitConflict(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth += 1
  ) {
    const value = current as {
      code?: unknown;
      errno?: unknown;
      cause?: unknown;
    };
    if (value.code === "ER_LOCK_NOWAIT" || Number(value.errno) === 3572)
      return true;
    current = value.cause;
  }
  return false;
}

function capacityLockConflict(): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر تثبيت حد السلفة الآن",
      why: "يتغيّر حالياً مصدر مالي يدخل في الأجر أو الاستقطاع",
      doThis: "انتظر اكتمال التعديل ثم أعد احتساب السعة أو الصرف",
    }),
  });
}

async function currentFinancialRead<T>(read: PromiseLike<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (!isNowaitConflict(error)) throw error;
    throw capacityLockConflict();
  }
}

function assertPeriod(value: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر احتساب حد السلفة",
        why: "شهر السلفة غير صالح",
        doThis: "أعد المحاولة بشهر بصيغة YYYY-MM",
      }),
    });
  }
  return value;
}

/**
 * مصدر الحقيقة لحد السلفة الشهري. يعتمد الأجر المكتسب حتى اليوم، ويحجز الطلبات
 * المعلقة والمعتمدة، ويُعاد تشغيله تحت قفل الموظف لحظة الصرف.
 */
export function getEmployeeAdvanceCapacityTx(tx: Tx, options: CapacityOptions & { lock: false }): Promise<EmployeeAdvanceCapacity>;
export function getEmployeeAdvanceCapacityTx(tx: Tx, options: CapacityOptions): Promise<EmployeeAdvanceCapacityResult>;
export async function getEmployeeAdvanceCapacityTx(
  tx: Tx,
  options: CapacityOptions,
): Promise<EmployeeAdvanceCapacityResult> {
  const asOf = options.asOf ?? baghdadToday();
  const period = assertPeriod(options.period ?? asOf.slice(0, 7));
  if (asOf.slice(0, 7) !== period) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر احتساب حد السلفة",
        why: "السلف التشغيلية تُمنح للشهر الجاري فقط",
        doThis: "اختر الشهر الجاري وأعد المحاولة",
      }),
    });
  }

  const employeeQuery = tx
    .select()
    .from(employees)
    .where(eq(employees.id, options.employeeId));
  const employeeRows = options.lock
    ? await employeeQuery.for("update").limit(1)
    : await employeeQuery.limit(1);
  const employee = employeeRows[0];
  if (
    !employee ||
    (options.scopedBranchId != null &&
      Number(employee.branchId) !== Number(options.scopedBranchId))
  ) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر احتساب حد السلفة",
        why: "الموظف غير موجود ضمن نطاق فرعك",
        doThis: "أعد فتح بطاقة الموظف من الفرع الصحيح",
      }),
    });
  }
  if (!employee.isActive || employee.employmentStatus !== "active") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "السلفة غير متاحة",
        why: "الموظف ليس على رأس العمل بحالة نشطة",
        doThis: "راجع الحالة الوظيفية قبل إنشاء طلب سلفة",
      }),
    });
  }
  const periodStart = `${period}-01`;
  const periodEnd = periodAccrualDate(period);
  if (
    (employee.hireDate != null && String(employee.hireDate) > periodEnd) ||
    (employee.terminationDate != null &&
      String(employee.terminationDate) < periodStart)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "السلفة غير متاحة",
        why: "الموظف خارج نافذة الخدمة في شهر السلفة",
        doThis:
          "راجع تاريخي التعيين وإنهاء الخدمة والحالة الوظيفية قبل إنشاء طلب سلفة",
      }),
    });
  }

  await assertPeriodOpen(tx, new Date(`${period}-01T12:00:00.000Z`));

  const runQuery = () => tx
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
      approvedAt: payrollRuns.approvedAt,
      paidAt: payrollRuns.paidAt,
    })
    .from(payrollRuns)
    .where(eq(payrollRuns.period, period));
  let runRows;
  if (options.lock) {
    try {
      runRows = await runQuery().for("update", { noWait: true }).limit(1);
    } catch (error) {
      if (!isNowaitConflict(error)) throw error;
      // A read-only payslip may hold SHARE after commit. A compatible current
      // SHARE read proves finalization without waiting or touching any source.
      // Draft/missing rows still require the original exclusive lock.
      const shared = await currentFinancialRead(runQuery().for("share", { noWait: true }).limit(1));
      const status = shared[0]?.status;
      if (status === "approved" || status === "paid") {
        return { kind: "FINALIZED_PAYROLL", employeeId: options.employeeId, branchId: Number(employee.branchId),
          period, asOf, maxAvailable: "0.00", blocked: true,
          blockers: [status === "paid" ? "تم دفع راتب هذا الشهر" : "تم اعتماد مسيّر راتب هذا الشهر"] };
      }
      throw capacityLockConflict();
    }
  } else {
    runRows = await runQuery().limit(1);
  }
  const run = runRows[0];
  if (options.lock && run && run.status === "draft") {
    await tx
      .select({ id: payrollItems.id })
      .from(payrollItems)
      .where(eq(payrollItems.runId, Number(run.id)))
      .orderBy(asc(payrollItems.id))
      .for("update");
  }
  const blockers: string[] = [];
  if (run && (run.status === "approved" || run.status === "paid")) {
    blockers.push(
      run.status === "paid"
        ? "تم دفع راتب هذا الشهر"
        : "تم اعتماد مسيّر راتب هذا الشهر",
    );
  }

  const statement = await currentFinancialRead(
    getEmployeeStatement({
      employeeId: options.employeeId,
      period,
      scopedBranchId: options.scopedBranchId,
      tx,
      employmentEndOverride: asOf,
      employeeSnapshot: { ...employee, branchName: null },
      payrollRunSnapshot: run ?? null,
      lockFinancialInputs: options.lock,
      confirmedAttendanceOnly: true,
    }),
  );
  if (!statement) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر احتساب حد السلفة",
        why: "تعذّر تحميل كشف الأجر المكتسب للموظف",
        doThis: "راجع بيانات التوظيف والحضور ثم أعد المحاولة",
      }),
    });
  }
  if (!statement.confirmedPayrollComponents) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "تعذّر بناء مكونات الأجر المؤكدة لحد السلفة",
    });
  }
  blockers.push(...statement.confirmedAttendanceBlockers);
  const excludedAttendanceDates = statement.excludedAttendanceDates.map((row) => row.date);
  const warnings = excludedAttendanceDates.length > 0
    ? [`استُبعدت من الحد أيام حضور غير محسومة: ${excludedAttendanceDates.join("، ")}`]
    : [];
  const confirmedPayrollComponents = statement.confirmedPayrollComponents;
  let statementEarnedCompensation = round2(
    money(confirmedPayrollComponents.gross).plus(money(confirmedPayrollComponents.overtime)),
  );
  let scheduleAwareBasic: Decimal | null = null;

  const bonusQuery = tx
    .select({ amount: employeeSpotBonuses.amount })
    .from(employeeSpotBonuses)
    .where(
      and(
        eq(employeeSpotBonuses.employeeId, options.employeeId),
        eq(employeeSpotBonuses.status, "APPROVED"),
        eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
        or(
          isNull(employeeSpotBonuses.payrollRunId),
          run?.status === "draft"
            ? eq(employeeSpotBonuses.payrollRunId, Number(run.id))
            : undefined,
        ),
        // نفس أهلية التوليد والاعتماد: استرداد القديم وNULL الإرثي، دون تعجيل المستقبل.
        or(
          isNull(employeeSpotBonuses.approvedAt),
          sql`DATE_FORMAT(CONVERT_TZ(${employeeSpotBonuses.approvedAt}, '+00:00', '+03:00'), '%Y-%m') <= ${period}`,
        ),
      ),
    );
  const bonusRows = options.lock
    ? await currentFinancialRead(bonusQuery.for("share", { noWait: true }))
    : await bonusQuery;
  const commissionRunQuery = tx
    .select({ id: commissionRuns.id })
    .from(commissionRuns)
    .where(
      and(
        eq(commissionRuns.period, period),
        eq(commissionRuns.status, "approved"),
      ),
    );
  const commissionRunRows = options.lock
    ? await currentFinancialRead(
        commissionRunQuery.for("share", { noWait: true }).limit(1),
      )
    : await commissionRunQuery.limit(1);
  const commissionRun = commissionRunRows[0];
  const commissionRows = commissionRun
    ? await (() => {
        const query = tx
          .select({ amount: commissionRunLines.commissionAmount })
          .from(commissionRunLines)
          .where(
            and(
              eq(commissionRunLines.runId, Number(commissionRun.id)),
              eq(commissionRunLines.employeeId, options.employeeId),
            ),
          );
        return options.lock
          ? currentFinancialRead(query.for("share", { noWait: true }))
          : query;
      })()
    : [];
  const approvedSpotBonuses = round2(
    bonusRows.reduce((sum, row) => sum.plus(money(row.amount)), ZERO),
  );
  const approvedCommissions = round2(
    commissionRows.reduce((sum, row) => sum.plus(money(row.amount)), ZERO),
  );

  /*
   * كشف الموظف يعيد fixedPay للراتب الثابت/المعفى قبل خصم الإجازة بلا راتب، بينما
   * generatePayroll يضيف المكافأة الفورية إلى gross ثم يطوي الإجازة في deductions؛
   * العمولة تبقى عموداً مستقلاً لا تستهلكه الإجازة. نكرر تركيب التوليد حرفياً داخل
   * نافذة الخدمة حتى asOf، أما مسارا الحضور والساعي فاستبعدا الإجازة من الأجر أصلاً.
   */
  const fixedPayPath =
    statement.liveBasis === "fixedSalary" || statement.liveBasis === "exempt";
  let earnedLeaveDeduction = ZERO;
  if (fixedPayPath) {
    const unpaidLeaves = statement.approvedLeaveSpans.filter(
      (leave) =>
        !leave.paid && leave.from <= statement.to && leave.to >= statement.from,
    );
    const paidLeaveDates = expandSpans(
      statement.approvedLeaveSpans.filter((leave) => leave.paid),
      statement.from,
      statement.to,
    );
    const absentQuery = tx
      .select({ date: attendance.attendanceDate })
      .from(attendance)
      .where(
        and(
          eq(attendance.employeeId, options.employeeId),
          eq(attendance.status, "ABSENT"),
          gte(attendance.attendanceDate, statement.from),
          lte(attendance.attendanceDate, statement.to),
        ),
      );
    const absentRows = options.lock
      ? await currentFinancialRead(absentQuery.for("share", { noWait: true }))
      : await absentQuery;
    const absentSpans = absentRows
      .map((row) => String(row.date).slice(0, 10))
      .filter((ymd) => !paidLeaveDates.has(ymd))
      .map((ymd) => ({ from: ymd, to: ymd }));

    const empSchedule =
      employee.workSchedule && typeof employee.workSchedule === "object"
        ? (employee.workSchedule as Record<string, { hours?: number } | number>)
        : null;
    const monthScheduledDays = countScheduledDaysWithin(
      [{ from: periodStart, to: periodEnd }],
      periodStart,
      periodEnd,
      empSchedule,
    );
    const activeServiceDays = countScheduledDaysWithin(
      [{ from: statement.from, to: statement.to }],
      statement.from,
      statement.to,
      empSchedule,
    );
    if (empSchedule != null && monthScheduledDays > 0) {
      const activeRatio = new Decimal(activeServiceDays).div(monthScheduledDays);
      scheduleAwareBasic = round2(money(employee.salary ?? 0).times(activeRatio));
      const scheduleAwareAllowances = round2(
        money(employee.allowances ?? 0).times(activeRatio),
      );
      statementEarnedCompensation = round2(
        scheduleAwareBasic.plus(scheduleAwareAllowances),
      );
    }
    const unpaidLeaveDays = countScheduledDaysWithin(
      [...unpaidLeaves, ...absentSpans],
      statement.from,
      statement.to,
      empSchedule,
    );
    const grossSubjectToLeave = round2(
      statementEarnedCompensation.plus(approvedSpotBonuses),
    );
    const fullyOnUnpaidLeave =
      activeServiceDays > 0 && unpaidLeaveDays >= activeServiceDays;
    const dailyRate =
      monthScheduledDays > 0
        ? round2(money(employee.salary ?? 0).div(monthScheduledDays))
        : ZERO;
    earnedLeaveDeduction = fullyOnUnpaidLeave
      ? grossSubjectToLeave
      : unpaidLeaveDays > 0
        ? Decimal.min(
            round2(dailyRate.times(unpaidLeaveDays)),
            grossSubjectToLeave,
          )
        : ZERO;
  }
  const wageLeaveDeduction = Decimal.min(
    statementEarnedCompensation,
    earnedLeaveDeduction,
  );
  const spotBonusLeaveDeduction = Decimal.min(
    approvedSpotBonuses,
    Decimal.max(0, earnedLeaveDeduction.minus(wageLeaveDeduction)),
  );
  const earnedCompensation = round2(
    Decimal.max(0, statementEarnedCompensation.minus(wageLeaveDeduction)),
  );
  const approvedAdditions = round2(
    approvedSpotBonuses.plus(approvedCommissions),
  );

  const penaltyRows = await readPenaltySourcesTx(tx, [options.employeeId], period, options.lock === true, run ? Number(run.id) : undefined);
  const rawPenalties = round2(
    penaltyRows
      .filter((row) => run?.status !== "draft" || !row.capturedRunIds.includes(Number(run.id)))
      .reduce((sum, row) => sum.plus(row.remaining), ZERO),
  );
  const legalSettings = options.lock
    ? await currentFinancialRead(getPayrollLegalSettingsForUpdate(tx))
    : await getPayrollLegalSettings(tx);
  const effectiveConfirmedGross =
    scheduleAwareBasic != null
      ? statementEarnedCompensation
      : money(confirmedPayrollComponents.gross);
  const legalGrossBeforeLeave = round2(
    effectiveConfirmedGross.plus(approvedSpotBonuses),
  );
  /*
   * generatePayroll يجعل basic للشهريّ أساس الحضور/الراتب وحده، وgross يضيف
   * المخصصات والمكافأة الفورية، بينما overtime والعمولة خارج الوعاء. للساعيّ
   * gross (ومن ضمنه المكافأة) هو basic أيضاً. خصم الإجازة يُطرح من الوعاءين
   * بالمقدار نفسه تماماً كما في التوليد.
   */
  const legalBasicBeforeLeave =
    statement.employee.payType === "monthly"
      ? (scheduleAwareBasic ?? money(confirmedPayrollComponents.basic))
      : legalGrossBeforeLeave;
  const legal = computeLegalComponents(legalSettings, {
    basic: Decimal.max(0, legalBasicBeforeLeave.minus(earnedLeaveDeduction)),
    gross: Decimal.max(0, legalGrossBeforeLeave.minus(earnedLeaveDeduction)),
    dailyRate: round2(legalBasicBeforeLeave.div(30)),
  });
  const legalDeductions = round2(
    legal.socialSecurityEmployee.plus(legal.incomeTax),
  );
  // approvedAdditions إفصاحٌ عن كامل الإضافات المعتمدة؛ الجزء الذي استهلكته الإجازة
  // من المكافأة يُحجز هنا كي يبقى العقد الحسابي ظاهراً ولا تتحول المكافأة إلى سلفة متاحة.
  const requiredBeforeDraft = round2(
    legalDeductions.plus(spotBonusLeaveDeduction),
  );
  // يطابق generatePayroll: سقف العقوبة 10% من الأجر القابل للاستيعاب بعد الإجازة
  // والاستقطاعات القانونية، مع بقاء العمولة والإضافي والمكافأة غير المستهلكة ضمن الوعاء.
  const penaltyAbsorbableWage = Decimal.max(
    0,
    round2(
      effectiveConfirmedGross
        .plus(approvedSpotBonuses)
        .plus(money(confirmedPayrollComponents.overtime))
        .plus(approvedCommissions)
        .minus(earnedLeaveDeduction)
        .minus(legalDeductions),
    ),
  );
  const unappliedPenaltyDeduction = resolvePenaltyDeductionCap({
    remainingWage: penaltyAbsorbableWage,
    absorbableWage: penaltyAbsorbableWage,
    rawPenalty: rawPenalties,
    enforceTenPercentPenaltyCap: Boolean(legalSettings.enforceTenPercentPenaltyCap),
  });

  const draftItemQuery = tx
    .select({
      gross: payrollItems.gross,
      snapshotVersion: payrollItems.snapshotVersion,
      spotBonus: payrollItems.spotBonus,
      leaveEncashment: payrollItems.leaveEncashment,
      overtime: payrollItems.overtime,
      commission: payrollItems.commission,
      deductions: payrollItems.deductions,
      advanceDeduction: payrollItems.advanceDeduction,
    })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, Number(run?.id ?? 0)),
        eq(payrollItems.revisionNo, Number(run?.revisionNo ?? 0)),
        eq(payrollItems.employeeId, options.employeeId),
      ),
    );
  const draftItemRows =
    run?.status !== "draft"
      ? []
      : options.lock
        ? await draftItemQuery.for("update").limit(1)
        : await draftItemQuery.limit(1);
  const draftItem = draftItemRows[0];
  if (run?.status === "draft" && draftItem == null) {
    blockers.push(
      "الموظف غير مشمول بمسودة راتب هذا الشهر؛ أعد توليد المسودة لتضمينه قبل طلب أو صرف سلفة",
    );
  }
  const draftNonAdvance = draftItem
    ? Decimal.max(
        0,
        round2(
          money(draftItem.deductions)
            .minus(money(draftItem.advanceDeduction))
            // جزء الإجازة الذي استهلك الأجر خُفض من earnedCompensation أعلاه. أما الجزء
            // الذي استهلك المكافأة فيبقى استقطاعاً مقابل approvedAdditions المعلنة.
            .minus(wageLeaveDeduction),
        ),
      )
    : ZERO;
  // العقوبات الملتقطة في المسودة مضمنة في draftNonAdvance، فلا تُحسب مرة ثانية.
  const mandatoryDeductions = round2(
    Decimal.max(requiredBeforeDraft, draftNonAdvance).plus(
      unappliedPenaltyDeduction,
    ),
  );

  let advanceQuery = tx
    .select({
      sourceType: employeeAdvances.sourceType,
      payrollPeriod: employeeAdvances.payrollPeriod,
      remaining: employeeAdvances.remaining,
      installmentsCount: employeeAdvances.installmentsCount,
      monthlyDeduction: employeeAdvances.monthlyDeduction,
      deferredForPeriod: employeeAdvances.deferredForPeriod,
    })
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, options.employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
      ),
    )
    .orderBy(employeeAdvances.id);
  const activeAdvances = options.lock
    ? await advanceQuery.for("update")
    : await advanceQuery;
  let existingSalaryAdvances = ZERO;
  let otherEmployeeDeductions = ZERO;
  for (const advance of activeAdvances) {
    if (advance.sourceType === "SALARY_ADVANCE") {
      if (advance.payrollPeriod === period) {
        existingSalaryAdvances = existingSalaryAdvances.plus(
          money(advance.remaining),
        );
      } else if (
        advance.payrollPeriod != null &&
        advance.payrollPeriod < period
      ) {
        blockers.push(
          `توجد سلفة راتبية غير مسوّاة من شهر ${advance.payrollPeriod}`,
        );
      }
    } else if (
      advance.sourceType === "INSTALLMENT_LOAN" ||
      advance.sourceType === "OTHER_DEDUCTION"
    ) {
      otherEmployeeDeductions = otherEmployeeDeductions.plus(
        computeDueAdvanceAmountForPeriod(advance, period),
      );
    } else {
      blockers.push(
        "توجد ذمة تاريخية غير مصنفة؛ طابق مصدرها قبل منح سلفة شهرية جديدة",
      );
      otherEmployeeDeductions = otherEmployeeDeductions.plus(
        money(advance.remaining),
      );
    }
  }
  existingSalaryAdvances = round2(existingSalaryAdvances);
  otherEmployeeDeductions = round2(otherEmployeeDeductions);

  const requestConditions = [
    eq(employeeLoanRequests.employeeId, options.employeeId),
    or(
      eq(employeeLoanRequests.payrollPeriod, period),
      isNull(employeeLoanRequests.payrollPeriod),
    ),
    inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
  ];
  if (options.excludeRequestId != null) {
    requestConditions.push(
      sql`${employeeLoanRequests.id} <> ${options.excludeRequestId}`,
    );
  }
  let requestQuery = tx
    .select({
      amount: employeeLoanRequests.amount,
      installmentsCount: employeeLoanRequests.installmentsCount,
      monthlyDeduction: employeeLoanRequests.monthlyDeduction,
      payrollPeriod: employeeLoanRequests.payrollPeriod,
    })
    .from(employeeLoanRequests)
    .where(and(...requestConditions))
    .orderBy(employeeLoanRequests.id);
  const reservedRows = options.lock
    ? await requestQuery.for("update")
    : await requestQuery;
  let reservedRequests = ZERO;
  for (const row of reservedRows) {
    if (row.payrollPeriod == null) {
      if (Number(row.installmentsCount ?? 1) > 1) {
        reservedRequests = reservedRequests.plus(
          money(row.monthlyDeduction ?? row.amount),
        );
        continue;
      }
      blockers.push(
        "يوجد طلب سلفة تاريخي غير مصنف؛ ألغِه أو أعد تقديمه للشهر الجاري",
      );
      continue;
    }
    reservedRequests = reservedRequests.plus(money(row.amount));
  }
  reservedRequests = round2(reservedRequests);

  const preAdvanceNet = round2(
    earnedCompensation
      .plus(approvedAdditions)
      .minus(mandatoryDeductions)
      .minus(otherEmployeeDeductions),
  );
  const earnedAvailable = Decimal.max(
    0,
    preAdvanceNet.minus(existingSalaryAdvances).minus(reservedRequests),
  );
  /*
   * تعديل المالك للإضافي/الاستقطاع يغيّر ما تستطيع المسودة استيعابه فعلاً. نبني سقفاً
   * مستقلاً من تعويض المسودة المعدّل، ثم نطرح الاستقطاعات غير الخاصة بالسلفة ومصادر
   * الديون الحالية مرة واحدة. advanceDeduction يُستعمل فقط لفصل بقية deductions؛
   * فالديون تُقرأ من مصادرها الحالية أدناه ولا تُعاقَب مرتين.
   */
  const draftAvailable =
    run?.status !== "draft"
      ? null
      : draftItem == null
        ? ZERO
        : Decimal.max(
            0,
            round2(
              effectivePayrollItemGross(draftItem)
                .plus(money(draftItem.overtime))
                .plus(money(draftItem.commission))
                .minus(wageLeaveDeduction)
                .minus(mandatoryDeductions)
                .minus(existingSalaryAdvances)
                .minus(otherEmployeeDeductions)
                .minus(reservedRequests),
            ),
          );
  const maxAvailable = blockers.length
    ? ZERO
    : round2(
        draftAvailable == null
          ? earnedAvailable
          : Decimal.min(earnedAvailable, draftAvailable),
      );

  return {
    employeeId: options.employeeId,
    branchId: Number(employee.branchId),
    period,
    asOf,
    earnedCompensation: toDbMoney(earnedCompensation),
    approvedAdditions: toDbMoney(approvedAdditions),
    mandatoryDeductions: toDbMoney(mandatoryDeductions),
    existingSalaryAdvances: toDbMoney(existingSalaryAdvances),
    otherEmployeeDeductions: toDbMoney(otherEmployeeDeductions),
    reservedRequests: toDbMoney(reservedRequests),
    maxAvailable: toDbMoney(maxAvailable),
    blocked: blockers.length > 0,
    blockers: Array.from(new Set(blockers)),
    warnings,
    excludedAttendanceDates,
  };
}

export function assertAdvanceWithinCapacity(
  amount: Decimal,
  capacity: EmployeeAdvanceCapacityResult,
): asserts capacity is EmployeeAdvanceCapacity {
  if ("kind" in capacity) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "لا يمكن تسجيل أو صرف السلفة", why: capacity.blockers.join("، "),
      doThis: "راجع مسيّر الشهر واختر إجراءً مناسباً بعد معالجة حالته",
    }) });
  }
  const maximum = money(capacity.maxAvailable);
  if (capacity.blocked || amount.gt(maximum)) {
    const reason = capacity.blockers[0]
      ? capacity.blockers.join("، ")
      : `المبلغ المطلوب (${toDbMoney(amount)} د.ع) يتجاوز الحد المتاح (${capacity.maxAvailable} د.ع)`;
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تسجيل أو صرف السلفة",
        why: reason,
        doThis:
          "خفّض المبلغ إلى الحد المتاح الظاهر في الحقل، أو عالج الحضور والاستقطاعات ثم أعد المحاولة",
      }),
    });
  }
}

/** معاينة قراءة للواجهة؛ القرار النهائي يُعاد دائماً داخل معاملة الطلب/الصرف مع lock=true. */
export async function getEmployeeAdvanceCapacity(
  options: Omit<CapacityOptions, "lock">,
): Promise<EmployeeAdvanceCapacity> {
  return withTx((tx) =>
    getEmployeeAdvanceCapacityTx(tx, { ...options, lock: false }),
  );
}
