/**
 * zakatSadaqahTerms — القاموس الموحّد لمصطلحات منظومة الزكاة والصدقة الجارية.
 *
 * يتبع البنية الثلاثية الحاكمة في المستودع (`Term` من `./terms`):
 *  - `compact`: للشارات ورؤوس الجداول (<14px) — بلا أي تشكيل (يحرسه `check:tashkeel`).
 *  - `prose`: للعناوين والفقرات التوضيحية — بتشكيل عربي واضح وسليم.
 *  - `tooltip`: للشرح التشغيلي المباشر عند التحويم (>= 20 محرفاً).
 *  - صفر إيموجي في كافة النصوص (يحرسه `check:emoji`).
 */
import type { Term } from "./terms";

/**
 * الشهر والتاريخ الرسميان لبدء سريان منظومة الصدقة الجارية التلقائية (2026-11-01 فصاعداً).
 * تُحتسب فقط الفواتير الصادرة اعتباراً من 2026-11-01 متى اكتمل بيعها وتحصيلها وتوريدها،
 * وتُستبعد كلياً أي فاتورة أُصدرت قبل 2026-11-01 حتى لو حُصّلت لاحقاً.
 */
export const SADAQAH_EFFECTIVE_START_MONTH = "2026-11";
export const SADAQAH_EFFECTIVE_START_DATE = "2026-11-01";

/**
 * جدولة حول الزكاة السنوية المعتمدة للشركة:
 * - موعد الاستحقاق والصرف السنوي الثابت: شهر 10 الميلادي (تشرين الأول / أكتوبر) من كل سنة.
 * - أول دورة حول سنوي مجدولة بعد انطلاق المنظومة (2026-11): شهر 10 لعام 2027 (2027-10)، ثم سنوياً كل شهر 10.
 * - التقويم والنسبة الشرعية الافتراضية: السنة الميلادية (GREGORIAN — 2.5775%) وفق المذهب السني ومعيار AAOIFI (35) جبراً لفارق أيام السنة الشمسية.
 */
export const ZAKAT_ANNUAL_DUE_MONTH = 10;
export const ZAKAT_EFFECTIVE_FIRST_DUE_YEAR = 2027;
export const ZAKAT_DEFAULT_CALENDAR_TYPE: ZakatCalendarType = "GREGORIAN";

export const CHARITY_PAYMENT_METHODS = ["CASH", "TRANSFER", "CARD", "WALLET"] as const;
export type CharityPaymentMethodCode = (typeof CHARITY_PAYMENT_METHODS)[number];

export const CHARITY_PAYMENT_METHOD_TERMS: Record<CharityPaymentMethodCode, Term> = {
  CASH: {
    compact: "نقدي",
    prose: "صرفٌ نقديّ من الخزينة",
    tooltip: "صرف نقدي موثق بسند صرف رسمي من الخزينة المركزية أو خزينة الفرع.",
  },
  TRANSFER: {
    compact: "حوالة مصرفية",
    prose: "حوالةٌ مصرفيّة موثّقة",
    tooltip: "تحويل مصرفي مباشر مقترن برقم إشعار الحوالة للمطابقة البنكية.",
  },
  CARD: {
    compact: "بطاقة مصرفية",
    prose: "دفعٌ ببطاقةٍ مصرفيّة",
    tooltip: "سداد عبر بطاقة الدفع المصرفية الخاصة بالمؤسسة مع رقم العملية المرجعي.",
  },
  WALLET: {
    compact: "محفظة الكترونية",
    prose: "دفعٌ عبر محفظةٍ إلكترونيّة",
    tooltip: "صرف عبر المحافظ الإلكترونية المعتمدة مع توثيق رقم الحركة المرجعي.",
  },
};

export const SADAQAH_DEDUCTION_MODES = ["PROFIT_PERCENTAGE", "FIXED_AMOUNT"] as const;
export type SadaqahDeductionMode = (typeof SADAQAH_DEDUCTION_MODES)[number];

