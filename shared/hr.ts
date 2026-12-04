/**
 * shared/hr.ts — ثوابت وحدة الموارد البشرية، مشتركة بين الخادم والعميل.
 * مصدر حقيقة واحد للأقسام/أيام الأسبوع/طرق الأجر/الحالات + تسمياتها العربية وحسابات الاسم.
 */

export const HR_DEPARTMENTS = [
  "الطباعة",
  "المبيعات والكاشير",
  "التصميم الجرافيكي",
  "المخزن",
  "المحاسبة",
  "الإدارة",
  "التوصيل",
] as const;

/** ترتيب أيام الأسبوع كما في getDay() (الأحد=0). */
export const WEEK_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"] as const;

/** جدول سعر الساعة الافتراضي للشركة (IQD) — قابل للتخصيص لكل موظف ساعة. */
export const DAY_RATES_DEFAULT: Record<string, number> = {
  "الأحد": 5000, "الاثنين": 5000, "الثلاثاء": 5000,
  "الأربعاء": 5000, "الخميس": 5500, "الجمعة": 7500, "السبت": 6000,
};

export const PAY_TYPES = [
  { key: "monthly", label: "راتب شهري" },
  { key: "hourly", label: "بالساعة" },
] as const;
export type PayType = (typeof PAY_TYPES)[number]["key"];

export const EMPLOYMENT_STATUSES = [
  { key: "active", label: "على رأس العمل" },
  { key: "leave", label: "في إجازة" },
  { key: "terminated", label: "منتهي الخدمة" },
] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number]["key"];

/** Shared by the employee statement, spreadsheet and A4 printout. */
export const ATTENDANCE_STATE_LABELS: Readonly<Record<string, string>> = {
  present: "حضور",
  absent: "غياب",
  open: "بصمة انصراف ناقصة",
  inProgress: "قيد الدوام الآن",
  paidLeave: "إجازة مدفوعة",
  unpaidLeave: "إجازة بلا راتب",
  beforeStart: "قبل المباشرة",
  restDay: "استراحة أسبوعية",
  restWorked: "عمل يوم عطلة",
};

