import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { type HrWorkSchedule } from "@shared/hr";
import Decimal from "decimal.js";
import {
  auditLogs,
  employeePenalties,
  employees,
  hrAttendancePunches,
  payrollAccountingEvents,
  payrollItems,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
} from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { withTx, type MaybeScopedActor } from "./tx";
import { money, round2, toDbMoney } from "./money";
import { nextCounterValue } from "./numbering";
import { logAuditTx } from "./auditService";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { lockHrEmployeeTx, resolveHrActorTx } from "./hr/resourceScope";
import {
  assertMakerCheckerOrOwner,
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./hr/selfDealingGuard";
import {
  ensurePayrollLegalSettingsSingleton,
  getPayrollLegalSettings,
  getPayrollLegalSettingsForUpdate,
} from "./payrollLegalService";
import { assertPeriodOpen } from "./periodLockService";
import { lockFinancialPostingGate } from "./reports/monthCloseGate";
import {
  computeArticle57PenaltyCap,
  computeEmployeePenaltyDailyRate,
  countScheduledDaysWithin,
} from "./payroll/helpers";
import {
  readReversedPenaltyItemKeysTx,
  zeroNetEvidenceTx,
  type ZeroNetIdentity,
} from "./payroll/penaltyAllocations";
import { readLockedPenaltyBreakdownsTx } from "./payroll/penaltyRead";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "./payroll/recomputeDraftItem";
import { resolveApprovalActor } from "./approval/ownerGate";
import {
  HISTORICAL_PENALTY_ATTESTATION,
  HISTORICAL_PENALTY_RESOLUTION,
  historicalPenaltyAttestationMatches,
} from "./payroll/historicalPenaltyAttestation";

const YMD_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

function isValidYmd(ymd: string | null | undefined): ymd is string {
  if (!ymd || !YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function periodsBetweenInclusive(fromYmd: string, toYmd: string): string[] {
  const startYm = fromYmd.slice(0, 7);
  const endYm = toYmd.slice(0, 7);
  if (endYm < startYm) return [];
  const out: string[] = [];
  let [y, m] = startYm.split("-").map(Number);
  const [ey, em] = endYm.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

async function lockPenaltyPeriodGateTx(tx: Tx): Promise<void> {
  await lockFinancialPostingGate(tx);
}

export async function generateNextPenaltyDecisionNumberTx(
  tx: Tx,
  decisionDate: string,
): Promise<string> {
  const yyyymm = decisionDate.slice(0, 7).replace("-", "");
  const prefix = `PEN-${yyyymm}-`;
  const prefixLen = prefix.length;
  const suffixExpr = sql`SUBSTRING(${employeePenalties.decisionNumber}, ${prefixLen + 1})`;
  const rows: Array<{ maxSeq?: unknown; decisionNumber?: string | null }> =
    await (tx as any)
      .select({
        maxSeq: sql<number>`COALESCE(MAX(CASE WHEN ${suffixExpr} REGEXP '^[0-9]+$' THEN CAST(${suffixExpr} AS UNSIGNED) ELSE 0 END), 0)`,
      })
      .from(employeePenalties)
      .where(sql`${employeePenalties.decisionNumber} LIKE ${`${prefix}%`}`);
  let maxSeq = 0;
  const re = new RegExp(`^PEN-${yyyymm}-(\\d+)$`);
  for (const row of rows ?? []) {
    if (row && "maxSeq" in row && row.maxSeq != null) {
      const parsedMax = Number(row.maxSeq);
      if (Number.isSafeInteger(parsedMax) && parsedMax > maxSeq) {
        maxSeq = parsedMax;
      }
    } else if (row?.decisionNumber != null) {
      const match = re.exec(String(row.decisionNumber).trim());
      if (match) {
        const n = Number(match[1]);
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
    }
  }
  const nextSeq = await nextCounterValue(
    tx,
    `employee_penalty:${yyyymm}`,
    maxSeq,
  );
  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
}

function auditObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function validHistoricalAttestation(
  entry: {
    entityId: string | null;
    branchId: number | null;
    value: unknown;
    operation: unknown;
  },
  penalty: typeof employeePenalties.$inferSelect | undefined,
  employeeId: number,
): boolean {
  const operation = auditObject(entry.operation);
  const recorder = auditObject(operation?.actor);
  const value = auditObject(entry.value);
  return (
    !!penalty &&
    !!value &&
    Number(penalty.employeeId) === employeeId &&
    entry.entityId === String(employeeId) &&
    entry.branchId != null &&
    penalty.branchId != null &&
    Number(entry.branchId) === Number(penalty.branchId) &&
    historicalPenaltyAttestationMatches(value, penalty) &&
    operation?.version === "operation.v2" &&
    operation.outcome === "SUCCESS" &&
    recorder?.source === "system" &&
    recorder.label === "External owner confirmation recorded by operator"
  );
}

/** Shared validator so decision inbox and penalty views agree on valid historical attestations. */
export function isValidHistoricalPenaltyAttestationAudit(
  entry: {
    entityId: string | null;
    branchId: number | null;
    value: unknown;
    operation: unknown;
  },
  penalty: typeof employeePenalties.$inferSelect | undefined,
  employeeId: number,
): boolean {
  return validHistoricalAttestation(entry, penalty, employeeId);
}

/** Governance holds an exclusive company gate; writers hold its shared form.
 * Once an attestation is recorded, neither approval nor cancellation may
 * silently turn this historical decision into a new payroll deduction. */
async function assertNoHistoricalAttestationTx(
  tx: Tx,
  employeeId: number,
  penaltyId: number,
) {
  const records = await tx
    .select({
      entityId: auditLogs.entityId,
      branchId: auditLogs.branchId,
      value: auditLogs.newValue,
      operation: auditLogs.operation,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.action, "payroll.historicalPenalty.attest"),
        eq(auditLogs.entityType, "payrollHistoricalPenalty"),
        or(
          eq(auditLogs.entityId, String(employeeId)),
          sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.employeeId')) = ${String(employeeId)}`,
          sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.penaltyId')) = ${String(penaltyId)}`,
        ),
      ),
    )
    .for("share");
  const decisions = records.length
    ? await tx
        .select()
        .from(employeePenalties)
        .where(eq(employeePenalties.employeeId, employeeId))
        .for("share")
    : [];
  const conflict = records.some((record) => {
    const recordedId = Number(auditObject(record.value)?.penaltyId);
    const decision = decisions.find(
      (candidate) => Number(candidate.id) === recordedId,
    );
    return (
      !validHistoricalAttestation(record, decision, employeeId) ||
      recordedId === penaltyId
    );
  });
  if (conflict)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تغيير قرار العقوبة",
        why: "يوجد إقرار تاريخي لهذا القرار أو دليل متعارض يحتاج إلى مطابقة",
        doThis: "راجع المطابقة التاريخية قبل اعتماد القرار أو إلغائه",
      }),
    });
}

function isNowaitSourceConflict(error: unknown): boolean {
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

async function currentPenaltySourceLock<T>(
  lock: PromiseLike<T>,
  action: "إصدار" | "اعتماد" | "إلغاء" | "إعفاء",
): Promise<T> {
  try {
    return await lock;
  } catch (error) {
    if (!isNowaitSourceConflict(error)) throw error;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: `لم يكتمل ${action} العقوبة`,
        why: "هناك عملية رواتب أخرى تثبّت حالياً مسيّر الشهر أو سجل العقوبة نفسه",
        doThis:
          "انتظر اكتمال العملية الجارية، حدّث بطاقة الموظف، ثم أعد المحاولة",
      }),
    });
  }
}

/**
 * يتحقق ويقفل مسيّرات الفترات المتأثرة بالقرار المالي/الإيقاف بترتيب الأقفال الصاعد (Step 6):
 * - يرفض إذا كان هناك مسيّر معتمد أو مدفوع (`approved`/`paid`) للفترة.
 * - إذا وُجدت مسودة (`draft`)، يقفل بنودها ويتأكد من وجود بند فعال للموظف (`snapshotVersion >= 3` أو مكتمل اللقطة)
 *   لتتم مزامنته ذرّياً عبر `recomputeDraftPayrollItemTx` في الشهر نفسه.
 */