export const SADAQAH_MODE_TERMS: Record<SadaqahDeductionMode, Term> = {
  PROFIT_PERCENTAGE: {
    compact: "نسبة من الربح",
    prose: "نسبةٌ مئويّة من صافي ربح الفاتورة",
    tooltip: "اقتطاع نسبة مئوية محددة من صافي ربح الفاتورة المحقق فقط، ويبقى باقي الربح كاملاً للشركة بلا أي احتمال خسارة.",
  },
  FIXED_AMOUNT: {
    compact: "مبلغ ثابت",
    prose: "مبلغٌ مقطوع محميٌّ بالربح",
    tooltip: "اقتطاع مبلغ ثابت لكل فاتورة مؤهلة، بشرط أن يكون ربح الفاتورة أكبر من المبلغ الثابت وإلا أُعفيت الفاتورة تلقائياً.",
  },
};

export const SADAQAH_ALLOCATION_STATUSES = [
  "ELIGIBLE_ACCRUED",
  "PROTECTED_ZERO",
  "BELOW_THRESHOLD",
  "NOT_COMPLETED",
  "RETURNED_DROPPED",
  "INACTIVE_RULE",
] as const;
export type SadaqahAllocationStatus = (typeof SADAQAH_ALLOCATION_STATUSES)[number];

export const SADAQAH_ALLOCATION_STATUS_TERMS: Record<SadaqahAllocationStatus, Term> = {
  ELIGIBLE_ACCRUED: {
    compact: "مستحقة بالصندوق",
    prose: "مُستحقّةٌ في صندوق الصدقة",
    tooltip: "فاتورة تامة البيع والتسليم تجاوزت الحد المحدد وحققت ربحاً كافياً فدخلت حصتها في صندوق الصدقة الشهري.",
  },
  PROTECTED_ZERO: {
    compact: "معفاة بحماية الربح",
    prose: "مُعفاةٌ بصِمام حماية الربح",
    tooltip: "لم يُقتطع شيء من هذه الفاتورة لأن ربحها الصافي مساوٍ أو أقل من مبلغ الصدقة المحدد، صوناً للربح ومنعاً للخسارة.",
  },
  BELOW_THRESHOLD: {
    compact: "دون حد الاستقطاع",
    prose: "دونَ الحدِّ الأدنى للاستقطاع",
    tooltip: "صافي قيمة مبيعات الفاتورة لم يتجاوز المبلغ الأدنى المشروط في قاعدة الصدقة النشطة.",
  },
  NOT_COMPLETED: {
    compact: "غير تامة البيع",
    prose: "غيرُ تامّة البيع أو التّسليم بعد",
    tooltip: "فاتورة آجلة لم تُسدّد بالكامل أو إرسالية توصيل لا تزال بالطريق؛ لا تُحتسب صدقتها حتى يكتمل البيع والتحصيل.",
  },
  RETURNED_DROPPED: {
    compact: "سقطت بعودة الطلب",
    prose: "سقطت بعودة الفاتورة أو الطّلب",
    tooltip: "أُلغيت الفاتورة أو عاد الطلب بالمرتجع فسقط استقطاع الصدقة عنها وعاد للصندوق تلقائياً.",
  },
  INACTIVE_RULE: {
    compact: "القاعدة متوقفة",
    prose: "قاعدةُ الصّدقة متوقّفة وقت البيع",
    tooltip: "صدرت الفاتورة بينما كانت قاعدة الاستقطاع التلقائي متوقفة أو مقصورة على فرع آخر.",
  },
};

export const SADAQAH_RUN_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "DISBURSED",
] as const;
export type SadaqahRunStatus = (typeof SADAQAH_RUN_STATUSES)[number];

