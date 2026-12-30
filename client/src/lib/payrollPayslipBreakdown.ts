import { D, round2 } from "@/lib/money";
import {
  fullEmployeeName,
  payTypeLabel,
  type PayslipAdvanceLine,
  type PayslipDto,
  type PayslipPenaltyLine,
  type PayslipPriorDirectPayoutLine,
  type PayslipSpotBonusLine,
  type PayslipStatusKey,
} from "@shared/hr";
import { formatArabicMoneyWords } from "@shared/tafqit";

export type {
  PayslipAdvanceLine,
  PayslipDto,
  PayslipPenaltyLine,
  PayslipPriorDirectPayoutLine,
  PayslipSpotBonusLine,
  PayslipStatusKey,
};

/** لقطات الجزاءات المثبتة في بند المسير؛ غيابها لا يعني أن الجزاء التاريخي صفر. */
export interface PayrollPenaltyProjection {
  penaltyDeduction?: string | null;
  penaltyLines?: Array<{
    penaltyId: number;
    decisionNumber: string;
    amount: string;
    reason?: string | null;
    penaltyType?: string | null;
    remainingAfter?: string | null;
  }> | null;
}

export interface PayrollPayslipBreakdownInput {
  gross: string;
  allowances?: string | null;
  baseSalary?: string | null;
  overtime: string;
  commission: string;
  deductions: string;
  advanceDeduction?: string | null;
  penaltyDeduction?: string | null;
  socialSecurityEmployee?: string | null;
  incomeTax?: string | null;
  net: string;
}

export interface PayrollPayslipBreakdown {
  gross: string;
  allowances: string;
  baseWage: string;
  overtime: string;
  commission: string;
  totalEarnings: string;
  advanceDeduction: string;
  penaltyDeduction: string;
  penaltyDeductionKnown: boolean;
  socialSecurityEmployee: string;
  incomeTax: string;
  otherDeductions: string;
  totalDeductions: string;
  expectedNet: string;
  net: string;
  netDifference: string;
  deductionClassificationGap: string;
  allowancesValid: boolean;
  deductionComponentsValid: boolean;
  netMatches: boolean;
}

function money(value: string | null | undefined) {
  return round2(D(value ?? 0));
}

/**
 * مصدر العرض الوحيد لقسائم الرواتب.
 *
 * `gross` يشمل المخصصات، و`deductions` يشمل كل مكوّناته المسماة. لذلك لا يجوز
 * جمع أيّ منهما مرة ثانية عند عرض المكونات. المساعد لا يصحح لقطة غير متطابقة؛
 * يعيد فروقها صراحةً كي تظهر للمراجع بدلاً من إخفائها بتقريب أو قصّ.
 */
