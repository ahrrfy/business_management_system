/* ============================================================================
 * خدمة الحضور والانصراف — وحدة الموارد البشرية (server/services/attendanceService.ts)
 * نظام الساعات: أجر اليوم = ساعات الحضور × سعر ساعة ذلك اليوم (من جدول أيام الموظف
 * أو الجدول الافتراضي للشركة). كل تسجيل/تعديل ذرّي (withTx) بصيغة UPSERT على
 * (employeeId, attendanceDate). المبالغ عبر money.ts (toDbMoney) — لا parseFloat.
 * القراءة hr/READ والكتابة hr/FULL (تُفرض في الموجّه).
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, getTableColumns, gte, inArray, like, lte, ne, or, sql, type SQL } from "drizzle-orm";
import Decimal from "decimal.js";
import { appErrorMessage } from "@shared/errors";
import { WEEK_DAYS, fullEmployeeName } from "@shared/hr";
import {
  attendanceHoursViolation,
  computeSessionsSummary,
  formatAttendanceSessionsTag,
  parseAttendanceDayDetails,
  stripAttendanceSystemTags,
  type AttendanceSessionInput,
} from "@shared/attendanceHours";
import {
  attendance,
  employeePenalties,
  employees,
  hrAttendanceSettings,
  leaveRequests,
  payrollRuns,
} from "../../drizzle/schema";
import { escLike } from "../lib/sqlLike";
import { canCrossBranches } from "../lib/branchAuthority";
import { rethrowIfTransactionFatal } from "../lib/txFatalError";
import { logger } from "../logger";
import { requireDb, withTx } from "./tx";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { money, round2, toDbMoney } from "./money";
import { assertPeriodOpen } from "./periodLockService";
import { DEFAULT_WORK_SCHEDULE, standardMonthlyHours, type WorkSchedule } from "./hr/attendancePay";
import { LEAVE_ENCASHMENT_TYPE } from "./hr/leaveEncashmentEnvelope";
import { resolveSelfDealingActorTx } from "./hr/selfDealingGuard";
import { refoldMonthFingerprintAttendance } from "./hrDevices/attendanceFold";
import { markReopenedDraftNeedsRegenerateTx } from "./payroll/helpers";
import {
  projectIntraMonthWageSegmentsTx,
  resolveEmployeeWageOnDate,
  type IntraMonthWageSegment,
  type PayrollWageRow,
} from "./hr/payrollWageBasis";
import { periodAccrualDate } from "./payroll/helpers";

/** اسم اليوم العربي من تاريخ "YYYY-MM-DD" (الأحد=0). يُحسب بتقويم UTC ثابت من مكوّنات السلسلة
 *  حتى لا تنزلق التسمية (ومعها سعر الساعة) بمنطقة الخادم الزمنية — تكامل مالي مستقلّ عن TZ. */
export function arabicDayName(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return WEEK_DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** عمود attendanceDate نوعه date بلا mode:"string" ⇒ قد يعود كـ Date من السائق؛ نوحّده لـ"YYYY-MM-DD". */
function toDateStr(d: unknown): string {
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d ?? "");
}

function toTimeHHMM(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(11, 16);
  }
  const s = String(v);
  const m = /(\d{2}:\d{2})/.exec(s);
  return m ? m[1] : null;
}

/** مصدر سعر الساعة المعروض — يُعرَض للمالك فلا يُظنّ رقمٌ مُشتقٌّ رقماً أدخله بنفسه. */
export type RateBasis = "schedule" | "derived" | "fallbackSchedule" | "dayRates" | "none";

/**
 * سعر ساعة الموظف لتاريخ معيّن — **من ملفّه هو، لا من ثابتٍ في الكود**.
 *
 * ⚠️ الفخّ الذي أوقع سجلّ الحضور في أرقامٍ وهمية (١/٨): كانت آخرُ درجةٍ في السلّم
 * `DAY_RATES_DEFAULT` — جدولٌ **مكتوبٌ في المصدر** (٥٠٠٠/٥٥٠٠/٧٥٠٠/٦٠٠٠) لم يُدخله أحد.
 * فموظفٌ شهريٌّ راتبه ٤٠٠٬٠٠٠ وسعرُ ساعته الحقيقيّ ١٬٩٠٥ ظهر بـ**٦٬٠٠٠/ساعة** و٤٢٬٠٠٠
 * أجرَ يومٍ لن يُصرف أبداً. وهو يخالف قاعدة المالك: «اجعل كلّ شيء أنا أضعه وأختاره».
 *
 * السلّم الآن — كلُّ درجةٍ من بيانات الموظف، وآخرُها **صفرٌ ظاهرٌ** لا رقمٌ مُختلَق:
 *   ١) الساعيّ: سعرُ اليوم في `dayRates` (نموذجُه المرئيّ) — وإلا صفرٌ موسوم.
 *   ٢) الشهريّ: سعر اليوم الصريح في `workSchedule` (هو الأصل بقرار المالك ٣١/٧).
 *   ٣) الشهريّ: الراتب ÷ ساعات الشهر المعياريّ (٣٠ يوماً) وفق جدوله.
 *   ٤) الشهريّ بلا جدول: نفس الاشتقاق على الجدول الاحتياطيّ — **مطابقةً للمسيّر حرفياً**
 *      (`payrollService` يستعمل `DEFAULT_WORK_SCHEDULE` نفسه) فلا يعرض السجلّ رقماً غيره.
 *   ٥) لا شيء ⇒ صفرٌ بأساس `none` تُظهره الشاشة تحذيراً.
 */
export function rateForDayDetailed(
  emp: { dayRates?: unknown; workSchedule?: unknown; salary?: unknown; payType?: string | null },
  dateStr: string,
): { rate: number; basis: RateBasis } {
  const day = arabicDayName(dateStr);
  /*
   * أسبقيةٌ بحسب نموذج الأجر (Codex P1): الموظف **الساعيّ** يُدخل أسعاره في `dayRates`
   * من نموذجه، وهو مصدرُ الحقيقة الظاهر له — فتقديمُ `workSchedule` عليه قد يُطبّق سعراً
   * قديماً من إعدادٍ شهريٍّ سابق رغم تحديثه الحقلَ المرئيّ. الجدول يتقدّم للشهريّ فقط.
   */
  const rates = (emp.dayRates && typeof emp.dayRates === "object" ? emp.dayRates : {}) as Record<string, number>;
  const fromDayRates = rates[day];
  if (emp.payType === "hourly") {
    if (typeof fromDayRates === "number" && Number.isFinite(fromDayRates) && fromDayRates > 0) {
      return { rate: fromDayRates, basis: "dayRates" };
    }
    return { rate: 0, basis: "none" };
  }
  const sched = (emp.workSchedule && typeof emp.workSchedule === "object" ? emp.workSchedule : null) as WorkSchedule | null;
  let salaryDec = money(0);
  if (typeof emp.salary === "number" || typeof emp.salary === "string") {
    try {
      salaryDec = money(emp.salary);
    } catch {
      salaryDec = money(0);
    }
  }
  const monthStart = `${dateStr.slice(0, 7)}-01`;
  if (sched) {
    const explicit = Number((sched[day] as { rate?: number } | undefined)?.rate ?? NaN);
    if (Number.isFinite(explicit) && explicit > 0) {
      return { rate: explicit, basis: "schedule" };
    }
    // مُشتقّ: الراتب ÷ ساعات ٣٠ يوماً وفق جدوله (نفس مقام المسيّر ⇒ لا انحراف).
    const std = standardMonthlyHours(sched, monthStart);
    if (salaryDec.gt(0) && std.gt(0)) return { rate: salaryDec.div(std).toNumber(), basis: "derived" };
  } else if (salaryDec.gt(0)) {
    const std = standardMonthlyHours(DEFAULT_WORK_SCHEDULE, monthStart);
    if (std.gt(0)) return { rate: salaryDec.div(std).toNumber(), basis: "fallbackSchedule" };
  }
  if (typeof fromDayRates === "number" && Number.isFinite(fromDayRates) && fromDayRates > 0) {
    return { rate: fromDayRates, basis: "dayRates" };
  }
  return { rate: 0, basis: "none" };
}

function rateForDay(
  emp: { dayRates?: unknown; workSchedule?: unknown; salary?: unknown; payType?: string | null },
  dateStr: string,
): number {
  return rateForDayDetailed(emp, dateStr).rate;
}

/**
 * الإسقاط النقدي النقي نفسه الذي تكتبه إعادة تسعير الحضور.
 *
 * يتقدّم سعر ملف الموظف الحالي بعد تقريبه إلى خانتين، ثم تسقط القراءة إلى السعر
 * المخزن فقط إن لم يعد للملف سعر موجب. تقريب المبلغ إلى الدينار جزءٌ من العقد؛ لذلك
 * يستهلك حد السلفة هذه الدالة ولا يعيد تركيب الصيغة في قارئ آخر.
 */
export function projectAttendanceWage(input: {
  employee: { dayRates?: unknown; workSchedule?: unknown; salary?: unknown; payType?: string | null };
  date: string;
  hours: string | number | Decimal | null | undefined;
  storedHourlyRate: string | number | Decimal | null | undefined;
  status: string | null | undefined;
}): { rate: Decimal; amount: Decimal } {
  const computedRate = round2(money(rateForDay(input.employee, input.date)));
  const storedRate = money(input.storedHourlyRate ?? 0);
  const rate = computedRate.gt(0) ? computedRate : storedRate.gt(0) ? storedRate : computedRate;
  const paid =
    input.status === "PRESENT" ||
    input.status === "LATE" ||
    (input.status === "LEAVE" &&
      input.employee.payType === "hourly" &&
      money(input.hours ?? 0).gt(0));
  const amount = paid
    ? round2(money(input.hours ?? 0).times(rate)).toDecimalPlaces(0)
    : money(0);
  return { rate, amount };
}

