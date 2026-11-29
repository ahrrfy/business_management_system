import { describe, expect, it } from "vitest";
import {
  CHARITY_BENEFICIARY_CATEGORIES,
  CHARITY_BENEFICIARY_TERMS,
  CHARITY_PAYMENT_METHODS,
  CHARITY_PAYMENT_METHOD_TERMS,
  SADAQAH_ALLOCATION_STATUSES,
  SADAQAH_ALLOCATION_STATUS_TERMS,
  SADAQAH_DEDUCTION_MODES,
  SADAQAH_EFFECTIVE_START_DATE,
  SADAQAH_EFFECTIVE_START_MONTH,
  SADAQAH_MODE_TERMS,
  SADAQAH_RUN_STATUSES,
  SADAQAH_RUN_STATUS_TERMS,
  ZAKAT_ANNUAL_DUE_MONTH,
  ZAKAT_ASSESSMENT_STATUSES,
  ZAKAT_ASSESSMENT_STATUS_TERMS,
  ZAKAT_CALENDAR_TERMS,
  ZAKAT_CALENDAR_TYPES,
  ZAKAT_CYCLE_STATES,
  ZAKAT_CYCLE_STATE_TERMS,
  ZAKAT_DEFAULT_CALENDAR_TYPE,
  ZAKAT_EFFECTIVE_FIRST_DUE_YEAR,
  ZAKAT_EQUITY_SOURCE_ROLES,
  ZAKAT_EQUITY_SOURCE_TERMS,
  ZAKAT_INVENTORY_VALUATION_MODES,
  ZAKAT_VALUATION_TERMS,
  ZAKAT_SADAQAH_UI_TERMS,
  buildValidSadaqahMonths,
  charityPaymentMethodCompact,
  computeAnnualZakatCycleStatus,
  monthDisbursementDueDate,
  resolveTargetZakatCycleYear,
  sadaqahAllocationStatusCompact,
  sadaqahModeCompact,
  zakatAssessmentStatusCompact,
  zakatCycleStateCompact,
  zakatValuationCompact,
} from "../zakatSadaqahTerms";
import type { Term } from "../terms";

const TASHKEEL_RE = /[\u064B-\u0652\u0653-\u065F\u0670]/;
const EMOJI_RE = new RegExp("\\p{Extended_Pictographic}", "u");

const DICTS: { name: string; keys: readonly string[]; terms: Record<string, Term> }[] = [
  { name: "نمط استقطاع الصدقة", keys: SADAQAH_DEDUCTION_MODES, terms: SADAQAH_MODE_TERMS },
  { name: "حالة تخصيص الفاتورة", keys: SADAQAH_ALLOCATION_STATUSES, terms: SADAQAH_ALLOCATION_STATUS_TERMS },
  { name: "حالة مسير الصدقة", keys: SADAQAH_RUN_STATUSES, terms: SADAQAH_RUN_STATUS_TERMS },
  { name: "تقويم حول الزكاة", keys: ZAKAT_CALENDAR_TYPES, terms: ZAKAT_CALENDAR_TERMS },
  { name: "تقييم مخزون الزكاة", keys: ZAKAT_INVENTORY_VALUATION_MODES, terms: ZAKAT_VALUATION_TERMS },
  { name: "حالة شهادة الزكاة", keys: ZAKAT_ASSESSMENT_STATUSES, terms: ZAKAT_ASSESSMENT_STATUS_TERMS },
  { name: "فئات جهات الصرف", keys: CHARITY_BENEFICIARY_CATEGORIES, terms: CHARITY_BENEFICIARY_TERMS },
  { name: "وسائل الصرف الخيري", keys: CHARITY_PAYMENT_METHODS, terms: CHARITY_PAYMENT_METHOD_TERMS },
  { name: "مصدر حقوق الملكية للزكاة", keys: ZAKAT_EQUITY_SOURCE_ROLES, terms: ZAKAT_EQUITY_SOURCE_TERMS },
  { name: "حالة دورة الحول السنوي للزكاة", keys: ZAKAT_CYCLE_STATES, terms: ZAKAT_CYCLE_STATE_TERMS },
];