async function lockAndValidateAffectedPayrollPeriodsTx(
  tx: Tx,
  employeeId: number,
  periods: string[],
  action: "إصدار" | "اعتماد",
): Promise<string[]> {
  const uniquePeriods = Array.from(new Set(periods)).sort();
  if (uniquePeriods.length === 0) return [];
  const runs = await currentPenaltySourceLock(
    tx
      .select({
        id: payrollRuns.id,
        period: payrollRuns.period,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
        snapshotVersion: payrollRuns.snapshotVersion,
      })
      .from(payrollRuns)
      .where(
        and(
          inArray(payrollRuns.period, uniquePeriods),
          inArray(payrollRuns.status, ["draft", "approved", "paid"]),
        ),
      )
      .orderBy(asc(payrollRuns.id))
      .for("update", { noWait: true }),
    action,
  );
  if (runs.length === 0) return [];

  const finalized = runs.find(
    (r) => r.status === "approved" || r.status === "paid",
  );
  if (finalized) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن اعتماد العقوبة بعد تثبيت مسيّر الشهر",
        why: `يوجد مسيّر ${finalized.status} لشهر ${finalized.period} ولا يجوز تعديل لقطته المعتمدة بصمت`,
        doThis: "استخدم مسار تصحيح الرواتب الموثق أو اختر تاريخ قرار ضمن فترة مفتوحة",
      }),
    });
  }

  const draftRunIds = runs.map((r) => Number(r.id));
  const lockedItems = await currentPenaltySourceLock(
    tx
      .select({
        id: payrollItems.id,
        runId: payrollItems.runId,
        employeeId: payrollItems.employeeId,
        revisionNo: payrollItems.revisionNo,
        penaltySnapshotComplete: payrollItems.penaltySnapshotComplete,
      })
      .from(payrollItems)
      .where(inArray(payrollItems.runId, draftRunIds))
      .orderBy(asc(payrollItems.runId), asc(payrollItems.id))
      .for("update", { noWait: true }),
    action,
  );

  const syncedPeriods: string[] = [];
  for (const run of runs) {
    const empItem = lockedItems.find(
      (it) =>
        Number(it.runId) === Number(run.id) &&
        Number(it.revisionNo) === Number(run.revisionNo) &&
        Number(it.employeeId) === employeeId,
    );
    if (
      !empItem ||
      (Number(run.snapshotVersion ?? 2) < 3 && !empItem.penaltySnapshotComplete)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد العقوبة على مسودة غير مهيّأة",
          why: `يوجد مسيّر draft لشهر ${run.period} لا يتضمن بنداً محدّثاً للموظف لالتقاط القرار`,
          doThis:
            "احذف المسودة غير المعتمدة، اعتمد العقوبة، ثم ولّد المسيّر من جديد",
        }),
      });
    }
    syncedPeriods.push(run.period);
  }
  return syncedPeriods;
}

export type PenaltyType =
  | "ATTENTION"
  | "WARNING"
  | "SALARY_DEDUCTION"
  | "SUSPENSION"
  | "DISMISSAL";

export type PenaltyStatus = "DRAFT" | "APPROVED" | "APPLIED" | "CANCELLED";

export interface CreatePenaltyInput {
  employeeId: number;
  penaltyType: PenaltyType;
  decisionNumber?: string | null;
  decisionDate: string;
  reason: string;
  deductionDays?: number;
  deductionAmount?: string | number;
  suspensionFrom?: string | null;
  suspensionTo?: string | null;
  /** Default true (1-step atomic APPROVED + live draft payroll sync per §3.4); false keeps legacy 2-step DRAFT. */
  autoApprove?: boolean;
  clientRequestId?: string | null;
}

export interface WaiveRemainingPenaltyInput {
  id: number;
  amount?: string | number | null;
  reason: string;
}

export interface ListPenaltiesFilters {
  employeeId?: number;
  branchId?: number;
  status?: PenaltyStatus;
}

function assertSinglePenaltyLegalCapIfEnabled(input: {
  enforceTenPercentPenaltyCap: boolean;
  deductionDays: Decimal;
  deductionAmount: Decimal;
  dailyRate: Decimal;
  emp: typeof employees.$inferSelect;
}) {
  if (!input.enforceTenPercentPenaltyCap) return;
  if (input.deductionDays.gt(3)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تجاوز السقف القانوني لأيام الاستقطاع",
        why: "يتجاوز استقطاع الراتب السقف المفعّل في الإعدادات القانونية وهو 3 أيام للقرار الواحد",
        doThis:
          "حدّد مدة الاستقطاع بما لا يتجاوز 3 أيام أو عطّل سقف الـ 10% من الإعدادات القانونية للرواتب",
      }),
    });
  }
  const monthlyReferenceWage =
    input.emp.payType !== "hourly"
      ? round2(
          money(input.emp.salary ?? 0).plus(money(input.emp.allowances ?? 0)),
        )
      : round2(input.dailyRate.times(30));
  const maxSingleAmount = Decimal.max(
    round2(input.dailyRate.times(3)),
    computeArticle57PenaltyCap(monthlyReferenceWage),
  );
  if (maxSingleAmount.gt(0) && input.deductionAmount.gt(maxSingleAmount)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تجاوز السقف القانوني لمبلغ الجزاء",
        why: `مبلغ الاستقطاع (${toDbMoney(input.deductionAmount)}) يتجاوز سقف الـ 10% / أجر 3 أيام (${toDbMoney(maxSingleAmount)}) المفعّل حالياً`,
        doThis:
          "خفّض مبلغ القرار ضمن السقف القانوني أو عطّل خيار سقف الـ 10% من الإعدادات القانونية للرواتب",
      }),
    });
  }
}

/**
 * إصدار عقوبة أو قرار انضباطي:
 * - افتراضياً (`autoApprove !== false`): تنفيذ واعتماد ذرّي بخطوة واحدة (`APPROVED`) مع توليد `PEN-YYYYMM-XXXX`
 *   تلقائياً عند عدم تمرير رقم قرار، وفحص `assertPeriodOpen`، ومزامنة مسودة المسيّر المفتوحة عبر `recomputeDraftPayrollItemTx`.
 * - عند `autoApprove === false`: حفظ كمسودة `DRAFT` للتوافق مع مسار الاعتماد الثنائي.
 */