export const SADAQAH_RUN_STATUS_TERMS: Record<SadaqahRunStatus, Term> = {
  DRAFT: {
    compact: "مسودة احتساب",
    prose: "مُسوّدةُ احتسابٍ شهريّ",
    tooltip: "كشف مبدئي لصدقات الشهر المتجمعة بعد مقاصة المرتجعات المرحّلة، جاهز للمراجعة والاعتماد.",
  },
  PENDING_APPROVAL: {
    compact: "بانتظار الاعتماد",
    prose: "بانتظار اعتماد المُراجع المستقلّ",
    tooltip: "رُفع مسيّر الصدقة الشهري للاعتماد وفق فصل المهام قبل إصدار سند الصرف المالي.",
  },
  APPROVED: {
    compact: "معتمدة للصرف",
    prose: "مُعتمَدةٌ وجاهزةٌ للصّرف",
    tooltip: "اعتُمد مبلغ الصدقة الصافي للشهر وأصبح جاهزاً للصرف النقدي أو المصرفي للمستحقين.",
  },
  DISBURSED: {
    compact: "مصروفة بالكامل",
    prose: "مَصروفةٌ ومُبرّأةُ الذّمّة بالكامل",
    tooltip: "تم إخراج كامل صدقة الشهر بسندات صرف معتمدة وانخفض التزام صندوق الصدقة عن هذا الشهر إلى الصفر.",
  },
};

export const ZAKAT_CALENDAR_TYPES = ["HIJRI", "GREGORIAN"] as const;
export type ZakatCalendarType = (typeof ZAKAT_CALENDAR_TYPES)[number];

export const ZAKAT_CALENDAR_TERMS: Record<ZakatCalendarType, Term> = {
  HIJRI: {
    compact: "حول هجري (2.5%)",
    prose: "حَولٌ قمريٌّ هجريّ (٢٫٥٪ — ربع العُشر)",
    tooltip: "احتساب الزكاة السنوية على أساس الحول القمري (354 يوماً) بالنسبة الشرعية الأصلية 2.5% من صافي الوعاء الزكوي.",
  },
  GREGORIAN: {
    compact: "سنة ميلادية (2.5775%)",
    prose: "سنةٌ ماليّة ميلاديّة (٢٫٥٧٧٥٪ معيار أيوفي)",
    tooltip: "احتساب الزكاة متوافقاً مع السنة المالية للشركة (365/366 يوماً) بنسبة 2.5775% تعويضاً لفرق أيام السنة الشمسية وفق معيار AAOIFI.",
  },
};

export const ZAKAT_INVENTORY_VALUATION_MODES = ["SELLING_PRICE", "WAVG_COST"] as const;
export type ZakatInventoryValuationMode = (typeof ZAKAT_INVENTORY_VALUATION_MODES)[number];

export const ZAKAT_VALUATION_TERMS: Record<ZakatInventoryValuationMode, Term> = {
  SELLING_PRICE: {
    compact: "سعر البيع السائد",
    prose: "التّقويمُ بسعر البيع السّائد وقت الحول",
    tooltip: "الأصل الشرعي في تقويم عروض التجارة المملوكة يوم وجوب الزكاة؛ هو الخيار الافتراضي ويمكن تبديله قبل الاعتماد.",
  },
  WAVG_COST: {
    compact: "متوسط التكلفة المرجح",
    prose: "التّقويمُ بمتوسّط التّكلفة المرجّح (WAVG)",
    tooltip: "تقويم البضاعة المملوكة بسعر التكلفة الدفترية المرجحة؛ متاح للتبديل والمقارنة قبل اعتماد شهادة الزكاة.",
  },
};

export const ZAKAT_ASSESSMENT_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "PARTIALLY_PAID",
  "PAID",
  "VOID",
] as const;
export type ZakatAssessmentStatus = (typeof ZAKAT_ASSESSMENT_STATUSES)[number];

