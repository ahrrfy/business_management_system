import { eq, or } from "drizzle-orm";
import {
  employeeAdvanceRepaymentRequests,
  employeeSpotBonuses,
  payrollAccountingEvents,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";

export type HrReceiptMovementKind =
  | "PAYROLL_SALARY_PAYOUT"
  | "PAYROLL_SALARY_RETURN"
  | "PAYROLL_TAX_REMITTANCE"
  | "PAYROLL_SS_REMITTANCE"
  | "PAYROLL_REMITTANCE_RETURN"
  | "EMPLOYEE_ADVANCE"
  | "ADVANCE_REPAYMENT"
  | "ADVANCE_REPAYMENT_RETURN"
  | "SPOT_BONUS"
  | "SPOT_BONUS_RETURN"
  | "COMMISSION_STANDALONE_PAYOUT"
  | "COMMISSION_STANDALONE_PAYOUT_RETURN"
  | "LEAVE_ENCASHMENT"
  | "LEAVE_ENCASHMENT_RETURN"
  | "TERMINATION_SETTLEMENT"
  | "SHIFT_VARIANCE";

export interface HrReceiptClassification {
  kind: HrReceiptMovementKind;
  /** العنوان العربي الدقيق لنوع حركة الموارد البشرية/الرواتب. */
  label: string;
  /** التصنيف المختصر للتقارير واليوميات. */
  shortCategory: string;
  /** نوع الطرف في كشف الهوية المالية. */
  partyKind: "employee" | "entity" | "system";
  /** هل الحركة تسوية التزام/ذمة ميزانية (لا مصروف تشغيلي ولا إيراد مبيعات)؟ */
  isBalanceSheetSettlement: boolean;
}

export interface ClassifyHrReceiptInput {
  direction?: string | null;
  voucherNumber?: string | null;
  referenceNumber?: string | null;
  internalNote?: string | null;
  payrollEventKind?: string | null;
  spotBonusLinked?: boolean;
  spotBonusReturnLinked?: boolean;
  advanceRepaymentKind?: string | null;
  employeeAdvanceLinked?: boolean;
}

function readInternalNoteKind(note: string | null | undefined): string | null {
  if (!note) return null;
  const trimmed = note.trim();
  const raw = trimmed.startsWith("@SYSTEM_PAYMENT_REQUEST:")
    ? trimmed.slice("@SYSTEM_PAYMENT_REQUEST:".length)
    : trimmed;
  if (!raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown; requestKind?: unknown };
    if (
      parsed.kind === "EMPLOYEE_ADVANCE_REPAYMENT" &&
      typeof parsed.requestKind === "string"
    ) {
      return `EMPLOYEE_ADVANCE_REPAYMENT:${parsed.requestKind}`;
    }
    return typeof parsed.kind === "string" ? parsed.kind : null;
  } catch {
    return null;
  }
}