export async function createEmployeePenalty(
  actor: MaybeScopedActor,
  input: CreatePenaltyInput,
) {
  const explicitDecisionNo = input.decisionNumber?.trim() || null;
  if (!explicitDecisionNo) {
    await ensurePayrollLegalSettingsSingleton();
  }
  return withTx(async (tx) => {
    if ((input.penaltyType as string) === "DISMISSAL") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إصدار قرار فصل من شاشة العقوبات",
          why: "إنهاء الخدمة يتطلب إخلاء طرف الموظف واحتساب مخالصة نهاية الخدمة عبر المسار الرسمي الموحّد",
          doThis:
            "استخدم مسار إنهاء الخدمة الرسمي (employeeTerminations) في شاشة الترقيات وإنهاء الخدمة",
        }),
      });
    }

    if (!isValidYmd(input.decisionDate)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تاريخ القرار غير صالح",
          why: "يجب إدخال تاريخ القرار بصيغة YYYY-MM-DD صحيحة",
          doThis: "اختر تاريخاً صحيحاً وأعد المحاولة",
        }),
      });
    }

    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سبب العقوبة مطلوب",
          why: "لا يجوز تسجيل قرار انضباطي دون بيان المخالفة بالتفصيل",
          doThis: "أدخل سبب العقوبة وأعد الحفظ",
        }),
      });
    }

    const [empPreview] = await tx
      .select({ id: employees.id, branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);
    if (!empPreview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.penalties.create");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تسجيل العقوبة",
          why: "الموظف المطلوب غير موجود في سجلات النظام",
          doThis: "تحقّق من معرّف الموظف وأعد المحاولة",
        }),
      });
    }

    // Step 1: Month-close & period-lock gate (M-02)
    await lockPenaltyPeriodGateTx(tx);
    await assertPeriodOpen(tx, new Date(`${input.decisionDate}T12:00:00.000Z`));

    // Step 3 & Step 4: Actor + Employee FOR UPDATE
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.penalties.create",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const emp = await lockHrEmployeeTx(tx, currentActor, input.employeeId);
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرّح بإصدار عقوبة على ملفك الوظيفي",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تسجيل قرارات انضباطية أو مالية على حسابك الشخصي لغير المالك",
      doThis: "اطلب من مسؤول آخر مخوّل أو من مالك النظام تسجيل القرار",
    });

    // Step 5: Read/lock payrollLegalSettings (locks singleton id=1 FOR UPDATE when auto-numbering to serialize PEN-YYYYMM-XXXX)
    const legalSettings = explicitDecisionNo
      ? await getPayrollLegalSettings(tx)
      : await getPayrollLegalSettingsForUpdate(tx);

    let deductionDays = new Decimal(input.deductionDays ?? 0);
    let deductionAmount = money(input.deductionAmount ?? 0);
    let suspensionFrom: string | null = null;
    let suspensionTo: string | null = null;

    if (input.penaltyType === "SALARY_DEDUCTION") {
      if (deductionDays.isNegative() || deductionAmount.isNegative()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "قيمة الاستقطاع غير صالحة",
            why: "لا يجوز أن تكون أيام الاستقطاع أو مبلغة سالبة",
            doThis: "أدخل قيماً موجبة صالحة",
          }),
        });
      }
      const dailyRate = computeEmployeePenaltyDailyRate(
        emp,
        input.decisionDate,
      );
      if (deductionDays.gt(0) && deductionAmount.lte(0)) {
        deductionAmount = round2(dailyRate.times(deductionDays));
      }
      if (deductionAmount.lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل الاستقطاع المالي",
            why: "مبلغ القرار غير موجب وتعذّر اشتقاق مبلغ موثوق من أجر الموظف",
            doThis: "أدخل مبلغ القرار المعتمد صراحةً قبل حفظه",
          }),
        });
      }
      assertSinglePenaltyLegalCapIfEnabled({
        enforceTenPercentPenaltyCap: legalSettings.enforceTenPercentPenaltyCap,
        deductionDays,
        deductionAmount,
        dailyRate,
        emp,
      });
    } else if (input.penaltyType === "SUSPENSION") {
      const rawFrom = input.suspensionFrom?.trim() || null;
      const rawTo = input.suspensionTo?.trim() || null;
      if (!isValidYmd(rawFrom) || !isValidYmd(rawTo) || rawTo < rawFrom) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "فترة الإيقاف المؤقت غير صالحة",
            why: "يتطلب قرار الإيقاف عن العمل تحديد تاريخ بداية ونهاية صالحين بحيث لا يسبق تاريخ النهاية تاريخ البداية",
            doThis: "حدّد مدى الإيقاف (من تاريخ .. إلى تاريخ) بصيغة صحيحة",
          }),
        });
      }
      await assertPeriodOpen(tx, new Date(`${rawFrom}T12:00:00.000Z`));
      suspensionFrom = rawFrom;
      suspensionTo = rawTo;
      const empSched =
        emp.workSchedule && typeof emp.workSchedule === "object"
          ? (emp.workSchedule as HrWorkSchedule)
          : null;
      const scheduledDays = countScheduledDaysWithin(
        [{ from: rawFrom, to: rawTo }],
        rawFrom,
        rawTo,
        empSched,
      );
      deductionDays = new Decimal(scheduledDays);
      // خصم الإيقاف يُطبق في المستوى 0 (payrollItems.suspensionDeduction) لا في المستوى 4 منعاً للازدواج
      deductionAmount = new Decimal(0);
    } else {
      deductionDays = new Decimal(0);
      deductionAmount = new Decimal(0);
    }

    const shouldAutoApprove = input.autoApprove !== false;
    const clientRequestId = input.clientRequestId?.trim() || null;
    const payloadHash = idempotencyHash({
      employeeId: emp.id,
      penaltyType: input.penaltyType,
      decisionNumber: explicitDecisionNo,
      decisionDate: input.decisionDate,
      reason,
      deductionDays: deductionDays.toFixed(2),
      deductionAmount: toDbMoney(deductionAmount),
      suspensionFrom,
      suspensionTo,
      autoApprove: shouldAutoApprove,
    });
    if (clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "hrEnterprise.penalties.create",
        clientRequestId,
        payloadHash,
      );
      if (existingId != null) {
        const [existingRow] = await tx
          .select()
          .from(employeePenalties)
          .where(eq(employeePenalties.id, existingId))
          .limit(1);
        return {
          id: existingId,
          status: (existingRow?.status ??
            (shouldAutoApprove ? "APPROVED" : "DRAFT")) as PenaltyStatus,
          decisionNumber: existingRow?.decisionNumber ?? explicitDecisionNo ?? "",
        };
      }
    }

    // Step 6: Lock & validate affected payroll runs when auto-approving financial/suspension penalty
    const affectedPeriods =
      shouldAutoApprove &&
      (input.penaltyType === "SALARY_DEDUCTION" ||
        input.penaltyType === "SUSPENSION")
        ? input.penaltyType === "SUSPENSION" && suspensionFrom && suspensionTo
          ? periodsBetweenInclusive(suspensionFrom, suspensionTo)
          : [input.decisionDate.slice(0, 7)]
        : [];
    const syncedDraftPeriods =
      affectedPeriods.length > 0
        ? await lockAndValidateAffectedPayrollPeriodsTx(
            tx,
            emp.id,
            affectedPeriods,
            "إصدار",
          )
        : [];

    const decisionNumber =
      explicitDecisionNo ||
      (await generateNextPenaltyDecisionNumberTx(tx, input.decisionDate));
    const targetStatus: PenaltyStatus = shouldAutoApprove ? "APPROVED" : "DRAFT";

    const [res] = await tx.insert(employeePenalties).values({
      employeeId: emp.id,
      branchId: emp.branchId,
      penaltyType: input.penaltyType,
      decisionNumber,
      decisionDate: input.decisionDate,
      reason,
      deductionDays: deductionDays.toFixed(2),
      deductionAmount: toDbMoney(deductionAmount),
      suspensionFrom,
      suspensionTo,
      status: targetStatus,
      createdById: currentActor.userId,
      approvedById: shouldAutoApprove ? currentActor.userId : null,
      approvedAt: shouldAutoApprove ? new Date() : null,
    });
    const penaltyId = extractInsertId(res);

    for (const period of syncedDraftPeriods) {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period,
      });
    }

    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "hrEnterprise.penalties.create",
        clientRequestId,
        penaltyId,
        payloadHash,
      );
    }

    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId: emp.branchId },
      {
        action: "hrEnterprise.penalties.create",
        entityType: "employeePenalty",
        entityId: penaltyId,
        newValue: {
          employeeId: emp.id,
          penaltyType: input.penaltyType,
          decisionNumber,
          decisionDate: input.decisionDate,
          deductionDays: deductionDays.toFixed(2),
          deductionAmount: toDbMoney(deductionAmount),
          suspensionFrom,
          suspensionTo,
          status: targetStatus,
        },
      },
    );

    return { id: penaltyId, status: targetStatus, decisionNumber };
  });
}