export interface AttendanceFilters {
  /**
   * عزل الفرع (قرار المالك ١٢/٨): `null` = يعبُر كلَّ الفروع (أدمن/مالك)، ورقمٌ = مقيَّدٌ
   * بفرعه المُسنَد. يُحقَن من `ctx.scopedBranchId` في الموجّه، ولا تشتقّه الخدمة من `ctx`.
   *
   * كانت الوحدة كلُّها بلا أيّ حاجز فرعٍ — لا قراءةً ولا كتابةً (صفر إشارة إلى `branchId` في
   * هذا الملف) — فمدير فرعٍ يقرأ رواتب موظفي الفرع الآخر ويكتب لهم حضوراً (تدقيق ١٧/٨).
   */
  scopedBranchId?: number | null;
  /** تصفية اختيارية بالفرع (للأدمن/المالك). */
  branchId?: number | null;
  /** معرّف موظف بعينه. */
  employeeId?: number;
  /** الشهر بصيغة "YYYY-MM" — يُطابَق على attendanceDate بـ LIKE 'YYYY-MM%'. */
  period?: string;
  /**
   * مدى تواريخ "YYYY-MM-DD" (شاملُ الطرفين) — يتقدّم على `period` حين يُرسَل.
   * الشاشة تفتح على **اليوم** (from = to = اليوم) بقرار المالك: سجلّ اليوم هو ما يُراجَع
   * صباحاً، وفتحُ الشهر كاملاً كان يُغرق الصفحة بصفوفٍ لا تخصّ اللحظة.
   */
  dateFrom?: string;
  dateTo?: string;
  /** مصدر التسجيل: fingerprint | manual. */
  source?: string;
  /** بحث نصّي: اسم الموظف (رباعيّ) أو التاريخ أو اسم اليوم العربي. */
  q?: string;
  /** أيام ينقصها إغلاق فقط — طابور التصحيح قبل إغلاق الشهر (0137). */
  needsReviewOnly?: boolean;
}

/**
 * شروط WHERE لسجلّ الحضور — يتقاسمها listAttendance وattendanceSummary ⇒ المجاميع المعروضة
 * تطابق الصفوف حتماً (لا مجموعٌ لمجموعةٍ وصفوفٌ لأخرى).
 * ⚠️ يُشير لأعمدة employees عند البحث بالاسم ⇒ كل مستهلك يلزمه join على employees.
 */
function buildAttendanceConds(filters?: AttendanceFilters): SQL[] {
  const conds: SQL[] = [];
  // عزل وتصفية الفرع: التصفية تتم على فرع الحضور الفعلي المسجل في attendance.branchId (GAP-07)
  if (filters?.scopedBranchId != null) conds.push(eq(attendance.branchId, filters.scopedBranchId));
  else if (filters?.branchId != null) conds.push(eq(attendance.branchId, filters.branchId));
  if (filters?.employeeId) conds.push(eq(attendance.employeeId, filters.employeeId));
  // المدى يتقدّم على الشهر (وقد يُرسَلان معاً من شاشةٍ قديمة) — ولا يُجمَعان فيتضاربا.
  if (filters?.dateFrom || filters?.dateTo) {
    if (filters.dateFrom) conds.push(gte(attendance.attendanceDate, filters.dateFrom));
    if (filters.dateTo) conds.push(lte(attendance.attendanceDate, filters.dateTo));
  } else if (filters?.period) {
    conds.push(like(attendance.attendanceDate, `${filters.period}%`));
  }
  if (filters?.source) conds.push(eq(attendance.source, filters.source));
  if (filters?.needsReviewOnly) conds.push(eq(attendance.needsReview, true));
  const q = filters?.q?.trim();
  if (q) {
    const pat = `%${escLike(q)}%`;
    // الاسم: مطابقة خام على الأجزاء الأربعة (لا searchNorm على employees ⇒ لا تطبيع عربي هنا؛
    // تطبيعُ الاستعلام وحده دون العمود كان سيكسر المطابقة بدل أن يوسّعها).
    const parts: SQL[] = [
      sql`${employees.firstName} LIKE ${pat} ESCAPE '!'`,
      sql`${employees.fatherName} LIKE ${pat} ESCAPE '!'`,
      sql`${employees.grandfatherName} LIKE ${pat} ESCAPE '!'`,
      sql`${employees.lastName} LIKE ${pat} ESCAPE '!'`,
      // التاريخ كنصّ (يسمح بـ«2026-07» أو يوم بعينه).
      sql`CAST(${attendance.attendanceDate} AS CHAR) LIKE ${pat} ESCAPE '!'`,
    ];
    // اسم اليوم العربي محسوب في JS (لا عمود له) ⇒ نُترجم الاستعلام إلى رقم يوم الأسبوع.
    // WEEK_DAYS: الأحد=0، وMySQL DAYOFWEEK: الأحد=1 ⇒ الفهرس+1. attendanceDate من نوع date
    // ⇒ لا انزياح منطقة زمنية (مطابقٌ لحساب arabicDayName بتقويم UTC ثابت).
    const dayIdx = WEEK_DAYS.findIndex((d) => d === q);
    if (dayIdx >= 0) parts.push(sql`DAYOFWEEK(${attendance.attendanceDate}) = ${dayIdx + 1}`);
    conds.push(or(...parts)!);
  }
  return conds;
}

/** الأشهر التي أُقفلت مسيّراتها (معتمَد/مدفوع) — لقطتُها المخزَّنة هي حقيقةُ الصرف. */
async function lockedPeriods(db: ReturnType<typeof requireDb>): Promise<Set<string>> {
  const rows = await db
    .select({ period: payrollRuns.period })
    .from(payrollRuns)
    .where(inArray(payrollRuns.status, ["approved", "paid"]));
  return new Set(rows.map((r) => String(r.period).slice(0, 7)));
}

type RateRow = {
  attendanceDate: unknown;
  checkIn?: unknown;
  checkOut?: unknown;
  hours?: string | null;
  hourlyRate?: string | null;
  amount?: string | null;
  status?: string | null;
  notes?: string | null;
  reviewReason?: string | null;
  payType?: string | null;
  salary?: unknown;
  workSchedule?: unknown;
  dayRates?: unknown;
};

/**
 * قيم الصفّ المعروضة — **مُشتقّةً من ملفّ الموظف الآن** لا من اللقطة المخزَّنة (١/٨).
 *
 * اللقطة تُكتب لحظةَ طيّ البصمة أو الإدخال — أي **قبل** أن يضبط المالك جدولَ الموظف غالباً —
 * ولا يُعيد أحدٌ اشتقاقها: عدَّل بطاقةَ الموظف كما شئتَ، يبقى الصفّ على رقمه القديم أبداً.
 * وللشهريّ اللقطةُ **ليست ما يُدفع أصلاً** (المسيّر يعيد الحساب من `computeAttendancePay`).
 * نُبقي `storedHourlyRate/storedAmount` ونَسِم المختلف بـ`rateStale` ليُعاد احتسابه.
 *
 * ⚠️ استثناءان يحفظان الصدق:
 *  • **شهرٌ مسيّرُه مُقفَل** (Codex P1): لقطتُه هي ما صُرف فعلاً ⇒ تبقى هي المعروضة. عرضُ
 *    سعر اليوم على شهرٍ مضى ودُفع إعادةُ كتابةٍ للتاريخ، وزرُّ الإصلاح مرفوضٌ عليه أصلاً.
 *  • **ABSENT/LEAVE بلا أجر** (Codex P2): صفٌّ بساعاتٍ موجبة وحالةِ غياب لا يُعرَض كاسبَ
 *    أجرٍ — المسيّر يستبعده وإعادةُ الاحتساب تُصفّره، فليقُل العرضُ ما يقوله الدفع.
 */
function deriveRow(r: RateRow, locked: Set<string>) {
  const dateStr = toDateStr(r.attendanceDate);
  const { rate, basis } = rateForDayDetailed(r, dateStr);
  const hours = money(r.hours ?? 0);
  const stored = money(r.hourlyRate ?? 0);
  const storedAmount = money(r.amount ?? 0);
  const periodLocked = locked.has(dateStr.slice(0, 7));
  // السعر الخام (بلا تقريب) هو ما يضربه `recordAttendance` في الساعات — تقريبُه قبل الضرب
  // كان يُنتج فرقَ دينارٍ عند الحدود فيبدو الصفّ سليماً ورقمُه مخالفاً (Codex P2).
  const liveRate = round2(money(rate));
  const paid = r.status === "PRESENT" || r.status === "LATE";
  const liveAmount = paid ? round2(hours.times(money(rate))).toDecimalPlaces(0) : money(0);
  const showRate = periodLocked ? stored : liveRate;
  const showAmount = periodLocked ? storedAmount : liveAmount;

  const crossMidnight =
    r.checkIn instanceof Date &&
    r.checkOut instanceof Date &&
    r.checkOut.toISOString().slice(0, 10) > r.checkIn.toISOString().slice(0, 10);
  const dayDetails = parseAttendanceDayDetails({
    status: r.status,
    checkIn: toTimeHHMM(r.checkIn),
    checkOut: toTimeHHMM(r.checkOut),
    crossMidnight,
    storedHours: r.hours,
    notes: r.notes,
    reviewReason: r.reviewReason,
  });

  return {
    attendanceDate: dateStr,
    dayName: dateStr ? arabicDayName(dateStr) : "",
    storedHourlyRate: toDbMoney(stored),
    storedAmount: toDbMoney(storedAmount),
    hourlyRate: toDbMoney(showRate),
    amount: toDbMoney(showAmount),
    rateBasis: basis,
    /** لقطةٌ تخالف ملفّ الموظف ⇒ تحتاج إعادة احتساب. مقفولُ الشهر لا يُوسَم (لا يُصلَح). */
    rateStale: !periodLocked && (!stored.eq(liveRate) || !storedAmount.eq(liveAmount)),
    periodLocked,
    sessions: dayDetails.sessions,
    breaks: dayDetails.breaks,
    breakMinutes: dayDetails.breakMinutes,
    breakHours: dayDetails.breakHours,
    hasMultipleSessions: dayDetails.hasMultipleSessions,
    hasOpenSession: dayDetails.hasOpenSession,
    openSessionCheckIn: dayDetails.openSessionCheckIn,
    cleanNotes: dayDetails.cleanNotes,
  };
}

