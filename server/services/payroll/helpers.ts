// أدوات مشتركة لحزمة الرواتب (يستهلكها generate.ts وupdate.ts وlifecycle.ts): التحقّق من صيغة
// الشهر، تاريخ أول القيد، صافي البند، إعادة حساب مجاميع المسيّر، وحساب أيام/فترات الإجازة بلا راتب.
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { and, eq } from "drizzle-orm";
import { payrollItems, payrollRuns } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { type HrWorkSchedule } from "@shared/hr";
import {
  daysBetween,
  hoursForDay,
  type WorkSchedule,
} from "../hr/attendancePay";
import { wageProfileOf } from "../hr/wageProfile";
import { money, round2, toDbMoney } from "../money";

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** وسم يثبت أن حضور/إجازات/أسعار شهر المسودة المعاد فتحها (revisionNo >= 1) عُدِّلت بعد بنائها فيلزم «إعادة احتساب المسودة» قبل الاعتماد. */
export const REOPENED_DRAFT_NEEDS_REGENERATE_MARKER =
  "[REOPENED_DRAFT_NEEDS_REGENERATE]";

export async function markReopenedDraftNeedsRegenerateTx(
  tx: Tx,
  period: string,
): Promise<void> {
  const [draftRun] = await tx
    .select({
      id: payrollRuns.id,
      status: payrollRuns.status,
      revisionNo: payrollRuns.revisionNo,
      notes: payrollRuns.notes,
    })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.period, period), eq(payrollRuns.status, "draft")))
    .for("update")
    .limit(1);
  if (!draftRun || Number(draftRun.revisionNo ?? 0) <= 0) return;
  const existingNotes = String(draftRun.notes ?? "").trim();
  if (existingNotes.includes(REOPENED_DRAFT_NEEDS_REGENERATE_MARKER)) return;
  const nextNotes = existingNotes
    ? `${existingNotes} | ${REOPENED_DRAFT_NEEDS_REGENERATE_MARKER}`.slice(0, 500)
    : REOPENED_DRAFT_NEEDS_REGENERATE_MARKER;
  await tx
    .update(payrollRuns)
    .set({ notes: nextNotes })
    .where(eq(payrollRuns.id, Number(draftRun.id)));
}

export function assertPeriod(period: string): string {
  const p = period?.trim();
  if (!p || !PERIOD_RE.test(p)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الشهر يجب أن يكون بصيغة YYYY-MM" });
  }
  return p;
}

/** أول يوم من الشهر (YYYY-MM-01) — يُستعمل entryDate للقيود ولا تأثير له على dedupe. */
export function periodEntryDate(period: string): string {
  return `${period}-01`;
}

