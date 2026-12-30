// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PayslipDto } from "@shared/hr";
import { renderPayslipHtml, printPayslip } from "../printPayslip";
import { terminationSettlementHtml } from "../printTerminationSettlement";
import {
  printHrDecisionNotice,
  printPayrollSignatureSheet,
} from "../printHrDecisionAndPayrollSheet";
import { printReportDoc } from "../reportDoc";

function makeSampleDto(overrides: Partial<PayslipDto> = {}): PayslipDto {
  return {
    snapshotVersion: 3,
    runId: 82,
    itemId: 501,
    revisionNo: 0,
    period: "2026-08",
    accrualDate: "2026-08-31",
    runStatus: "paid",
    statusKey: "paid",
    statusLabel: "مدفوع",
    isReversed: false,
    employeeId: 12,
    employeeName: "أحمد محمد علي",
    branchId: 1,
    branchName: "الفرع الرئيسي",
    jobTitle: "مسؤول مبيعات",
    department: "المبيعات",
    payType: "monthly",
    payTypeLabel: "راتب شهري",
    contractSalary: "800000.00",
    contractAllowances: "100000.00",
    workedDays: 25,
    scheduledDays: 26,
    workedHours: null,
    overtimeHours: "6.00",
    baseEarned: "800000.00",
    allowancesEarned: "100000.00",
    overtimeAmount: "0.00",
    spotBonusAmount: "50000.00",
    spotBonusLines: [
      {
        id: 4,
        decisionRef: "BON-202608-004",
        reason: "تميّز جرد القرطاسية",
        amount: "50000.00",
      },
    ],
    leaveEncashmentAmount: "0.00",
    commissionAmount: "75000.00",
    grossEarnedTotal: "1025000.00",
    leaveDeductionAmount: "26667.00",
    suspensionDeductionAmount: "0.00",
    manualWageReductionAmount: "0.00",
    socialSecurityEmployee: "0.00",
    socialSecurityEmployeeRate: null,
    incomeTax: "0.00",
    penaltyDeductionKnown: true,
    penaltyDeductionAmount: "25000.00",
    penaltyLines: [
      {
        penaltyId: 2,
        decisionNumber: "PEN-202608-0002",
        decisionDate: "2026-08-15",
        penaltyType: "SALARY_DEDUCTION",
        reason: "تأخر تسليم عهدة",
        amount: "25000.00",
        remainingAfter: "0.00",
      },
    ],
    advanceDeductionAmount: "350000.00",
    advanceLines: [
      {
        advanceId: 89,
        sourceType: "SALARY_ADVANCE",
        label: "سلفة راتب شهرية",
        voucherNumber: "PV-089",
        installmentsCount: 1,
        installmentIndex: 1,
        previousBalance: "200000.00",
        deductedNow: "200000.00",
        remainingBalance: "0.00",
        carryoverAmount: "50000.00",
        carryoverNote: "ترحيل جزئي بموافقة المالك",
      },
      {
        advanceId: 41,
        sourceType: "INSTALLMENT_LOAN",
        label: "قرض مقسّط 2/4",
        voucherNumber: "PV-041",
        installmentsCount: 4,
        installmentIndex: 2,
        previousBalance: "450000.00",
        deductedNow: "150000.00",
        remainingBalance: "300000.00",
        carryoverAmount: "0.00",
        carryoverNote: null,
      },
    ],
    totalDeductionsAndAdvances: "401667.00",
    accountingNet: "623333.00",
    cashRoundingDiff: "-83.00",
    netPaidAmount: "623250.00",
    tafqitWords: "فقط ستمائة وثلاثة وعشرون ألفاً ومائتان وخمسون ديناراً عراقياً لا غير",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    paymentReference: "PAY-202608-12",
    receiptId: 910,
    paidAt: "2026-08-31",
    settledZeroNetAt: null,
    settledByAdvancesFully: false,
    note: null,
    priorDirectPayouts: [
      {
        kind: "SPOT_BONUS",
        voucherNumber: "PV-104",
        referenceNumber: "EMP-BONUS:104",
        amount: "25000.00",
        reason: "مكافأة جرد عاجل",
        paidAt: "2026-08-10",
      },
    ],
    ...overrides,
  };
}

