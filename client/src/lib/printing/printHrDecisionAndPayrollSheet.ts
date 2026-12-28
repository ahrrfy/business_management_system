import { formatArabicMoneyWords } from "@shared/tafqit";
import { D, round2 } from "@/lib/money";
import { fmt, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { printReportDoc } from "./reportDoc";

export interface HrDecisionNoticePrintInput {
  kind: "SPOT_BONUS" | "PENALTY" | "SUSPENSION";
  decisionId?: number;
  decisionNumber: string;
  decisionDate: string;
  employeeName: string;
  employeeId: number;
  branchName?: string | null;
  jobTitle?: string | null;
  penaltyTypeLabel?: string | null;
  disbursementLabel?: string | null;
  amount?: string | null;
  days?: string | number | null;
  suspensionFrom?: string | null;
  suspensionTo?: string | null;
  payrollPeriod?: string | null;
  reason: string;
}

const isAsciiPrintable = (s: string): boolean => /^[\x20-\x7E]+$/.test(s);

function resolveDecisionBarcode(input: HrDecisionNoticePrintInput): string | false {
  const prefix =
    input.kind === "SPOT_BONUS" ? "BON" : input.kind === "SUSPENSION" ? "SUSP" : "PEN";
  const trimmed = input.decisionNumber.trim();
  if (trimmed && isAsciiPrintable(trimmed)) {
    return /^\d+$/.test(trimmed) ? `${prefix}-${trimmed}` : trimmed;
  }
  if (input.decisionId != null) {
    return `${prefix}-${input.decisionId}`;
  }
  return false;
}

export function printHrDecisionNotice(input: HrDecisionNoticePrintInput): boolean {
  const title =
    input.kind === "SPOT_BONUS"
      ? "قرار إداري — منح مكافأة استثنائية"
      : input.kind === "SUSPENSION"
        ? "قرار إداري — إيقاف مؤقت عن العمل"
        : "قرار إداري — إشعار جزاء / استقطاع راتب";

  const amt = round2(D(input.amount ?? 0));
  const effectSummary =
    input.kind === "SPOT_BONUS"
      ? `${fmt(amt.toFixed(2))} د.ع (${input.disbursementLabel ?? "إضافة لمسيّر الراتب"})`
      : input.kind === "SUSPENSION"
        ? `إيقاف فعلي من ${input.suspensionFrom ?? "—"} إلى ${input.suspensionTo ?? "—"}${input.days ? ` (${String(input.days)} يوم عمل)` : ""}`
        : amt.gt(0)
          ? `خصم ${fmt(amt.toFixed(2))} د.ع${input.days && D(input.days).gt(0) ? ` (${String(input.days)} يوم)` : ""}`
          : input.penaltyTypeLabel ?? "جزاء إداري";

  return printReportDoc({
    title,
    docNum: input.decisionNumber,
    barcode: resolveDecisionBarcode(input),
    docDate: input.decisionDate,
    headerExtra: [
      { label: "الموظف", value: `${input.employeeName} (EMP-${input.employeeId})` },
      ...(input.branchName ? [{ label: "الفرع", value: input.branchName }] : []),
      ...(input.jobTitle ? [{ label: "الوظيفة", value: input.jobTitle }] : []),
      ...(input.payrollPeriod ? [{ label: "شهر الأثر الراتبي", value: input.payrollPeriod }] : []),
    ],
    columns: [
      { key: "type", label: "نوع القرار" },
      { key: "reason", label: "السبب والتسبيب الإداري" },
      { key: "effect", label: "الأثر المالي / الوظيفي", align: "left" },
    ],
    rows: [
      {
        type:
          input.penaltyTypeLabel ??
          (input.kind === "SPOT_BONUS" ? "مكافأة استثنائية" : "قرار إداري"),
        reason: input.reason,
        effect: effectSummary,
      },
    ],
    showIndex: false,
    summary: amt.gt(0)
      ? [
          {
            label: input.kind === "SPOT_BONUS" ? "صافي المكافأة المقررة" : "مبلغ الاستقطاع المقرر",
            value: `${fmt(amt.toFixed(2))} د.ع`,
            bold: true,
            large: true,
          },
        ]
      : undefined,
    tafqit: amt.gt(0) ? formatArabicMoneyWords(amt.toFixed(2)) : null,
    note: "يُحفظ أصل هذا القرار في الملف الوظيفي للموظف وينعكس أثره المالي تلقائياً في مسيّر رواتب الشهر المعني.",
    signatures: [
      { label: "إدارة الموارد البشرية / المدير المفوّض" },
      { label: "توقيع الموظف بالتبلّغ والاستلام", subtext: "الاسم والتوقيع والتاريخ: ____________________" },
    ],
  });
}

export function buildHrDecisionThermalDoc(input: HrDecisionNoticePrintInput): PrintDoc {
  const title =
    input.kind === "SPOT_BONUS"
      ? "إشعار مكافأة استثنائية"
      : input.kind === "SUSPENSION"
        ? "إشعار إيقاف مؤقت عن العمل"
        : "إشعار جزاء / استقطاع راتب";
  const amt = round2(D(input.amount ?? 0));
  const bc = resolveDecisionBarcode(input);
  const meta: string[] = [
    `رقم القرار: ${input.decisionNumber}`,
    `التاريخ: ${input.decisionDate}`,
    `الموظف: ${input.employeeName} (EMP-${input.employeeId})`,
    ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
    ...(input.jobTitle ? [`الوظيفة: ${input.jobTitle}`] : []),
    ...(input.payrollPeriod ? [`شهر الأثر: ${input.payrollPeriod}`] : []),
    ...(input.penaltyTypeLabel ? [`التصنيف: ${input.penaltyTypeLabel}`] : []),
    ...(input.disbursementLabel ? [`آلية الصرف: ${input.disbursementLabel}`] : []),
    ...(input.kind === "SUSPENSION"
      ? [`مدة الإيقاف: من ${input.suspensionFrom ?? "—"} إلى ${input.suspensionTo ?? "—"}`]
      : []),
    `السبب: ${input.reason}`,
  ];
  const totals: { label: string; value: string; emphasize?: boolean }[] = amt.gt(0)
    ? [
        {
          label: input.kind === "SPOT_BONUS" ? "صافي المكافأة" : "مبلغ الاستقطاع",
          value: `${fmt(amt.toFixed(2))} د.ع`,
          emphasize: true,
        },
        { label: "تفقيط المبلغ", value: formatArabicMoneyWords(amt.toFixed(2)) },
      ]
    : [];

  return {
    kind: "opening",
    title,
    subtitle: input.decisionNumber,
    meta,
    ...(totals.length ? { totals } : {}),
    ...(bc
      ? {
          barcodeSet: {
            qrPayload: `HRDEC:${bc}`,
            barcode128: bc,
            displayLabel: `${title} — ${input.decisionNumber}`,
          },
        }
      : {}),
    footer: "توقيع الموظف بالتبلّغ: ____________________",
  };
}

export async function printHrDecisionThermal(
  input: HrDecisionNoticePrintInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildHrDecisionThermalDoc(input), options);
}