/** اعتماد العقوبة المسجلة كمسودة (Maker-Checker: المعتمد ليس المنشئ إلا للمالك النشط). */
export async function approveEmployeePenalty(
  actor: MaybeScopedActor,
  id: number,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeePenalties)
      .where(eq(employeePenalties.id, id))
      .limit(1);

    if (!preview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.penalties.approve");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد العقوبة",
          why: "سجل العقوبة المطلوب غير موجود في سجلات الموظف",
          doThis: "تحقّق من رقم القرار من جدول العقوبات وأعد المحاولة",
        }),
      });
    }

    await lockPenaltyPeriodGateTx(tx);
    await assertPeriodOpen(
      tx,
      new Date(`${String(preview.decisionDate).slice(0, 10)}T12:00:00.000Z`),
    );

    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.penalties.approve",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.branchId,
    );
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرّح باعتماد عقوبة تخصك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر اعتماد قرار صادر بحقك لغير المالك النشط",
      doThis: "اطلب من مدير آخر مخوّل أو من مالك النظام مراجعة واعتماد القرار",
    });
    await assertNoHistoricalAttestationTx(tx, Number(preview.employeeId), id);

    const legalSettings = await getPayrollLegalSettings(tx);
    const affectedPeriods =
      preview.penaltyType === "SUSPENSION" &&
      preview.suspensionFrom &&
      preview.suspensionTo
        ? periodsBetweenInclusive(
            String(preview.suspensionFrom).slice(0, 10),
            String(preview.suspensionTo).slice(0, 10),
          )
        : money(preview.deductionAmount).gt(0)
          ? [String(preview.decisionDate).slice(0, 7)]
          : [];
    const syncedDraftPeriods =
      affectedPeriods.length > 0
        ? await lockAndValidateAffectedPayrollPeriodsTx(
            tx,
            emp.id,
            affectedPeriods,
            "اعتماد",
          )
        : [];

    const [p] = await currentPenaltySourceLock(
      tx
        .select()
        .from(employeePenalties)
        .where(eq(employeePenalties.id, id))
        .for("update", { noWait: true })
        .limit(1),
      "اعتماد",
    );
    if (
      !p ||
      p.status !== preview.status ||
      p.employeeId !== preview.employeeId ||
      p.branchId !== preview.branchId ||
      p.penaltyType !== preview.penaltyType ||
      p.decisionNumber !== preview.decisionNumber ||
      String(p.decisionDate) !== String(preview.decisionDate) ||
      p.reason !== preview.reason ||
      !money(p.deductionDays).eq(money(preview.deductionDays)) ||
      !money(p.deductionAmount).eq(money(preview.deductionAmount)) ||
      p.payrollRunId !== preview.payrollRunId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل اعتماد العقوبة",
          why: "تغيّرت العقوبة أثناء الاعتماد",
          doThis: "حدّث بطاقة الموظف وراجع الحالة والمبلغ قبل إعادة الاعتماد",
        }),
      });
    }

    if (p.status !== "DRAFT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن اعتماد العقوبة",
          why: `حالة القرار الحالية هي (${p.status}) وليست مسودة قيد التدقيق`,
          doThis: "يمكن اعتماد القرارات الانضباطية المسجلة بحالة مسودة فقط",
        }),
      });
    }

    if (p.penaltyType === "SALARY_DEDUCTION") {
      if (money(p.deductionAmount).lte(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر اعتماد الاستقطاع المالي",
            why: "مبلغ القرار صفر أو غير صالح ولا يمكن اقتطاعه من الراتب",
            doThis: "ألغِ المسودة وسجّل قراراً بمبلغ موجب موثق",
          }),
        });
      }
      const dailyRate = computeEmployeePenaltyDailyRate(emp, p.decisionDate);
      assertSinglePenaltyLegalCapIfEnabled({
        enforceTenPercentPenaltyCap: legalSettings.enforceTenPercentPenaltyCap,
        deductionDays: new Decimal(p.deductionDays ?? 0),
        deductionAmount: money(p.deductionAmount),
        dailyRate,
        emp,
      });
    }

    assertMakerCheckerOrOwner(verifiedSelf, [p.createdById], {
      what: "غير مصرّح باعتماد العقوبة",
      why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ القرار اعتماده بنفسه منعاً لتعارض المصالح",
      doThis: "اطلب من مدير آخر أو مالك النظام اعتماد القرار",
    });

    await tx
      .update(employeePenalties)
      .set({
        status: "APPROVED",
        approvedById: currentActor.userId,
        approvedAt: sql`NOW()`,
      })
      .where(eq(employeePenalties.id, id));

    for (const period of syncedDraftPeriods) {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period,
      });
    }

    return { id, status: "APPROVED" as const };
  });
}