export const ZAKAT_ASSESSMENT_STATUS_TERMS: Record<ZakatAssessmentStatus, Term> = {
  DRAFT: {
    compact: "مسودة شهادة",
    prose: "مُسوّدةُ شهادة زكاة قابلة للتعديل",
    tooltip: "ورقة عمل زكوية يمكن تبديل تقييم المخزون أو مراجعة بنودها قبل الاعتماد النهائي.",
  },
  PENDING_APPROVAL: {
    compact: "بانتظار الاعتماد",
    prose: "بانتظار اعتماد المالك أو المُراجع",
    tooltip: "شهادة زكاة مرفوعة للاعتماد النهائي قبل إثبات قيد الاستحقاق على حقوق الملكية.",
  },
  APPROVED: {
    compact: "معتمدة من حقوق الملكية",
    prose: "مُعتمَدةٌ ومُحمَّلة على حقوق الملكيّة",
    tooltip: "اعتُمدت الشهادة وخُصم مبلغ الزكاة تلقائياً من حقوق الملكية إلى حساب مخصص الزكاة المستحقة بانتظار السداد.",
  },
  PARTIALLY_PAID: {
    compact: "مسددة جزئيا",
    prose: "مُسدَّدةٌ جُزئيّاً على دفعات",
    tooltip: "صُرف جزء من فريضة الزكاة المعتمدة بسندات رسمية وبقي الرصيد المتبقي قائماً في مخصص الزكاة المستحقة.",
  },
  PAID: {
    compact: "مؤداة بالكامل",
    prose: "مُؤدّاةٌ ومُبرّأةُ الذّمّة بالكامل",
    tooltip: "تم إخراج كامل فريضة الزكاة المعتمدة بسندات صرف موثقة وأصبح رصيد مخصص الزكاة لهذه الشهادة صفراً.",
  },
  VOID: {
    compact: "مبطلة",
    prose: "مُبطَلةٌ بقرار المالك قبل الصرف",
    tooltip: "أُبطلت الشهادة قبل صرف أي دفعة وعُكس قيد استحقاق حقوق الملكية المرتبط بها ذرياً.",
  },
};

export const CHARITY_BENEFICIARY_CATEGORIES = [
  "POOR_FAMILIES",
  "ORPHANS",
  "STUDENTS",
  "PATIENTS",
  "CHARITY_ORG",
  "PUBLIC_RELIEF",
  "OTHER",
] as const;
export type CharityBeneficiaryCategory = (typeof CHARITY_BENEFICIARY_CATEGORIES)[number];

export const CHARITY_BENEFICIARY_TERMS: Record<CharityBeneficiaryCategory, Term> = {
  POOR_FAMILIES: {
    compact: "عوائل متعففة",
    prose: "الفقراء والمساكين والعوائل المتعفّفة",
    tooltip: "أسر وأفراد مستحقون للدعم الشهري أو الموسمي من أموال الزكاة والصدقات.",
  },
  ORPHANS: {
    compact: "كفالة ايتام",
    prose: "رعايةُ وكفالةُ الأيتام",
    tooltip: "برامج إعالة الأيتام وأسرهم وتوفير مستلزماتهم المعيشية والدراسية.",
  },
  STUDENTS: {
    compact: "طلبة علم",
    prose: "دعمُ طلبة العلم والقرطاسيّة الخيريّة",
    tooltip: "مساعدة الطلبة المعسرين وتوفير احتياجاتهم الدراسية والعلمية.",
  },
  PATIENTS: {
    compact: "علاج مرضى",
    prose: "علاجُ المرضى والعمليّات الطّارئة",
    tooltip: "المساهمة في نفقات الأدوية والعمليات الجراحية لغير القادرين.",
  },
  CHARITY_ORG: {
    compact: "مؤسسة خيرية",
    prose: "مؤسّسةٌ أو جمعيّة خيريّة موثوقة",
    tooltip: "جهة خيرية رسمية تتولى إيصال الزكاة أو الصدقة لمصارفها الشرعية المعتمدة.",
  },
  PUBLIC_RELIEF: {
    compact: "اغاثة وتكافل عام",
    prose: "مبادراتُ الإغاثة والتّكافل المجتمعيّ",
    tooltip: "أعمال البر العامة وسقيا الماء وإطعام الطعام وإغاثة المتضررين (من أموال الصدقة).",
  },
  OTHER: {
    compact: "مصرف خيري اخر",
    prose: "مَصرفٌ خيريٌّ آخر",
    tooltip: "جهة استحقاق أخرى موثقة ضمن ضوابط الصرف المعتمدة لدى إدارة الشركة.",
  },
};