/** آخر يوم مدني من شهر المسيّر؛ بغداد لا تغيّر التاريخ المحاسبي المخزّن بصيغة DATE. */
export function periodAccrualDate(period: string): string {
  const p = assertPeriod(period);
  const [year, month] = p.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${p}-${String(lastDay).padStart(2, "0")}`;
}

function canonicalHashValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalHashValue);
  if (value instanceof Date) return value.toJSON();
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, child]) => [key, canonicalHashValue(child)]),
    );
  }
  return value;
}

/** JSON canonical ثابت حتى بعد إعادة ترتيب مفاتيح أعمدة MySQL JSON. */
export function payrollHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalHashValue(value)), "utf8")
    .digest("hex");
}

/** سقف الجزاءات المطبق حالياً في النظام؛ لا يثبت بمفرده أساساً قانونياً للقرار. */
export const IRAQI_LABOR_LAW_ARTICLE_57_PENALTY_CAP_RATIO = new Decimal("0.10");

/**
 * احتساب سقف العقوبة الشهري وفق إعداد الحساب الحالي في النظام.
 * إذا كان الأجر المتاح سالباً أو صفراً، فإن السقف صفر.
 */
export function computeArticle57PenaltyCap(netSalaryBeforePenalty: Decimal): Decimal {
  const base = money(netSalaryBeforePenalty);
  if (base.isNegative() || base.isZero()) {
    return new Decimal(0);
  }
  return round2(base.times(IRAQI_LABOR_LAW_ARTICLE_57_PENALTY_CAP_RATIO));
}

/**
 * تسقيف العقوبة الانضباطية بما لا يتجاوز 10% من صافي الراتب المتاح قبل العقوبة،
 * وبما يضمن عدم سلبية مبلغ العقوبة.
 */
export function capPenaltyDeduction(netSalaryBeforePenalty: Decimal, rawPenalty: Decimal): Decimal {
  const cap = computeArticle57PenaltyCap(netSalaryBeforePenalty);
  const penalty = round2(money(rawPenalty));
  if (penalty.isNegative() || penalty.isZero()) {
    return new Decimal(0);
  }
  return Decimal.min(penalty, cap);
}

/**
 * سقف استقطاع الجزاء الإداري في المستوى 4 من الشلال الخماسي (قرار ٤):
 * - عند `enforceTenPercentPenaltyCap === false` (الافتراضي): السقف = كامل `remainingWage` المتاح حتى `net = 0`.
 * - عند `enforceTenPercentPenaltyCap === true`: السقف = `min(remainingWage, 10% × absorbableWage)`.
 */
export function resolvePenaltyDeductionCap(input: {
  remainingWage: Decimal;
  absorbableWage: Decimal;
  rawPenalty: Decimal;
  enforceTenPercentPenaltyCap: boolean;
}): Decimal {
  const rem = Decimal.max(0, round2(money(input.remainingWage)));
  const raw = round2(money(input.rawPenalty));
  if (raw.lte(0) || rem.lte(0)) {
    return new Decimal(0);
  }
  if (!input.enforceTenPercentPenaltyCap) {
    return Decimal.min(raw, rem);
  }
  return Decimal.min(rem, capPenaltyDeduction(input.absorbableWage, raw));
}

/**
 * احتساب الأجر اليومي المرجعي للاستقطاع/الإيقاف (`SP-05`):
 * - للموظف الشهري: `(الراتب الأساس + البدلات الثابتة) ÷ عدد أيام الدوام المجدولة بالشهر`
 *   (عند ضبط `workSchedule` صريح على الموظف)، أو `÷ 30` عند غياب جدول مخصص.
 * - للموظف الساعي (`payType === "hourly"`): متوسط أجر يوم العمل الفعلي `hourlyRate × scheduledDailyHours`
 *   مشتقاً من `dayRates` و`workSchedule` (8 ساعات افتراضياً عند غياب جدول مخصص) بدلاً من قراءة `salary` الصفري.
 */
export function computeEmployeePenaltyDailyRate(
  emp: {
    payType?: string | null;
    salary?: unknown;
    allowances?: unknown;
    dayRates?: unknown;
    workSchedule?: unknown;
    hourlyRate?: unknown;
  },
  periodOrDate: string,
): Decimal {
  const period = String(periodOrDate).slice(0, 7);
  const hasValidPeriod = PERIOD_RE.test(period);
  const profile = wageProfileOf(emp);

  if (emp.payType !== "hourly") {
    const contractualGross = round2(
      money((emp.salary ?? 0) as never).plus(
        money((emp.allowances ?? 0) as never),
      ),
    );
    if (contractualGross.gt(0)) {
      const customSchedule =
        emp.workSchedule && typeof emp.workSchedule === "object"
          ? (emp.workSchedule as HrWorkSchedule)
          : null;
      if (customSchedule && hasValidPeriod) {
        const periodStart = `${period}-01`;
        const periodEnd = periodAccrualDate(period);
        const scheduledDays = countScheduledDaysWithin(
          [{ from: periodStart, to: periodEnd }],
          periodStart,
          periodEnd,
          customSchedule,
        );
        if (scheduledDays > 0) {
          return round2(contractualGross.div(scheduledDays));
        }
      }
      return round2(contractualGross.div(30));
    }
  }

  // مسار الموظف الساعي (أو الشهري المعتمد كلياً على أسعار ساعات الجدول)
  const workingEntries = Object.entries(profile.workSchedule).filter(
    ([, sched]) => sched.hours > 0,
  );
  const positiveDayRates = Object.values(profile.dayRates).filter((r) => r > 0);
  const positiveSchedRates = workingEntries
    .map(([, sched]) => Number(sched.rate ?? 0))
    .filter((r) => Number.isFinite(r) && r > 0);
  const explicitHourlyField =
    emp.hourlyRate != null && emp.hourlyRate !== ""
      ? money(emp.hourlyRate as never)
      : new Decimal(0);

  const fallbackHourly =
    positiveDayRates.length > 0
      ? positiveDayRates
          .reduce((acc, r) => acc.plus(money(r)), new Decimal(0))
          .div(positiveDayRates.length)
      : positiveSchedRates.length > 0
        ? positiveSchedRates
            .reduce((acc, r) => acc.plus(money(r)), new Decimal(0))
            .div(positiveSchedRates.length)
        : explicitHourlyField.gt(0)
          ? explicitHourlyField
          : new Decimal(0);

  let totalScheduledDayPay = new Decimal(0);
  let workingDaysCount = 0;
  for (const [dayName, sched] of workingEntries) {
    const dayRate =
      emp.payType === "hourly"
        ? profile.dayRates[dayName] > 0
          ? money(profile.dayRates[dayName])
          : sched.rate != null && sched.rate > 0
            ? money(sched.rate)
            : fallbackHourly
        : sched.rate != null && sched.rate > 0
          ? money(sched.rate)
          : profile.dayRates[dayName] > 0
            ? money(profile.dayRates[dayName])
            : fallbackHourly;
    if (dayRate.gt(0)) {
      totalScheduledDayPay = totalScheduledDayPay.plus(
        dayRate.times(sched.hours),
      );
      workingDaysCount += 1;
    }
  }

  if (workingDaysCount > 0) {
    return round2(totalScheduledDayPay.div(workingDaysCount));
  }
  if (fallbackHourly.gt(0)) {
    const avgHours =
      workingEntries.length > 0
        ? workingEntries.reduce((s, [, sc]) => s + sc.hours, 0) /
          workingEntries.length
        : 8;
    return round2(fallbackHourly.times(avgHours > 0 ? avgHours : 8));
  }
  return new Decimal(0);
}

export interface PayrollBreakdown {
  earnedWage: Decimal;
  wageReduction: Decimal;
  advance: Decimal;
  incomeTax: Decimal;
  socialSecurityEmployee: Decimal;
  socialSecurityEmployer: Decimal;
  eosProvision: Decimal;
  net: Decimal;
  expenseTotal: Decimal;
  penaltyDeduction?: Decimal;
}

/**
 * العقد المحاسبي الحاكم للبند:
 * E = G - R، N = E - A - T - Se، ومصروف الشهر = E + Sr + P.
 * لا نسمح باستقطاع غير مصنّف أو بتسامح عددي عائم؛ كل القيم Decimal ومقربة منزلتين.
 */
export function payrollBreakdown(item: {
  gross: unknown;
  overtime: unknown;
  commission: unknown;
  deductions: unknown;
  wageReduction: unknown;
  advanceDeduction: unknown;
  socialSecurityEmployee: unknown;
  incomeTax: unknown;
  socialSecurityEmployer: unknown;
  endOfServiceAccrual: unknown;
  net: unknown;
  penaltyDeduction?: unknown;
  snapshotVersion?: unknown;
  spotBonus?: unknown;
  leaveEncashment?: unknown;
}): PayrollBreakdown {
  const snapshotVersion = Number(item.snapshotVersion ?? 2);
  const spotBonus =
    snapshotVersion >= 3
      ? round2(money((item.spotBonus ?? 0) as never))
      : new Decimal(0);
  const leaveEncashment =
    snapshotVersion >= 3
      ? round2(money((item.leaveEncashment ?? 0) as never))
      : new Decimal(0);
  const grossEarned =
    snapshotVersion >= 3
      ? round2(
          money(item.gross as never)
            .plus(spotBonus)
            .plus(leaveEncashment)
            .plus(money(item.overtime as never))
            .plus(money(item.commission as never)),
        )
      : round2(
          money(item.gross as never)
            .plus(money(item.overtime as never))
            .plus(money(item.commission as never)),
        );
  const wageReduction = round2(money(item.wageReduction as never));
  const advance = round2(money(item.advanceDeduction as never));
  const incomeTax = round2(money(item.incomeTax as never));
  const socialSecurityEmployee = round2(
    money(item.socialSecurityEmployee as never),
  );
  const socialSecurityEmployer = round2(
    money(item.socialSecurityEmployer as never),
  );
  const eosProvision = round2(money(item.endOfServiceAccrual as never));
  const penalty = round2(
    money(((item as { penaltyDeduction?: unknown }).penaltyDeduction ?? 0) as never),
  );
  const storedDeductions = round2(money(item.deductions as never));
  const classifiedDeductions = round2(
    wageReduction
      .plus(advance)
      .plus(incomeTax)
      .plus(socialSecurityEmployee)
      .plus(penalty),
  );
  const earnedWage = round2(grossEarned.minus(wageReduction).minus(penalty));
  const net = round2(
    earnedWage.minus(advance).minus(incomeTax).minus(socialSecurityEmployee),
  );

  if (
    [
      grossEarned,
      spotBonus,
      leaveEncashment,
      wageReduction,
      advance,
      incomeTax,
      socialSecurityEmployee,
      socialSecurityEmployer,
      eosProvision,
      earnedWage,
      net,
      penalty,
    ].some((value) => value.isNegative())
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "مكوّنات بند الراتب غير صالحة: لا يجوز وجود مبلغ سالب في لقطة الاعتماد.",
    });
  }
  if (!storedDeductions.eq(classifiedDeductions)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "استقطاعات بند الراتب لا تطابق تصنيفها (خفض أجر + سلفة + ضريبة + ضمان) — أعد حفظ البند.",
    });
  }
  if (!round2(money(item.net as never)).eq(net)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "صافي بند الراتب لا يطابق مكوّناته المصنفة — أعد حفظ البند.",
    });
  }
  return {
    earnedWage,
    wageReduction,
    advance,
    incomeTax,
    socialSecurityEmployee,
    socialSecurityEmployer,
    eosProvision,
    net,
    expenseTotal: round2(
      earnedWage.plus(socialSecurityEmployer).plus(eosProvision),
    ),
    penaltyDeduction: penalty,
  };
}

/** صافي البند = الإجمالي + الإضافي + العمولة − الاستقطاع (لا يقلّ عن الصفر منطقياً، لكن لا نقصّ —
 *  قد يكون الاستقطاع أكبر فعلاً (سلفة)؛ نتركه كما هو ليعكس الواقع، والواجهة تعرضه بدقّة).
 *  commissions (٦/٧/٢٦): العمولة تُلتقط من تشغيلة العمولات المعتمدة لنفس الشهر عند التوليد —
 *  موجبة دائماً (السالب لا يخصم من الراتب؛ يبقى مرحَّلاً في سلسلة التشغيلات). */
export function computeNet(
  gross: Decimal,
  overtime: Decimal,
  commission: Decimal,
  deductions: Decimal,
  clampNonNegative: boolean = false,
): Decimal {
  const val = round2(gross.plus(overtime).plus(commission).minus(deductions));
  return clampNonNegative ? Decimal.max(0, val) : val;
}

/** الإجمالي الفعّال للبند: يشمل spotBonus وleaveEncashment عند snapshotVersion >= 3 ويحفظ التوافق الرجعي لـ < 3. */
export function effectivePayrollItemGross(item: {
  snapshotVersion?: unknown;
  gross: unknown;
  spotBonus?: unknown;
  leaveEncashment?: unknown;
}): Decimal {
  return Number(item.snapshotVersion ?? 2) >= 3
    ? round2(
        money(item.gross as never)
          .plus(money((item.spotBonus ?? 0) as never))
          .plus(money((item.leaveEncashment ?? 0) as never)),
      )
    : round2(money(item.gross as never));
}

/** يجمع بنود المسيّر (داخل tx) ويحدّث رأس المسيّر بالمجاميع وعدد الموظفين. */
export async function recomputeRunTotals(
  tx: Tx,
  runId: number,
  options?: { lockForUpdate?: boolean },
): Promise<void> {
  const [runHead] = await tx
    .select({ revisionNo: payrollRuns.revisionNo })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId))
    .limit(1);
  const activeRevisionNo = Number(runHead?.revisionNo ?? 0);
  const baseQuery = tx
    .select({
      snapshotVersion: payrollItems.snapshotVersion,
      gross: payrollItems.gross,
      spotBonus: payrollItems.spotBonus,
      leaveEncashment: payrollItems.leaveEncashment,
      overtime: payrollItems.overtime,
      commission: payrollItems.commission,
      deductions: payrollItems.deductions,
      net: payrollItems.net,
      // المكوّنات القانونية (البند ④) — 0 عند التعطيل ⇒ مجاميعها 0 ⇒ صفر انحدار.
      ssEmployee: payrollItems.socialSecurityEmployee,
      incomeTax: payrollItems.incomeTax,
      ssEmployer: payrollItems.socialSecurityEmployer,
      eosAccrual: payrollItems.endOfServiceAccrual,
    })
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.runId, runId),
        eq(payrollItems.revisionNo, activeRevisionNo),
      ),
    )
    .orderBy(payrollItems.id);
  const items = options?.lockForUpdate
    ? await baseQuery.for("update")
    : await baseQuery;
  let g = new Decimal(0);
  let ot = new Decimal(0);
  let com = new Decimal(0);
  let ded = new Decimal(0);
  let net = new Decimal(0);
  let sse = new Decimal(0);
  let tax = new Decimal(0);
  let ssr = new Decimal(0);
  let eos = new Decimal(0);
  for (const it of items) {
    g = g.plus(effectivePayrollItemGross(it));
    ot = ot.plus(money(it.overtime));
    com = com.plus(money(it.commission));
    ded = ded.plus(money(it.deductions));
    net = net.plus(money(it.net));
    sse = sse.plus(money(it.ssEmployee));
    tax = tax.plus(money(it.incomeTax));
    ssr = ssr.plus(money(it.ssEmployer));
    eos = eos.plus(money(it.eosAccrual));
  }
  await tx
    .update(payrollRuns)
    .set({
      employeeCount: items.length,
      totalGross: toDbMoney(g),
      totalOvertime: toDbMoney(ot),
      totalCommission: toDbMoney(com),
      totalDeductions: toDbMoney(ded),
      totalNet: toDbMoney(net),
      totalSocialSecurityEmployee: toDbMoney(sse),
      totalIncomeTax: toDbMoney(tax),
      totalSocialSecurityEmployer: toDbMoney(ssr),
      totalEndOfServiceAccrual: toDbMoney(eos),
    })
    .where(eq(payrollRuns.id, runId));
}

/**
 * عدد الأيام التقويمية التي تقع فيها الفترات ضمن نافذة [windowFrom..windowTo] شاملةً.
 * تُطبَّق على أيام الإجازة بلا راتب لتُقصّ عند نافذة عمل الموظف (تعيين/فصل في منتصف الشهر)
 * فلا تُخصم مرّتين: مرّةً بالتناسب الوظيفيّ ومرّةً كإجازة. الفترات المتداخلة تُوحَّد
 * فلا يُحتسب اليوم الواحد مرّتين لو تداخل طلبان.
 */
export function countDaysWithin(
  spans: Array<{ from: string; to: string }>,
  windowFrom: string,
  windowTo: string,
): number {
  if (windowTo < windowFrom) return 0;
  const clipped = spans
    .map((s) => ({ from: s.from > windowFrom ? s.from : windowFrom, to: s.to < windowTo ? s.to : windowTo }))
    .filter((s) => s.to >= s.from)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  let days = 0;
  let cursor: string | null = null; // آخر يوم مُحتسَب (لتوحيد التداخل)
  for (const s of clipped) {
    const start = cursor != null && s.from <= cursor ? nextDay(cursor) : s.from;
    if (start > s.to) continue;
    days += Math.floor((Date.parse(`${s.to}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
    cursor = s.to > (cursor ?? "") ? s.to : cursor;
  }
  return days;
}

function nextDay(ymd: string): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export function countScheduledDaysWithin(
  spans: Array<{ from: string; to: string }>,
  windowFrom: string,
  windowTo: string,
  schedule?: HrWorkSchedule | null,
): number {
  if (windowTo < windowFrom) return 0;
  if (!schedule || typeof schedule !== "object") {
    return countDaysWithin(spans, windowFrom, windowTo);
  }
  const uniqueDates = expandSpans(spans, windowFrom, windowTo);
  let count = 0;
  uniqueDates.forEach((ymd) => {
    if (hoursForDay(schedule as WorkSchedule, ymd).gt(0)) {
      count += 1;
    }
  });
  return count;
}

/** يفرد فترات الإجازة إلى مجموعة تواريخ مقصوصة عند نافذة العمل (لنموذج الحضور). */
export function expandSpans(spans: Array<{ from: string; to: string }>, windowFrom: string, windowTo: string): Set<string> {
  const out = new Set<string>();
  for (const s of spans) {
    const from = s.from > windowFrom ? s.from : windowFrom;
    const to = s.to < windowTo ? s.to : windowTo;
    for (const d of daysBetween(from, to)) out.add(d);
  }
  return out;
}