/** إلغاء عقوبة غير مسوّاة ومزامنة مسودة المسيّر المفتوحة إن وُجدت. */
export async function cancelEmployeePenalty(
  actor: MaybeScopedActor,
  id: number,
  reason: string,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeePenalties)
      .where(eq(employeePenalties.id, id))
      .limit(1);

    if (!preview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.penalties.cancel");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء العقوبة",
          why: "سجل العقوبة المطلوب غير موجود أو تم إلغاؤه مسبقاً",
          doThis: "تحقّق من رقم القرار من القائمة",
        }),
      });
    }

    const suspensionPeriods =
      preview.penaltyType === "SUSPENSION" &&
      preview.suspensionFrom &&
      preview.suspensionTo
        ? periodsBetweenInclusive(
            String(preview.suspensionFrom).slice(0, 10),
            String(preview.suspensionTo).slice(0, 10),
          )
        : [];
    // Step 1: Month-close & period-lock gate (M-02) — unposted DRAFT has zero GL/payroll/attendance effect
    if (preview.status !== "DRAFT") {
      await lockPenaltyPeriodGateTx(tx);
      await assertPeriodOpen(
        tx,
        new Date(`${String(preview.decisionDate).slice(0, 10)}T12:00:00.000Z`),
      );
      for (const sp of suspensionPeriods) {
        await assertPeriodOpen(tx, new Date(`${sp}-15T12:00:00.000Z`));
      }
    }

    // Step 3 & Step 4: Actor + Employee FOR UPDATE
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.penalties.cancel",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.branchId,
    );
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرّح بإلغاء عقوبة صادرة بحقك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إلغاء قرار انضباطي أو مالي صادر ضدك شخصياً لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مدير مخوّل مستقل مراجعة القرار",
    });

    // Step 6: Prelock ALL open draft runs for employee + any affected payroll periods in ascending id order BEFORE Step 7
    const needsPeriodRunCheck =
      money(preview.deductionAmount).gt(0) ||
      preview.payrollRunId != null ||
      suspensionPeriods.length > 0;
    if (needsPeriodRunCheck) {
      const targetPeriods =
        suspensionPeriods.length > 0
          ? suspensionPeriods
          : [String(preview.decisionDate).slice(0, 7)];
      const runPredicate =
        preview.payrollRunId != null
          ? or(
              eq(payrollRuns.id, preview.payrollRunId),
              inArray(payrollRuns.period, targetPeriods),
            )
          : inArray(payrollRuns.period, targetPeriods);
      const [periodRunCandidates, draftItemCandidates] = await Promise.all([
        tx.select({ id: payrollRuns.id }).from(payrollRuns).where(runPredicate),
        tx
          .selectDistinct({ id: payrollRuns.id })
          .from(payrollRuns)
          .innerJoin(
            payrollItems,
            and(
              eq(payrollItems.runId, payrollRuns.id),
              eq(payrollItems.employeeId, emp.id),
            ),
          )
          .where(eq(payrollRuns.status, "draft")),
      ]);
      const candidateRunIds = Array.from(
        new Set([
          ...periodRunCandidates.map((r) => Number(r.id)),
          ...draftItemCandidates.map((r) => Number(r.id)),
        ]),
      ).sort((a, b) => a - b);
      const lockedRuns =
        candidateRunIds.length > 0
          ? await currentPenaltySourceLock(
              tx
                .select({
                  id: payrollRuns.id,
                  period: payrollRuns.period,
                  status: payrollRuns.status,
                  revisionNo: payrollRuns.revisionNo,
                })
                .from(payrollRuns)
                .where(inArray(payrollRuns.id, candidateRunIds))
                .orderBy(asc(payrollRuns.id))
                .for("update", { noWait: true }),
              "إلغاء",
            )
          : [];
      const draftRunIds = lockedRuns
        .filter((r) => r.status === "draft")
        .map((r) => Number(r.id));
      if (draftRunIds.length > 0) {
        await currentPenaltySourceLock(
          tx
            .select({ id: payrollItems.id })
            .from(payrollItems)
            .where(inArray(payrollItems.runId, draftRunIds))
            .orderBy(asc(payrollItems.runId), asc(payrollItems.id))
            .for("update", { noWait: true }),
          "إلغاء",
        );
      }
      if (suspensionPeriods.length > 0 && preview.status === "APPROVED") {
        const finalizedSuspRun = lockedRuns.find(
          (r) =>
            suspensionPeriods.includes(r.period) &&
            (r.status === "approved" || r.status === "paid"),
        );
        if (finalizedSuspRun) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا يمكن إلغاء قرار الإيقاف",
              why: `تم تثبيت أثر الإيقاف ضمن مسيّر رواتب ${finalizedSuspRun.status} لشهر ${finalizedSuspRun.period}`,
              doThis: "استخدم مسار تصحيح الرواتب الموثق بدلاً من الإلغاء المباشر",
            }),
          });
        }
      }
    } else {
      await currentPenaltySourceLock(
        prelockDraftPayrollRunsForEmployeeTx(tx, emp.id, null, {
          noWait: true,
        }),
        "إلغاء",
      );
    }

    // Step 7: Historical attestation check + employeePenalties FOR UPDATE NOWAIT
    await assertNoHistoricalAttestationTx(tx, Number(preview.employeeId), id);

    const [p] = await currentPenaltySourceLock(
      tx
        .select()
        .from(employeePenalties)
        .where(eq(employeePenalties.id, id))
        .for("update", { noWait: true })
        .limit(1),
      "إلغاء",
    );
    if (
      !p ||
      p.status !== preview.status ||
      p.employeeId !== preview.employeeId ||
      p.branchId !== preview.branchId ||
      p.penaltyType !== preview.penaltyType ||
      p.decisionNumber !== preview.decisionNumber ||
      String(p.decisionDate) !== String(preview.decisionDate) ||
      p.reason !== preview.reason ||
      !money(p.deductionDays).eq(money(preview.deductionDays)) ||
      !money(p.deductionAmount).eq(money(preview.deductionAmount)) ||
      p.payrollRunId !== preview.payrollRunId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل إلغاء العقوبة",
          why: "تغيّرت العقوبة أو صلتها بمسيّر الرواتب أثناء الإلغاء",
          doThis: "حدّث بطاقة الموظف وراجع الحالة والمبلغ قبل إعادة الإلغاء",
        }),
      });
    }

    if (p.status === "CANCELLED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "العقوبة ملغاة مسبقاً",
          why: `قرار العقوبة #${id} يحمل حالة (CANCELLED) بالفعل`,
          doThis: "حدّث قائمة العقوبات لعرض الحالة المحدّثة",
        }),
      });
    }

    const allocRows = await tx
      .select({
        id: payrollPenaltyAllocations.id,
        direction: payrollPenaltyAllocations.direction,
        amount: payrollPenaltyAllocations.amount,
        terminationId: payrollPenaltyAllocations.terminationId,
        runStatus: payrollRuns.status,
      })
      .from(payrollPenaltyAllocations)
      .leftJoin(payrollRuns, eq(payrollRuns.id, payrollPenaltyAllocations.runId))
      .where(eq(payrollPenaltyAllocations.penaltyId, id))
      .for("share");

    const netActiveAllocated = allocRows
      .filter(
        (a) =>
          a.terminationId != null ||
          a.runStatus === "draft" ||
          a.runStatus === "approved" ||
          a.runStatus === "paid",
      )
      .reduce(
        (sum, a) =>
          a.direction === "REVERSE"
            ? sum.minus(money(a.amount))
            : sum.plus(money(a.amount)),
        money(0),
      );
    const hasActiveAllocation = round2(netActiveAllocated).gt(0);

    if (p.status === "APPLIED" || p.payrollRunId != null || hasActiveAllocation) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء العقوبة",
          why: "للقرار تخصيص محفوظ ضمن مسيّر رواتب أو استقطاع فعّال",
          doThis:
            "إذا كان مسودة جديدة فاحذفها أولاً، وإلا راجع مسار التصحيح المالي الموثق",
        }),
      });
    }

    await tx
      .update(employeePenalties)
      .set({
        status: "CANCELLED",
        reason: `${p.reason}\n[سبب الإلغاء: ${reason.trim()}]`,
      })
      .where(eq(employeePenalties.id, id));

    if (
      p.status === "APPROVED" &&
      p.penaltyType === "SUSPENSION" &&
      p.suspensionFrom != null &&
      p.suspensionTo != null
    ) {
      const fromYmd = String(p.suspensionFrom).slice(0, 10);
      const toYmd = String(p.suspensionTo).slice(0, 10);
      await tx
        .update(hrAttendancePunches)
        .set({ processedAt: null, processNote: null })
        .where(
          and(
            eq(hrAttendancePunches.employeeId, emp.id),
            isNotNull(hrAttendancePunches.processedAt),
            sql`SUBSTRING(${hrAttendancePunches.punchAt}, 1, 10) >= ${fromYmd}`,
            sql`SUBSTRING(${hrAttendancePunches.punchAt}, 1, 10) <= ${toYmd}`,
            sql`${hrAttendancePunches.processNote} LIKE '%موقوف عن العمل%'`,
          ),
        );
    }

    if (p.status === "APPROVED") {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
      });
    }

    return { id, status: "CANCELLED" as const };
  });
}

export type HistoricalPenaltyResolution =
  | "MARK_APPLIED_HISTORICAL"
  | "CANCEL_DRAFT";

export interface ResolveHistoricalPenaltyInput {
  id: number;
  resolution: HistoricalPenaltyResolution;
  note: string;
}

/**
 * حسم المطابقة التاريخية لعقوبة بوضع مسودة تحمل إقراراً تاريخياً (`NEEDS_RECONCILIATION`):
 * - محصور بحساب المالك النشط حصراً (`resolveApprovalActor` مع `current: true`).
 * - لا يفشل على `assertPeriodOpen` لأن العملية تغلق بند مطابقة تاريخي بلا أي خصم رواتب جديد.
 * - لا يعدّل نص `reason` أو `deductionAmount` حتى تبقى بصمة الإقرار التاريخي سليمة للأبد.
 */
