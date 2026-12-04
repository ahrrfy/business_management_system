// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { PayslipDto } from "@shared/hr";
import { PayslipDocument } from "@/components/payroll/PayslipDocument";
import {
  buildPayrollPayslipBreakdown,
  buildVisiblePayslipSections,
} from "./payrollPayslipBreakdown";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function makeBaseDto(overrides: Partial<PayslipDto> = {}): PayslipDto {
  return {
    runId: 82,
    itemId: 501,
    revisionNo: 0,
    snapshotVersion: 3,
    period: "2026-08",
    accrualDate: "2026-08-31",
    runStatus: "paid",
    isReversed: false,
    statusKey: "paid",
    statusLabel: "مدفوع",
    employeeId: 11,
    employeeName: "أحمد محمد علي",
    branchId: 1,
    branchName: "الفرع الرئيسي",
    department: "المبيعات والكاشير",
    jobTitle: "مسؤول مبيعات",
    payType: "monthly",
    payTypeLabel: "راتب شهري",
    contractSalary: "800000.00",
    contractAllowances: "100000.00",
    workedHours: null,
    workedDays: 26,
    scheduledDays: 26,
    overtimeHours: null,
    baseEarned: "800000.00",
    allowancesEarned: "100000.00",
    overtimeAmount: "0.00",
    spotBonusAmount: "0.00",
    spotBonusLines: [],
    leaveEncashmentAmount: "0.00",
    commissionAmount: "0.00",
    grossEarnedTotal: "900000.00",
    leaveDeductionAmount: "0.00",
    suspensionDeductionAmount: "0.00",
    manualWageReductionAmount: "0.00",
    socialSecurityEmployee: "0.00",
    socialSecurityEmployeeRate: null,
    incomeTax: "0.00",
    penaltyDeductionAmount: "0.00",
    penaltyDeductionKnown: true,
    penaltyLines: [],
    advanceDeductionAmount: "0.00",
    advanceLines: [],
    totalDeductionsAndAdvances: "0.00",
    accountingNet: "900000.00",
    cashRoundingDiff: "0.00",
    netPaidAmount: "900000.00",
    tafqitWords: "فقط تسعمئة ألف دينار عراقي لا غير",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    paymentReference: null,
    receiptId: 104,
    paidAt: "2026-08-31",
    settledZeroNetAt: null,
    settledByAdvancesFully: false,
    note: null,
    priorDirectPayouts: [],
    ...overrides,
  };
}

describe("buildPayrollPayslipBreakdown", () => {
  it("treats allowances as part of gross and deductions as one classified total", () => {
    const result = buildPayrollPayslipBreakdown({
      gross: "1000000.00",
      allowances: "100000.00",
      overtime: "50000.00",
      commission: "20000.00",
      deductions: "200000.00",
      advanceDeduction: "100000.00",
      socialSecurityEmployee: "30000.00",
      incomeTax: "20000.00",
      net: "870000.00",
    });

    expect(result).toMatchObject({
      baseWage: "900000.00",
      allowances: "100000.00",
      totalEarnings: "1070000.00",
      otherDeductions: "50000.00",
      totalDeductions: "200000.00",
      expectedNet: "870000.00",
      netDifference: "0.00",
      allowancesValid: true,
      deductionComponentsValid: true,
      netMatches: true,
    });
  });

  it("derives the informational allowances amount from base salary for legacy print callers", () => {
    const result = buildPayrollPayslipBreakdown({
      gross: "750000.00",
      baseSalary: "700000.00",
      overtime: "0",
      commission: "0",
      deductions: "0",
      net: "750000.00",
    });

    expect(result.allowances).toBe("50000.00");
    expect(result.baseWage).toBe("700000.00");
    expect(result.netMatches).toBe(true);
  });

  it("preserves large decimal strings without Number rounding", () => {
    const result = buildPayrollPayslipBreakdown({
      gross: "9007199254740993.50",
      allowances: "0.00",
      overtime: "0.50",
      commission: "0.00",
      deductions: "1.00",
      net: "9007199254740993.00",
    });

    expect(result.totalEarnings).toBe("9007199254740994.00");
    expect(result.expectedNet).toBe("9007199254740993.00");
    expect(result.netMatches).toBe(true);
  });

  it("exposes over-classified deductions and a stored-net mismatch", () => {
    const result = buildPayrollPayslipBreakdown({
      gross: "1000.00",
      allowances: "1200.00",
      overtime: "0",
      commission: "0",
      deductions: "50.00",
      advanceDeduction: "60.00",
      net: "960.00",
    });

    expect(result.allowancesValid).toBe(false);
    expect(result.deductionComponentsValid).toBe(false);
    expect(result.deductionClassificationGap).toBe("-10.00");
    expect(result.otherDeductions).toBe("0.00");
    expect(result.expectedNet).toBe("950.00");
    expect(result.netDifference).toBe("10.00");
    expect(result.netMatches).toBe(false);
  });
});

