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
  ZAKAT_ASSESSMENT_STATUSES,
  ZAKAT_ASSESSMENT_STATUS_TERMS,
  ZAKAT_CALENDAR_TERMS,
  ZAKAT_CALENDAR_TYPES,
  ZAKAT_EQUITY_SOURCE_ROLES,
  ZAKAT_EQUITY_SOURCE_TERMS,
  ZAKAT_INVENTORY_VALUATION_MODES,
  ZAKAT_VALUATION_TERMS,
  ZAKAT_SADAQAH_UI_TERMS,
  buildValidSadaqahMonths,
  charityPaymentMethodCompact,
  monthDisbursementDueDate,
  sadaqahAllocationStatusCompact,
  sadaqahModeCompact,
  zakatAssessmentStatusCompact,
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
  });
});