describe("قاموس مصطلحات الزكاة والصدقة الموحد", () => {
  it.each(DICTS)("$name: كل مفتاح يملك compact + prose + tooltip غنياً وبلا إيموجي", ({ keys, terms }) => {
    expect(Object.keys(terms).sort()).toEqual([...keys].sort());
    const compacts = keys.map((k) => terms[k].compact);
    expect(new Set(compacts).size).toBe(compacts.length);

    for (const [key, val] of Object.entries(terms)) {
      expect(val.compact.trim(), `compact لـ ${key}`).not.toBe("");
      expect(val.prose.trim(), `prose لـ ${key}`).not.toBe("");
      expect(val.tooltip.trim().length, `tooltip لـ ${key} >= 20`).toBeGreaterThanOrEqual(20);
      expect(TASHKEEL_RE.test(val.compact), `لا تشكيل في compact لـ ${key}: ${val.compact}`).toBe(false);
      expect(EMOJI_RE.test(val.compact) || EMOJI_RE.test(val.prose) || EMOJI_RE.test(val.tooltip)).toBe(false);
    }
  });

  it("يفحص مفردات الواجهة العامة من التشكيل في compact ومن الإيموجي", () => {
    for (const [key, val] of Object.entries(ZAKAT_SADAQAH_UI_TERMS)) {
      expect(TASHKEEL_RE.test(val.compact), `compact لـ ${key}`).toBe(false);
      expect(val.tooltip.length).toBeGreaterThanOrEqual(20);
      expect(EMOJI_RE.test(val.compact) || EMOJI_RE.test(val.prose) || EMOJI_RE.test(val.tooltip)).toBe(false);
    }
  });

  it("دوال الوصول تعيد النصوص الصحيحة وبدائل القيم الفارغة", () => {
    expect(sadaqahModeCompact("PROFIT_PERCENTAGE")).toBe("نسبة من الربح");
    expect(sadaqahModeCompact("FIXED_AMOUNT")).toBe("مبلغ ثابت");
    expect(sadaqahModeCompact(null)).toBe("—");
    expect(sadaqahAllocationStatusCompact("PROTECTED_ZERO")).toBe("معفاة بحماية الربح");
    expect(zakatValuationCompact("SELLING_PRICE")).toBe("سعر البيع السائد");
    expect(zakatAssessmentStatusCompact("APPROVED")).toBe("معتمدة من حقوق الملكية");
    expect(charityPaymentMethodCompact("CASH")).toBe("نقدي");
    expect(charityPaymentMethodCompact("TRANSFER")).toBe("حوالة مصرفية");
    expect(SADAQAH_EFFECTIVE_START_MONTH).toBe("2026-11");
    expect(SADAQAH_EFFECTIVE_START_DATE).toBe("2026-11-01");
    expect(monthDisbursementDueDate("2026-11")).toBe("2026-11-30");
    const validMonths = buildValidSadaqahMonths("2026-11");
    expect(validMonths.every((m) => m.value >= "2026-11")).toBe(true);
    expect(validMonths.some((m) => m.value === "2026-11")).toBe(true);
    expect(ZAKAT_ANNUAL_DUE_MONTH).toBe(10);
    expect(ZAKAT_EFFECTIVE_FIRST_DUE_YEAR).toBe(2027);
    expect(ZAKAT_DEFAULT_CALENDAR_TYPE).toBe("GREGORIAN");
    expect(zakatCycleStateCompact("DUE_NOW")).toBe("مستحقة الصرف بشهر 10");
  });

  it("يحسب جدولة الزكاة السنوية لشهر 10 الميلادي وانتقالات الدورات بدقة", () => {
    // 1) عند انطلاق المنظومة في تشرين الثاني 2026: أول حول سنوي مجدول هو 2027-10
    const nov2026 = computeAnnualZakatCycleStatus({
      todayDateStr: "2026-11-29",
      assessments: [],
    });
    expect(nov2026.cycleYear).toBe(2027);
    expect(nov2026.dueMonth).toBe("2027-10");
    expect(nov2026.dueEndDate).toBe("2027-10-31");
    expect(nov2026.cycleState).toBe("UPCOMING");
    expect(nov2026.defaultCalendarType).toBe("GREGORIAN");
    expect(nov2026.defaultRatePercent).toBe("2.5775");
    // الشهادة الاختيارية المبكرة في 2026 تُنسب لعام 2026 كي لا تحجز دورة 2027-10
    expect(resolveTargetZakatCycleYear("2026-11-29", [])).toBe(2026);

    // 2) أيلول 2027: مرحلة التذكير التحضيري (REMINDER_SOON)
    const sep2027 = computeAnnualZakatCycleStatus({
      todayDateStr: "2027-09-26",
      assessments: [],
    });
    expect(sep2027.cycleState).toBe("REMINDER_SOON");
    expect(sep2027.dueMonth).toBe("2027-10");

    // 3) تشرين الأول 2027: شهر الاستحقاق والصرف (DUE_NOW)
    const oct2027 = computeAnnualZakatCycleStatus({
      todayDateStr: "2027-10-12",
      assessments: [],
    });
    expect(oct2027.cycleState).toBe("DUE_NOW");
    expect(oct2027.nextDueMonth).toBe("2027-10");
    expect(resolveTargetZakatCycleYear("2027-10-12", [])).toBe(2027);

    // 4) انقضاء شهر 10 لعام 2027 دون سداد كامل: تتحول الحالة إلى OVERDUE وتبقى دورة 2027 هي المستهدفة حتى في مطلع 2028
    const overdueEarly2028 = computeAnnualZakatCycleStatus({
      todayDateStr: "2028-01-15",
      assessments: [],
    });
    expect(overdueEarly2028.cycleYear).toBe(2027);
    expect(overdueEarly2028.cycleState).toBe("OVERDUE");
    expect(resolveTargetZakatCycleYear("2028-01-15", [])).toBe(2027);

    // 5) بعد تمام أداء شهادة 2027 (PAID): تُغلق دورة 2027 (SETTLED_FOR_YEAR) وينتقل الاستحقاق القادم إلى 2028-10
    const settled2027 = computeAnnualZakatCycleStatus({
      todayDateStr: "2027-10-20",
      assessments: [
        {
          id: 7,
          assessmentNumber: "ZK-2027-0001",
          asOfDate: "2027-10-15",
          status: "PAID",
          zakatDueAmount: "2577500.00",
          paidAmount: "2577500.00",
        },
      ],
    });
    expect(settled2027.cycleState).toBe("SETTLED_FOR_YEAR");
    expect(settled2027.nextDueMonth).toBe("2028-10");
    // محاولة إصدار شهادة ثانية في نفس العام 2027 تظل مصنفة لعام 2027 فيمنعها حارس عدم التثنية
    expect(
      resolveTargetZakatCycleYear("2027-10-28", [
        {
          assessmentNumber: "ZK-2027-0001",
          asOfDate: "2027-10-15",
          status: "PAID",
        },
      ]),
    ).toBe(2027);
  });
});