export function buildPayrollPayslipBreakdown(
  input: PayrollPayslipBreakdownInput,
): PayrollPayslipBreakdown {
  const gross = money(input.gross);
  const explicitAllowances =
    input.allowances == null ? null : money(input.allowances);
  const baseSalary = input.baseSalary == null ? null : money(input.baseSalary);
  const allowances =
    explicitAllowances ??
    (baseSalary == null ? money("0") : round2(gross.minus(baseSalary)));
  const baseWage = round2(gross.minus(allowances));
  const overtime = money(input.overtime);
  const commission = money(input.commission);
  const totalEarnings = round2(gross.plus(overtime).plus(commission));

  const advanceDeduction = money(input.advanceDeduction);
  const penaltyDeduction = money(input.penaltyDeduction);
  const socialSecurityEmployee = money(input.socialSecurityEmployee);
  const incomeTax = money(input.incomeTax);
  const totalDeductions = money(input.deductions);
  const namedDeductions = round2(
    advanceDeduction
      .plus(penaltyDeduction)
      .plus(socialSecurityEmployee)
      .plus(incomeTax),
  );
  const deductionClassificationGap = round2(
    totalDeductions.minus(namedDeductions),
  );
  const deductionComponentsValid =
    deductionClassificationGap.greaterThanOrEqualTo(0);
  const otherDeductions = deductionComponentsValid
    ? deductionClassificationGap
    : money("0");

  const expectedNet = round2(totalEarnings.minus(totalDeductions));
  const net = money(input.net);
  const netDifference = round2(net.minus(expectedNet));

  return {
    gross: gross.toFixed(2),
    allowances: allowances.toFixed(2),
    baseWage: baseWage.toFixed(2),
    overtime: overtime.toFixed(2),
    commission: commission.toFixed(2),
    totalEarnings: totalEarnings.toFixed(2),
    advanceDeduction: advanceDeduction.toFixed(2),
    penaltyDeduction: penaltyDeduction.toFixed(2),
    penaltyDeductionKnown: input.penaltyDeduction != null,
    socialSecurityEmployee: socialSecurityEmployee.toFixed(2),
    incomeTax: incomeTax.toFixed(2),
    otherDeductions: otherDeductions.toFixed(2),
    totalDeductions: totalDeductions.toFixed(2),
    expectedNet: expectedNet.toFixed(2),
    net: net.toFixed(2),
    netDifference: netDifference.toFixed(2),
    deductionClassificationGap: deductionClassificationGap.toFixed(2),
    allowancesValid:
      allowances.greaterThanOrEqualTo(0) && allowances.lessThanOrEqualTo(gross),
    deductionComponentsValid,
    netMatches: netDifference.isZero(),
  };
}

export interface PayslipVisibleRow {
  key: string;
  label: string;
  amount: string;
  subNote?: string | null;
}

export interface PayslipVisibleSections {
  earningRows: PayslipVisibleRow[];
  deductionRows: PayslipVisibleRow[];
  advanceRows: PayslipAdvanceLine[];
  deferredAdvanceRows: PayslipAdvanceLine[];
  showAdvanceTable: boolean;
  showRoundingRow: boolean;
  showZeroNetGreenBadge: boolean;
  zeroNetBadgeLabel: string;
  showPriorDirectPayouts: boolean;
  legalReceiptClause: string;
}

/**
 * يطبّق القواعد الست للنقاء البصري في «ورقة الدفع للموظف»:
 * طي البنود الصفرية، إخفاء تقريب الـ 250 د.ع عند الصفر، شارة التسوية الكاملة بالسلف،
 * وفصل المكافآت النقدية المباشرة تحت خط الصافي.
 */
