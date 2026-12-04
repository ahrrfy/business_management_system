import Decimal from "decimal.js";
import { D, round2 } from "@/lib/money";
import { paymentMethodProse } from "@shared/terms";

export type ExcessDebtHandlingMode =
  | "KEEP_AS_CLAIMABLE_RECEIVABLE"
  | "WRITE_OFF_WITH_WAIVER";

export type TerminationSettlementBreakdown = {
  earnedGrossWages: string;
  wageReductions: string;
  advanceRecovery: string;
  penaltyRecovery: string;
  commissionClawbackRecovery: string;
  incomeTax: string;
  employeeSocialSecurity: string;
  employerSocialSecurity: string;
  leaveCompensation: string;
  noticeCompensation: string;
  eosBenefit: string;
  otherSettlement: string;
  otherSettlementLabel: string;
};

export const EMPTY_TERMINATION_SETTLEMENT: TerminationSettlementBreakdown = {
  earnedGrossWages: "",
  wageReductions: "",
  advanceRecovery: "",
  penaltyRecovery: "",
  commissionClawbackRecovery: "",
  incomeTax: "",
  employeeSocialSecurity: "",
  employerSocialSecurity: "",
  leaveCompensation: "",
  noticeCompensation: "",
  eosBenefit: "",
  otherSettlement: "",
  otherSettlementLabel: "",
};

export function terminationEarnedNet(
  value: TerminationSettlementBreakdown,
): string {
  return round2(
    D(value.earnedGrossWages || 0)
      .minus(D(value.wageReductions || 0))
      .minus(D(value.incomeTax || 0))
      .minus(D(value.employeeSocialSecurity || 0)),
  ).toFixed(2);
}

export function terminationNetAbsorbableEntitlements(
  value: TerminationSettlementBreakdown,
): string {
  return round2(
    D(terminationEarnedNet(value))
      .plus(D(value.leaveCompensation || 0))
      .plus(D(value.noticeCompensation || 0))
      .plus(D(value.eosBenefit || 0))
      .plus(D(value.otherSettlement || 0)),
  ).toFixed(2);
}

export function terminationTotalOffsets(
  value: TerminationSettlementBreakdown,
): string {
  return round2(
    D(value.advanceRecovery || 0)
      .plus(D(value.penaltyRecovery || 0))
      .plus(D(value.commissionClawbackRecovery || 0)),
  ).toFixed(2);
}

export function terminationSettlementTotal(
  value: TerminationSettlementBreakdown,
): string {
  return round2(
    D(terminationNetAbsorbableEntitlements(value)).minus(
      D(terminationTotalOffsets(value)),
    ),
  ).toFixed(2);
}

export function computeFullOffsetDistribution(params: {
  netAbsorbableEntitlements: string;
  regularAdvanceBalance: string;
  clawbackBalance: string;
  openPenaltyBalance: string;
}): {
  advanceRecovery: string;
  commissionClawbackRecovery: string;
  penaltyRecovery: string;
} {
  let rem = Decimal.max(0, round2(D(params.netAbsorbableEntitlements || 0)));
  const regAdv = Decimal.min(rem, Decimal.max(0, round2(D(params.regularAdvanceBalance || 0))));
  rem = round2(rem.minus(regAdv));
  const clawback = Decimal.min(rem, Decimal.max(0, round2(D(params.clawbackBalance || 0))));
  rem = round2(rem.minus(clawback));
  const penalty = Decimal.min(rem, Decimal.max(0, round2(D(params.openPenaltyBalance || 0))));
  return {
    advanceRecovery: regAdv.gt(0) ? regAdv.toFixed(2) : "",
    commissionClawbackRecovery: clawback.gt(0) ? clawback.toFixed(2) : "",
    penaltyRecovery: penalty.gt(0) ? penalty.toFixed(2) : "",
  };
}