export async function resolveHistoricalPenaltyAttestation(
  actor: MaybeScopedActor,
  input: ResolveHistoricalPenaltyInput,
) {
  const cleanNote = input.note?.trim() ?? "";
  if (cleanNote.length < 5 || cleanNote.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "ملاحظة حسم المطابقة التاريخية غير مستوفية",
        why: "يلزم توثيق ملاحظة واضحة لا تقل عن 5 أحرف ولا تتجاوز 500 حرف",
        doThis: "أدخل ملاحظة حسم المطابقة وأعد المحاولة",
      }),
    });
  }

  return withTx(
    async (tx) => {
      const owner = await resolveApprovalActor(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId ?? 0,
          role: actor.role,
          isOwner: actor.isOwner,
        },
        { current: true },
      );
      if (!owner.isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر حسم المطابقة التاريخية",
            why: "حسم المطابقة التاريخية للعقوبات محصور بحساب المالك النشط فقط",
            doThis: "اطلب من مالك النظام مراجعة المطابقة التاريخية وحسمها",
          }),
        });
      }

      const [preview] = await tx
        .select()
        .from(employeePenalties)
        .where(eq(employeePenalties.id, input.id))
        .limit(1);
      if (!preview) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر حسم المطابقة التاريخية",
            why: "سجل العقوبة المطلوب غير موجود",
            doThis: "حدّث سجل عقوبات الموظف وأعد المحاولة",
          }),
        });
      }

      const emp = await lockHrEmployeeTx(
        tx,
        {
          userId: owner.userId,
          role: owner.role,
          isOwner: true,
          branchId: actor.branchId,
        },
        preview.employeeId,
        preview.branchId,
      );

      const [p] = await currentPenaltySourceLock(
        tx
          .select()
          .from(employeePenalties)
          .where(eq(employeePenalties.id, input.id))
          .for("update", { noWait: true })
          .limit(1),
        "اعتماد",
      );
      if (!p) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر حسم المطابقة التاريخية",
            why: "سجل العقوبة لم يعد موجوداً",
            doThis: "حدّث الصفحة وأعد المحاولة",
          }),
        });
      }
      if (p.status !== "DRAFT") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن حسم المطابقة التاريخية لهذا القرار",
            why: `حالة القرار الحالية هي (${p.status}) وليست مسودة مفتوحة للمطابقة`,
            doThis: "يمكن حسم المطابقة التاريخية لمسودات العقوبات فقط",
          }),
        });
      }

      const [existingAlloc] = await tx
        .select({ id: payrollPenaltyAllocations.id })
        .from(payrollPenaltyAllocations)
        .where(eq(payrollPenaltyAllocations.penaltyId, input.id))
        .for("share")
        .limit(1);
      if (p.payrollRunId != null || existingAlloc) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر حسم المطابقة التاريخية",
            why: "للقرار تخصيص محفوظ ضمن مسيّر رواتب بالفعل",
            doThis: "راجع تخصيصات المسيّر بدلاً من إغلاقها كمطابقة تاريخية",
          }),
        });
      }

      const records = await tx
        .select({
          id: auditLogs.id,
          entityId: auditLogs.entityId,
          branchId: auditLogs.branchId,
          value: auditLogs.newValue,
          operation: auditLogs.operation,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, HISTORICAL_PENALTY_ATTESTATION),
            eq(auditLogs.entityType, "payrollHistoricalPenalty"),
            or(
              eq(auditLogs.entityId, String(p.employeeId)),
              sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.penaltyId')) = ${String(p.id)}`,
            ),
          ),
        )
        .for("share");

      const matching = records.filter((entry) => {
        const val = auditObject(entry.value);
        return (
          Number(val?.penaltyId) === Number(p.id) &&
          validHistoricalAttestation(entry, p, Number(p.employeeId))
        );
      });
      if (matching.length !== 1) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر حسم المطابقة التاريخية",
            why:
              matching.length === 0
                ? "لا يوجد إقرار تاريخي سليم ومطابق مسجّل لهذا القرار"
                : "توجد إقرارات تاريخية مكررة لهذا القرار في سجل التدقيق",
            doThis: "سجّل الإقرار التاريخي أولاً أو راجع سجل التدقيق قبل الحسم",
          }),
        });
      }

      const attestation = matching[0];
      const attestationVal = auditObject(attestation.value)!;
      const period = String(
        attestationVal.period ?? String(p.decisionDate).slice(0, 7),
      );
      const nextStatus: PenaltyStatus =
        input.resolution === "MARK_APPLIED_HISTORICAL"
          ? "APPLIED"
          : "CANCELLED";

      await tx
        .update(employeePenalties)
        .set({
          status: nextStatus,
          ...(nextStatus === "APPLIED"
            ? { approvedById: owner.userId, approvedAt: new Date() }
            : {}),
        })
        .where(eq(employeePenalties.id, input.id));

      await logAuditTx(
        tx,
        { userId: owner.userId, branchId: emp.branchId },
        {
          action: HISTORICAL_PENALTY_RESOLUTION,
          entityType: "payrollHistoricalPenalty",
          entityId: String(emp.id),
          oldValue: {
            penaltyId: Number(p.id),
            status: p.status,
            attestationAuditId: Number(attestation.id),
          },
          newValue: {
            penaltyId: Number(p.id),
            employeeId: Number(emp.id),
            branchId: Number(p.branchId),
            decisionNumber: p.decisionNumber,
            period,
            attestationAuditId: Number(attestation.id),
            resolution: input.resolution,
            status: nextStatus,
            note: cleanNote,
          },
        },
      );

      return {
        id: Number(p.id),
        status: nextStatus,
        resolution: input.resolution,
        attestationAuditId: Number(attestation.id),
      };
    },
    { gate: "GOVERNANCE" },
  );
}

/**
 * إعفاء المالك للمتبقي غير المحصّل من عقوبة مالية (`waiveRemainingPenalty` — قرار ٤):
 * محصور بالمالك الفعّال حصراً (`isOwner === true`)، يوثّق سبب الإعفاء وسجل التدقيق،
 * ويحدّث أي مسودة مسيّر مفتوحة فوراً عبر `recomputeDraftPayrollItemTx`.
 */
