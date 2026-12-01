/**
 * عقد وسم بند المسيّر المحتاج انتباهاً — الحدّ الفاصل بين `payroll/generate.ts` (يكتبه)
 * وشاشة الرواتب (تقرؤه). كسرُه صامتٌ تماماً: البند يُصرف ناقصاً بلا أن يراه أحد.
 */
import { describe, expect, it } from "vitest";
import {
  ADVANCE_WORKFLOW_STEPS,
  advanceWorkflowStepIndex,
  ATTENDANCE_STATE_LABELS,
  baghdadCurrentMonth,
  baghdadCurrentYear,
  baghdadTodayYmd,
  CASH_BUCKET_LABELS,
  EXPIRED_ADVANCE_REMEDIATION_OPTIONS,
  EXPIRED_LOAN_REMEDIATION_ACTIONS,
  PAYROLL_ITEM_ATTENTION_PREFIX,
  payrollItemNeedsAttention,
  recentBaghdadMonths,
} from "./hr";

describe("وسم بند المسيّر المحتاج انتباهاً", () => {
  it("الوسم نصٌّ عربيّ لا إيموجي — حارس check:emoji يرفض الرموز في الواجهة", () => {
    expect(PAYROLL_ITEM_ATTENTION_PREFIX).toBe("تنبيه:");
    expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(PAYROLL_ITEM_ATTENTION_PREFIX)).toBe(false);
  });

  it("يكتشف الملاحظة الموسومة كما يكتبها التوليد بالضبط", () => {
    const note = `${PAYROLL_ITEM_ATTENTION_PREFIX} 2 يوم بلا انصراف (2026-06-08، 2026-06-09) — غير محتسَبة — أجر بالحضور: 192.00 من 208.00 ساعة`;
    expect(payrollItemNeedsAttention(note)).toBe(true);
  });

  it("ملاحظةٌ عادية أو فارغة أو معدومة ⇒ لا وسم (لا إنذارٌ كاذب على كل بند)", () => {
    expect(payrollItemNeedsAttention("أجر بالحضور: 208.00 من 208.00 ساعة")).toBe(false);
    expect(payrollItemNeedsAttention("")).toBe(false);
    expect(payrollItemNeedsAttention(null)).toBe(false);
    expect(payrollItemNeedsAttention(undefined)).toBe(false);
  });

  it("الوسم يُفحص في **بداية** الملاحظة وحدها — ذكرُه في وسطها ليس وسماً", () => {
    // التوليد يستعمل unshift لهذا السبب: القصّ عند ٢٥٥ محرفاً يقصّ من الآخِر، فالبداية تنجو.
    expect(payrollItemNeedsAttention(`أجر بالحضور: 100 ساعة — ${PAYROLL_ITEM_ATTENTION_PREFIX} شيء`)).toBe(false);
  });

  it("دوال توقيت بغداد تحسب اليوم والشهر والسنة بعد منتصف الليل المحلي بدقة (BUG-027)", () => {
    const earlyBaghdad = new Date("2026-01-01T00:30:00+03:00"); // 2025-12-31T21:30:00Z
    expect(baghdadTodayYmd(earlyBaghdad)).toBe("2026-01-01");
    expect(baghdadCurrentMonth(earlyBaghdad)).toBe("2026-01");
    expect(baghdadCurrentYear(earlyBaghdad)).toBe(2026);
    expect(recentBaghdadMonths(3, earlyBaghdad)).toEqual(["2026-01", "2025-12", "2025-11"]);
    expect(ATTENDANCE_STATE_LABELS.inProgress).toBe("قيد الدوام الآن");
    expect(ATTENDANCE_STATE_LABELS.restDay).toBe("استراحة أسبوعية");
  });

  it("تحدد خطوات دورة حياة السلفة وخيارات الدلو ومعالجة السلف المنتهية بدقة", () => {
    expect(ADVANCE_WORKFLOW_STEPS.map((s) => s.step)).toEqual([1, 2, 3]);
    expect(advanceWorkflowStepIndex("PENDING")).toBe(1);
    expect(advanceWorkflowStepIndex("PENDING_APPROVAL")).toBe(1);
    expect(advanceWorkflowStepIndex("APPROVED")).toBe(2);
    expect(advanceWorkflowStepIndex("ACTIVE")).toBe(3);
    expect(advanceWorkflowStepIndex("SETTLED")).toBe(3);
    expect(advanceWorkflowStepIndex("DISBURSED")).toBe(3);
    expect(advanceWorkflowStepIndex("EXPIRED")).toBe(0);
    expect(CASH_BUCKET_LABELS.DRAWER).toContain("درج");
    expect(CASH_BUCKET_LABELS.TREASURY).toContain("خزينة");
    expect(EXPIRED_LOAN_REMEDIATION_ACTIONS).toEqual([
      "CANCEL",
      "REISSUE_CURRENT_PERIOD",
      "DISBURSE_LATE",
      "RECOVER_HANDED_CASH",
    ]);
    expect(
      EXPIRED_ADVANCE_REMEDIATION_OPTIONS.filter((o) => o.ownerOnly).map((o) => o.action),
    ).toEqual(["DISBURSE_LATE", "RECOVER_HANDED_CASH"]);
  });
});