export interface PayrollSignatureSheetItem {
  employeeId: number;
  employeeName: string;
  jobTitle?: string | null;
  isReversed?: boolean;
  grossEarned: string;
  deductionsWithoutAdvances: string;
  advanceDeduction: string;
  accountingNet: string;
  netPaid: string;
  paymentMethodLabel: string;
}

export interface PayrollSignatureSheetInput {
  runId: number;
  period: string;
  statusLabel: string;
  branchLabel?: string | null;
  items: PayrollSignatureSheetItem[];
}

export function printPayrollSignatureSheet(input: PayrollSignatureSheetInput): boolean {
  const active = input.items.filter((it) => !it.isReversed);
  let sumGross = D(0);
  let sumDed = D(0);
  let sumAdv = D(0);
  let sumPaid = D(0);

  const rows = active.map((it) => {
    const gross = round2(D(it.grossEarned));
    const ded = round2(D(it.deductionsWithoutAdvances));
    const adv = round2(D(it.advanceDeduction));
    const paid = round2(D(it.netPaid));
    sumGross = sumGross.plus(gross);
    sumDed = sumDed.plus(ded);
    sumAdv = sumAdv.plus(adv);
    sumPaid = sumPaid.plus(paid);
    return {
      employee: it.jobTitle ? `${it.employeeName} — ${it.jobTitle}` : it.employeeName,
      gross: fmt(gross.toFixed(2)),
      deductions: ded.gt(0) ? `−${fmt(ded.toFixed(2))}` : "0.00",
      advances: adv.gt(0) ? `−${fmt(adv.toFixed(2))}` : "0.00",
      netPaid: fmt(paid.toFixed(2)),
      method: it.paymentMethodLabel || "—",
      signature: "                        ",
    };
  });

  const totalPaidFixed = round2(sumPaid).toFixed(2);
  return printReportDoc({
    title: `كشف تسليم وتوقيع رواتب الموظفين — ${input.period}`,
    docNum: `PR-${input.runId}`,
    barcode: `PR-${input.runId}`,
    orientation: "landscape",
    headerExtra: [
      { label: "شهر المسيّر", value: input.period },
      { label: "الحالة", value: input.statusLabel },
      { label: "الفرع", value: input.branchLabel || "كل الفروع" },
      { label: "عدد الموظفين الفعالين", value: active.length.toLocaleString("ar-IQ-u-nu-latn") },
    ],
    columns: [
      { key: "employee", label: "الموظف والوظيفة" },
      { key: "gross", label: "إجمالي الاستحقاق", align: "left" },
      { key: "deductions", label: "الاستقطاعات والجزاءات", align: "left" },
      { key: "advances", label: "استرداد السلف والأقساط", align: "left" },
      { key: "netPaid", label: "الصافي المسلّم فعلياً", align: "left" },
      { key: "method", label: "طريقة الصرف" },
      { key: "signature", label: "توقيع المستلم بالقبض" },
    ],
    rows,
    summary: [
      { label: "إجمالي الاستحقاقات", value: `${fmt(round2(sumGross).toFixed(2))} د.ع` },
      { label: "إجمالي الاستقطاعات والجزاءات", value: `${fmt(round2(sumDed).toFixed(2))} د.ع` },
      { label: "إجمالي استرداد السلف والأقساط", value: `${fmt(round2(sumAdv).toFixed(2))} د.ع` },
      { label: "إجمالي المبالغ الصافية المسلّمة", value: `${fmt(totalPaidFixed)} د.ع`, bold: true, large: true },
    ],
    tafqit: formatArabicMoneyWords(totalPaidFixed),
    tafqitLabel: "تفقيط الإجمالي:",
    note: "يُستثنى من هذا الكشف أي بند راتب معكوس استحقاقه (ACCRUAL_REVERSAL). توقيع الموظف في الخانة المخصصة إقرار باستلام صافي راتبه وتسوية سلفه واستقطاعاته للشهر المذكور.",
    signatures: [
      { label: "أمين الصندوق / المحاسب" },
      { label: "مراجعة الموارد البشرية" },
      { label: "اعتماد الإدارة / المالك" },
    ],
  });
}