export async function waiveRemainingPenalty(
  actor: MaybeScopedActor,
  input: WaiveRemainingPenaltyInput,
) {
  return withTx(async (tx) => {
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    if (!verifiedSelf.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الإعفاء من متبقي العقوبة محصور بالمالك",
          why: "صلاحية التنازل عن أرصدة الجزاءات المالية غير المحصّلة محصورة بحساب المالك الفعّال حصراً",
          doThis: "تواصل مع مالك النظام لاعتماد الإعفاء",
        }),
      });
    }

    const cleanReason = input.reason?.trim() ?? "";
    if (cleanReason.length < 5 || cleanReason.length > 255) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سبب الإعفاء غير مستوفٍ",
          why: "يلزم توثيق سبب إعفاء المتبقي ببيان واضح لا يقل عن 5 أحرف ولا يتجاوز 255 حرفاً",
          doThis: "أدخل سبب الإعفاء الموثق وأعد المحاولة",
        }),
      });
    }

    const [preview] = await tx
      .select()
      .from(employeePenalties)
      .where(eq(employeePenalties.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إعفاء المتبقي من العقوبة",
          why: "سجل العقوبة المطلوب غير موجود",
          doThis: "حدّث سجل عقوبات الموظف وأعد المحاولة",
        }),
      });
    }

    await lockPenaltyPeriodGateTx(tx);
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.penalties.waiveRemaining",
    );
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.branchId,
    );
    await prelockDraftPayrollRunsForEmployeeTx(tx, emp.id);
    await assertNoHistoricalAttestationTx(
      tx,
      Number(preview.employeeId),
      input.id,
    );

    const [p] = await currentPenaltySourceLock(
      tx
        .select()
        .from(employeePenalties)
        .where(eq(employeePenalties.id, input.id))
        .for("update", { noWait: true })
        .limit(1),
      "إعفاء",
    );
    if (!p) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إعفاء المتبقي من العقوبة",
          why: "سجل العقوبة المطلوب لم يعد موجوداً",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }
    if (p.penaltyType !== "SALARY_DEDUCTION" || money(p.deductionAmount).lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يقبل هذا القرار إعفاءً مالياً",
          why: "الإعفاء المالي يطبّق فقط على قرارات استقطاع الراتب ذات الرصيد المالي الموجب",
          doThis: "استخدم إجراء الإلغاء للقرارات الانضباطية غير المالية",
        }),
      });
    }
    if (p.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إعفاء هذه العقوبة",
          why: `حالة العقوبة الحالية هي (${p.status}) وليست معتمدة ذات رصيد متبقٍّ`,
          doThis: "يمكن إعفاء الرصيد المتبقي للعقوبات المعتمدة النشطة فقط",
        }),
      });
    }

    await tx
      .select({ id: payrollPenaltyAllocations.id })
      .from(payrollPenaltyAllocations)
      .where(eq(payrollPenaltyAllocations.penaltyId, input.id))
      .orderBy(asc(payrollPenaltyAllocations.id))
      .for("update");

    const allocRows = await tx
      .select({
        id: payrollPenaltyAllocations.id,
        runId: payrollPenaltyAllocations.runId,
        itemId: payrollPenaltyAllocations.itemId,
        terminationId: payrollPenaltyAllocations.terminationId,
        direction: payrollPenaltyAllocations.direction,
        amount: payrollPenaltyAllocations.amount,
        revisionNo: payrollItems.revisionNo,
        itemNet: payrollItems.net,
        itemSnapshotHash: payrollItems.snapshotHash,
        approvalSnapshotHash: payrollRuns.approvalSnapshotHash,
        runStatus: payrollRuns.status,
        obligationStatus: payrollObligations.status,
      })
      .from(payrollPenaltyAllocations)
      .leftJoin(payrollRuns, eq(payrollPenaltyAllocations.runId, payrollRuns.id))
      .leftJoin(
        payrollItems,
        eq(payrollPenaltyAllocations.itemId, payrollItems.id),
      )
      .leftJoin(
        payrollObligations,
        and(
          eq(payrollObligations.itemId, payrollItems.id),
          eq(payrollObligations.runId, payrollRuns.id),
          eq(payrollObligations.revisionNo, payrollItems.revisionNo),
          eq(payrollObligations.kind, "SALARY_NET"),
        ),
      )
      .where(eq(payrollPenaltyAllocations.penaltyId, input.id))
      .orderBy(asc(payrollPenaltyAllocations.id));

    const reversedKeys = await readReversedPenaltyItemKeysTx(
      tx,
      allocRows
        .map((r) => (r.runId == null ? 0 : Number(r.runId)))
        .filter((rId) => rId > 0),
      true,
    );

    const zeroIdentities: ZeroNetIdentity[] = allocRows
      .filter(
        (r) =>
          r.runId != null &&
          r.itemId != null &&
          r.runStatus !== "cancelled" &&
          r.runStatus !== "draft" &&
          money(r.itemNet ?? 0).isZero() &&
          money(r.amount).gt(0) &&
          Boolean(r.itemSnapshotHash && r.approvalSnapshotHash),
      )
      .map((r) => ({
        runId: Number(r.runId),
        itemId: Number(r.itemId),
        revisionNo: Number(r.revisionNo ?? 0),
        itemSnapshotHash: r.itemSnapshotHash,
        approvalSnapshotHash: r.approvalSnapshotHash,
      }));
    const zeroEvidence = await zeroNetEvidenceTx(tx, zeroIdentities);

    let settledPayroll = new Decimal(0);
    let frozenApprovedPayroll = new Decimal(0);
    let lastSettledRunId: number | null = null;
    for (const row of allocRows) {
      if (row.terminationId != null) {
        settledPayroll =
          row.direction === "REVERSE"
            ? round2(settledPayroll.minus(money(row.amount)))
            : round2(settledPayroll.plus(money(row.amount)));
        continue;
      }
      if (row.runId == null || row.itemId == null) continue;
      if (row.runStatus === "cancelled" || row.runStatus === "draft") continue;
      if (row.obligationStatus === "REVERSED") continue;
      if (
        reversedKeys.has(
          `PAYROLL:ACCRUAL-REV:${Number(row.runId)}:${Number(row.revisionNo ?? 0)}:${Number(row.itemId)}`,
        )
      ) {
        continue;
      }
      const amt = money(row.amount);
      if (amt.lte(0)) continue;
      const isZeroNet = money(row.itemNet ?? 0).isZero();
      const isSettled = isZeroNet
        ? zeroEvidence.has(Number(row.itemId))
        : row.runStatus === "paid" || row.obligationStatus === "SETTLED";
      if (isSettled) {
        settledPayroll = round2(settledPayroll.plus(amt));
        lastSettledRunId = Number(row.runId);
      } else if (row.runStatus === "approved") {
        frozenApprovedPayroll = round2(frozenApprovedPayroll.plus(amt));
      }
    }

    const totalOriginal = round2(money(p.deductionAmount));
    const priorWaived = round2(money(p.waivedAmount ?? 0));
    const committedOrSettled = Decimal.max(
      0,
      round2(settledPayroll.plus(frozenApprovedPayroll)),
    );
    const waivableRemaining = Decimal.max(
      0,
      round2(totalOriginal.minus(priorWaived).minus(committedOrSettled)),
    );

    if (waivableRemaining.lte(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يوجد رصيد متبقٍّ قابل للإعفاء",
          why:
            frozenApprovedPayroll.gt(0)
              ? "الرصيد المتبقي محجوز ضمن مسيّر رواتب معتمد بانتظار الصرف"
              : "تم تحصيل أو إعفاء كامل مبلغ العقوبة مسبقاً",
          doThis: "حدّث سجل العقوبات وراجع التخصيصات المرتبطة",
        }),
      });
    }

    const waiveNow =
      input.amount != null && String(input.amount).trim() !== ""
        ? round2(money(input.amount))
        : waivableRemaining;
    if (waiveNow.lte(0) || waiveNow.gt(waivableRemaining)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الإعفاء غير صالح",
          why: `مبلغ الإعفاء (${toDbMoney(waiveNow)}) يجب أن يكون موجباً ولا يتجاوز الرصيد المتبقي القابل للإعفاء (${toDbMoney(waivableRemaining)})`,
          doThis: "أدخل مبلغاً ضمن الرصيد المتبقي أو اتركه فارغاً لإعفاء كامل المتبقي",
        }),
      });
    }

    const newWaivedAmount = round2(priorWaived.plus(waiveNow));
    const newRemaining = Decimal.max(
      0,
      round2(totalOriginal.minus(newWaivedAmount).minus(committedOrSettled)),
    );
    const newStatus: PenaltyStatus =
      newRemaining.isZero() && frozenApprovedPayroll.isZero()
        ? settledPayroll.gt(0)
          ? "APPLIED"
          : "CANCELLED"
        : "APPROVED";
    const newPayrollRunId =
      newStatus === "APPLIED" ? lastSettledRunId : p.payrollRunId;

    await tx
      .update(employeePenalties)
      .set({
        waivedAmount: toDbMoney(newWaivedAmount),
        waivedById: currentActor.userId,
        waivedAt: new Date(),
        waiverReason: cleanReason,
        status: newStatus,
        payrollRunId: newPayrollRunId,
      })
      .where(eq(employeePenalties.id, input.id));

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: emp.id,
    });

    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId: emp.branchId },
      {
        action: "hrEnterprise.penalties.waiveRemaining",
        entityType: "employeePenalty",
        entityId: input.id,
        oldValue: {
          waivedAmount: toDbMoney(priorWaived),
          status: p.status,
        },
        newValue: {
          waivedNow: toDbMoney(waiveNow),
          waivedAmount: toDbMoney(newWaivedAmount),
          settledAmount: toDbMoney(settledPayroll),
          remainingAmount: toDbMoney(newRemaining),
          status: newStatus,
          reason: cleanReason,
        },
      },
    );

    return {
      id: input.id,
      status: newStatus,
      waivedAmount: toDbMoney(newWaivedAmount),
      remainingAmount: toDbMoney(newRemaining),
    };
  });
}