/** تاريخ اليوم بتقويم بغداد (Asia/Baghdad) بصيغة YYYY-MM-DD — يمنع انزياح 00:00–02:59 عن UTC. */
export function baghdadTodayYmd(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** الشهر الحالي بتقويم بغداد بصيغة YYYY-MM. */
export function baghdadCurrentMonth(now: Date = new Date()): string {
  return baghdadTodayYmd(now).slice(0, 7);
}

/** السنة الحالية بتقويم بغداد. */
export function baghdadCurrentYear(now: Date = new Date()): number {
  return Number(baghdadTodayYmd(now).slice(0, 4));
}

/** آخر N أشهُر انطلاقاً من شهر بغداد الحاليّ. */
export function recentBaghdadMonths(count = 12, now: Date = new Date()): string[] {
  const [y0, m0] = baghdadCurrentMonth(now).split("-").map(Number);
  let y = y0;
  let m = m0;
  return Array.from({ length: count }, () => {
    const period = `${y}-${String(m).padStart(2, "0")}`;
    m -= 1;
    if (m < 1) {
      m = 12;
      y -= 1;
    }
    return period;
  });
}

/** The statement period is UTC; local month setters can drop its first option. */
export function recentAttendanceMonths(count = 12, now = new Date()): string[] {
  const cursor = new Date(now);
  cursor.setUTCDate(1);
  return Array.from({ length: count }, () => {
    const period = cursor.toISOString().slice(0, 7);
    cursor.setUTCMonth(cursor.getUTCMonth() - 1);
    return period;
  });
}

export const GENDERS = ["ذكر", "أنثى"] as const;
export const MARITAL_STATUSES = ["أعزب", "متزوج", "مطلّق", "أرمل"] as const;
export const DEGREES = ["ابتدائية", "متوسطة", "إعدادية", "دبلوم", "بكالوريوس", "ماجستير", "دكتوراه"] as const;

export const IRAQ_GOVERNORATES = [
  "بغداد",
  "البصرة",
  "نينوى",
  "أربيل",
  "النجف",
  "كربلاء",
  "السليمانية",
  "دهوك",
  "كركوك",
  "ديالى",
  "الأنبار",
  "بابل",
  "واسط",
  "صلاح الدين",
  "القادسية",
  "ذي قار",
  "ميسان",
  "المثنى",
  "حلبجة",
] as const;

export const payTypeLabel = (k: string): string => PAY_TYPES.find((p) => p.key === k)?.label ?? k;
export const employmentStatusLabel = (k: string): string => EMPLOYMENT_STATUSES.find((s) => s.key === k)?.label ?? k;

export const PAY_TYPE_KEYS = PAY_TYPES.map((p) => p.key) as [PayType, ...PayType[]];
export const EMPLOYMENT_STATUS_KEYS = EMPLOYMENT_STATUSES.map((s) => s.key) as [EmploymentStatus, ...EmploymentStatus[]];

export interface EmployeeEducation {
  degree: string;
  major?: string;
  school?: string;
  year?: number;
  gpa?: string;
}

/** الاسم الكامل (رباعي) من أجزائه: الأول + الأب + الجد + اللقب. */
export function fullEmployeeName(e: {
  firstName?: string | null;
  fatherName?: string | null;
  grandfatherName?: string | null;
  lastName?: string | null;
}): string {
  return [e.firstName, e.fatherName, e.grandfatherName, e.lastName]
    .map((s) => (s ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

const COMPOUND_NAME_PREFIXES = new Set([
  "عبد",
  "أبو",
  "ابو",
  "أبي",
  "ابي",
  "أم",
  "ام",
  "ذو",
  "ذي",
  "آل",
  "بيت",
]);

const COMPOUND_NAME_SUFFIXES = new Set([
  "الدين",
  "الله",
  "العابدين",
  "الإسلام",
  "الاسلام",
  "الهدى",
  "الزمان",
  "الدار",
  "المطلب",
]);

/** تفكيك الاسم الكامل للمتقدّم إلى الحقول الرباعية للموظف عند التعيين (مع صون الأسماء المركّبة مثل عبد الرحمن وسعد الدين وأبو بكر). */
export function splitFullArabicName(fullName?: string | null): {
  firstName: string;
  fatherName: string;
  grandfatherName: string;
  lastName: string;
} {
  const rawParts = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  const parts: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const current = rawParts[i];
    const next = rawParts[i + 1];
    if (
      next &&
      (COMPOUND_NAME_PREFIXES.has(current) || COMPOUND_NAME_SUFFIXES.has(next))
    ) {
      parts.push(`${current} ${next}`);
      i += 1;
    } else {
      parts.push(current);
    }
  }
  if (parts.length === 0) {
    return { firstName: "", fatherName: "", grandfatherName: "", lastName: "" };
  }
  if (parts.length === 1) {
    return { firstName: parts[0], fatherName: "", grandfatherName: "", lastName: parts[0] };
  }
  if (parts.length === 2) {
    return { firstName: parts[0], fatherName: "", grandfatherName: "", lastName: parts[1] };
  }
  if (parts.length === 3) {
    return { firstName: parts[0], fatherName: parts[1], grandfatherName: "", lastName: parts[2] };
  }
  return {
    firstName: parts[0],
    fatherName: parts[1],
    grandfatherName: parts[2],
    lastName: parts.slice(3).join(" "),
  };
}

/** نمط رقم الجوّال العراقي المطبَّع (+9647XXXXXXXXX). */
export const IRAQI_MOBILE_RE = /^\+9647\d{9}$/;

/** تطبيع رقم الهاتف العراقي الجوّال (مع تحويل الأرقام العربية/الفارسية وإزالة البادئات المتكررة 0 / 964 / 00964). */
export function normalizeIraqiPhone(raw: string, allowEmpty = false): string {
  const ascii = raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  const digits = ascii
    .replace(/\D/g, "")
    .replace(/^(?:00964|964|0)+/, "");
  if (!digits && allowEmpty) return "";
  return `+964${digits}`;
}


/* ===== الرواتب ===== */
export const PAYROLL_STATUSES = [
  { key: "draft", label: "مسوّدة" },
  { key: "approved", label: "معتمد" },
  { key: "paid", label: "مدفوع" },
] as const;
export type PayrollStatus = (typeof PAYROLL_STATUSES)[number]["key"];
export const payrollStatusLabel = (k: string): string => PAYROLL_STATUSES.find((s) => s.key === k)?.label ?? k;

/**
 * وسمُ بندِ مسيّرٍ يحتاج انتباهاً قبل الاعتماد (اليوم المفتوح: دخولٌ بلا انصراف).
 *
 * العقد: `payroll/generate.ts` يصدّر به `payrollItems.note`، وشاشة الرواتب تكتشفه به —
 * فالثابت هنا هو **الأثر الدائم** للوسم (يبقى بعد إعادة تحميل الصفحة)، بخلاف
 * `attendanceFlagged` الذي يرافق نتيجة التوليد لحظةً واحدة.
 * ⚠️ نصٌّ عربيّ لا رمز: حارس `check:emoji` يرفض الإيموجي في `client/**`، والأثر البصريّ
 * مكانه أيقونة `lucide-react` في الشاشة لا محرفٌ في البيانات.
 */
export const PAYROLL_ITEM_ATTENTION_PREFIX = "تنبيه:";
/** هل يحمل بندُ المسيّر وسمَ الانتباه؟ (مصدرُه ملاحظةُ البند وحدها — لا حقل مخزَّن). */
export const payrollItemNeedsAttention = (note: string | null | undefined): boolean =>
  typeof note === "string" && note.startsWith(PAYROLL_ITEM_ATTENTION_PREFIX);

/* ===== الإجازات ===== أنواعها وما إن كانت مدفوعة (السنوية/المرضية/الأمومة مدفوعة؛ بدون راتب غير مدفوعة) */
export const LEAVE_TYPES = [
  { key: "سنوية", paid: true },
  { key: "مرضية", paid: true },
  { key: "أمومة", paid: true },
  { key: "بدون راتب", paid: false },
] as const;
export const leaveTypeIsPaid = (k: string): boolean => LEAVE_TYPES.find((t) => t.key === k)?.paid ?? true;
export const LEAVE_STATUSES = [
  { key: "pending", label: "قيد الموافقة" },
  { key: "approved", label: "موافق عليها" },
  { key: "rejected", label: "مرفوضة" },
] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number]["key"];
export const leaveStatusLabel = (k: string): string => LEAVE_STATUSES.find((s) => s.key === k)?.label ?? k;

export type HrDayScheduleEntry = { hours?: number | null; rate?: number | null } | number;
export type HrWorkSchedule = Record<string, HrDayScheduleEntry>;

export const DEFAULT_HR_WORK_SCHEDULE: Record<string, { hours: number }> = {
  الأحد: { hours: 8 },
  الاثنين: { hours: 8 },
  الثلاثاء: { hours: 8 },
  الأربعاء: { hours: 8 },
  الخميس: { hours: 8 },
  الجمعة: { hours: 0 },
  السبت: { hours: 8 },
};

export function isScheduleWorkingDay(ymd: string, schedule?: HrWorkSchedule | null): boolean {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dayName = WEEK_DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const eff =
    schedule && typeof schedule === "object" && Object.keys(schedule).length > 0
      ? schedule
      : DEFAULT_HR_WORK_SCHEDULE;
  const entry = eff[dayName];
  const hours = typeof entry === "number" ? entry : Number(entry?.hours ?? 0);
  return Number.isFinite(hours) && hours > 0;
}

export function getScheduleWorkingDates(
  from: string,
  to: string,
  schedule?: HrWorkSchedule | null,
): string[] {
  if (!from || !to) return [];
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  if (!fy || !fm || !fd || !ty || !tm || !td) return [];
  const start = new Date(Date.UTC(fy, fm - 1, fd));
  const end = new Date(Date.UTC(ty, tm - 1, td));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return [];
  const dates: string[] = [];
  const cur = new Date(start);
  while (cur <= end) {
    const ymd = cur.toISOString().slice(0, 10);
    if (isScheduleWorkingDay(ymd, schedule)) {
      dates.push(ymd);
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

/* ===== التوظيف ===== */
export const APPLICANT_SOURCES = [
  { key: "external", label: "رابط خارجي" },
  { key: "paper", label: "استمارة ورقية" },
  { key: "archive", label: "أرشيف" },
] as const;
export const APPLICANT_STAGES = [
  { key: "new", label: "جديد" },
  { key: "review", label: "قيد المراجعة" },
  { key: "interview", label: "مقابلة" },
  { key: "accepted", label: "مقبول" },
  { key: "rejected", label: "مرفوض" },
  { key: "archived", label: "أرشيف" },
] as const;
export type ApplicantStage = (typeof APPLICANT_STAGES)[number]["key"];
export const applicantStageLabel = (k: string): string => APPLICANT_STAGES.find((s) => s.key === k)?.label ?? k;
export const applicantSourceLabel = (k: string): string => APPLICANT_SOURCES.find((s) => s.key === k)?.label ?? k;
export const APPLICANT_STAGE_KEYS = APPLICANT_STAGES.map((s) => s.key) as [ApplicantStage, ...ApplicantStage[]];

export const APPLICANT_AVAILABILITY_STATUSES = [
  { key: "available", label: "متفرّغ للعمل" },
  { key: "employed", label: "على رأس عمل حالياً" },
  { key: "student", label: "طالب" },
  { key: "fresh_graduate", label: "خريج جديد" },
] as const;
export type ApplicantAvailabilityStatus = (typeof APPLICANT_AVAILABILITY_STATUSES)[number]["key"];
export const applicantAvailabilityLabel = (k: string): string =>
  APPLICANT_AVAILABILITY_STATUSES.find((s) => s.key === k)?.label ?? k;
export const APPLICANT_AVAILABILITY_KEYS = APPLICANT_AVAILABILITY_STATUSES.map((s) => s.key) as [
  ApplicantAvailabilityStatus,
  ...ApplicantAvailabilityStatus[],
];

export const APPLICANT_SHIFT_PREFERENCES = [
  { key: "morning", label: "صباحي" },
  { key: "evening", label: "مسائي" },
  { key: "both", label: "صباحي أو مسائي" },
] as const;
export type ApplicantShiftPreference = (typeof APPLICANT_SHIFT_PREFERENCES)[number]["key"];
export const applicantShiftLabel = (k: string): string =>
  APPLICANT_SHIFT_PREFERENCES.find((s) => s.key === k)?.label ?? k;
export const APPLICANT_SHIFT_KEYS = APPLICANT_SHIFT_PREFERENCES.map((s) => s.key) as [
  ApplicantShiftPreference,
  ...ApplicantShiftPreference[],
];

export const APPLICANT_EXPERIENCE_LEVELS = [
  "بدون خبرة (مبتدئ / خريج جديد)",
  "أقل من سنة",
  "١ – ٢ سنة",
  "٣ – ٥ سنوات",
  "أكثر من ٥ سنوات",
] as const;

/* ===== الوظائف الشاغرة (معرض التوظيف العام /apply) ===== */
/** أنواع التعاقد المعروضة في بطاقة الوظيفة. */
export const EMPLOYMENT_TYPES = [
  { key: "full_time", label: "دوام كامل" },
  { key: "part_time", label: "دوام جزئي" },
  { key: "contract", label: "عقد" },
  { key: "temporary", label: "مؤقّت" },
  { key: "internship", label: "تدريب" },
] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number]["key"];
export const employmentTypeLabel = (k: string): string => EMPLOYMENT_TYPES.find((t) => t.key === k)?.label ?? k;
export const EMPLOYMENT_TYPE_KEYS = EMPLOYMENT_TYPES.map((t) => t.key) as [EmploymentType, ...EmploymentType[]];

/**
 * لوحة ألوان لبطاقات الوظائف على المعرض العام — لكل قسم لون مميّز ثابت،
 * تُستعمل خلفيةً متدرّجة حين لا تُرفع صورة للوظيفة (مصدر حقيقة واحد بين الخادم والعميل).
 */
export const VACANCY_ACCENTS: Record<string, { from: string; to: string }> = {
  "الطباعة": { from: "#7c3aed", to: "#4f46e5" },
  "المبيعات والكاشير": { from: "#0ea5e9", to: "#2563eb" },
  "التصميم الجرافيكي": { from: "#ec4899", to: "#8b5cf6" },
  "المخزن": { from: "#f59e0b", to: "#d97706" },
  "المحاسبة": { from: "#10b981", to: "#059669" },
  "الإدارة": { from: "#64748b", to: "#334155" },
  "التوصيل": { from: "#ef4444", to: "#b91c1c" },
};
export const DEFAULT_VACANCY_ACCENT = { from: "#3f46d6", to: "#6366f1" } as const;
export const vacancyAccent = (department?: string | null): { from: string; to: string } =>
  (department && VACANCY_ACCENTS[department]) || DEFAULT_VACANCY_ACCENT;

/* ===== أجهزة الحضور — وجهة الاتصال (نطاق الرؤية المملوك، بدل المزوّد المدفوع) =====
 * الأجهزة تُوجَّه إلى هذا النطاق الفرعي في قائمة Server داخلها (Use domainNm=Yes)؛ استعمال نطاق
 * بدل IP خام يعني أن تغيّر عنوان الخادم يتطلّب تحديث DNS مرّة واحدة لا لمس كل جهاز.
 * ⚠️ يجب أن يشير سجلّ DNS لـhr.alarabiya.online إلى الـVPS، والمنفذ مفتوحاً على الجدار الناري. */
export const HR_FINGERPRINT_TARGET = { host: "hr.alarabiya.online", port: 7788, label: "خادم الرؤية العربية" } as const;

export const HR_DEVICE_PROTOCOLS = [
  { key: "AIFACE_WS", label: "بصمة وجه (AiFace/AI518)" },
  { key: "ZKTECO_PUSH", label: "ZKTeco وأشباهها" },
] as const;
export type HrDeviceProtocol = (typeof HR_DEVICE_PROTOCOLS)[number]["key"];
export const HR_DEVICE_PROTOCOL_LABELS: Record<string, string> = {
  AIFACE_WS: "بصمة وجه (AiFace/AI518)",
  ZKTECO_PUSH: "ZKTeco وأشباهها",
};

/* ===== الترقيات/إنهاء الخدمات ===== */
export const TERMINATION_TYPES = ["انتهاء عقد", "استقالة", "فصل", "تقاعد"] as const;

/* ===== دورة حياة السلف وجاهزية مسيّر الرواتب ===== */
export const ADVANCE_WORKFLOW_STEPS = [
  { step: 1, key: "REQUESTED", label: "1. طلب سلفة" },
  { step: 2, key: "APPROVED", label: "2. اعتماد الطلب" },
  { step: 3, key: "DISBURSED", label: "3. صرف نقدي (درج / خزينة)" },
] as const;

export function advanceWorkflowStepIndex(workflowStatus: string): 1 | 2 | 3 | 0 {
  if (workflowStatus === "PENDING" || workflowStatus === "PENDING_APPROVAL") return 1;
  if (workflowStatus === "APPROVED") return 2;
  if (workflowStatus === "ACTIVE" || workflowStatus === "SETTLED" || workflowStatus === "DISBURSED") return 3;
  return 0;
}

export type LoanCashBucket = "DRAWER" | "TREASURY";

export const CASH_BUCKET_LABELS: Readonly<Record<LoanCashBucket, string>> = {
  DRAWER: "درج ورديتي المفتوحة",
  TREASURY: "خزينة الفرع (صلاحية المالك)",
};

export function loanRequestStatusLabel(status: string): string {
  switch (status) {
    case "PENDING":
    case "PENDING_APPROVAL":
      return "بانتظار الاعتماد والصرف";
    case "APPROVED":
      return "معتمدة بانتظار الصرف";
    case "DISBURSED":
      return "مصروفة";
    case "REJECTED":
      return "مرفوضة";
    case "CANCELLED":
      return "ملغاة";
    default:
      return status;
  }
}

export function advanceSourceTypeLabel(sourceType: string): string {
  switch (sourceType) {
    case "INSTALLMENT_LOAN":
      return "قرض مقسّط";
    case "OTHER_DEDUCTION":
      return "ذمة أخرى";
    case "SALARY_ADVANCE":
      return "سلفة راتبية شهرية";
    default:
      return sourceType;
  }
}

export const EXPIRED_LOAN_REMEDIATION_ACTIONS = [
  "CANCEL",
  "REISSUE_CURRENT_PERIOD",
  "DISBURSE_LATE",
  "RECOVER_HANDED_CASH",
] as const;
export type ExpiredLoanRemediationAction = (typeof EXPIRED_LOAN_REMEDIATION_ACTIONS)[number];

export const EXPIRED_ADVANCE_REMEDIATION_OPTIONS: ReadonlyArray<{
  action: ExpiredLoanRemediationAction;
  label: string;
  description: string;
  ownerOnly: boolean;
}> = [
  {
    action: "CANCEL",
    label: "لم يُصرف نقداً — إلغاء الطلب نهائياً",
    description: "يُلغي الطلب المنتهي بلا أثر نقدي أو قيد محاسبي عندما لم يتسلم الموظف أي مبلغ.",
    ownerOnly: false,
  },
  {
    action: "REISSUE_CURRENT_PERIOD",
    label: "لم يُصرف — إلغاء القديم وإعادة الطلب للشهر الحالي",
    description: "يُلغي الطلب المنتهي ويُنشئ طلباً جديداً في الشهر الجاري وفق السعة الحالية للموظف.",
    ownerOnly: false,
  },
  {
    action: "DISBURSE_LATE",
    label: "صرف متأخر اليوم (درج أو خزينة) وتسوية في المسير القادم",
    description: "يصرف المبلغ نقداً اليوم بقيد وسند نظامي ويُدرجه ذمة قابلة للاستقطاع في المسير المفتوح.",
    ownerOnly: true,
  },
  {
    action: "RECOVER_HANDED_CASH",
    label: "صُرف نقداً للموظف مسبقاً — إثبات وتسوية كاستقطاع بالمسير القادم",
    description: "يثبت بإقرار المالك أن النقد سُلّم مسبقاً دون حركة خزينة/درج اليوم، ويُنشئ ذمة خصم بالمسير المفتوح.",
    ownerOnly: true,
  },
];

export interface PayrollPreflightPendingLoan {
  requestId: number;
  employeeId: number;
  employeeName: string;
  branchId: number;
  amount: string;
  status: "PENDING" | "APPROVED";
  payrollPeriod: string;
  receiptId: number | null;
  reason: string | null;
  createdAt: Date | string;
}

export interface PayrollPreflightPendingReceipt {
  receiptId: number;
  referenceNumber: string | null;
  voucherNumber: string | null;
  employeeId: number | null;
  employeeName: string | null;
  branchId: number;
  amount: string;
  createdAt: Date | string;
}

export interface PayrollPreflightPendingTermination {
  terminationId: number;
  employeeId: number;
  employeeName: string;
  lastDay: string;
}

export interface PayrollPreflightZeroAttendanceExempt {
  employeeId: number;
  employeeName: string;
  scheduledHours: string;
  absentDays: number;
}

export interface PayrollPreflightTerminatedInDraft {
  employeeId: number;
  employeeName: string;
  terminationDate: string | null;
}

export interface PayrollPreflightReadiness {
  period: string;
  pendingLoanRequests: PayrollPreflightPendingLoan[];
  pendingAdvanceReceipts: PayrollPreflightPendingReceipt[];
  pendingTerminations: PayrollPreflightPendingTermination[];
  zeroAttendanceExemptEmployees: PayrollPreflightZeroAttendanceExempt[];
  terminatedInDraftEmployees?: PayrollPreflightTerminatedInDraft[];
  hasBlockers: boolean;
}

export const PENALTY_TYPE_LABELS: Readonly<Record<string, string>> = {
  ATTENTION: "لفت نظر",
  WARNING: "إنذار أولي / نهائي",
  SALARY_DEDUCTION: "استقطاع من الراتب",
  SUSPENSION: "إيقاف مؤقت عن العمل",
  DISMISSAL: "فصل انضباطي (تاريخي)",
};

/* ===== عقد قسيمة الراتب الموحّد (PayslipDto — الخادم والعميل والطباعة) ===== */

export interface PayslipSpotBonusLine {
  id: number;
  decisionRef: string | null;
  reason: string;
  amount: string;
}

export interface PayslipPenaltyLine {
  penaltyId: number;
  decisionNumber: string;
  decisionDate: string | null;
  penaltyType: string | null;
  reason: string | null;
  amount: string;
  remainingAfter: string | null;
}

export interface PayslipAdvanceLine {
  advanceId: number;
  sourceType:
    | "SALARY_ADVANCE"
    | "INSTALLMENT_LOAN"
    | "OTHER_DEDUCTION"
    | "LEGACY_UNCLASSIFIED";
  label: string;
  voucherNumber: string | null;
  installmentsCount: number;
  installmentIndex: number | null;
  previousBalance: string;
  deductedNow: string;
  remainingBalance: string;
  carryoverAmount: string;
  carryoverNote: string | null;
}

export interface PayslipPriorDirectPayoutLine {
  kind: "SPOT_BONUS" | "LEAVE_ENCASHMENT";
  voucherNumber: string | null;
  referenceNumber: string | null;
  amount: string;
  reason: string;
  paidAt: string;
}

export type PayslipStatusKey =
  | "draft"
  | "approved"
  | "paid"
  | "settled_zero_net"
  | "reversed"
  | "cancelled";

export interface PayslipDto {
  runId: number;
  itemId: number;
  revisionNo: number;
  snapshotVersion: number;
  period: string;
  accrualDate: string | null;
  runStatus: "draft" | "approved" | "paid" | "cancelled";
  isReversed: boolean;
  statusKey: PayslipStatusKey;
  statusLabel: string;
  employeeId: number;
  employeeName: string;
  branchId: number | null;
  branchName: string | null;
  department: string | null;
  jobTitle: string | null;
  payType: "monthly" | "hourly";
  payTypeLabel: string;
  contractSalary: string;
  contractAllowances: string;
  workedHours: string | null;
  workedDays: number | null;
  scheduledDays: number | null;
  overtimeHours: string | null;

  baseEarned: string;
  allowancesEarned: string;
  overtimeAmount: string;
  spotBonusAmount: string;
  spotBonusLines: PayslipSpotBonusLine[];
  leaveEncashmentAmount: string;
  commissionAmount: string;
  grossEarnedTotal: string;

  leaveDeductionAmount: string;
  suspensionDeductionAmount: string;
  manualWageReductionAmount: string;
  socialSecurityEmployee: string;
  socialSecurityEmployeeRate: string | null;
  incomeTax: string;
  penaltyDeductionAmount: string;
  penaltyDeductionKnown: boolean;
  penaltyLines: PayslipPenaltyLine[];
  advanceDeductionAmount: string;
  advanceLines: PayslipAdvanceLine[];
  totalDeductionsAndAdvances: string;

  accountingNet: string;
  cashRoundingDiff: string;
  netPaidAmount: string;
  tafqitWords: string;
  paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null;
  cashBucket: "TREASURY" | "DRAWER" | null;
  paymentReference: string | null;
  receiptId: number | null;
  paidAt: string | null;
  settledZeroNetAt: string | null;
  settledByAdvancesFully: boolean;
  note: string | null;

  priorDirectPayouts: PayslipPriorDirectPayoutLine[];
}