export function buildVisiblePayslipSections(
  dto: PayslipDto,
): PayslipVisibleSections {
  const earningRows: PayslipVisibleRow[] = [];
  if (
    D(dto.baseEarned).gt(0) ||
    (D(dto.grossEarnedTotal).isZero() && dto.spotBonusLines.length === 0)
  ) {
    earningRows.push({
      key: "base",
      label:
        dto.payType === "hourly"
          ? "أجر الساعات المستحق عن الشهر"
          : "الأجر الأساسي المستحق عن الشهر",
      amount: dto.baseEarned,
    });
  }
  if (D(dto.allowancesEarned).gt(0)) {
    earningRows.push({
      key: "allowances",
      label: "البدلات والمخصصات الثابتة",
      amount: dto.allowancesEarned,
    });
  }
  if (D(dto.overtimeAmount).gt(0)) {
    earningRows.push({
      key: "overtime",
      label:
        dto.overtimeHours && D(dto.overtimeHours).gt(0)
          ? `العمل الإضافي (${dto.overtimeHours} ساعات إضافية معتمدة)`
          : "العمل الإضافي المعتمد",
      amount: dto.overtimeAmount,
    });
  }
  const activeBonusLines = dto.spotBonusLines.filter((b) => D(b.amount).gt(0));
  if (activeBonusLines.length > 0) {
    for (const b of activeBonusLines) {
      earningRows.push({
        key: `spotBonus:${b.id}:${b.decisionRef ?? ""}`,
        label: b.decisionRef
          ? `مكافأة الشهر (قرار ${b.decisionRef}: ${b.reason})`
          : `مكافأة الشهر (${b.reason})`,
        amount: b.amount,
      });
    }
  } else if (D(dto.spotBonusAmount).gt(0)) {
    earningRows.push({
      key: "spotBonus",
      label: "مكافأة الشهر المعتمدة",
      amount: dto.spotBonusAmount,
    });
  }
  if (D(dto.leaveEncashmentAmount).gt(0)) {
    earningRows.push({
      key: "leaveEncashment",
      label: "تعويض الإجازات السنوية المستحقة",
      amount: dto.leaveEncashmentAmount,
    });
  }
  if (D(dto.commissionAmount).gt(0)) {
    earningRows.push({
      key: "commission",
      label: `عمولة المبيعات المعتمدة (دورة ${dto.period})`,
      amount: dto.commissionAmount,
    });
  }

  const deductionRows: PayslipVisibleRow[] = [];
  if (D(dto.leaveDeductionAmount).gt(0)) {
    deductionRows.push({
      key: "leaveDeduction",
      label: "غياب / إجازة بدون راتب",
      amount: dto.leaveDeductionAmount,
    });
  }
  if (D(dto.suspensionDeductionAmount).gt(0)) {
    deductionRows.push({
      key: "suspensionDeduction",
      label: "إيقاف مؤقت عن العمل",
      amount: dto.suspensionDeductionAmount,
    });
  }

  const activePenaltyLines = dto.penaltyLines.filter((p) => D(p.amount).gt(0));
  if (activePenaltyLines.length > 0) {
    for (const p of activePenaltyLines) {
      deductionRows.push({
        key: `penalty:${p.penaltyId}`,
        label: `العقوبات الانضباطية — قرار ${p.decisionNumber}${p.reason ? `: ${p.reason}` : ""}`,
        amount: p.amount,
        subNote:
          p.remainingAfter && D(p.remainingAfter).gt(0)
            ? `المتبقي من القرار بعد هذا الشهر: ${p.remainingAfter}`
            : null,
      });
    }
  } else if (D(dto.penaltyDeductionAmount).gt(0)) {
    deductionRows.push({
      key: "penaltyTotal",
      label: "العقوبات الانضباطية",
      amount: dto.penaltyDeductionAmount,
    });
  }

  if (D(dto.manualWageReductionAmount).gt(0)) {
    deductionRows.push({
      key: "manualWageReduction",
      label: "خفض الأجر وخصومات أخرى",
      amount: dto.manualWageReductionAmount,
    });
  }
  if (D(dto.socialSecurityEmployee).gt(0)) {
    deductionRows.push({
      key: "socialSecurityEmployee",
      label: dto.socialSecurityEmployeeRate
        ? `الضمان الاجتماعي (حصة الموظف ${Number(dto.socialSecurityEmployeeRate)}%)`
        : "الضمان الاجتماعي (حصة الموظف)",
      amount: dto.socialSecurityEmployee,
    });
  }
  if (D(dto.incomeTax).gt(0)) {
    deductionRows.push({
      key: "incomeTax",
      label: "ضريبة الدخل المستقطعة",
      amount: dto.incomeTax,
    });
  }

  const visibleAdvanceLines = dto.advanceLines.filter(
    (a) =>
      D(a.deductedNow).gt(0) ||
      D(a.carryoverAmount).gt(0) ||
      Boolean(a.carryoverNote),
  );
  const advanceRows: PayslipAdvanceLine[] =
    visibleAdvanceLines.length > 0
      ? visibleAdvanceLines
      : D(dto.advanceDeductionAmount).gt(0)
        ? [
            {
              advanceId: 0,
              sourceType: "SALARY_ADVANCE",
              label: "استقطاع سلفة راتب",
              voucherNumber: null,
              installmentsCount: 1,
              installmentIndex: null,
              previousBalance: dto.advanceDeductionAmount,
              deductedNow: dto.advanceDeductionAmount,
              remainingBalance: "0.00",
              carryoverAmount: "0.00",
              carryoverNote: null,
            },
          ]
        : [];
  const deferredAdvanceRows = advanceRows.filter(
    (a) =>
      D(a.deductedNow).isZero() &&
      (D(a.carryoverAmount).gt(0) || Boolean(a.carryoverNote)),
  );

  const showZeroNetGreenBadge =
    dto.settledZeroNetAt != null && D(dto.accountingNet).isZero();
  const zeroNetBadgeLabel = dto.settledByAdvancesFully
    ? "مسوّى بالكامل عبر السلف المستلمة (0 د.ع نقداً)"
    : "مسوّى بالكامل عبر الاستقطاعات (0 د.ع نقداً)";

  const isDisbursed = dto.statusKey === "paid" || dto.statusKey === "settled_zero_net";
  const isVoided = dto.statusKey === "cancelled" || dto.statusKey === "reversed";
  const legalReceiptClause = isDisbursed
    ? `أقرّ باستلام المبلغ الصافي أعلاه وصحة تسوية السلف والاستقطاعات لشهر ${dto.period}.`
    : isVoided
      ? `قسيمة ملغاة / معكوسة لشهر ${dto.period} — للمراجعة والأرشفة فقط ولا تُعدّ إقراراً بالاستلام.`
      : `بيان احتساب للمراجعة قبل الصرف لشهر ${dto.period} — لا يُعدّ إقراراً بالاستلام.`;

  return {
    earningRows,
    deductionRows,
    advanceRows,
    deferredAdvanceRows,
    showAdvanceTable: advanceRows.length > 0,
    showRoundingRow: !D(dto.cashRoundingDiff).isZero(),
    showZeroNetGreenBadge,
    zeroNetBadgeLabel,
    showPriorDirectPayouts: dto.priorDirectPayouts.length > 0,
    legalReceiptClause,
  };
}