/** سقف مسح الاشتقاق الحيّ — يُعلَن حين يُبلَغ فلا يُزعَم رقمٌ ناقصٌ رقماً كاملاً. */
const SCAN_CAP = 20_000;

/** أعمدة الاشتقاق الحيّ (خفيفة) — يتقاسمها مسحُ المجاميع ومسحُ اللقطات القديمة. */
const scanCols = {
  attendanceDate: attendance.attendanceDate,
  hours: attendance.hours,
  hourlyRate: attendance.hourlyRate,
  amount: attendance.amount,
  status: attendance.status,
  source: attendance.source,
  payType: employees.payType,
  salary: employees.salary,
  workSchedule: employees.workSchedule,
  dayRates: employees.dayRates,
} as const;

/** الأشهر التي يغطّيها المدى (سقف ٢٤ شهراً) — نطاقُ زرّ الإصلاح قد يتعدّد بتعدّدها. */
function monthsInRange(from?: string, to?: string): string[] {
  const a = String(from ?? to ?? "").slice(0, 7);
  const b = String(to ?? from ?? "").slice(0, 7);
  if (!a || !b) return [];
  const out: string[] = [];
  let [y, m] = a.split("-").map(Number);
  for (let i = 0; i < 24; i++) {
    const cur = `${y}-${String(m).padStart(2, "0")}`;
    out.push(cur);
    if (cur >= b) break;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

/**
 * مجاميع **حيّة** لنطاقٍ من الفلتر — لا `SUM(amount)` المخزَّن.
 *
 * ذيلُ الجدول وبطاقةُ «المبلغ المستحقّ» كانا يجمعان اللقطات بينما الصفوف تعرض المُشتقّ من
 * ملفّ الموظف ⇒ صفٌّ واحدٌ بـ١٣٬٣٣٥ تحته إجماليٌّ ٤٢٬٠٠٠. وهو عينُ ما اشتكى منه المالك:
 * «الجدول مضلِّل». فليقُل كلُّ رقمٍ على الشاشة ما سيُدفع فعلاً.
 */
async function liveTotals(db: ReturnType<typeof requireDb>, where: SQL | undefined, locked: Set<string>) {
  const rows = await db
    .select(scanCols)
    .from(attendance)
    .leftJoin(employees, eq(attendance.employeeId, employees.id))
    .where(where)
    .limit(SCAN_CAP);
  let hours = money(0);
  let amount = money(0);
  let fingerprintCount = 0;
  let manualCount = 0;
  for (const r of rows) {
    hours = hours.plus(money(r.hours ?? 0));
    amount = amount.plus(money(deriveRow(r, locked).amount));
    if (r.source === "fingerprint") fingerprintCount += 1;
    else manualCount += 1;
  }
  // العدّادان من **نفس** المسح لا من استعلامٍ ثانٍ (Codex P2): كانا لقطتين زمنيتين مختلفتين
  // أثناء مزامنة البصمات، فتُعرَض عدّاداتُ مجموعةٍ فوق مبالغِ مجموعةٍ أخرى.
  return {
    hours: toDbMoney(hours),
    amount: toDbMoney(amount),
    fingerprintCount,
    manualCount,
    capped: rows.length >= SCAN_CAP,
  };
}

/** سجلّ الحضور المدمج مع اسم الموظف واسم اليوم المحسوب — مرتّب بالأحدث تاريخاً، **مُرقَّم**.
 *  يُعيد صفوف الصفحة + إجمالي المطابق (للترقيم) + مجاميع المطابق (لتذييل الجدول). */
export async function listAttendance(filters?: AttendanceFilters & { limit?: number; offset?: number }) {
  const db = requireDb();
  const limit = Math.min(Math.max(filters?.limit ?? 50, 1), 500);
  const offset = Math.max(filters?.offset ?? 0, 0);
  const conds = buildAttendanceConds(filters);
  const where = conds.length ? and(...conds) : undefined;

  const rows = await db
    .select({
      ...getTableColumns(attendance),
      employeeUserId: employees.userId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      colorTag: employees.colorTag,
      photoUrl: employees.photoUrl,
      // بيانات الأجر الحيّة — لاشتقاق سعر اليوم من ملفّ الموظف **الآن** لا من لقطةٍ قديمة.
      payType: employees.payType,
      salary: employees.salary,
      workSchedule: employees.workSchedule,
      dayRates: employees.dayRates,
    })
    .from(attendance)
    .leftJoin(employees, eq(attendance.employeeId, employees.id))
    .where(where)
    .orderBy(desc(attendance.attendanceDate), desc(attendance.id))
    .limit(limit)
    .offset(offset);

  // الإجمالي (للترقيم) بـCOUNT خادميّ؛ والمجاميع المعروضة **حيّة** لا مجموعَ اللقطات.
  const agg = (
    await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(attendance)
      .leftJoin(employees, eq(attendance.employeeId, employees.id))
      .where(where)
  )[0];

  const locked = await lockedPeriods(db);
  const totals = await liveTotals(db, where, locked);
  const mapped = rows.map((r) => ({
    ...r,
    ...deriveRow(r, locked),
    employeeName: fullEmployeeName(r),
  }));

  /*
   * عدّ اللقطات القديمة على **نطاق زرّ الإصلاح** لا على الصفحة ولا على المدى المعروض:
   *  • على الصفحة (Codex P1): صفحةٌ حديثةٌ نظيفة ⇒ صفرٌ ⇒ يختفي الزرّ وتبقى صفحاتٌ أقدم منحرفة.
   *  • على المدى المعروض: الشاشة تفتح على **اليوم**، والزرُّ يُصلح **الشهر** ⇒ يخفى عن المالك
   *    أنّ في شهره صفوفاً تحتاج إصلاحاً لمجرّد أنه ينظر إلى يومٍ نظيف.
   * فالمسح على الشهر المستهدَف (وموظفِه إن فُلتِر) — تماماً ما ستفعله `recomputeMonthRates`.
   */
  const periods = filters?.dateFrom || filters?.dateTo
    ? monthsInRange(filters.dateFrom, filters.dateTo)
    : filters?.period
      ? [filters.period]
      : [];
  const scanConds: SQL[] = [];
  // عزل وتصفية الفرع هنا أيضاً: التصفية تتم على فرع الحضور الفعلي في attendance.branchId (GAP-07)
  if (filters?.scopedBranchId != null) scanConds.push(eq(attendance.branchId, filters.scopedBranchId));
  else if (filters?.branchId != null) scanConds.push(eq(attendance.branchId, filters.branchId));
  if (periods.length) {
    // **كلّ** شهرٍ يمثّله المدى لا شهرَ نهايته وحده (Codex P2): «آخر ٧ أيام» في مطلع الشهر
    // يعبر شهرين، فقصرُ المسح على الأخير كان يُظهر صفوفاً مشطوبةً وعدّاداً صفراً ⇒ يختفي الزرّ.
    scanConds.push(or(...periods.map((p) => like(attendance.attendanceDate, `${p}%`)))!);
  }
  if (filters?.employeeId) scanConds.push(eq(attendance.employeeId, filters.employeeId));
  const scan = await db
    .select(scanCols)
    .from(attendance)
    .leftJoin(employees, eq(attendance.employeeId, employees.id))
    .where(scanConds.length ? and(...scanConds) : where)
    .limit(SCAN_CAP);
  const staleRows = scan.filter((r) => deriveRow(r, locked).rateStale);

  return {
    rows: mapped,
    total: Number(agg?.count ?? 0),
    // مجاميع **كل المطابق** (لا الصفحة) بالقيم الحيّة ⇒ الذيل يطابق الأعمدة دائماً.
    // `capped` تُعلَن في الشاشة: مجاميعُ جزئية تُعرَض جزئيةً لا رقماً نهائياً كاذباً.
    totals: { hours: totals.hours, amount: totals.amount, capped: totals.capped },
    staleCount: staleRows.length,
    /** الأشهر التي تحتاج إعادة احتساب فعلاً — الزرّ يمرّ عليها جميعاً. */
    stalePeriods: Array.from(new Set(staleRows.map((r) => toDateStr(r.attendanceDate).slice(0, 7)))).sort(),
    /** بلغ المسحُ سقفَه ⇒ قد تكون هناك لقطاتٌ قديمة غير معدودة (لا نزعم صفراً كاذباً). */
    staleScanCapped: scan.length >= SCAN_CAP,
  };
}

/**
 * إعادة احتساب أسعار الساعة وأجور الأيام لشهرٍ كامل من **ملفّات الموظفين الحالية**.
 *
 * تُصلح اللقطات القديمة (سعرٌ كُتب قبل ضبط جدول الموظف، أو بعد تعديل راتبه)، وهي
 * ضروريةٌ لا تجميلية: لقطة **الساعيّ** هي وعاءُ أجره في المسيّر فعلاً.
 *
 * محروسة بثلاثة (Codex P1):
 *  ١) **أيّ مسيّر** للشهر يمنعها — لا المعتمَد/المدفوع وحده. بنودُ المسودّة بُنيت من المبالغ
 *     القديمة و`approveRun` يعتمدها كما هي لا يعيد توليدها، فإصلاحُ الحضور تحتها كان
 *     يُنتج «نجاحاً» ظاهرياً ثمّ يُصرف بالسعر القديم. تُحذف المسودّة ويُعاد توليدها.
 *  ٢) **فصل مهام**: لا يُعيد أحدٌ احتساب أجر نفسه. سعرُ الساعة/الجدول قابلٌ للتعديل من
 *     بطاقة الموظف (حارس الأجر يحرس الراتب والبدلات لا هذين)، فكان المسارُ المركَّب
 *     «ارفع سعر ساعتك ثمّ أعد الاحتساب» زيادةَ أجرٍ بفاعلٍ واحد. admin مُستثنى للتصحيح.
 *  ٣) ABSENT/LEAVE تبقى بأجرٍ صفريّ مهما كان السعر.
 */
function hasExplicitShiftStart(workSchedule: unknown, dateStr: string): boolean {
  if (!workSchedule || typeof workSchedule !== "object") return false;
  const dayName = arabicDayName(dateStr);
  const daySched = (workSchedule as Record<string, any>)[dayName];
  const s =
    typeof daySched?.start === "string" && daySched.start.trim()
      ? daySched.start.trim()
      : typeof daySched?.startTime === "string" && daySched.startTime.trim()
        ? daySched.startTime.trim()
        : null;
  return s != null;
}

export function isLegacyAutoLateDeduction(
  r: {
    attendanceDate?: unknown;
    date?: unknown;
    source?: string | null;
    status?: string | null;
    notes?: string | null;
    reviewReason?: string | null;
    checkIn?: Date | string | null;
  },
  workSchedule: unknown,
): boolean {
  const dateStr = toDateStr(r.attendanceDate ?? r.date);
  const noExplicitStart = !hasExplicitShiftStart(workSchedule, dateStr);
  const notesStr = String(r.notes ?? "").trim();

  if (r.source === "fingerprint") {
    return notesStr.includes("[تأخير:") || (r.status === "LATE" && noExplicitStart);
  }

  if (r.source === "manual" && noExplicitStart && r.reviewReason !== "manual_late_override") {
    const m = /^\[تأخير:\s*(\d+)\s*دقيقة\s*-\s*خصم\s*(\d+)\s*دقيقة\]$/.exec(notesStr);
    if (m && m[1] === m[2]) {
      const dedMins = Number(m[1]);
      if (r.checkIn instanceof Date) {
        const inMins = r.checkIn.getUTCHours() * 60 + r.checkIn.getUTCMinutes();
        if (inMins - 540 === dedMins) return true;
      } else if (typeof r.checkIn === "string" && r.checkIn.length >= 16) {
        const hh = Number(r.checkIn.slice(11, 13));
        const mm = Number(r.checkIn.slice(14, 16));
        if (hh * 60 + mm - 540 === dedMins) return true;
      }
    }
  }
  return false;
}

export async function recomputeMonthRates(
  input: {
    period: string;
    employeeId?: number;
    actor?: { userId: number; role: string; isOwner?: boolean; branchId?: number | null };
    /** عزل الفرع: إعادة التسعير تمسّ صفوفاً ومبالغ ⇒ تُقصَر على فرع الفاعل المُسنَد. */
    scopedBranchId?: number | null;
    skipRunLockCheck?: boolean;
    projectedWages?: ReadonlyMap<number, PayrollWageRow>;
    wageSegmentsByEmployee?: ReadonlyMap<
      number,
      ReadonlyArray<IntraMonthWageSegment<PayrollWageRow>>
    >;
  },
  existingTx?: Tx,
) {
  const period = String(input.period).slice(0, 7);
  let refoldedDays = 0;
  let cleanedGhostDays = 0;

  if (!existingTx && !input.skipRunLockCheck) {
    const db = requireDb();
    const [run] = await db
      .select({
        id: payrollRuns.id,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
      })
      .from(payrollRuns)
      .where(eq(payrollRuns.period, period))
      .limit(1);
    if (run && (run.status !== "draft" || Number(run.revisionNo ?? 0) === 0)) {
      const label = run.status === "paid" ? "مدفوع" : run.status === "approved" ? "معتمَد" : "مسودّة";
      throw new Error(
        run.status === "draft"
          ? `لا يمكن إعادة الاحتساب: يوجد مسيّر رواتب (مسودّة) لشهر ${period} بُنيت بنوده على المبالغ الحالية — احذف المسودّة، أعد الاحتساب، ثمّ ولّد المسيّر من جديد`
          : `لا يمكن إعادة الاحتساب: مسيّر رواتب شهر ${period} ${label} — ألغِ اعتماد المسيّر أولاً`,
      );
    }
    await assertPeriodOpen(db as unknown as Tx, new Date(`${period}-01`));
    if (input.actor) {
      const verifiedActor = await resolveSelfDealingActorTx(
        db as unknown as Tx,
        input.actor,
        { lockShare: false },
      );
      if (!verifiedActor.isOwner) {
        const preConds: SQL[] = [like(attendance.attendanceDate, `${period}%`)];
        if (input.scopedBranchId != null) preConds.push(eq(employees.branchId, input.scopedBranchId));
        if (input.employeeId) preConds.push(eq(attendance.employeeId, input.employeeId));
        const preRows = await db
          .select({ employeeUserId: employees.userId })
          .from(attendance)
          .leftJoin(employees, eq(attendance.employeeId, employees.id))
          .where(and(...preConds));
        const own = preRows.some((r) => r.employeeUserId != null && Number(r.employeeUserId) === Number(input.actor!.userId));
        if (own) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا تُعِد احتساب أجر نفسك",
              why: "مبدأ فصل المهام يحظر على الموظف إعادة تسعير حضوره بنفسه لغير المالك النشط",
              doThis: "اطلب من مسؤول مخوّل آخر أو من مالك النظام تنفيذ إعادة احتساب الشهر",
            }),
          });
        }
      }
    }

    if (!input.skipRunLockCheck) {
      const [existingRun] = await db
        .select({
          id: payrollRuns.id,
          status: payrollRuns.status,
          revisionNo: payrollRuns.revisionNo,
        })
        .from(payrollRuns)
        .where(eq(payrollRuns.period, period))
        .limit(1);
      if (
        existingRun &&
        (existingRun.status !== "draft" ||
          Number(existingRun.revisionNo ?? 0) === 0)
      ) {
        const label =
          existingRun.status === "paid"
            ? "مدفوع"
            : existingRun.status === "approved"
              ? "معتمد"
              : "مسودة";
        throw new Error(
          existingRun.status === "draft"
            ? `لا يمكن اعادة الاحتساب: يوجد مسير رواتب (مسودة) لشهر ${period} بنيت بنوده على المبالغ الحالية — احذف المسودة، اعد الاحتساب، ثم ولد المسير من جديد`
            : `لا يمكن اعادة الاحتساب: مسير رواتب شهر ${period} ${label} — الغ اعتماد المسير اولا`,
        );
      }
    }

    try {
      const foldRes = await refoldMonthFingerprintAttendance(period, {
        employeeId: input.employeeId,
        scopedBranchId: input.scopedBranchId,
      });
      refoldedDays = foldRes.refoldedDays;
      cleanedGhostDays = foldRes.cleanedGhostDays;
    } catch (err) {
      const code = (err as { code?: string; errno?: number })?.code;
      const errno = (err as { errno?: number })?.errno;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        code === "ER_NO_SUCH_TABLE" ||
        errno === 1146 ||
        msg.includes("doesn't exist")
      ) {
        logger.warn(
          { err: msg, period },
          "attendance: جدول البصمات الخام غير مهيأ — متابعة اعادة التسعير",
        );
      } else {
        logger.error(
          { err, period, employeeId: input.employeeId },
          "attendance: فشل اعادة طي بصمات الشهر قبل اعادة التسعير",
        );
        throw err;
      }
    }
  }

  const runBody = async (tx: Tx) => {
    const verifiedActorInTx = input.actor
      ? await resolveSelfDealingActorTx(tx, input.actor, {
          lockShare: !existingTx,
        })
      : null;

    if (!input.skipRunLockCheck) {
      const [run] = await tx
        .select({
          id: payrollRuns.id,
          status: payrollRuns.status,
          revisionNo: payrollRuns.revisionNo,
        })
        .from(payrollRuns)
        .where(eq(payrollRuns.period, period))
        .limit(1);
      if (run && (run.status !== "draft" || Number(run.revisionNo ?? 0) === 0)) {
        const label = run.status === "paid" ? "مدفوع" : run.status === "approved" ? "معتمَد" : "مسودّة";
        throw new Error(
          run.status === "draft"
            ? `لا يمكن إعادة الاحتساب: يوجد مسيّر رواتب (مسودّة) لشهر ${period} بُنيت بنوده على المبالغ الحالية — احذف المسودّة، أعد الاحتساب، ثمّ ولّد المسيّر من جديد`
            : `لا يمكن إعادة الاحتساب: مسيّر رواتب شهر ${period} ${label} — ألغِ اعتماد المسيّر أولاً`,
        );
      }
    }
    // حارس إقفال الفترة المالية العامّة — راجع الشرح المطابق في recordAttendance أعلاه.
    await assertPeriodOpen(tx, new Date(`${period}-01`));

    const [attSettings] = await tx.select().from(hrAttendanceSettings).where(eq(hrAttendanceSettings.id, 1)).limit(1);
    const maxDaily = Number(attSettings?.maxDailyHours ?? 12);

    const conds: SQL[] = [like(attendance.attendanceDate, `${period}%`)];
    // عزل الفرع: إعادة تسعير شهرٍ كامل تُعيد كتابة `hourlyRate`/`amount` لكل صفٍّ مطابق —
    // بلا هذا الحاجز كان مديرُ فرعٍ يُعيد تسعير موظفي الشركة كلِّها بضغطة (تدقيق ١٧/٨).
    if (input.scopedBranchId != null) conds.push(eq(employees.branchId, input.scopedBranchId));
    if (input.employeeId) conds.push(eq(attendance.employeeId, input.employeeId));
    const rows = await tx
      .select({
        id: attendance.id,
        employeeId: attendance.employeeId,
        attendanceDate: attendance.attendanceDate,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        hours: attendance.hours,
        hourlyRate: attendance.hourlyRate,
        amount: attendance.amount,
        status: attendance.status,
        source: attendance.source,
        notes: attendance.notes,
        reviewReason: attendance.reviewReason,
        employeeUserId: employees.userId,
        payType: employees.payType,
        salary: employees.salary,
        workSchedule: employees.workSchedule,
        dayRates: employees.dayRates,
      })
      .from(attendance)
      .leftJoin(employees, eq(attendance.employeeId, employees.id))
      .where(and(...conds));

    // فصل المهام ومنع التضارب الذاتي: صفٌّ واحدٌ يخصّ الفاعل نفسه يُبطل العملية كلَّها لغير المالك النشط.
    if (verifiedActorInTx && !verifiedActorInTx.isOwner) {
      const own = rows.some(
        (r) =>
          r.employeeUserId != null &&
          Number(r.employeeUserId) === Number(verifiedActorInTx.userId),
      );
      if (own) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تُعِد احتساب أجر نفسك",
            why: "مبدأ فصل المهام يحظر على الموظف إعادة تسعير حضوره بنفسه لغير المالك النشط",
            doThis: "اطلب من مسؤول مخوّل آخر أو من مالك النظام تنفيذ إعادة احتساب الشهر",
          }),
        });
      }
    }

    let resolvedWageSegments = input.wageSegmentsByEmployee ?? null;
    if (!resolvedWageSegments && !input.projectedWages && rows.length > 0) {
      const distinctEmpIds = Array.from(
        new Set(rows.map((row) => Number(row.employeeId)).filter((id) => id > 0)),
      );
      if (distinctEmpIds.length > 0) {
        const empRows = await tx
          .select({
            id: employees.id,
            hireDate: employees.hireDate,
            payType: employees.payType,
            salary: employees.salary,
            allowances: employees.allowances,
            workSchedule: employees.workSchedule,
            dayRates: employees.dayRates,
            attendanceExempt: employees.attendanceExempt,
          })
          .from(employees)
          .where(inArray(employees.id, distinctEmpIds));
        try {
          const segRes = await projectIntraMonthWageSegmentsTx(
            tx,
            empRows,
            `${period}-01`,
            periodAccrualDate(period),
          );
          resolvedWageSegments = segRes.segmentsByEmployee;
        } catch (err) {
          rethrowIfTransactionFatal(err);
          if (!(err instanceof TRPCError)) throw err;
          // في حال غياب مرساة تاريخية لعقد مستقبلي على شاشة الحضور المنفردة، تبقى صفوف الحضور على ملف الموظف المخزّن
          logger.warn(
            { err: err.message, code: err.code, period },
            "attendance.reprice: تعذّر إسقاط شرائح الأجر الشهرية — متابعة بملف الموظف المخزّن",
          );
          resolvedWageSegments = null;
        }
      }
    }

    let updated = 0;
    for (const stored of rows) {
      const dateStr = toDateStr(stored.attendanceDate);
      const segWage = resolveEmployeeWageOnDate(
        resolvedWageSegments?.get(stored.employeeId),
        dateStr,
      );
      const projected = segWage ?? input.projectedWages?.get(stored.employeeId);
      if (input.projectedWages && !projected) continue;
      const r = projected
        ? {
            ...stored,
            payType: projected.payType,
            salary: projected.salary,
            workSchedule: projected.workSchedule,
            dayRates: projected.dayRates,
          }
        : stored;
      let nextHours = money(r.hours ?? 0);
      let nextStatus = r.status ?? "PRESENT";
      let nextNotes = r.notes ?? null;
      let healedMeta = false;

      // شفاء سجلات البصمة (والتصحيحات القديمة المتضررة من خصم 09:00 التلقائي الملغى) دون المساس بالتصحيحات اليدوية المقصودة أو استراحات الدوام المجزّأ
      const noExplicitStart = !hasExplicitShiftStart(r.workSchedule, dateStr);
      if (isLegacyAutoLateDeduction(r, r.workSchedule)) {
        const notesStr = String(r.notes ?? "");
        const lateTagMatch = /\[تأخير:\s*\d+\s*دقيقة\s*-\s*خصم\s*(\d+)\s*دقيقة\]/.exec(notesStr);
        const deductedMins = lateTagMatch ? Number(lateTagMatch[1]) : 0;
        const hasSplitOrBreakTag =
          notesStr.includes("[فترات الدوام:") || notesStr.includes("[استراحة/زمنية:");

        if (r.checkIn instanceof Date && r.checkOut instanceof Date && r.checkOut.getTime() !== r.checkIn.getTime()) {
          const rawDiffMs = r.checkOut.getTime() - r.checkIn.getTime();
          const diffMs = rawDiffMs > 0 ? rawDiffMs : rawDiffMs + 86_400_000;
          const spanHrs = round2(
            Decimal.min(maxDaily, new Decimal(diffMs).div(3_600_000)),
          );
          if (deductedMins > 0) {
            const restored = round2(Decimal.min(maxDaily, nextHours.plus(new Decimal(deductedMins).div(60))));
            const targetHrs =
              !hasSplitOrBreakTag && spanHrs.minus(restored).abs().lte(0.05) ? spanHrs : restored;
            if (!targetHrs.eq(nextHours)) {
              nextHours = targetHrs;
              healedMeta = true;
            }
          } else if (!hasSplitOrBreakTag && !spanHrs.eq(nextHours)) {
            const inMins = r.checkIn.getUTCHours() * 60 + r.checkIn.getUTCMinutes();
            const silentLateMins = inMins > 540 ? inMins - 540 : 0;
            if (silentLateMins > 0) {
              const restored = round2(Decimal.min(maxDaily, nextHours.plus(new Decimal(silentLateMins).div(60))));
              if (spanHrs.minus(restored).abs().lte(0.05)) {
                nextHours = spanHrs;
                healedMeta = true;
              }
            }
          }
        } else if (deductedMins > 0) {
          const restored = round2(Decimal.min(maxDaily, nextHours.plus(new Decimal(deductedMins).div(60))));
          if (!restored.eq(nextHours)) {
            nextHours = restored;
            healedMeta = true;
          }
        }
        const stripped = String(r.notes ?? "").replace(/\s*\[تأخير:[^\]]*\]/g, "").trim() || null;
        if (stripped !== nextNotes) {
          nextNotes = stripped;
          healedMeta = true;
        }
        if (r.status === "LATE" && noExplicitStart) {
          nextStatus = "PRESENT";
          healedMeta = true;
        }
      }

      const { rate, amount } = projectAttendanceWage({
        employee: r,
        date: dateStr,
        hours: nextHours,
        storedHourlyRate: r.hourlyRate,
        status: nextStatus,
      });
      if (!healedMeta && money(r.hourlyRate ?? 0).eq(rate) && money(r.amount ?? 0).eq(amount)) continue;
      await tx
        .update(attendance)
        .set({
          hours: toDbMoney(nextHours),
          status: nextStatus as "PRESENT" | "ABSENT" | "LATE" | "LEAVE",
          notes: nextNotes,
          hourlyRate: toDbMoney(rate),
          amount: toDbMoney(amount),
        })
        .where(eq(attendance.id, r.id));
      updated += 1;
    }
    if (updated > 0 && !input.skipRunLockCheck) {
      await markReopenedDraftNeedsRegenerateTx(tx, period);
    }
    return { period, scanned: rows.length, updated, refoldedDays, cleanedGhostDays };
  };

  return existingTx ? runBody(existingTx) : withTx(runBody);
}