export function classifyHrReceipt(
  input: ClassifyHrReceiptInput,
): HrReceiptClassification | null {
  const dir = input.direction === "IN" ? "IN" : "OUT";
  const vNum = (input.voucherNumber ?? "").trim().toUpperCase();
  const ref = (input.referenceNumber ?? "").trim().toUpperCase();
  const pKind = (input.payrollEventKind ?? "").trim().toUpperCase();
  const noteKind = readInternalNoteKind(input.internalNote);

  if (
    vNum.startsWith("ADVREP-IN-") ||
    (ref.startsWith("ADVREP-") && dir === "IN") ||
    input.advanceRepaymentKind === "REPAYMENT" ||
    noteKind === "EMPLOYEE_ADVANCE_REPAYMENT:REPAYMENT"
  ) {
    return {
      kind: "ADVANCE_REPAYMENT",
      label: "سداد سلفة موظف",
      shortCategory: "سداد سلف موظفين",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (
    vNum.startsWith("ADVREP-OUT-") ||
    (ref.startsWith("ADVREP-") && dir === "OUT") ||
    input.advanceRepaymentKind === "RETURN" ||
    noteKind === "EMPLOYEE_ADVANCE_REPAYMENT:RETURN"
  ) {
    return {
      kind: "ADVANCE_REPAYMENT_RETURN",
      label: "إعادة سداد سلفة موظف",
      shortCategory: "إعادة سداد سلف موظفين",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (
    ref.startsWith("COMM-RUN-REV-") ||
    (ref.startsWith("COMM-RUN-") && dir === "IN") ||
    noteKind === "COMMISSION_STANDALONE_PAYOUT_RETURN"
  ) {
    return {
      kind: "COMMISSION_STANDALONE_PAYOUT_RETURN",
      label: "استرداد / عكس صرف عمولات مستقلة",
      shortCategory: "الرواتب والأجور — عكس عمولات مستقلة",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("COMM-RUN-") ||
    noteKind === "COMMISSION_STANDALONE_PAYOUT"
  ) {
    return {
      kind: "COMMISSION_STANDALONE_PAYOUT",
      label: "صرف عمولات مستقلة",
      shortCategory: "الرواتب والأجور — عمولات مستقلة",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("EMP-BONUS-RETURN:") ||
    input.spotBonusReturnLinked === true ||
    (noteKind === "EMPLOYEE_SPOT_BONUS_RETURN" && dir === "IN")
  ) {
    return {
      kind: "SPOT_BONUS_RETURN",
      label: "استرداد مكافأة استثنائية فورية",
      shortCategory: "الرواتب والأجور — استرداد مكافآت فورية",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("EMP-LEAVE-ENC-RETURN:") ||
    (noteKind === "EMPLOYEE_LEAVE_ENCASHMENT_RETURN" && dir === "IN")
  ) {
    return {
      kind: "LEAVE_ENCASHMENT_RETURN",
      label: "استرداد تعويض إجازات فوري",
      shortCategory: "الرواتب والأجور — استرداد تعويض إجازات",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("EMP-LEAVE-ENC:") ||
    noteKind === "EMPLOYEE_LEAVE_ENCASHMENT"
  ) {
    return {
      kind: "LEAVE_ENCASHMENT",
      label: "صرف تعويض إجازات فوري",
      shortCategory: "الرواتب والأجور — تعويض إجازات",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("EMP-BONUS:") ||
    input.spotBonusLinked === true ||
    noteKind === "EMPLOYEE_SPOT_BONUS"
  ) {
    return {
      kind: "SPOT_BONUS",
      label: "صرف مكافأة استثنائية فورية",
      shortCategory: "الرواتب والأجور — مكافآت فورية",
      partyKind: "employee",
      isBalanceSheetSettlement: false,
    };
  }

  if (
    ref.startsWith("EMP-ADV-") ||
    input.employeeAdvanceLinked === true ||
    noteKind === "EMPLOYEE_ADVANCE"
  ) {
    return {
      kind: "EMPLOYEE_ADVANCE",
      label: "صرف سلفة موظف",
      shortCategory: "سلف موظفين",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (
    ref.startsWith("TERM-SETTLEMENT-") ||
    ref.startsWith("TERM-RETURN-") ||
    noteKind === "TERMINATION_SETTLEMENT"
  ) {
    return {
      kind: "TERMINATION_SETTLEMENT",
      label:
        dir === "IN" || ref.startsWith("TERM-RETURN-")
          ? "استرداد تسوية نهاية خدمة"
          : "صرف تسوية نهاية خدمة",
      shortCategory: "تسوية نهاية الخدمة",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (pKind === "SALARY_PAYMENT") {
    return {
      kind: "PAYROLL_SALARY_PAYOUT",
      label: "صرف صافي راتب (مسيّر الأجور)",
      shortCategory: "رواتب وأجور",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (pKind === "SALARY_PAYMENT_RETURN") {
    return {
      kind: "PAYROLL_SALARY_RETURN",
      label: "استرداد راتب مصروف (مسيّر الأجور)",
      shortCategory: "استرداد رواتب",
      partyKind: "employee",
      isBalanceSheetSettlement: true,
    };
  }

  if (pKind === "TAX_REMITTANCE") {
    return {
      kind: "PAYROLL_TAX_REMITTANCE",
      label: "توريد استقطاعات ضريبة الدخل",
      shortCategory: "استقطاعات قانونية",
      partyKind: "entity",
      isBalanceSheetSettlement: true,
    };
  }

  if (pKind === "SOCIAL_SECURITY_REMITTANCE") {
    return {
      kind: "PAYROLL_SS_REMITTANCE",
      label: "توريد استقطاعات الضمان الاجتماعي",
      shortCategory: "استقطاعات قانونية",
      partyKind: "entity",
      isBalanceSheetSettlement: true,
    };
  }

  if (pKind === "REMITTANCE_RETURN") {
    return {
      kind: "PAYROLL_REMITTANCE_RETURN",
      label: "استرداد توريد استقطاعات قانونية",
      shortCategory: "استرداد استقطاعات",
      partyKind: "entity",
      isBalanceSheetSettlement: true,
    };
  }

  if (/^SV-[1-9]\d*$/.test(ref)) {
    return {
      kind: "SHIFT_VARIANCE",
      label:
        dir === "IN"
          ? "تسوية زيادة نقد وردية"
          : "تسوية عجز وردية بذمة موظف",
      shortCategory: "فروقات نقد الورديات",
      partyKind: dir === "OUT" ? "employee" : "system",
      isBalanceSheetSettlement: true,
    };
  }

  return null;
}

/**
 * فحص سلطوي داخل معاملة DB لمعرفة هل الإيصال مملوك لدفتر فرعي للرواتب/السلف/المكافآت
 * ولا يجوز إعادة تصنيفه يدوياً أو إلغاؤه كسند عام حر (مع استثناء سلفة EMP-ADV التي لها مسار إلغاء مخصص).
 */
export async function detectNonCancellableHrSubledgerReceiptTx(
  tx: Tx,
  receipt: {
    id: number;
    voucherNumber?: string | null;
    referenceNumber?: string | null;
    internalNote?: string | null;
  },
): Promise<
  | "ADVANCE_REPAYMENT"
  | "SPOT_BONUS"
  | "PAYROLL_EVENT"
  | "COMMISSION_STANDALONE_PAYOUT"
  | null
> {
  const vNum = (receipt.voucherNumber ?? "").trim().toUpperCase();
  const ref = (receipt.referenceNumber ?? "").trim().toUpperCase();
  const noteKind = readInternalNoteKind(receipt.internalNote);

  if (
    ref.startsWith("COMM-RUN-") ||
    noteKind === "COMMISSION_STANDALONE_PAYOUT" ||
    noteKind === "COMMISSION_STANDALONE_PAYOUT_RETURN"
  ) {
    return "COMMISSION_STANDALONE_PAYOUT";
  }
  if (
    vNum.startsWith("ADVREP-") ||
    ref.startsWith("ADVREP-") ||
    noteKind?.startsWith("EMPLOYEE_ADVANCE_REPAYMENT")
  ) {
    return "ADVANCE_REPAYMENT";
  }
  if (
    ref.startsWith("EMP-BONUS:") ||
    ref.startsWith("EMP-BONUS-RETURN:") ||
    ref.startsWith("EMP-LEAVE-ENC:") ||
    ref.startsWith("EMP-LEAVE-ENC-RETURN:") ||
    noteKind === "EMPLOYEE_SPOT_BONUS" ||
    noteKind === "EMPLOYEE_SPOT_BONUS_RETURN" ||
    noteKind === "EMPLOYEE_LEAVE_ENCASHMENT" ||
    noteKind === "EMPLOYEE_LEAVE_ENCASHMENT_RETURN"
  ) {
    return "SPOT_BONUS";
  }

  const [advRepLink, spotBonusLink, payrollLink] = await Promise.all([
    tx
      .select({ id: employeeAdvanceRepaymentRequests.id })
      .from(employeeAdvanceRepaymentRequests)
      .where(eq(employeeAdvanceRepaymentRequests.receiptId, Number(receipt.id)))
      .limit(1),
    tx
      .select({ id: employeeSpotBonuses.id })
      .from(employeeSpotBonuses)
      .where(
        or(
          eq(employeeSpotBonuses.voucherId, Number(receipt.id)),
          eq(employeeSpotBonuses.returnReceiptId, Number(receipt.id)),
        ),
      )
      .limit(1),
    tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.receiptId, Number(receipt.id)))
      .limit(1),
  ]);

  if (advRepLink.length > 0) return "ADVANCE_REPAYMENT";
  if (spotBonusLink.length > 0) return "SPOT_BONUS";
  if (payrollLink.length > 0) return "PAYROLL_EVENT";
  return null;
}
