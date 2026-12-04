import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { terminationSettlementHtml } from "@/lib/printing/printTerminationSettlement";
import {
  computeFullOffsetDistribution,
  EMPTY_TERMINATION_SETTLEMENT,
  resolvePrefilledLeaveCompensation,
  terminationSettlementTotal,
  validateTerminationSettlement,
} from "@/lib/terminationSettlement";

const pageSource = readFileSync(new URL("./Promotions.tsx", import.meta.url), "utf8");
const breakdownSource = readFileSync(
  new URL("../components/hr/TerminationBreakdownFields.tsx", import.meta.url),
  "utf8",
);
const retroDialogSource = readFileSync(
  new URL("../components/hr/RetroactiveTerminationDialog.tsx", import.meta.url),
  "utf8",
);
const reversalDialogSource = readFileSync(
  new URL("../components/hr/TerminationReversalDialog.tsx", import.meta.url),
  "utf8",
);
const printSource = readFileSync(
  new URL("../lib/printing/printTerminationSettlement.ts", import.meta.url),
  "utf8",
);

describe("termination settlement vertical UI contract", () => {
  it("forces the explicit gross-to-net classifications, full EOS offsets, leave prefill, excess-debt handling, and read-only total across both termination flows", () => {
    expect(pageSource).toContain("<TerminationBreakdownFields");
    expect(retroDialogSource).toContain("<TerminationBreakdownFields");
    for (const suffix of [
      "earned-gross",
      "wage-reductions",
      "advance-recovery",
      "penalty-recovery",
      "clawback-recovery",
      "income-tax",
      "ss-employee",
      "ss-employer",
      "leave",
      "notice",
      "eos",
      "other",
      "other-label",
    ]) {
      expect(breakdownSource).toContain(`id={\`\${idPrefix}-${suffix}\`}`);
    }
    expect(pageSource).toContain('id="t-evidence"');
    expect(breakdownSource).toContain("لا يحسب النظام نسبة أو استحقاقاً قانونياً تلقائياً");
    expect(breakdownSource).toMatch(/id=\{`\$\{idPrefix\}-settle`\}[\s\S]*disabled/);
    expect(pageSource).toContain("validateTerminationSettlement(tBreakdown)");
    expect(pageSource).toContain("جميع القيم، بما فيها الأصفار");
    expect(breakdownSource).toContain("trpc.payroll.advanceBalance.useQuery");
    expect(breakdownSource).toContain("trpc.hrEnterprise.penalties.list.useQuery");
    expect(breakdownSource).toContain("trpc.hrEnterprise.leaveEncashment.preview.useQuery");
    expect(breakdownSource).toContain("يبقى غير المسترد ذمةً على الموظف");
    expect(breakdownSource).toContain("KEEP_AS_CLAIMABLE_RECEIVABLE");
    expect(breakdownSource).toContain("WRITE_OFF_WITH_WAIVER");
    expect(pageSource).toContain("<EmployeePaymentRailFields");
    expect(retroDialogSource).toContain("<EmployeePaymentRailFields");
    expect(reversalDialogSource).toContain("<EmployeePaymentRailFields");
  });

  it("allows full EOS offset exceeding earnedGrossWages up to total absorbable entitlements and rejects negative payout", () => {
    const validFullOffset = {
      ...EMPTY_TERMINATION_SETTLEMENT,
      earnedGrossWages: "150000.00",
      advanceRecovery: "250000.00",
      penaltyRecovery: "550000.00",
      commissionClawbackRecovery: "100000.00",
      leaveCompensation: "300000.00",
      noticeCompensation: "50000.00",
      eosBenefit: "600000.00",
    };
    expect(validateTerminationSettlement(validFullOffset)).toBeNull();
    expect(terminationSettlementTotal(validFullOffset)).toBe("200000.00");

    const dist = computeFullOffsetDistribution({
      netAbsorbableEntitlements: "500000.00",
      regularAdvanceBalance: "300000.00",
      clawbackBalance: "100000.00",
      openPenaltyBalance: "250000.00",
    });
    expect(dist).toEqual({
      advanceRecovery: "300000.00",
      commissionClawbackRecovery: "100000.00",
      penaltyRecovery: "100000.00",
    });

    const overOffset = {
      ...validFullOffset,
      penaltyRecovery: "800000.00",
    };
    expect(validateTerminationSettlement(overOffset)).toContain(
      "يتجاوز إجمالي المستحقات القابلة للمقاصة",
    );
  });

  it("exposes governed print, payment return, accrual reversal, and reissue actions", () => {
    expect(pageSource).toContain("printTerminationSettlement({");
    expect(pageSource).toContain("reverseTerminationPayment.useMutation");
    expect(pageSource).toContain("reverseTerminationRecognition.useMutation");
    expect(pageSource).toContain("reissueTerminationPayment.useMutation");
    expect(pageSource).toContain('key: "reissue-payment"');
    expect(pageSource).toContain("me.data?.isOwner !== true");
    expect(pageSource).toContain('latestSettlementPaymentEventKind === "SALARY_PAYMENT"');
    expect(pageSource).toMatch(
      /t\.recognitionEventId[\s\S]*key: "reverse-recognition"/,
    );
  });

  it("prints pending data only as a visible draft and formats money without Number coercion", () => {
    const html = terminationSettlementHtml({
      id: 7,
      employeeName: "موظف اختبار",
      terminationType: "استقالة",
      lastDay: "2026-08-15",
      earnedGrossWages: "1000000000000.25",
      wageReductions: "0",
      advanceRecovery: "0",
      penaltyRecovery: "25000.00",
      commissionClawbackRecovery: "15000.00",
      incomeTax: "0",
      employeeSocialSecurity: "0",
      employerSocialSecurity: "0",
      leaveCompensation: "0",
      noticeCompensation: "0",
      eosBenefit: "50000.00",
      otherSettlement: "0",
      remainingAdvanceAtRecognition: "600.00",
      evidenceNote: "مراجعة بشرية موثقة للاختبار",
      total: "1000000010000.25",
      paymentMethod: "تحويل مصرفي",
      status: "قيد التنفيذ",
    });
    expect(html).toContain("مسودة غير معتمدة — لا تصلح سنداً للصرف");
    expect(html).toContain("1,000,000,000,000.25 د.ع");
    expect(html).toContain("استرداد العقوبات المعتمدة (يُخصم)");
    expect(html).toContain("استرداد العمولات المستردة (يُخصم)");
    expect(html).toContain("رصيد السلفة بعد هذه التسوية — لقطة الاعتماد");
    expect(html).toContain("لا يتغيّر بسدادٍ لاحق");
    expect(printSource).not.toMatch(/Number\s*\(/);
  });

  it("switches prefilled leaveCompensation cleanly across employees, clears stale excessDebtHandling, preserves CARD referenceNumber, and shows recognition reversal on zero-entitlement waivers", () => {
    // 1. Employee A (id=10) prefills 300,000.00
    const stepA = resolvePrefilledLeaveCompensation({
      prevEmployeeId: null,
      prevAutoValue: null,
      employeeId: 10,
      currentLeaveCompensation: "",
      preview: { unusedDays: "10.00", encashmentAmount: "300000.00" },
    });
    expect(stepA).toEqual({
      nextLeaveCompensation: "300000.00",
      nextEmployeeId: 10,
      nextAutoValue: "300000.00",
    });

    // 2. Switching to Employee B (id=20) while preview is still loading clears Employee A's stale prefill immediately
    const stepBLoading = resolvePrefilledLeaveCompensation({
      prevEmployeeId: stepA.nextEmployeeId,
      prevAutoValue: stepA.nextAutoValue,
      employeeId: 20,
      currentLeaveCompensation: stepA.nextLeaveCompensation,
      preview: null,
    });
    expect(stepBLoading.nextLeaveCompensation).toBe("");

    // 3. Employee B's preview arrives with 0 unused days -> stays ""
    const stepBZero = resolvePrefilledLeaveCompensation({
      prevEmployeeId: stepBLoading.nextEmployeeId,
      prevAutoValue: stepBLoading.nextAutoValue,
      employeeId: 20,
      currentLeaveCompensation: stepBLoading.nextLeaveCompensation,
      preview: { unusedDays: "0.00", encashmentAmount: "0.00" },
    });
    expect(stepBZero.nextLeaveCompensation).toBe("");

    // 4. Switching from Employee A (300,000.00) directly to Employee C (120,000.00) updates to 120,000.00
    const stepC = resolvePrefilledLeaveCompensation({
      prevEmployeeId: stepA.nextEmployeeId,
      prevAutoValue: stepA.nextAutoValue,
      employeeId: 30,
      currentLeaveCompensation: stepA.nextLeaveCompensation,
      preview: { unusedDays: "6.00", encashmentAmount: "120000.00" },
    });
    expect(stepC.nextLeaveCompensation).toBe("120000.00");

    // 5. UI contracts for Important 1, 2, 3
    expect(pageSource).not.toContain("tPaymentRail.cardLastFour.trim() || tPaymentRail.referenceNumber.trim()");
    expect(retroDialogSource).not.toContain("payoutRail.cardLastFour.trim() || payoutRail.referenceNumber.trim()");
    expect(pageSource).toContain("excessDebtWaivedAmount");
    expect(breakdownSource).toContain("resolvePrefilledLeaveCompensation");
    expect(breakdownSource).toContain("!hasExcessDebt");
  });
});