/**
 * شفاء وإعادة طيّ سجلات حضور شهر كامل تلقائياً:
 * ١) يزيل السعر المقرب آلياً من المتصفح (`4519.23`) من جداول الموظفين الشهريين ليعود الاشتقاق الدقيق.
 * ٢) يعيد طيّ بصمات الشهر من `hr_attendance_punches` (مع إسناد بصمات الفجر للورديات العابرة لمنتصف الليل).
 * ٣) يستردّ الساعات المقتطعة خطأً بسبب خصم التأخير المزدوج الملغى ويعيد احتساب الأجور.
 */
export async function healAndRefoldMonthAttendance(
  period: string,
  opts?: {
    employeeId?: number;
    scopedBranchId?: number | null;
    projectedWages?: ReadonlyMap<number, PayrollWageRow>;
    wageSegmentsByEmployee?: ReadonlyMap<
      number,
      ReadonlyArray<IntraMonthWageSegment<PayrollWageRow>>
    >;
  },
): Promise<{ period: string; refoldedDays: number; cleanedGhostDays: number; updatedRates: number }> {
  const p = String(period).slice(0, 7);
  const db = requireDb();

  const [lockedRun] = await db
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.period, p), inArray(payrollRuns.status, ["approved", "paid"])))
    .limit(1);
  if (lockedRun) {
    return { period: p, refoldedDays: 0, cleanedGhostDays: 0, updatedRates: 0 };
  }

  // ١) إعادة طيّ البصمات الخام للشهر (تغلق الورديات العابرة لمنتصف الليل وتسترد الساعات)
  const foldRes = await refoldMonthFingerprintAttendance(p, opts);

  // ٣) شفاء أي سجلات متبقية وإعادة احتساب الأسعار والمبالغ
  let updatedRates = 0;
  try {
    const rateRes = await recomputeMonthRates({
      period: p,
      employeeId: opts?.employeeId,
      scopedBranchId: opts?.scopedBranchId,
      skipRunLockCheck: true,
      projectedWages: opts?.projectedWages,
      wageSegmentsByEmployee: opts?.wageSegmentsByEmployee,
    });
    updatedRates = rateRes.updated;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("مقفل") || msg.includes("مقفلة")) {
      logger.warn(
        { err: msg, period: p },
        "attendance: تخطي تحديث الاسعار لان الفترة المالية مقفلة",
      );
    } else {
      logger.error(
        { err, period: p },
        "attendance: فشل تحديث الاسعار اثناء شفاء واعادة طي الشهر",
      );
      throw err;
    }
  }

  return {
    period: p,
    refoldedDays: foldRes.refoldedDays,
    cleanedGhostDays: foldRes.cleanedGhostDays,
    updatedRates,
  };
}