describe("HR & Payroll Official Print Templates (Task 13)", () => {
  const writtenHtml: string[] = [];

  beforeEach(() => {
    writtenHtml.length = 0;
    vi.stubGlobal(
      "open",
      vi.fn(() => ({
        document: {
          open: vi.fn(),
          write: vi.fn((html: string) => {
            writtenHtml.push(String(html));
          }),
          close: vi.fn(),
        },
        focus: vi.fn(),
        print: vi.fn(),
        closed: false,
      })),
    );
  });

  it("renders PayslipDto in printPayslip matching PayslipDocument 100% (6 Visual Purity Rules)", () => {
    const dto = makeSampleDto();
    const html = renderPayslipHtml(dto);

    // 1 & 2: No SHA-256 hashes or employer-only provisions
    expect(html).not.toMatch(/SHA-256|POLICY\s+[A-Za-z0-9]|APPROVAL\s+[A-Za-z0-9]/);
    expect(html).not.toMatch(/التزامات على الشركة/);

    // 3: Zero lines folded (overtimeAmount = 0.00, suspensionDeduction = 0.00, leaveEncashment = 0.00)
    expect(html).not.toMatch(/العمل الإضافي/);
    expect(html).not.toMatch(/إيقاف عن العمل/);

    // Structured advance sub-table + carryover note + penalty reason
    expect(html).toContain("البيان ورقم السند");
    expect(html).toContain("الرصيد السابق");
    expect(html).toContain("المستقطع الآن");
    expect(html).toContain("المتبقي بذمتك");
    expect(html).toContain("PV-089");
    expect(html).toContain("ترحيل جزئي بموافقة المالك");
    expect(html).toContain("300,000");
    expect(html).toContain("PEN-202608-0002");
    expect(html).toContain("تأخر تسليم عهدة");

    // 250 IQD rounding + tafqit + 2 signatures + legal receipt clause + priorDirectPayouts footnote
    expect(html).toContain("تدوير الفئة النقدية (250)");
    expect(html).toContain("623,250");
    expect(html).toContain(dto.tafqitWords);
    expect(html).toContain("أقرّ باستلام المبلغ الصافي أعلاه");
    expect(html).toContain("أمين الصندوق / المحاسب");
    expect(html).toContain("توقيع الموظف المستلم");
    expect(html).toContain("معلومة للعلم (خارج الصافي أعلاه)");
    expect(html).toContain("PV-104");

    // Zero-net advance-settled green badge
    const zeroDto = makeSampleDto({
      statusKey: "settled_zero_net",
      statusLabel: "مسوّى بالسلف",
      accountingNet: "0.00",
      cashRoundingDiff: "0.00",
      netPaidAmount: "0.00",
      paidAt: null,
      settledZeroNetAt: "2026-08-31",
      settledByAdvancesFully: true,
    });
    const zeroHtml = renderPayslipHtml(zeroDto);
    expect(zeroHtml).toContain("مسوّى بالكامل عبر السلف المستلمة");
    expect(zeroHtml).not.toMatch(/تدوير الفئة النقدية/);
    expect(printPayslip(zeroDto)).toBe(true);
  });

  it("prints HR decision notice (bonus / penalty / suspension) via printReportDoc with acknowledgment signature", () => {
    const ok = printHrDecisionNotice({
      kind: "PENALTY",
      decisionNumber: "PEN-202608-0009",
      decisionDate: "2026-08-18",
      employeeName: "سارة خالد",
      employeeId: 33,
      branchName: "فرع المنصور",
      jobTitle: "أمين صندوق",
      penaltyTypeLabel: "خصم من الراتب",
      amount: "50000.00",
      days: "2",
      payrollPeriod: "2026-08",
      reason: "مخالفة تعليمات مطابقة الصندوق المسائية",
    });
    expect(ok).toBe(true);
    const html = writtenHtml.at(-1) ?? "";
    expect(html).toContain("PEN-202608-0009");
    expect(html).toContain("سارة خالد");
    expect(html).toContain("مخالفة تعليمات مطابقة الصندوق المسائية");
    expect(html).toContain("50,000");
    expect(html).toContain("توقيع الموظف بالتبلّغ");
  });

  it("prints A4 landscape payroll signature sheet excluding reversed items", () => {
    const ok = printPayrollSignatureSheet({
      runId: 82,
      period: "2026-08",
      statusLabel: "مدفوع",
      branchLabel: "الفرع الرئيسي",
      items: [
        {
          employeeId: 12,
          employeeName: "أحمد محمد علي",
          jobTitle: "مسؤول مبيعات",
          isReversed: false,
          grossEarned: "1025000.00",
          deductionsWithoutAdvances: "51667.00",
          advanceDeduction: "350000.00",
          accountingNet: "623333.00",
          netPaid: "623250.00",
          paymentMethodLabel: "نقداً — الخزينة",
        },
        {
          employeeId: 99,
          employeeName: "موظف معكوس استحقاقه",
          jobTitle: "مندوب",
          isReversed: true,
          grossEarned: "700000.00",
          deductionsWithoutAdvances: "0.00",
          advanceDeduction: "0.00",
          accountingNet: "700000.00",
          netPaid: "700000.00",
          paymentMethodLabel: "نقداً",
        },
      ],
    });
    expect(ok).toBe(true);
    const html = writtenHtml.at(-1) ?? "";
    expect(html).toContain("landscape");
    expect(html).toContain("أحمد محمد علي");
    expect(html).not.toContain("موظف معكوس استحقاقه");
    expect(html).toContain("623,250");
    expect(html).toContain("توقيع المستلم");
  });

  it("renders full EOS offset, tafqit, legal release clause, and employee signature/thumbprint in terminationSettlementHtml", () => {
    const html = terminationSettlementHtml({
      id: 19,
      employeeName: "كريم عبد الله",
      terminationType: "استقالة",
      lastDay: "2026-08-25",
      earnedGrossWages: "400000.00",
      wageReductions: "0.00",
      advanceRecovery: "150000.00",
      penaltyRecovery: "50000.00",
      commissionClawbackRecovery: "25000.00",
      incomeTax: "0.00",
      employeeSocialSecurity: "0.00",
      employerSocialSecurity: "0.00",
      leaveCompensation: "100000.00",
      noticeCompensation: "0.00",
      eosBenefit: "300000.00",
      otherSettlement: "0.00",
      evidenceNote: "مخالصة شاملة موثقة",
      remainingAdvanceAtRecognition: "0.00",
      excessDebtHandling: null,
      excessDebtWaivedAmount: "0.00",
      total: "575000.00",
      paymentMethod: "نقداً — خزينة الفرع",
      status: "مصروفة",
      snapshotHash: "abc123def456",
    });
    expect(html).toContain("575,000.00 د.ع");
    expect(html).toContain("خمسمئة وخمسة وسبعون ألف");
    expect(html).toContain("إقرار المخالصة الشاملة وإبراء الذمة");
    expect(html).toContain("توقيع وبصمة الموظف");
  });

  it("prints SPOT_BONUS and PENALTY with Arabic decisionNumber without throwing, using decisionId barcode fallback and separating tafqitLine", () => {
    const bonusOk = printHrDecisionNotice({
      kind: "SPOT_BONUS",
      decisionId: 1,
      decisionNumber: "تجريبي",
      decisionDate: "04/12/2026",
      employeeName: "أحمد علي",
      employeeId: 23,
      branchName: "الفرع الرئيسي",
      jobTitle: "مبرمج",
      disbursementLabel: "صرف مباشر (نقد)",
      amount: "1000.00",
      payrollPeriod: "2026-12",
      reason: "تجريبي",
    });
    expect(bonusOk).toBe(true);
    const bonusHtml = writtenHtml.at(-1) ?? "";
    expect(bonusHtml).toContain("تجريبي");
    expect(bonusHtml).toContain("أحمد علي (رقم وظيفي: 23)");
    expect(bonusHtml).toContain("1,000 د.ع");
    expect(bonusHtml).toContain("المبلغ كتابةً (تفقيطاً):");
    expect(bonusHtml).toContain("فقط ألف دينار عراقي لا غير");
    expect(bonusHtml).not.toContain("لا غير د.ع");
    expect(bonusHtml).toContain('title="BON-1"');
    expect(bonusHtml).not.toContain("INV-");

    const penaltyWithIdOk = printHrDecisionNotice({
      kind: "PENALTY",
      decisionId: 13,
      decisionNumber: "تجريبي",
      decisionDate: "04/12/2026",
      employeeName: "أحمد علي",
      employeeId: 23,
      penaltyTypeLabel: "حسم من الراتب",
      amount: "600.00",
      days: "0.00",
      payrollPeriod: "2026-12",
      reason: "تجريبي",
    });
    expect(penaltyWithIdOk).toBe(true);
    const penaltyWithIdHtml = writtenHtml.at(-1) ?? "";
    expect(penaltyWithIdHtml).toContain('title="PEN-13"');
    expect(penaltyWithIdHtml).not.toContain("INV-");
    expect(penaltyWithIdHtml).not.toContain("لا غير د.ع");

    const penaltyNoIdOk = printHrDecisionNotice({
      kind: "PENALTY",
      decisionNumber: "تجريبي",
      decisionDate: "04/12/2026",
      employeeName: "أحمد علي",
      employeeId: 23,
      penaltyTypeLabel: "حسم من الراتب",
      amount: "600.00",
      reason: "تجريبي",
    });
    expect(penaltyNoIdOk).toBe(true);
    const penaltyNoIdHtml = writtenHtml.at(-1) ?? "";
    expect(penaltyNoIdHtml).toContain("تجريبي");
    expect(penaltyNoIdHtml).not.toContain("<rect ");
    expect(penaltyNoIdHtml).not.toContain("INV-");
  });

  it("renders ASCII decisionNumber BON-42 with Code128 SVG without INV- prefix", () => {
    const ok = printHrDecisionNotice({
      kind: "SPOT_BONUS",
      decisionId: 42,
      decisionNumber: "BON-42",
      decisionDate: "04/12/2026",
      employeeName: "سارة حسن",
      employeeId: 10,
      amount: "25000.00",
      reason: "أداء متميز",
    });
    expect(ok).toBe(true);
    const html = writtenHtml.at(-1) ?? "";
    expect(html).toContain('title="BON-42"');
    expect(html).toContain("<svg");
    expect(html).toContain("<rect ");
    expect(html).not.toContain("INV-BON-42");
  });

  it("catches non-ASCII docNum in generic printReportDoc gracefully without throwing", () => {
    const ok = printReportDoc({
      title: "تقرير اختباري",
      docNum: "قرار-٢٠٢٦",
      columns: [{ key: "col", label: "البيان" }],
      rows: [{ col: "بند" }],
    });
    expect(ok).toBe(true);
    const html = writtenHtml.at(-1) ?? "";
    expect(html).toContain("قرار-٢٠٢٦");
  });

  it("uses PR- barcode on payroll signature sheet and keeps tafqit outside grandTotalBar", () => {
    const ok = printPayrollSignatureSheet({
      runId: 82,
      period: "2026-08",
      statusLabel: "مدفوع",
      branchLabel: "الفرع الرئيسي",
      items: [
        {
          employeeId: 12,
          employeeName: "أحمد محمد علي",
          jobTitle: "مسؤول مبيعات",
          grossEarned: "500000.00",
          deductionsWithoutAdvances: "600.00",
          advanceDeduction: "0.00",
          accountingNet: "499400.00",
          netPaid: "499400.00",
          paymentMethodLabel: "نقداً — الخزينة",
        },
      ],
    });
    expect(ok).toBe(true);
    const html = writtenHtml.at(-1) ?? "";
    expect(html).toContain('title="PR-82"');
    expect(html).not.toContain("INV-PR-82");
    expect(html).toContain("تفقيط الإجمالي:");
    expect(html).not.toContain("لا غير د.ع");
  });
});