export function resolvePrefilledLeaveCompensation(params: {
  prevEmployeeId: number | null;
  prevAutoValue: string | null;
  employeeId: number | null;
  currentLeaveCompensation: string;
  preview: { unusedDays: number | string; encashmentAmount: string } | null | undefined;
}): {
  nextLeaveCompensation: string;
  nextEmployeeId: number | null;
  nextAutoValue: string | null;
} {
  const empNum = params.employeeId && params.employeeId > 0 ? Number(params.employeeId) : null;
  if (empNum == null) {
    return {
      nextLeaveCompensation:
        params.prevAutoValue != null &&
        params.currentLeaveCompensation === params.prevAutoValue
          ? ""
          : params.currentLeaveCompensation,
      nextEmployeeId: null,
      nextAutoValue: null,
    };
  }
  const switchedEmployee =
    params.prevEmployeeId != null && params.prevEmployeeId !== empNum;
  let baseLeave = params.currentLeaveCompensation;
  let trackedEmpId = params.prevEmployeeId;
  let trackedAutoValue = params.prevAutoValue;
  if (switchedEmployee) {
    if (
      params.prevAutoValue != null &&
      baseLeave === params.prevAutoValue
    ) {
      baseLeave = "";
    }
    trackedEmpId = null;
    trackedAutoValue = null;
  }
  if (trackedEmpId !== empNum && params.preview != null) {
    trackedEmpId = empNum;
    if (D(params.preview.unusedDays || 0).gt(0) && baseLeave.trim() === "") {
      return {
        nextLeaveCompensation: params.preview.encashmentAmount,
        nextEmployeeId: empNum,
        nextAutoValue: params.preview.encashmentAmount,
      };
    }
    return {
      nextLeaveCompensation: baseLeave,
      nextEmployeeId: empNum,
      nextAutoValue: null,
    };
  }
  return {
    nextLeaveCompensation: baseLeave,
    nextEmployeeId: trackedEmpId,
    nextAutoValue: trackedAutoValue,
  };
}

export function validateTerminationSettlement(
  value: TerminationSettlementBreakdown,
): string | null {
  const entries = [
    ["إجمالي الأجور المكتسبة", value.earnedGrossWages],
    ["تخفيضات الأجر", value.wageReductions],
    ["استرداد السلفة", value.advanceRecovery],
    ["استرداد العقوبات المعتمدة", value.penaltyRecovery],
    ["استرداد العمولات المستردة", value.commissionClawbackRecovery],
    ["ضريبة الدخل", value.incomeTax],
    ["حصة الموظف من الضمان", value.employeeSocialSecurity],
    ["حصة الشركة من الضمان", value.employerSocialSecurity],
    ["بدل الإجازات", value.leaveCompensation],
    ["بدل الإشعار", value.noticeCompensation],
    ["مكافأة نهاية الخدمة", value.eosBenefit],
    ["المستحق الآخر", value.otherSettlement],
  ] as const;
  for (const [label, raw] of entries) {
    const amount = D(raw || 0);
    if (!amount.isFinite() || amount.isNegative() || !amount.eq(round2(amount))) {
      return `${label}: أدخل مبلغاً غير سالب بمنزلتين عشريتين كحد أقصى.`;
    }
  }
  const earnedNet = D(terminationEarnedNet(value));
  if (earnedNet.isNegative()) {
    return "صافي الأجور المكتسبة لا يجوز أن يكون سالباً.";
  }
  const totalSettlement = D(terminationSettlementTotal(value));
  if (totalSettlement.isNegative()) {
    return "إجمالي مقاصة السلف والعقوبات والعمولات يتجاوز إجمالي المستحقات القابلة للمقاصة.";
  }
  if (D(value.otherSettlement || 0).gt(0) && !value.otherSettlementLabel.trim()) {
    return "تصنيف المستحق الآخر إلزامي عندما تكون له قيمة.";
  }
  return null;
}

export const TERMINATION_PAYMENT_METHODS = ["CASH", "CARD", "TRANSFER", "WALLET"] as const;
export function terminationPaymentMethodLabel(method: string, direction: "IN" | "OUT" = "OUT"): string {
  return method === "CASH"
    ? `${paymentMethodProse(method)} ${direction === "IN" ? "إلى" : "من"} الخزينة`
    : method === "" ? "" : paymentMethodProse(method);
}
export const TERMINATION_PAYMENT_METHOD_LABEL: Record<string, string> = Object.fromEntries(
  TERMINATION_PAYMENT_METHODS.map((method) => [method, terminationPaymentMethodLabel(method)]),
);