/**
 * مؤشّرات شاشة الحضور (بطاقات الأعلى) — مجاميع **كل** المطابق للفلتر لا الصفحة المعروضة.
 * كانت تُحسب في المتصفّح من الصفوف المُحمَّلة (سقف ٣٠٠) ⇒ تكذب بمجرّد تجاوز السقف.
 * ملاحظة دلالة (سلوك محفوظ كما كان): الشاشة تستدعيها **بلا q** — البطاقات مؤشّرُ الشهر/الفلتر،
 * والبحث النصّي يُصفّي الجدول وتذييله فقط (listAttendance.totals).
 */
export async function attendanceSummary(filters?: AttendanceFilters) {
  const db = requireDb();
  const conds = buildAttendanceConds(filters);
  const where = conds.length ? and(...conds) : undefined;
  // «المبلغ المستحقّ» بالقيم الحيّة كالجدول تماماً — مجموعُ اللقطات كان يعرض ٤٢٬٠٠٠ فوق
  // صفوفٍ مجموعُها ١٣٬٣٣٥، وهو عينُ «الجدول مضلِّل» الذي شكاه المالك.
  // ومسحٌ **واحد** يُخرج المبالغ والعدّادات معاً ⇒ لقطةٌ زمنية واحدة لا اثنتان.
  const totals = await liveTotals(db, where, await lockedPeriods(db));
  return {
    hours: totals.hours,
    amount: totals.amount,
    capped: totals.capped,
    fingerprintCount: totals.fingerprintCount,
    manualCount: totals.manualCount,
  };
}

