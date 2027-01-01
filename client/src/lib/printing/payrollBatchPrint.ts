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

export function buildPayrollBatchThermalDoc(
  input: PayrollBatchDisbursementPrintInput,
): PrintDoc {
  let entitlementSum = D(0);
  let payoutSum = D(0);
  const receiptCount = input.rows.filter((r) => r.receiptId != null).length;

  const tableRows = input.rows.map((row) => {
    const ent = round2(D(row.entitlementAmount));
    const paid = round2(D(row.actualPayout));
    entitlementSum = entitlementSum.plus(ent);
    payoutSum = payoutSum.plus(paid);
    return [
      `${row.employeeName} (${row.branchName})`,
      row.receiptId != null ? `REC-${row.receiptId}` : "تقريب صفري",
      `${fmt(paid.toFixed(2))}`,
    ];
  });

  const totalPayoutFixed = round2(payoutSum).toFixed(2);
  const totalEntFixed = round2(entitlementSum).toFixed(2);
  const diff = round2(payoutSum.minus(entitlementSum));
  const methodLabel = paymentMethodProse(input.paymentMethod);
  const fundingLabel = input.payingBranchName
    ? `صرف مركزي من ${input.payingBranchName}`
    : input.cashBucket === "DRAWER"
      ? "درج الوردية المفتوحة"
      : "خزينة كل فرع على حدة";

  const meta: string[] = [
    `المسيّر: PR-${input.runId} (${input.period})`,
    `تاريخ الصرف: ${input.paymentDate}`,
    `طريقة الصرف: ${methodLabel}`,
    `نمط التمويل: ${fundingLabel}`,
    `عدد الموظفين: ${input.rows.length} (السندات: ${receiptCount})`,
  ];
  if (input.actorName) meta.push(`المنفّذ: ${input.actorName}`);

  const totals: Array<{ label: string; value: string; emphasize?: boolean }> = [
    { label: "إجمالي الاستحقاق", value: `${fmt(totalEntFixed)} د.ع` },
    { label: "المصروف الفعلي (د.ع)", value: `${fmt(totalPayoutFixed)} د.ع`, emphasize: true },
  ];
  if (!diff.isZero()) {
    totals.push({
      label: "صافي فرق التقريب",
      value: `${diff.gt(0) ? "+" : ""}${fmt(diff.toFixed(2))} د.ع`,
    });
  }
  if (payoutSum.gt(0)) {
    totals.push({ label: "تفقيط المصروف", value: formatArabicMoneyWords(totalPayoutFixed) });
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
      qrPayload: `PR-BATCH:${input.runId}|P:${input.period}|N:${input.rows.length}|T:${totalPayoutFixed}`,
      barcode128: `PR-${input.runId}`,
      displayLabel: `دفعة رواتب PR-${input.runId}`,
    },
    footer: "سند صرف دفعة رواتب معتمد — تتوفر السندات الفردية في سجل دفعات المسيّر.",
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

  let entitlementSum = D(0);
  let payoutSum = D(0);
  const receiptCount = input.rows.filter((r) => r.receiptId != null).length;

  const rows = input.rows.map((row) => {
    const ent = round2(D(row.entitlementAmount));
    const paid = round2(D(row.actualPayout));
    entitlementSum = entitlementSum.plus(ent);
    payoutSum = payoutSum.plus(paid);
    return {
      employee: row.employeeName,
      branch: row.branchName,
      receipt: row.receiptId != null ? `REC-${row.receiptId}` : "تسوية تقريب (0 نقد)",
      entitlement: fmt(ent.toFixed(2)),
      paid: fmt(paid.toFixed(2)),
    };
  });

  const totalPayoutFixed = round2(payoutSum).toFixed(2);
  const totalEntFixed = round2(entitlementSum).toFixed(2);
  const diff = round2(payoutSum.minus(entitlementSum));
  const fundingLabel = input.payingBranchName
    ? `صرف مركزي من ${input.payingBranchName} (تسوية بين الفروع)`
    : input.cashBucket === "DRAWER"
      ? "درج الوردية المفتوحة"
      : "خزينة كل فرع على حدة";

  return printReportDoc({
    title: `سند صرف دفعة رواتب جماعي — ${input.period}`,
    docNum: `PR-${input.runId}`,
    barcode: `PR-${input.runId}`,
    docDate: input.paymentDate,
    headerExtra: [
      { label: "شهر المسيّر", value: input.period },
      { label: "طريقة الصرف", value: paymentMethodProse(input.paymentMethod) },
      { label: "نمط التمويل", value: fundingLabel },
      { label: "عدد الموظفين / السندات", value: `${input.rows.length} موظف / ${receiptCount} سند` },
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
      { label: "إجمالي الاستحقاق المحدد", value: `${fmt(totalEntFixed)} د.ع` },
      ...(!diff.isZero()
        ? [{ label: "صافي فرق تقريب النقد", value: `${diff.gt(0) ? "+" : ""}${fmt(diff.toFixed(2))} د.ع` }]
        : []),
      { label: "إجمالي المصروف الفعلي للدفعة", value: `${fmt(totalPayoutFixed)} د.ع`, bold: true, large: true },
    ],
    tafqit: payoutSum.gt(0) ? formatArabicMoneyWords(totalPayoutFixed) : null,
    tafqitLabel: "تفقيط إجمالي المصروف:",
    note: "يُثبت هذا الكشف تنفيذ دفعة الرواتب الجماعية وسنداتها الفردية المرتبطة في النظام المحاسبي.",
    signatures: [
      { label: "أمين الصندوق / المنفّذ" },
      { label: "المحاسبة والمراجعة" },
      { label: "اعتماد الإدارة / المالك" },
    ],
  });
}