export const ZAKAT_EQUITY_SOURCE_ROLES = ["RETAINED_EARNINGS", "OWNER_CURRENT"] as const;
export type ZakatEquitySourceRole = (typeof ZAKAT_EQUITY_SOURCE_ROLES)[number];

export const ZAKAT_EQUITY_SOURCE_TERMS: Record<ZakatEquitySourceRole, Term> = {
  RETAINED_EARNINGS: {
    compact: "الارباح المحتجزة",
    prose: "الأرباحُ المُحتجَزة (حقوق الملكيّة)",
    tooltip: "خصم فريضة الزكاة تلقائياً من الفائض المتراكم والأرباح المحتجزة للشركة دون مساس بصافي الربح التشغيلي.",
  },
  OWNER_CURRENT: {
    compact: "جاري المالك",
    prose: "الحسابُ الجاري للمالك (حقوق الملكيّة)",
    tooltip: "خصم فريضة الزكاة تلقائياً على الحساب الجاري للمالك ضمن حقوق الملكية دون تحميلها كمصروف تشغيلي.",
  },
};

export const ZAKAT_SADAQAH_UI_TERMS = {
  HUB_TITLE: {
    compact: "الزكاة والصدقة",
    prose: "منظومة الزكاة والصدقة الجارية",
    tooltip: "محطة موحدة لإدارة استقطاعات الصدقة التلقائية المحمية بالربح وصرفها نهاية كل شهر بدءاً من 2026-11، واحتساب زكاة رأس المال السنوية.",
  },
  PROFIT_GUARD_BADGE: {
    compact: "حماية الربح فعالة",
    prose: "صِمامُ حماية الرّبح مُفعَّلٌ افتراضيّاً",
    tooltip: "يمنع خروج أي صدقة إذا كانت ستستغرق كامل ربح الفاتورة أو تحول الفاتورة إلى خسارة.",
  },
  COMPLETED_SALES_GATE: {
    compact: "الفواتير التامة فقط",
    prose: "يُحتسَب على الفواتير التّامّة البيع فقط",
    tooltip: "لا تدخل الفاتورة صندوق الصدقة إلا بعد تمام سدادها وتسليمها، وتسقط حصتها تلقائياً إذا عادت الفاتورة أو الطلب.",
  },
  CARRYOVER_BALANCE: {
    compact: "رصيد مسترد مرحل",
    prose: "رصيدٌ مستردٌّ مُرحَّل للمقاصّة",
    tooltip: "صدقة سبق صرفها في شهر سابق عن فاتورة عادت لاحقاً بالمرتجع؛ تُخصم تلقائياً من مسيّر الشهر الحالي.",
  },
} as const satisfies Record<string, Term>;

export function sadaqahModeCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return SADAQAH_MODE_TERMS[v as SadaqahDeductionMode]?.compact ?? v;
}

export function sadaqahAllocationStatusCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return SADAQAH_ALLOCATION_STATUS_TERMS[v as SadaqahAllocationStatus]?.compact ?? v;
}

export function sadaqahRunStatusCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return SADAQAH_RUN_STATUS_TERMS[v as SadaqahRunStatus]?.compact ?? v;
}

export function zakatCalendarCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return ZAKAT_CALENDAR_TERMS[v as ZakatCalendarType]?.compact ?? v;
}

export function zakatValuationCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return ZAKAT_VALUATION_TERMS[v as ZakatInventoryValuationMode]?.compact ?? v;
}

export function zakatAssessmentStatusCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return ZAKAT_ASSESSMENT_STATUS_TERMS[v as ZakatAssessmentStatus]?.compact ?? v;
}

export function charityBeneficiaryCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return CHARITY_BENEFICIARY_TERMS[v as CharityBeneficiaryCategory]?.compact ?? v;
}