/**
 * خيارات نموذج التسجيل اليدوي وفلتر السجلّ: **كل** من على رأس العمل.
 *
 * كانت مقصورةً على الساعيّ من عهدٍ كان الحضور فيه يخصّه وحده. بعد «الأجر بالحضور» (0138+)
 * صار حضورُ **الشهريّ** أساسَ راتبه أيضاً — وفي منشأةٍ كلُّ موظفيها شهريّون كانت القائمة
 * تظهر **فارغة**: لا إدخال يدويّ ليومٍ فات، ولا فلترة بموظف. المُعفى يبقى مُدرَجاً (قد
 * يُسجَّل حضورُه للاطّلاع) وأجرُه ثابتٌ لا يتأثّر.
 */
export async function formOptions(scopedBranchId?: number | null) {
  const db = requireDb();
  const rows = await db
    .select({
      id: employees.id,
      userId: employees.userId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      payType: employees.payType,
    })
    .from(employees)
    .where(
      and(
        eq(employees.employmentStatus, "active"),
        scopedBranchId != null ? eq(employees.branchId, scopedBranchId) : undefined,
      ),
    )
    .orderBy(employees.firstName);
  return rows.map((e) => ({ id: e.id, userId: e.userId ?? null, name: fullEmployeeName(e), payType: e.payType }));
}

/* ─────────────────── إعدادات احتساب الحضور (صفّ مفرد) ─────────────────── */

/** يقرأ الإعدادات ويُنشئ الصفّ المفرد بقيمه الافتراضية عند غيابه (لا حالة ضمنية). */
export async function getAttendanceSettings() {
  const db = requireDb();
  const [row] = await db.select().from(hrAttendanceSettings).where(eq(hrAttendanceSettings.id, 1)).limit(1);
  if (row) return row;
  // الافتراضي يطابق شكل الصفّ حرفياً (لا اتحاد أنواع في الواجهة) — الوحدة معطَّلة بالكامل.
  return {
    id: 1,
    attendancePayEnabled: false,
    attendancePayFrom: null as string | null,
    maxDailyHours: "12.00",
    nightShiftEnabled: false,
    nightShiftCutoffHour: 8,
    updatedBy: null as number | null,
    updatedAt: new Date(),
  };
}

/**
 * تحديث إعدادات الاحتساب. تغيير الوردية الليلية **لا يعيد حساب الماضي** — الأيام
 * المطويّة تبقى كما هي؛ ما يصل بعد التغيير يُحتسب بالسياسة الجديدة (وأيّ يوم يُعاد
 * طيّه بوصول بصمة متأخرة يُعاد حسابه كاملاً بها). عدم إعادة الحساب مقصود: مسيّرات
 * سابقة قد تكون بُنيت على الأرقام القديمة.
 */
export async function updateAttendanceSettings(
  input: {
    attendancePayEnabled?: boolean;
    attendancePayFrom?: string | null;
    maxDailyHours?: number;
    nightShiftEnabled?: boolean;
    nightShiftCutoffHour?: number;
  },
  actorUserId: number,
) {
  // تاريخ السريان شرطُ تفعيل: بدونه يُحتسب الغياب بأثرٍ رجعيّ على أشهرٍ بلا بيانات حضور
  // أصلاً (ما قبل تشغيل الجهاز) فتُصفَّر رواتبها. الحارس بنيويّ لا تذكيرٌ في الواجهة.
  if (input.attendancePayEnabled && !input.attendancePayFrom) {
    throw new Error("حدّد «يسري من تاريخ» قبل تفعيل الأجر بالحضور — بدونه تُحتسب أشهرٌ سابقة بلا بيانات حضور غياباً كاملاً.");
  }
  const patch = {
    ...(input.attendancePayEnabled !== undefined ? { attendancePayEnabled: input.attendancePayEnabled } : {}),
    ...(input.attendancePayFrom !== undefined ? { attendancePayFrom: input.attendancePayFrom || null } : {}),
    ...(input.maxDailyHours !== undefined ? { maxDailyHours: String(input.maxDailyHours) } : {}),
    ...(input.nightShiftEnabled !== undefined ? { nightShiftEnabled: input.nightShiftEnabled } : {}),
    ...(input.nightShiftCutoffHour !== undefined ? { nightShiftCutoffHour: input.nightShiftCutoffHour } : {}),
    updatedBy: actorUserId,
  };
  return withTx(async (tx) => {
    await tx
      .insert(hrAttendanceSettings)
      .values({ id: 1, ...patch })
      .onDuplicateKeyUpdate({ set: patch });
    const [row] = await tx.select().from(hrAttendanceSettings).where(eq(hrAttendanceSettings.id, 1)).limit(1);
    return row!;
  });
}

export interface RecordAttendanceInput {
  employeeId: number;
  /** فرع الحضور (اختياري: إن لم يُرسَل يُشتق من scopedBranchId أو فرع الموظف). */
  branchId?: number | null;
  attendanceDate: string; // YYYY-MM-DD
  hours: string | number;
  checkIn?: string | null;
  checkOut?: string | null;
  status?: "PRESENT" | "ABSENT" | "LATE" | "LEAVE";
  source?: string;
  notes?: string | null;
  /** يومٌ ينقصه إغلاق — يضعه الطيّ التلقائي. الإدخال/التصحيح اليدوي يُطفئه دائماً. */
  needsReview?: boolean;
  reviewReason?: string | null;
  /** فاعل الإدخال اليدوي — لفرض «لا يسجّل أحدٌ ساعات نفسه». الطيّ التلقائي يمرّره null. */
  actor?: { userId: number; role: string; isOwner?: boolean; branchId?: number | null } | null;
  /** عزل الفرع: رقمٌ = يُرفَض موظفُ فرعٍ آخر؛ null/غياب = عبورٌ (أدمن/مالك أو الطيّ التلقائي). */
  scopedBranchId?: number | null;
  /**
   * تاريخ **الانصراف** حين يخالف تاريخ الوردية (وردية ليلية عابرة منتصف الليل).
   * غيابه = تاريخ الحضور نفسه (السلوك السابق حرفياً). يمرّره الطيّ وحده؛ الإدخال اليدوي لا
   * يمرّره ⇒ يبقى حارسُ «الانصراف بعد الدخول» صارماً على البشر ولا يفتح باب خطأٍ صامت.
   */
  checkOutDate?: string | null;
  /** دقائق التأخير المحسوبة أو المحددة يدوياً. */
  lateMinutes?: number | null;
  /** دقائق الاستقطاع المالي للتأخير (الافتراضي يساوي دقائق التأخير بعد فترة السماح). */
  lateDeductionMinutes?: number | null;
  /** فترات الدوام المتعدّدة في اليوم نفسه (عند الخروج للاستراحة/الزمنية والعودة). */
  sessions?: AttendanceSessionInput[] | null;
  /** دقائق الاستراحة / الزمنية المستقطعة من المدى بين الدخول والانصراف. */
  breakMinutes?: number | null;
}