/** استعلام العقوبات لموظف محدد مع دعم عزل الفروع واحتساب المتبقي الحيّ. */
export async function listEmployeePenalties(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeePenalties.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(eq(employeePenalties.branchId, scopedBranchId));
  }
  const previewPenalties = await db
    .select({ id: employeePenalties.id })
    .from(employeePenalties)
    .where(and(...conds));
  if (!previewPenalties.length) return [];
  const previewAllocations = await db
    .select({ runId: payrollPenaltyAllocations.runId })
    .from(payrollPenaltyAllocations)
    .where(
      inArray(
        payrollPenaltyAllocations.penaltyId,
        previewPenalties.map((p) => Number(p.id)),
      ),
    );
  const runIds = Array.from(
    new Set(
      previewAllocations
        .map((row) => (row.runId == null ? 0 : Number(row.runId)))
        .filter((rId) => rId > 0),
    ),
  ).sort((a, b) => a - b);
  return db.transaction(async (tx) => {
    const runs = runIds.length
      ? await tx
          .select()
          .from(payrollRuns)
          .where(inArray(payrollRuns.id, runIds))
          .orderBy(payrollRuns.id)
          .for("share")
      : [];
    if (runs.length !== runIds.length)
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر عرض تخصيصات العقوبة",
          why: "تغيّرت مسيّرات الرواتب المرتبطة أثناء القراءة",
          doThis: "حدّث بطاقة الموظف وراجع تخصيصات القرار من جديد",
        }),
      });
    const penalties = await tx
      .select()
      .from(employeePenalties)
      .where(and(...conds))
      .orderBy(desc(employeePenalties.decisionDate), desc(employeePenalties.id))
      .for("share");
    if (!penalties.length) return [];
    const allocations = await tx
      .select({
        penaltyId: payrollPenaltyAllocations.penaltyId,
        runId: payrollPenaltyAllocations.runId,
        itemId: payrollPenaltyAllocations.itemId,
        terminationId: payrollPenaltyAllocations.terminationId,
        direction: payrollPenaltyAllocations.direction,
        amount: payrollPenaltyAllocations.amount,
      })
      .from(payrollPenaltyAllocations)
      .where(
        inArray(
          payrollPenaltyAllocations.penaltyId,
          penalties.map((p) => Number(p.id)),
        ),
      )
      .orderBy(payrollPenaltyAllocations.id)
      .for("share");
    const currentRunIds = Array.from(
      new Set(
        allocations
          .map((row) => (row.runId == null ? 0 : Number(row.runId)))
          .filter((rId) => rId > 0),
      ),
    ).sort((a, b) => a - b);
    if (
      currentRunIds.length !== runIds.length ||
      currentRunIds.some((rId, index) => rId !== runIds[index])
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر عرض تخصيصات العقوبة",
          why: "تغيّرت مسيّرات التخصيص أثناء قراءة القرار",
          doThis: "حدّث بطاقة الموظف وراجع فترات الاستقطاع من جديد",
        }),
      });
    }
    const payrollOnlyAllocs = allocations.filter(
      (row) => row.runId != null && row.itemId != null,
    );
    await readLockedPenaltyBreakdownsTx(
      tx,
      runs,
      payrollOnlyAllocs.map((row) => Number(row.itemId)),
    );
    const reversedKeys = await readReversedPenaltyItemKeysTx(tx, runIds, true);
    const itemRevisionRows = payrollOnlyAllocs.length
      ? await tx
          .select({
            id: payrollItems.id,
            revisionNo: payrollItems.revisionNo,
          })
          .from(payrollItems)
          .where(
            inArray(
              payrollItems.id,
              Array.from(
                new Set(payrollOnlyAllocs.map((r) => Number(r.itemId))),
              ),
            ),
          )
          .for("share")
      : [];
    const itemRevMap = new Map(
      itemRevisionRows.map((r) => [Number(r.id), Number(r.revisionNo)]),
    );
    const runById = new Map(runs.map((run) => [Number(run.id), run]));
    const allDecisions =
      scopedBranchId == null
        ? penalties
        : await tx
            .select()
            .from(employeePenalties)
            .where(eq(employeePenalties.employeeId, employeeId))
            .for("share");
    const attestations = await tx
      .select({
        entityId: auditLogs.entityId,
        branchId: auditLogs.branchId,
        value: auditLogs.newValue,
        operation: auditLogs.operation,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, HISTORICAL_PENALTY_ATTESTATION),
          eq(auditLogs.entityType, "payrollHistoricalPenalty"),
          or(
            eq(auditLogs.entityId, String(employeeId)),
            sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.employeeId')) = ${String(employeeId)}`,
            inArray(
              sql<string>`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.penaltyId'))`,
              allDecisions.map((decision) => String(decision.id)),
            ),
          ),
        ),
      );
    const resolutions = attestations.length
      ? await tx
          .select({
            value: auditLogs.newValue,
            createdAt: auditLogs.createdAt,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.action, HISTORICAL_PENALTY_RESOLUTION),
              eq(auditLogs.entityType, "payrollHistoricalPenalty"),
              eq(auditLogs.entityId, String(employeeId)),
            ),
          )
          .orderBy(desc(auditLogs.id))
      : [];
    const resolutionByPenaltyId = new Map<
      number,
      { resolution: HistoricalPenaltyResolution; note: string | null }
    >();
    for (const resEntry of resolutions) {
      const val = auditObject(resEntry.value);
      const pid = Number(val?.penaltyId);
      const resKind = val?.resolution;
      if (
        Number.isInteger(pid) &&
        pid > 0 &&
        !resolutionByPenaltyId.has(pid) &&
        (resKind === "MARK_APPLIED_HISTORICAL" || resKind === "CANCEL_DRAFT")
      ) {
        resolutionByPenaltyId.set(pid, {
          resolution: resKind,
          note: typeof val?.note === "string" ? val.note : null,
        });
      }
    }
    for (const entry of attestations) {
      const value = auditObject(entry.value);
      const decision = allDecisions.find(
        (candidate) => Number(candidate.id) === Number(value?.penaltyId),
      );
      if (!validHistoricalAttestation(entry, decision, employeeId))
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر عرض إقرار القرار التاريخي",
            why: "دليل الإقرار المحفوظ متعارض أو لا يطابق القرار",
            doThis: "راجع سجل التدقيق قبل متابعة المعالجة",
          }),
        });
    }
    return penalties.map((penalty) => {
      const matches = payrollOnlyAllocs.filter(
        (row) => Number(row.penaltyId) === Number(penalty.id),
      );
      const termMatches = allocations.filter(
        (row) =>
          Number(row.penaltyId) === Number(penalty.id) &&
          row.terminationId != null,
      );
      let committedDeducted = new Decimal(0);
      for (const m of matches) {
        const r = runById.get(Number(m.runId));
        if (!r || r.status === "cancelled" || r.status === "draft") continue;
        const revNo = itemRevMap.get(Number(m.itemId)) ?? 0;
        if (
          reversedKeys.has(
            `PAYROLL:ACCRUAL-REV:${Number(m.runId)}:${revNo}:${Number(m.itemId)}`,
          )
        ) {
          continue;
        }
        committedDeducted = round2(committedDeducted.plus(money(m.amount)));
      }
      for (const tm of termMatches) {
        committedDeducted =
          tm.direction === "REVERSE"
            ? round2(committedDeducted.minus(money(tm.amount)))
            : round2(committedDeducted.plus(money(tm.amount)));
      }
      const remainingAmount =
        penalty.penaltyType === "SALARY_DEDUCTION" &&
        penalty.status === "APPROVED"
          ? toDbMoney(
              Decimal.max(
                0,
                round2(
                  money(penalty.deductionAmount)
                    .minus(money(penalty.waivedAmount ?? 0))
                    .minus(Decimal.max(0, committedDeducted)),
                ),
              ),
            )
          : "0.00";
      const related = attestations.filter((entry) => {
        const value = auditObject(entry.value);
        return (
          value &&
          entry.branchId != null &&
          penalty.branchId != null &&
          Number(value.penaltyId) === Number(penalty.id) &&
          Number(entry.branchId) === Number(penalty.branchId)
        );
      });
      if (related.length > 1)
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر عرض إقرار القرار التاريخي",
            why: "وجد أكثر من إقرار للقرار نفسه",
            doThis: "راجع سجل التدقيق قبل متابعة المعالجة",
          }),
        });
      let historicalAttestation: {
        status: "NEEDS_RECONCILIATION" | "RESOLVED";
        period: string;
        resolution?: HistoricalPenaltyResolution;
        note?: string | null;
      } | null = null;
      if (related.length) {
        const value = auditObject(related[0].value)!;
        if (typeof value.period !== "string") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر عرض إقرار القرار التاريخي",
              why: "دليل الإقرار المحفوظ غير مكتمل أو لا يطابق القرار",
              doThis: "راجع سجل التدقيق قبل متابعة المعالجة",
            }),
          });
        }
        const resolved = resolutionByPenaltyId.get(Number(penalty.id));
        historicalAttestation = resolved && penalty.status !== "DRAFT"
          ? {
              status: "RESOLVED",
              period: value.period,
              resolution: resolved.resolution,
              note: resolved.note,
            }
          : {
              status: "NEEDS_RECONCILIATION",
              period: value.period,
            };
      }
      return {
        ...penalty,
        remainingAmount,
        payrollAllocations: matches.length
          ? matches.map((row) => ({
              runId: Number(row.runId),
              period: runById.get(Number(row.runId))!.period,
              runStatus: runById.get(Number(row.runId))!.status,
              amount: toDbMoney(row.amount),
            }))
          : null,
        historicalAttestation,
      };
    });
  });
}