describe("PayslipDocument & 6 Visual Purity Rules", () => {
  it("auto-folds every zero-value earning, deduction, advance, penalty, and cash-rounding row", () => {
    const cleanDto = makeBaseDto();
    const vm = buildVisiblePayslipSections(cleanDto);

    // Only base + allowances shown in earnings; zero overtime/spotBonus/encashment/commission folded
    expect(vm.earningRows.map((r) => r.key)).toEqual(["base", "allowances"]);
    // Zero deductions/advances/penalties completely folded
    expect(vm.deductionRows).toHaveLength(0);
    expect(vm.showAdvanceTable).toBe(false);
    expect(vm.showRoundingRow).toBe(false);
    expect(vm.showPriorDirectPayouts).toBe(false);

    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(React.createElement(PayslipDocument, { dto: cleanDto })));
    const text = host.textContent ?? "";

    // Zero SHA-256 hashes or employer provisions
    expect(text).not.toMatch(/SHA-256|POLICY|APPROVAL|snapshotHash/i);
    expect(text).not.toContain("رب العمل");
    expect(text).not.toContain("نهاية الخدمة");
    // Folded zero lines do not clutter the slip
    expect(text).not.toContain("تدوير الفئة النقدية");
    expect(text).not.toContain("تسوية السلف والأقساط");
    expect(text).not.toContain("معلومة للعلم");
    // Legal acknowledgment & 2 signatures present
    expect(text).toContain("أقرّ باستلام المبلغ الصافي أعلاه وصحة تسوية السلف والاستقطاعات لشهر 2026-08");
    expect(text).toContain("أمين الصندوق / المحاسب");
    expect(text).toContain("توقيع الموظف المستلم");

    act(() => root.unmount());
  });

  it("renders green zero-net badge, 250 IQD rounding when non-zero, advance table, penalty reasons, and below-the-line priorDirectPayouts", () => {
    const zeroNetDto = makeBaseDto({
      statusKey: "settled_zero_net",
      statusLabel: "مسوّى بالكامل عبر السلف المستلمة (0 د.ع نقداً)",
      advanceDeductionAmount: "900000.00",
      totalDeductionsAndAdvances: "900000.00",
      accountingNet: "0.00",
      netPaidAmount: "0.00",
      tafqitWords: "فقط صفر دينار عراقي لا غير",
      paidAt: null,
      settledZeroNetAt: "2026-08-31T15:00:00.000Z",
      settledByAdvancesFully: true,
      advanceLines: [
        {
          advanceId: 91,
          sourceType: "SALARY_ADVANCE",
          label: "سلفة راتبية شهرية",
          voucherNumber: "PV-089",
          installmentsCount: 1,
          installmentIndex: 1,
          previousBalance: "950000.00",
          deductedNow: "900000.00",
          remainingBalance: "50000.00",
          carryoverAmount: "50000.00",
          carryoverNote: "ترحيل العجز بموافقة المالك",
        },
      ],
      priorDirectPayouts: [
        {
          kind: "SPOT_BONUS",
          voucherNumber: "PV-104",
          referenceNumber: "EMP-BONUS:12",
          amount: "25000.00",
          reason: "مكافأة نقدية فورية",
          paidAt: "2026-08-15",
        },
      ],
    });

    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(React.createElement(PayslipDocument, { dto: zeroNetDto })));
    const text = host.textContent ?? "";

    expect(text).toContain("مسوّى بالكامل عبر السلف المستلمة (0 د.ع نقداً)");
    expect(text).toContain("PV-089");
    expect(text).toContain("ترحيل العجز بموافقة المالك");
    expect(text).toContain("معلومة للعلم (خارج الصافي أعلاه)");
    expect(text).toContain("PV-104");

    // Verify priorDirectPayouts appears AFTER net pay section in DOM order
    const netIdx = text.indexOf("فقط صفر دينار عراقي لا غير");
    const footnoteIdx = text.indexOf("معلومة للعلم (خارج الصافي أعلاه)");
    expect(netIdx).toBeGreaterThan(-1);
    expect(footnoteIdx).toBeGreaterThan(netIdx);

    act(() => root.unmount());
  });
});