/** يُحلل وقت "HH:MM" أو "HH:MM:SS" إلى دقائق منذ منتصف الليل. */
function parseTimeToMinutes(timeStr: string | null | undefined): number | null {
  if (!timeStr) return null;
  const t = timeStr.trim();
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(t);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** يُحوّل وقت "HH:MM" في يوم الحضور إلى Date لعمود timestamp (أو null).
 *  يُفسَّر بـUTC صراحةً (لاحقة Z) ⇒ تُخزَّن ساعة الحائط كما أُدخلت بصرف النظر عن منطقة الخادم،
 *  وتُعرَض بنفس المنطق في الواجهة (toISOString) فلا تنزلق الساعة عند اختلاف توقيت الخادم/المتصفح. */
function timeToTimestamp(dateStr: string, time?: string | null): Date | null {
  if (!time) return null;
  const t = time.trim();
  if (!/^\d{1,2}:\d{2}$/.test(t)) return null;
  const d = new Date(`${dateStr}T${t.padStart(5, "0")}:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * تسجيل/تعديل حضور يوم لموظف (UPSERT على employeeId+attendanceDate) ذرّياً.
 * سعر الساعة لقطةٌ وقت التسجيل من جدول الموظف/الشركة، والأجر = round(ساعات × سعر) بالدينار الصحيح.
 */
export async function recordAttendance(input: RecordAttendanceInput) {
  return withTx(async (tx) => {
    const verifiedActor = input.actor
      ? await resolveSelfDealingActorTx(tx, input.actor)
      : null;
    const [emp] = await tx.select().from(employees).where(eq(employees.id, input.employeeId)).limit(1);
    if (!emp) throw new Error("الموظف غير موجود");
    // لا يُسجَّل حضور لموظف منتهي الخدمة (الحضور بعد الإنهاء يولّد أجراً وهمياً عند توليد المسيّر).
    if (emp.employmentStatus === "terminated") {
      throw new Error("لا يمكن تسجيل حضور لموظف منتهي الخدمة");
    }
    /*
     * فصل مهام على الإدخال اليدوي: ساعاتُ الموظف تتحوّل أجراً مباشرةً،
     * فلا يسجّل أحدٌ حضور نفسه إلا المالك النشط حصراً (isOwner === true).
     */
    if (
      verifiedActor &&
      !verifiedActor.isOwner &&
      emp.userId != null &&
      Number(emp.userId) === Number(verifiedActor.userId)
    ) {
      throw new Error("لا تسجّل حضور نفسك — يلزم أن يُدخِله مستخدمٌ آخر (فصل المهام).");
    }
    /*
     * H-11: في الإدخال اليدوي البشري، يُحظر على غير العابرين للفروع (مديري الفروع المقيّدين بفرعهم)
     * حقن بصمات أو ساعات يدوية لموظف يتبع فرعاً آخر أو على فرعٍ آخر، بينما يبقى الطيّ التلقائي
     * وتغطية الفروع المصرّح بها للمركز/المالك قائمين (GAP-07).
     */
    if (
      verifiedActor &&
      !verifiedActor.isOwner &&
      !canCrossBranches({
        role: verifiedActor.role ?? input.actor?.role,
        isOwner: verifiedActor.isOwner,
      })
    ) {
      const allowedBranchId = input.scopedBranchId ?? verifiedActor.branchId;
      if (
        allowedBranchId != null &&
        ((emp.branchId != null && Number(emp.branchId) !== Number(allowedBranchId)) ||
          (input.branchId != null && Number(input.branchId) !== Number(allowedBranchId)))
      ) {
        throw new Error(
          "لا يمكن تسجيل حضور يدوي لموظف من فرعٍ آخر خارج نطاق صلاحيتك.",
        );
      }
    }
    const branchId = input.scopedBranchId ?? input.branchId ?? emp.branchId;
    if (branchId == null) {
      throw new Error("لا يمكن تسجيل الحضور: لم يتم تحديد فرع الحضور ولا يملك الموظف فرعاً مسنداً");
    }
    // أي مسيّر قائم يجمّد مصدر الحضور الذي بُنيت منه بنوده. السماح بتعديل الحضور مع مسودة
    // يجعل approveRun يعتمد رقماً قديماً؛ احذف المسودة الأولى قبل التصحيح. المعادة من اعتماد
    // سابق تبقى محفوظة للأثر التدقيقي ولا تقبل تغيير المصدر بصمت.
    const period = String(input.attendanceDate).slice(0, 7); // YYYY-MM
    const [lockedRun] = await tx
      .select({
        id: payrollRuns.id,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
      })
      .from(payrollRuns)
      .where(and(eq(payrollRuns.period, period), inArray(payrollRuns.status, ["draft", "approved", "paid"])))
      .limit(1);
    if (
      lockedRun &&
      (lockedRun.status !== "draft" || Number(lockedRun.revisionNo ?? 0) === 0)
    ) {
      const label = lockedRun.status === "paid" ? "مدفوع" : lockedRun.status === "approved" ? "معتمَد" : "مسودّة";
      throw new Error(
        `لا يمكن تسجيل الحضور: يوجد مسيّر رواتب ${label} لشهر ${period} بُني على بيانات الحضور الحالية — احذف المسودة غير المعتمدة قبل التصحيح أو استخدم مسار تصحيح الرواتب الموثق`,
      );
    }
    /*
     * حارس إقفال الفترة المالية العامّة (تدقيق ٤/٩، مطابقةً لنمط inventoryService.ts/H5):
     * الحارس أعلاه يمنع فقط حين يوجد مسيّر رواتب معتمد/مدفوع لنفس الشهر — لا يستشير
     * financialPeriods إطلاقاً. فترةٌ أُقفلت محاسبياً بلا أن يُولَّد لها مسيّر رواتب قطّ (موظّفٌ
     * أُضيف متأخراً، مسيّرٌ أُعيد للمسودّة ولم يُعَد توليده…) تبقى قابلةً للتعديل/التأريخ الرجعيّ
     * إلى الأبد رغم أنّ بقيّة الدفتر تعاملها مُقفلة نهائياً — يُفسد أساس تقاريرَ سابقة بصمت.
     */
    await assertPeriodOpen(tx, new Date(input.attendanceDate));

    const hoursDec = money(input.hours);
    if (hoursDec.isNegative()) throw new Error("الساعات لا يمكن أن تكون سالبة");

    let status = input.status ?? "PRESENT";
    const isPaidInitial = status === "PRESENT" || status === "LATE";
    if (isPaidInitial) {
      const [activeSuspension] = await tx
        .select({
          id: employeePenalties.id,
          decisionNumber: employeePenalties.decisionNumber,
          suspensionFrom: employeePenalties.suspensionFrom,
          suspensionTo: employeePenalties.suspensionTo,
        })
        .from(employeePenalties)
        .where(
          and(
            eq(employeePenalties.employeeId, input.employeeId),
            eq(employeePenalties.penaltyType, "SUSPENSION"),
            inArray(employeePenalties.status, ["APPROVED", "APPLIED"]),
            sql`${employeePenalties.suspensionFrom} <= ${input.attendanceDate}`,
            sql`${employeePenalties.suspensionTo} >= ${input.attendanceDate}`,
          ),
        )
        .for("share")
        .limit(1);
      if (activeSuspension) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تسجيل حضور لموظف موقوف عن العمل",
            why: `الموظف خاضع لقرار إيقاف مؤقت معتمد (#${activeSuspension.decisionNumber}) للفترة من ${activeSuspension.suspensionFrom} إلى ${activeSuspension.suspensionTo}`,
            doThis:
              "انتظر انتهاء فترة الإيقاف أو ألغِ قرار الإيقاف رسمياً قبل تسجيل الحضور",
          }),
        });
      }
    }
    const sessionsSummary =
      input.sessions && input.sessions.length > 0 ? computeSessionsSummary(input.sessions) : null;
    if (isPaidInitial && sessionsSummary?.violation) {
      throw new Error(sessionsSummary.violation);
    }

    const effectiveCheckIn =
      input.checkIn ?? (sessionsSummary?.firstCheckIn ? sessionsSummary.firstCheckIn : null);
    const effectiveCheckOut =
      input.checkOut ?? (sessionsSummary?.lastCheckOut ? sessionsSummary.lastCheckOut : null);

    let lateMins: number | null = input.lateMinutes ?? null;
    // قرار المالك #1 (إلغاء خصم التأخير المزدوج): الساعات المستحقّة = الساعات الفعلية المؤدّاة بين الدخول والانصراف،
    // ولا يُقتطع من الساعات الفعلية إلا عند تمرير تجاوز إداري صريح (lateDeductionMinutes).
    let lateDedMins: number | null = input.lateDeductionMinutes ?? null;

    if (effectiveCheckIn && (status === "PRESENT" || status === "LATE" || input.status === undefined)) {
      const checkInMins = parseTimeToMinutes(effectiveCheckIn);
      if (checkInMins != null) {
        const dayName = arabicDayName(input.attendanceDate);
        const sched = (emp.workSchedule && typeof emp.workSchedule === "object" ? emp.workSchedule : null) as Record<string, any> | null;
        const daySched = sched ? sched[dayName] : null;
        const explicitStartStr = (typeof daySched?.start === "string" && daySched.start.trim())
          ? daySched.start.trim()
          : (typeof daySched?.startTime === "string" && daySched.startTime.trim())
            ? daySched.startTime.trim()
            : null;
        const gracePeriodMins = 15;

        if (explicitStartStr) {
          const schedStartMins = parseTimeToMinutes(explicitStartStr);
          if (schedStartMins != null && checkInMins > schedStartMins + gracePeriodMins) {
            status = "LATE";
            if (lateMins == null) {
              lateMins = checkInMins - schedStartMins;
            }
          }
        } else if (input.lateDeductionMinutes != null || input.lateMinutes != null) {
          const fallbackStartMins = 9 * 60;
          if (checkInMins > fallbackStartMins + gracePeriodMins) {
            status = "LATE";
            if (lateMins == null) {
              lateMins = checkInMins - fallbackStartMins;
            }
          }
        }
      }
    }
    if (lateDedMins != null && lateDedMins > 0 && (status === "PRESENT" || input.status === undefined)) {
      status = "LATE";
    }

    // ABSENT/LEAVE لا يولّدان أجراً مهما كانت الساعات. التصفير المزدوج (هنا + WHERE في تجميع المسيّر)
    // يحمي حتى عند تعديل صفّ موجود أو إدخال مباشر بـAPI يضع status=ABSENT مع ساعات (سهو/استيراد بصمة).
    const isPaidStatus = status === "PRESENT" || status === "LATE";
    const [ay, am, ad] = input.attendanceDate.split("-").map(Number);
    const nextDayStr = new Date(Date.UTC(ay, am - 1, ad + 1)).toISOString().slice(0, 10);
    const effectiveCheckOutDate =
      input.checkOutDate ?? (sessionsSummary?.lastCrossMidnight ? nextDayStr : null);
    const crossMidnight = Boolean(effectiveCheckOutDate && effectiveCheckOutDate > input.attendanceDate);
    const effectiveBreakMinutes =
      sessionsSummary && sessionsSummary.sessions.length > 1
        ? sessionsSummary.breakMinutes
        : input.breakMinutes ?? null;

    /*
     * حارس اتّساق الساعات مع الأوقات (تدقيق ١٧/٨) — النواة النقيّة في `shared/attendanceHours.ts`
     * ليُنفّذها الخادم وتُرشد بها الواجهة بالنصّ نفسه.
     */
    const hoursViolation = attendanceHoursViolation({
      checkIn: effectiveCheckIn,
      checkOut: effectiveCheckOut,
      hours: hoursDec.toNumber(),
      isPaidStatus,
      crossMidnight,
      breakMinutes: effectiveBreakMinutes,
      sessions: input.sessions,
    });
    if (hoursViolation) throw new Error(hoursViolation);

    const checkInAt = timeToTimestamp(input.attendanceDate, effectiveCheckIn);
    const checkOutAt = timeToTimestamp(effectiveCheckOutDate || input.attendanceDate, effectiveCheckOut);

    const lateHours = (isPaidStatus && lateDedMins != null && lateDedMins > 0)
      ? money(lateDedMins).div(60)
      : money(0);
    const effectiveHours = isPaidStatus
      ? Decimal.max(0, hoursDec.minus(lateHours))
      : money(0);

    const rate = rateForDay(emp, input.attendanceDate);
    // الأجر بالدينار الصحيح (لا فئات أصغر من الدينار في المتجر): تقريب الناتج إلى عدد صحيح.
    // toDecimalPlaces(0) يستعمل سياسة التقريب العامّة المثبّتة في money.ts (HALF_UP).
    const amount = round2(effectiveHours.times(rate)).toDecimalPlaces(0);

    let notes = input.notes?.trim() || null;
    if (input.sessions !== undefined || input.breakMinutes !== undefined) {
      const baseNotes = stripAttendanceSystemTags(notes);
      const sessionBreakTag = isPaidStatus
        ? formatAttendanceSessionsTag(input.sessions, input.breakMinutes)
        : null;
      notes = [baseNotes, sessionBreakTag].filter(Boolean).join(" ").trim() || null;
    }
    if (status === "LATE" && lateDedMins != null) {
      const displayLateMins = lateMins ?? lateDedMins;
      const tag = `[تأخير: ${displayLateMins} دقيقة - خصم ${lateDedMins} دقيقة]`;
      if (!notes) {
        notes = tag;
      } else if (!notes.includes("[تأخير:")) {
        notes = `${notes} ${tag}`;
      }
    }

    const values = {
      employeeId: input.employeeId,
      branchId,
      attendanceDate: input.attendanceDate,
      checkIn: checkInAt,
      checkOut: checkOutAt,
      status,
      notes,
      hours: toDbMoney(effectiveHours),
      hourlyRate: toDbMoney(rate),
      amount: toDbMoney(amount),
      source: input.source ?? "manual",
      // التصحيح اليدوي هو الحسم: مديرٌ أدخل اليوم صراحةً ⇒ لم يعد ناقصاً مهما قال الطيّ.
      needsReview: (input.source ?? "manual") === "manual" ? false : !!input.needsReview,
      reviewReason:
        (input.source ?? "manual") === "manual"
          ? input.lateDeductionMinutes != null
            ? "manual_late_override"
            : null
          : input.reviewReason?.slice(0, 120) ?? null,
    } as const;

    const LEAVE_CONFLICT_REVIEW_REASON =
      "بصمة حضور في يوم إجازة معتمدة — يُرجى المراجعة أو تقليص الإجازة";
    const isFingerprintSource = (input.source ?? "manual") === "fingerprint";
    const [overlappingApprovedLeave] = isFingerprintSource
      ? await tx
          .select({ id: leaveRequests.id })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.employeeId, input.employeeId),
              eq(leaveRequests.status, "approved"),
              ne(leaveRequests.leaveType, LEAVE_ENCASHMENT_TYPE),
              lte(leaveRequests.fromDate, input.attendanceDate),
              gte(leaveRequests.toDate, input.attendanceDate),
            ),
          )
          .limit(1)
      : [undefined];
    const valuesWithLeaveConflict = overlappingApprovedLeave
      ? {
          ...values,
          needsReview: true,
          reviewReason: LEAVE_CONFLICT_REVIEW_REASON,
        }
      : values;

    const [existing] = await tx
      .select({ id: attendance.id, branchId: attendance.branchId, source: attendance.source })
      .from(attendance)
      .where(and(eq(attendance.employeeId, input.employeeId), eq(attendance.attendanceDate, input.attendanceDate)))
      .for("update")
      .limit(1);

    let savedId: number;
    if (existing) {
      if (isFingerprintSource && existing.source === "leave") {
        if (
          input.scopedBranchId != null &&
          existing.branchId != null &&
          Number(existing.branchId) !== Number(input.scopedBranchId)
        ) {
          throw new Error("سجلّ حضور هذا اليوم مُثبَت في فرعٍ آخر — لا صلاحية لتعديله");
        }
        if (input.status === "PRESENT") {
          // SP-02: إذا حضر الموظف فعلياً وبصم على جهاز الحضور في يوم إجازة معتمدة،
          // نُثبت البصمة الحقيقية (PRESENT وساعاته الفعلية) مع تفعيل علم المراجعة لكي تقلّص الإدارة الإجازة.
          await tx
            .update(attendance)
            .set({
              ...values,
              needsReview: true,
              reviewReason: LEAVE_CONFLICT_REVIEW_REASON,
            })
            .where(eq(attendance.id, existing.id));
          savedId = existing.id;
        } else {
          await tx
            .update(attendance)
            .set({
              needsReview: true,
              reviewReason: LEAVE_CONFLICT_REVIEW_REASON,
            })
            .where(eq(attendance.id, existing.id));
          const [preserved] = await tx
            .select()
            .from(attendance)
            .where(eq(attendance.id, existing.id))
            .limit(1);
          return {
            ...preserved,
            attendanceDate: toDateStr(preserved.attendanceDate),
            dayName: arabicDayName(input.attendanceDate),
            lateMinutes: null as number | null,
            lateDeductionMinutes: null as number | null,
            effectiveHours: money(preserved.hours ?? 0).toNumber(),
            preservedManual: true,
          };
        }
      } else if (
        isFingerprintSource &&
        existing.source !== "fingerprint" &&
        existing.source !== "leave"
      ) {
        const [preserved] = await tx.select().from(attendance).where(eq(attendance.id, existing.id)).limit(1);
        return {
          ...preserved,
          attendanceDate: toDateStr(preserved.attendanceDate),
          dayName: arabicDayName(input.attendanceDate),
          lateMinutes: null as number | null,
          lateDeductionMinutes: null as number | null,
          effectiveHours: money(preserved.hours ?? 0).toNumber(),
          preservedManual: true,
        };
      } else {
        if (
          input.scopedBranchId != null &&
          existing.branchId != null &&
          Number(existing.branchId) !== Number(input.scopedBranchId)
        ) {
          throw new Error("سجلّ حضور هذا اليوم مُثبَت في فرعٍ آخر — لا صلاحية لتعديله");
        }
        await tx
          .update(attendance)
          .set(valuesWithLeaveConflict)
          .where(eq(attendance.id, existing.id));
        savedId = existing.id;
      }
    } else {
      const [res] = await tx.insert(attendance).values(valuesWithLeaveConflict);
      savedId = extractInsertId(res);
    }
    if (
      lockedRun &&
      lockedRun.status === "draft" &&
      Number(lockedRun.revisionNo ?? 0) > 0
    ) {
      await markReopenedDraftNeedsRegenerateTx(tx, period);
    }

    const [saved] = await tx.select().from(attendance).where(eq(attendance.id, savedId)).limit(1);
    return {
      ...saved,
      attendanceDate: toDateStr(saved.attendanceDate),
      dayName: arabicDayName(input.attendanceDate),
      lateMinutes: lateMins,
      lateDeductionMinutes: lateDedMins,
      effectiveHours: effectiveHours.toNumber(),
      preservedManual: false,
    };
  });
}

