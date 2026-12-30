import type { CheckoutChargesResult } from "@shared/checkoutCharges";
import { formatPaymentMethodLabelAr } from "@shared/tenderBreakdown";
import { D } from "@/lib/money";
import { fmtBaghdadDateTime } from "@/lib/date";
import { CO, fmt } from "@/lib/printing/brand";
import {
  printDoc,
  type PrintDoc,
  type PrintResult,
  type PrintWindowOptions,
} from "@/lib/printing/print";
import { formatArabicMoneyWords } from "@/lib/printing/tafqit";

export interface CheckoutReceiptContext {
  cashierName?: string | null;
  branchName?: string | null;
  shiftId?: number | string | null;
  customerName?: string | null;
}

function formatShortRecoveryRef(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!trimmed) return "—";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed) || trimmed.length > 16) {
    const alnum = trimmed.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toUpperCase();
    return `مرجع-${alnum || "0000"}`;
  }
  return trimmed;
}

function allocationKindLabelAr(kind: string): string {
  switch (kind) {
    case "DEPOSIT":
      return "دفعة عربون طلب";
    case "GOODS":
      return "تسديد قيمة البضاعة";
    case "HELD_DELIVERY":
      return "أمانة أجرة توصيل للمندوب";
    default:
      return "تحصيل أجور وخدمات إضافية";
  }
}

export function buildCheckoutAllocationReceiptDoc(
  result: CheckoutChargesResult,
  recoveryToken: string,
  context?: CheckoutReceiptContext,
): PrintDoc {
  const chargeIds = Array.from(
    new Set(result.chargeAllocations.map((row) => row.chargeId)),
  );
  const shortRef = formatShortRecoveryRef(recoveryToken);
  const docNum =
    chargeIds.length === 1
      ? `CHG-${chargeIds[0]}`
      : result.checkoutReceipts[0]
        ? `RCP-${result.checkoutReceipts[0].receiptId}`
        : shortRef;
  const appliedD = D(result.checkoutPaymentSummary.appliedAmount ?? 0);
  const applied = appliedD.toFixed(2);
  const change = D(result.checkoutPaymentSummary.changeAmount ?? 0).toFixed(2);
  return {
    kind: "receipt",
    includeBrandHeader: true,
    title: "إيصال قبض موحد",
    subtitle:
      chargeIds.length === 1
        ? "سند تحصيل أجور وخدمات"
        : `سند رقم ${docNum}`,
    meta: [
      `رقم السند: ${docNum}`,
      shortRef !== docNum ? `المرجع المختصر: ${shortRef}` : "",
      `وقت القبض: ${fmtBaghdadDateTime(new Date())}`,
      context?.customerName ? `العميل: ${context.customerName}` : "",
      context?.branchName ? `الفرع: ${context.branchName}` : "",
      context?.cashierName ? `أمين الصندوق: ${context.cashierName}` : "",
      context?.shiftId != null ? `الوردية: #${context.shiftId}` : "",
    ].filter(Boolean),
    columns: ["التخصيص", "الوسيلة", "المبلغ"],
    rows: result.checkoutReceipts.map((row) => [
      allocationKindLabelAr(row.kind),
      formatPaymentMethodLabelAr(row.method),
      `${fmt(D(row.amount).toFixed(2))} د.ع`,
    ]),
    totals: [
      ...(D(change).gt(0)
        ? [{ label: "الباقي النقدي", value: `${fmt(change)} د.ع` }]
        : []),
      ...(appliedD.gt(0)
        ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(applied) }]
        : []),
      {
        label: "المقبوض الفعلي",
        value: `${fmt(applied)} د.ع`,
        emphasize: true,
      },
    ],
    footer: CO.footer,
    barcodeSet: /^[\x20-\x7E]+$/.test(docNum)
      ? {
          barcode128: docNum,
          qrPayload: "",
          displayLabel: `إيصال قبض موحد — ${docNum}`,
        }
      : undefined,
  };
}

export function printCheckoutAllocationReceipt(
  result: CheckoutChargesResult,
  recoveryToken: string,
  options?: PrintWindowOptions,
  context?: CheckoutReceiptContext,
): Promise<PrintResult> {
  return printDoc(buildCheckoutAllocationReceiptDoc(result, recoveryToken, context), options);
}