export function zakatEquitySourceCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return ZAKAT_EQUITY_SOURCE_TERMS[v as ZakatEquitySourceRole]?.compact ?? v;
}

export function charityPaymentMethodCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return CHARITY_PAYMENT_METHOD_TERMS[v as CharityPaymentMethodCode]?.compact ?? v;
}

const IRAQI_MONTH_NAMES: Record<number, string> = {
  1: "كانون الثاني",
  2: "شباط",
  3: "آذار",
  4: "نيسان",
  5: "أيار",
  6: "حزيران",
  7: "تموز",
  8: "آب",
  9: "أيلول",
  10: "تشرين الأول",
  11: "تشرين الثاني",
  12: "كانون الأول",
};

export function formatSadaqahMonthAr(ym: string | null | undefined): string {
  if (!ym || !/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return ym ?? "—";
  const [y, mStr] = ym.split("-");
  const m = parseInt(mStr!, 10);
  const name = IRAQI_MONTH_NAMES[m] ?? mStr;
  return `${name} (${mStr}) ${y}`;
}

export function monthDisbursementDueDate(ym: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return ym;
  const [y, m] = ym.split("-").map((x) => parseInt(x, 10));
  const lastDay = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return `${ym}-${String(lastDay).padStart(2, "0")}`;
}

export const ZAKAT_CYCLE_STATES = [
  "UPCOMING",
  "REMINDER_SOON",
  "DUE_NOW",
  "OVERDUE",
  "SETTLED_FOR_YEAR",
] as const;
export type ZakatCycleState = (typeof ZAKAT_CYCLE_STATES)[number];

export const ZAKAT_CYCLE_STATE_TERMS: Record<ZakatCycleState, Term> = {
  UPCOMING: {
    compact: "مجدولة لشهر 10",
    prose: "مُجدوَلةٌ لشهر تشرين الأوّل (١٠) السّنويّ",
    tooltip: "لم يحل شهر استحقاق وصرف الزكاة السنوية (شهر 10 الميلادي) بعد، وسيصدر تذكير آلي عند اقترابه.",
  },
  REMINDER_SOON: {
    compact: "تستحق الشهر القادم",
    prose: "اقتربَ موعدُ الزّكاة السّنويّة (شهر ١٠)",
    tooltip: "تذكير تحضيري بقرب حلول شهر تشرين الأول (شهر 10 الميلادي) لتجهيز جرد المخزون ومراجعة الذمم.",
  },
  DUE_NOW: {
    compact: "مستحقة الصرف بشهر 10",
    prose: "حلَّ موعدُ احتساب وصرف الزّكاة السّنويّة",
    tooltip: "نحن في شهر الاستحقاق السنوي للزكاة (شهر 10 الميلادي)؛ يلزم اعتماد شهادة الحول وصرفها لمستحقيها الشرعيين.",
  },
  OVERDUE: {
    compact: "متاخرة عن شهر 10",
    prose: "مُتأخِّرةٌ عن موعد الصّرف السّنويّ (شهر ١٠)",
    tooltip: "انقضى شهر 10 الميلادي دون إتمام اعتماد وصرف شهادة الزكاة السنوية لتلك الدورة؛ تجب المبادرة لإبراء الذمة.",
  },
  SETTLED_FOR_YEAR: {
    compact: "مؤداة لهذا الحول",
    prose: "أُدِّيَت زكاةُ هذا الحول السّنويّ بالكامل",
    tooltip: "اكتمل احتساب واعتماد وصرف فريضة الزكاة السنوية للدورة الحالية، وتجدول التذكير القادم لشهر 10 من العام التالي.",
  },
};

export function zakatCycleStateCompact(v: string | null | undefined): string {
  if (!v) return "—";
  return ZAKAT_CYCLE_STATE_TERMS[v as ZakatCycleState]?.compact ?? v;
}

export interface ZakatAssessmentCycleSummaryInput {
  id: number;
  assessmentNumber: string;
  asOfDate: string;
  status: ZakatAssessmentStatus;
  zakatDueAmount: string;
  paidAmount: string;
}

export interface AnnualZakatCycleStatus {
  cycleYear: number;
  dueMonth: string;
  dueStartDate: string;
  dueEndDate: string;
  nextDueMonth: string;
  nextDueEndDate: string;
  cycleState: ZakatCycleState;
  defaultCalendarType: ZakatCalendarType;
  defaultRatePercent: string;
  cycleAssessmentId: number | null;
  cycleAssessmentNumber: string | null;
  cycleAssessmentStatus: ZakatAssessmentStatus | null;
}

export function extractZakatAssessmentCycleYear(
  assessmentNumber: string | null | undefined,
  asOfDate: string,
): number {
  const m = /^ZK-(\d{4})-/.exec(assessmentNumber ?? "");
  if (m?.[1]) {
    const parsed = parseInt(m[1], 10);
    if (Number.isFinite(parsed) && parsed >= 2000) return parsed;
  }
  const fallback = parseInt(asOfDate.slice(0, 4), 10);
  return Number.isFinite(fallback) ? fallback : ZAKAT_EFFECTIVE_FIRST_DUE_YEAR;
}

export function resolveTargetZakatCycleYear(
  todayDateStr: string,
  assessments: ReadonlyArray<
    Pick<ZakatAssessmentCycleSummaryInput, "assessmentNumber" | "asOfDate" | "status">
  >,
): number {
  const curY = parseInt(todayDateStr.slice(0, 4), 10);
  const curM = parseInt(todayDateStr.slice(5, 7), 10);
  if (!Number.isFinite(curY) || !Number.isFinite(curM)) {
    return ZAKAT_EFFECTIVE_FIRST_DUE_YEAR;
  }

  const paidYears = new Set<number>();
  for (const a of assessments) {
    if (a.status === "PAID") {
      paidYears.add(extractZakatAssessmentCycleYear(a.assessmentNumber, a.asOfDate));
    }
  }

  // إذا وُجدت سنة زكوية مستحقة سابقاً (>= 2027 وحلّ شهر 10 لها) ولم تُسدّد بالكامل بعد، تبقى هي الدورة المستهدفة أولاً
  const latestDueYear =
    curM >= ZAKAT_ANNUAL_DUE_MONTH ? curY : curY - 1;
  for (let y = ZAKAT_EFFECTIVE_FIRST_DUE_YEAR; y <= latestDueYear; y += 1) {
    if (!paidYears.has(y)) {
      return y;
    }
  }

  // إذا سُدّدت كافة الدورات السنوية السابقة المستحقة، تُنسب أي شهادة جديدة لسنة تاريخ جردها الفعلي (curY)؛
  // وبذلك تُرفض أي محاولة لتكرار الزكاة في نفس العام بينما يُسمح بتعجيل عام قادم عند دخول سنته أو إصدار شهادة اختيارية مبكرة في 2026 دون استهلاك دورة 2027-10.
  return curY;
}

export function computeAnnualZakatCycleStatus(params: {
  todayDateStr: string;
  assessments: ReadonlyArray<ZakatAssessmentCycleSummaryInput>;
}): AnnualZakatCycleStatus {
  const { todayDateStr, assessments } = params;
  const curY = parseInt(todayDateStr.slice(0, 4), 10);
  const curM = parseInt(todayDateStr.slice(5, 7), 10);
  const dueM = String(ZAKAT_ANNUAL_DUE_MONTH).padStart(2, "0");

  const byYear = new Map<number, ZakatAssessmentCycleSummaryInput>();
  const statusRank: Record<ZakatAssessmentStatus, number> = {
    PAID: 5,
    PARTIALLY_PAID: 4,
    APPROVED: 3,
    PENDING_APPROVAL: 2,
    DRAFT: 1,
    VOID: 0,
  };
  for (const a of assessments) {
    if (a.status === "VOID") continue;
    const y = extractZakatAssessmentCycleYear(a.assessmentNumber, a.asOfDate);
    const prev = byYear.get(y);
    if (!prev || statusRank[a.status] > statusRank[prev.status]) {
      byYear.set(y, a);
    }
  }

  const latestDueCandidateYear =
    curM >= ZAKAT_ANNUAL_DUE_MONTH ? curY : curY - 1;
  let overdueOrActiveYear: number | null = null;
  for (let y = ZAKAT_EFFECTIVE_FIRST_DUE_YEAR; y <= latestDueCandidateYear; y += 1) {
    const cert = byYear.get(y);
    if (!cert || cert.status !== "PAID") {
      overdueOrActiveYear = y;
      break;
    }
  }

  let cycleYear: number;
  let cycleState: ZakatCycleState;

  if (overdueOrActiveYear != null) {
    cycleYear = overdueOrActiveYear;
    const dueEnd = monthDisbursementDueDate(`${cycleYear}-${dueM}`);
    cycleState = todayDateStr > dueEnd ? "OVERDUE" : "DUE_NOW";
  } else if (
    curY >= ZAKAT_EFFECTIVE_FIRST_DUE_YEAR &&
    byYear.get(curY)?.status === "PAID"
  ) {
    cycleYear = curY;
    cycleState = "SETTLED_FOR_YEAR";
  } else {
    cycleYear = Math.max(ZAKAT_EFFECTIVE_FIRST_DUE_YEAR, curY);
    cycleState =
      curY === cycleYear && curM === ZAKAT_ANNUAL_DUE_MONTH - 1
        ? "REMINDER_SOON"
        : "UPCOMING";
  }

  const dueMonth = `${cycleYear}-${dueM}`;
  const dueStartDate = `${dueMonth}-01`;
  const dueEndDate = monthDisbursementDueDate(dueMonth);
  const nextYear =
    cycleState === "SETTLED_FOR_YEAR" ? cycleYear + 1 : cycleYear;
  const nextDueMonth = `${nextYear}-${dueM}`;
  const nextDueEndDate = monthDisbursementDueDate(nextDueMonth);
  const matched = byYear.get(cycleYear) ?? null;

  return {
    cycleYear,
    dueMonth,
    dueStartDate,
    dueEndDate,
    nextDueMonth,
    nextDueEndDate,
    cycleState,
    defaultCalendarType: ZAKAT_DEFAULT_CALENDAR_TYPE,
    defaultRatePercent: "2.5775",
    cycleAssessmentId: matched ? matched.id : null,
    cycleAssessmentNumber: matched ? matched.assessmentNumber : null,
    cycleAssessmentStatus: matched ? matched.status : null,
  };
}

export function buildValidSadaqahMonths(
  activeOrCurrentYm?: string,
): Array<{ value: string; label: string }> {
  const startParts = SADAQAH_EFFECTIVE_START_MONTH.split("-").map((x) =>
    parseInt(x, 10),
  );
  const nowIso = new Date().toISOString().slice(0, 7);
  const maxRef =
    activeOrCurrentYm && activeOrCurrentYm > nowIso ? activeOrCurrentYm : nowIso;
  const [endY, endM] = maxRef.split("-").map((x) => parseInt(x, 10));
  // نضيف شهراً قادماً واحداً لإتاحة معاينة الشهر التالي عند الترحيل
  const limitDate = new Date(Date.UTC(endY!, endM!, 1));
  const cursor = new Date(Date.UTC(startParts[0]!, startParts[1]! - 1, 1));
  const list: Array<{ value: string; label: string }> = [];
  while (cursor.getTime() <= limitDate.getTime() && list.length < 60) {
    const y = cursor.getUTCFullYear();
    const m = cursor.getUTCMonth() + 1;
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    const suffix = ym === SADAQAH_EFFECTIVE_START_MONTH ? " — بدء المنظومة" : "";
    list.push({
      value: ym,
      label: `${formatSadaqahMonthAr(ym)}${suffix}`,
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return list.reverse();
}