/** ملخّص الشهر: لكل موظف بالساعة على رأس العمل، إجمالي ساعاته ومبلغه في الفترة. */
export async function monthSummary(period: string, scopedBranchId?: number | null) {
  const db = requireDb();
  const emps = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
    })
    .from(employees)
    .where(
      and(
        eq(employees.employmentStatus, "active"),
        eq(employees.payType, "hourly"),
        scopedBranchId != null ? eq(employees.branchId, scopedBranchId) : undefined,
      ),
    )
    .orderBy(employees.firstName);

  const agg = await db
    .select({
      employeeId: attendance.employeeId,
      totalHours: sql<string>`COALESCE(SUM(${attendance.hours}), 0)`,
      totalAmount: sql<string>`COALESCE(SUM(${attendance.amount}), 0)`,
    })
    .from(attendance)
    // أيام PRESENT/LATE فقط تدخل المجموع المدفوع — متّسق مع تجميع المسيّر في payrollService.
    .where(and(like(attendance.attendanceDate, `${period}%`), sql`${attendance.status} IN ('PRESENT', 'LATE')`))
    .groupBy(attendance.employeeId);

  const byEmp = new Map(agg.map((a) => [a.employeeId, a]));
  return emps.map((e) => {
    const a = byEmp.get(e.id);
    return {
      employeeId: e.id,
      name: fullEmployeeName(e),
      totalHours: a ? round2(a.totalHours).toNumber() : 0,
      totalAmount: a ? toDbMoney(a.totalAmount) : toDbMoney(0),
    };
  });
}
