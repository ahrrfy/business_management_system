import { formatArabicMoneyWords } from "@shared/tafqit";
import { paymentMethodProse } from "@shared/terms";
import { D, round2 } from "@/lib/money";
import { fmt } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { printReportDoc } from "./reportDoc";

export interface PayrollBatchPrintRow {
  employeeName: string;
  branchName: string;
  receiptId: number | null;
  entitlementAmount: string;
  actualPayout: string;
}

export interface PayrollBatchDisbursementPrintInput {
  runId: number;
  period: string;
  paymentDate: string;
  paymentMethod: string;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  payingBranchName?: string | null;
  actorName?: string | null;
  rows: PayrollBatchPrintRow[];
}

function resolveFundingLabel(
  input: PayrollBatchDisbursementPrintInput,
  includeClearingNote: boolean,
): string {
  if (input.payingBranchName) {
    return includeClearingNote
      ? `صرف مركزي من ${input.payingBranchName} (تسوية بين الفروع)`
      : `صرف مركزي من ${input.payingBranchName}`;
  }
  if (input.cashBucket === "DRAWER") return "درج الوردية المفتوحة";
  return "خزينة كل فرع على حدة";
}

function summarizePayrollBatch(input: PayrollBatchDisbursementPrintInput) {
  let entitlementSum = D(0);
  let payoutSum = D(0);
  let receiptCount = 0;

  const normalized = input.rows.map((row) => {
    const ent = round2(D(row.entitlementAmount));
    const paid = round2(D(row.actualPayout));
    entitlementSum = entitlementSum.plus(ent);
    payoutSum = payoutSum.plus(paid);
    if (row.receiptId != null) receiptCount += 1;
    return { row, ent, paid };
  });

  const totalEntFixed = round2(entitlementSum).toFixed(2);
  const totalPayoutFixed = round2(payoutSum).toFixed(2);
  const diff = round2(payoutSum.minus(entitlementSum));
  const diffLabel = `${diff.gt(0) ? "+" : ""}${fmt(diff.toFixed(2))} د.ع`;

  return {
    normalized,
    receiptCount,
    payoutSum,
    totalEntFixed,
    totalPayoutFixed,
    diff,
    diffLabel,
  };
}

export function buildPayrollBatchThermalDoc(
  input: PayrollBatchDisbursementPrintInput,
): PrintDoc {
  const s = summarizePayrollBatch(input);
  const tableRows = s.normalized.map(({ row, paid }) => [
    `${row.employeeName} (${row.branchName})`,
    row.receiptId != null ? `REC-${row.receiptId}` : "تقريب صفري",
    fmt(paid.toFixed(2)),
  ]);

  const meta: string[] = [
    `المسيّر: PR-${input.runId} (${input.period})`,
    `تاريخ الصرف: ${input.paymentDate}`,
    `طريقة الصرف: ${paymentMethodProse(input.paymentMethod)}`,
    `نمط التمويل: ${resolveFundingLabel(input, false)}`,
    `عدد الموظفين: ${input.rows.length} (السندات: ${s.receiptCount})`,
  ];
  if (input.actorName) meta.push(`المنفّذ: ${input.actorName}`);

  const totals: Array<{ label: string; value: string; emphasize?: boolean }> = [
    { label: "إجمالي الاستحقاق", value: `${fmt(s.totalEntFixed)} د.ع` },
    { label: "المصروف الفعلي (د.ع)", value: `${fmt(s.totalPayoutFixed)} د.ع`, emphasize: true },
  ];
  if (!s.diff.isZero()) {
    totals.push({ label: "صافي فرق التقريب", value: s.diffLabel });
  }
  if (s.payoutSum.gt(0)) {
    totals.push({ label: "تفقيط المصروف", value: formatArabicMoneyWords(s.totalPayoutFixed) });
  }

  return {
    kind: "opening",
    title: "سند صرف دفعة رواتب جماعي",
    subtitle: `فترة ${input.period}`,
    meta,
    columns: ["الموظف / الفرع", "السند", "المصروف"],
    rows: tableRows,
    totals,
    barcodeSet: {
      qrPayload: `PR-BATCH:${input.runId}|P:${input.period}|N:${input.rows.length}|T:${s.totalPayoutFixed}`,
      barcode128: `PR-${input.runId}`,
      displayLabel: `دفعة رواتب PR-${input.runId}`,
    },
    footer: "سند صرف دفعة رواتب معتمد. تتوفر السندات الفردية في سجل دفعات المسيّر.",
  };
}

export async function printPayrollBatchDisbursement(
  input: PayrollBatchDisbursementPrintInput,
  mode: "thermal" | "a4",
): Promise<PrintResult | boolean> {
  if (input.rows.length === 0) return false;
  if (mode === "thermal") {
    return printDoc(buildPayrollBatchThermalDoc(input));
  }

  const s = summarizePayrollBatch(input);
  const rows = s.normalized.map(({ row, ent, paid }) => ({
    employee: row.employeeName,
    branch: row.branchName,
    receipt: row.receiptId != null ? `REC-${row.receiptId}` : "تسوية تقريب (0 نقد)",
    entitlement: fmt(ent.toFixed(2)),
    paid: fmt(paid.toFixed(2)),
  }));

  return printReportDoc({
    title: `سند صرف دفعة رواتب جماعي (${input.period})`,
    docNum: `PR-${input.runId}`,
    barcode: `PR-${input.runId}`,
    docDate: input.paymentDate,
    headerExtra: [
      { label: "شهر المسيّر", value: input.period },
      { label: "طريقة الصرف", value: paymentMethodProse(input.paymentMethod) },
      { label: "نمط التمويل", value: resolveFundingLabel(input, true) },
      { label: "عدد الموظفين / السندات", value: `${input.rows.length} موظف / ${s.receiptCount} سند` },
      ...(input.actorName ? [{ label: "المنفّذ", value: input.actorName }] : []),
    ],
    columns: [
      { key: "employee", label: "الموظف" },
      { key: "branch", label: "فرع الموظف" },
      { key: "receipt", label: "رقم السند" },
      { key: "entitlement", label: "المستحق (د.ع)", align: "left" },
      { key: "paid", label: "المصروف الفعلي (د.ع)", align: "left" },
    ],
    rows,
    summary: [
      { label: "إجمالي الاستحقاق المحدد", value: `${fmt(s.totalEntFixed)} د.ع` },
      ...(!s.diff.isZero()
        ? [{ label: "صافي فرق تقريب النقد", value: s.diffLabel }]
        : []),
      { label: "إجمالي المصروف الفعلي للدفعة", value: `${fmt(s.totalPayoutFixed)} د.ع`, bold: true, large: true },
    ],
    tafqit: s.payoutSum.gt(0) ? formatArabicMoneyWords(s.totalPayoutFixed) : null,
    tafqitLabel: "تفقيط إجمالي المصروف:",
    note: "يُثبت هذا الكشف تنفيذ دفعة الرواتب الجماعية وسنداتها الفردية المرتبطة في النظام المحاسبي.",
    signatures: [
      { label: "أمين الصندوق / المنفّذ" },
      { label: "المحاسبة والمراجعة" },
      { label: "اعتماد الإدارة / المالك" },
    ],
  });
}