/**
 * يطبّع استجابة `payroll.myPayslip` (بما فيها تهيئات اختبارات الواجهة القديمة `{ employee, item }`)
 * إلى عقد `PayslipDto` الموحّد.
 */
export function normalizeToPayslipDto(raw: {
  payslip?: PayslipDto | null;
  employee?: {
    id: number;
    firstName?: string | null;
    fatherName?: string | null;
    grandfatherName?: string | null;
    lastName?: string | null;
    position?: string | null;
    department?: string | null;
    branchId?: number | null;
  };
  item?: {
    id?: number;
    runId: number;
    period: string;
    runStatus: string;
    accrualDate?: string | null;
    paidAt?: Date | string | null;
    settledZeroNetAt?: Date | string | null;
    revisionNo?: number | null;
    payType: string;
    hours?: string | null;
    gross: string;
    allowances?: string | null;
    overtime: string;
    commission: string;
    deductions: string;
    advanceDeduction?: string | null;
    penaltyDeduction?: string | null;
    penaltyLines?: Array<{
      penaltyId: number;
      decisionNumber: string;
      amount: string;
      reason?: string | null;
      penaltyType?: string | null;
      remainingAfter?: string | null;
    }> | null;
    socialSecurityEmployee?: string | null;
    socialSecurityEmployeeRate?: string | null;
    incomeTax?: string | null;
    net: string;
    note?: string | null;
  };
}): PayslipDto {
  if (raw.payslip) return raw.payslip;
  const emp = raw.employee;
  const item = raw.item!;
  const bd = buildPayrollPayslipBreakdown({
    gross: item.gross,
    allowances: item.allowances,
    overtime: item.overtime,
    commission: item.commission,
    deductions: item.deductions,
    advanceDeduction: item.advanceDeduction,
    penaltyDeduction: item.penaltyDeduction,
    socialSecurityEmployee: item.socialSecurityEmployee,
    incomeTax: item.incomeTax,
    net: item.net,
  });
  const paidAtStr =
    item.paidAt == null
      ? null
      : typeof item.paidAt === "string"
        ? item.paidAt.slice(0, 10)
        : new Date(item.paidAt).toISOString().slice(0, 10);
  const zeroNetStr =
    item.settledZeroNetAt == null
      ? null
      : typeof item.settledZeroNetAt === "string"
        ? item.settledZeroNetAt
        : new Date(item.settledZeroNetAt).toISOString();
  const isZeroSettled = zeroNetStr != null && D(bd.net).isZero();
  const payType = item.payType === "hourly" ? "hourly" : "monthly";
  const statusKey: PayslipStatusKey = isZeroSettled
    ? "settled_zero_net"
    : paidAtStr != null
      ? "paid"
      : item.runStatus === "draft"
        ? "draft"
        : item.runStatus === "cancelled"
          ? "cancelled"
          : "approved";
  const statusLabel = isZeroSettled
    ? "مسوّى بالكامل عبر السلف المستلمة (0 د.ع نقداً)"
    : statusKey === "paid"
      ? "مدفوع"
      : statusKey === "draft"
        ? "مسوّدة"
        : statusKey === "cancelled"
          ? "ملغى"
          : "معتمد";

  return {
    runId: Number(item.runId),
    itemId: Number(item.id ?? 0),
    revisionNo: Number(item.revisionNo ?? 0),
    snapshotVersion: 2,
    period: item.period,
    accrualDate: item.accrualDate ?? null,
    runStatus: (item.runStatus as PayslipDto["runStatus"]) ?? "approved",
    isReversed: false,
    statusKey,
    statusLabel,
    employeeId: Number(emp?.id ?? 0),
    employeeName: emp ? fullEmployeeName(emp) : "",
    branchId: emp?.branchId != null ? Number(emp.branchId) : null,
    branchName: null,
    department: emp?.department ?? null,
    jobTitle: emp?.position ?? null,
    payType,
    payTypeLabel: payTypeLabel(payType),
    contractSalary: bd.baseWage,
    contractAllowances: bd.allowances,
    workedHours: item.hours ?? null,
    workedDays: null,
    scheduledDays: null,
    overtimeHours: null,
    baseEarned: bd.baseWage,
    allowancesEarned: bd.allowances,
    overtimeAmount: bd.overtime,
    spotBonusAmount: "0.00",
    spotBonusLines: [],
    leaveEncashmentAmount: "0.00",
    commissionAmount: bd.commission,
    grossEarnedTotal: bd.totalEarnings,
    leaveDeductionAmount: "0.00",
    suspensionDeductionAmount: "0.00",
    manualWageReductionAmount: bd.otherDeductions,
    socialSecurityEmployee: bd.socialSecurityEmployee,
    socialSecurityEmployeeRate: item.socialSecurityEmployeeRate ?? null,
    incomeTax: bd.incomeTax,
    penaltyDeductionAmount: bd.penaltyDeduction,
    penaltyDeductionKnown: bd.penaltyDeductionKnown,
    penaltyLines: bd.penaltyDeductionKnown
      ? (item.penaltyLines ?? []).map((pl) => ({
          penaltyId: pl.penaltyId,
          decisionNumber: pl.decisionNumber,
          decisionDate: null,
          penaltyType: pl.penaltyType ?? null,
          reason: pl.reason ?? null,
          amount: money(pl.amount).toFixed(2),
          remainingAfter: pl.remainingAfter ?? null,
        }))
      : [],
    advanceDeductionAmount: bd.advanceDeduction,
    advanceLines: [],
    totalDeductionsAndAdvances: bd.totalDeductions,
    accountingNet: bd.net,
    cashRoundingDiff: "0.00",
    netPaidAmount: bd.net,
    tafqitWords: formatArabicMoneyWords(bd.net),
    paymentMethod: null,
    cashBucket: null,
    paymentReference: null,
    receiptId: null,
    paidAt: paidAtStr,
    settledZeroNetAt: zeroNetStr,
    settledByAdvancesFully: isZeroSettled && D(bd.advanceDeduction).gt(0),
    note: item.note ?? null,
    priorDirectPayouts: [],
  };
}
