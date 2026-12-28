import { purchasePaymentEvidencePrintText } from "@/components/purchases/PurchasePaymentEvidence";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printPurchaseInvoiceV2 } from "@/lib/printing/printTemplates";
import { printPurchaseOrderThermal } from "@/lib/printing/thermalAdminReceipts";
import type { RouterOutputs } from "@/lib/trpc";
import {
  getPurchaseSettlement,
  getPurchaseSettlementIntentLabel,
} from "@shared/purchaseSettlement";
import { variantDisplayName } from "@shared/variantDisplay";

type PurchaseOrderDetailData = NonNullable<RouterOutputs["purchases"]["get"]>;
type PurchaseSettlementResult = ReturnType<typeof getPurchaseSettlement>;

export interface PurchaseOrderDetailPrintContext {
  order: PurchaseOrderDetailData;
  statusLabel: string;
  costHidden: boolean;
  isUsd: boolean;
  cashSourceLabel: string | null;
  printedByName: string | null;
  parsedNotesText: string | null;
  settlement: PurchaseSettlementResult;
  settlementIqd: PurchaseSettlementResult;
  remainingText: string | null;
}

export function printPurchaseOrderDetailA4({
  order: d,
  statusLabel,
  costHidden,
  isUsd,
  cashSourceLabel,
  printedByName,
  settlement,
  settlementIqd,
  remainingText,
}: PurchaseOrderDetailPrintContext): void {
  const useUsdLines =
    isUsd &&
    (d.items.length === 0 ||
      d.items.every((it) => it.usdUnitPrice != null && it.usdTotal != null));
  const usdSubtotal = useUsdLines
    ? d.items
        .reduce((acc, it) => acc.plus(D(it.usdTotal ?? 0)), D(0))
        .toDecimalPlaces(2)
    : D(0);
  const usdTax =
    useUsdLines && d.usdTotal != null
      ? D(d.usdTotal).minus(usdSubtotal).toDecimalPlaces(2)
      : D(0);
  const opened = printPurchaseInvoiceV2({
    invoiceNumber: d.poNumber ?? `#${d.id}`,
    invoiceDate: d.orderDate,
    statusLabel,
    supplierName: d.supplierName ?? "—",
    paymentMethod: getPurchaseSettlementIntentLabel(d.settlementType),
    cashSourceLabel: costHidden ? null : cashSourceLabel,
    createdByName:
      d.createdByName ?? (d.createdBy ? `مستخدم #${d.createdBy}` : null),
    approvedByName: d.approvedByName ?? null,
    agreedCurrency: d.agreedCurrency ?? "IQD",
    agreedRate: costHidden ? null : (d.agreedRate ?? null),
    usdTotal: costHidden ? null : (d.usdTotal ?? null),
    notes: d.notes ?? null,
    shippingCost: costHidden ? null : (d.shippingCost ?? null),
    customsCost: costHidden ? null : (d.customsCost ?? null),
    paymentEvidenceText: costHidden
      ? null
      : purchasePaymentEvidencePrintText({
          tender: d.tender,
          paymentReceipts: d.paymentReceipts ?? [],
        }),
    printedByName,
    printRequestedAt: fmtDateTime(new Date()),
    items: d.items.map((it) => ({
      productName: variantDisplayName({
        productName: it.productName ?? "",
        variantName: it.variantName,
        color: it.color,
        size: it.size,
        variantKind: it.variantKind,
        sku: it.sku,
      }),
      unitName: it.unitName ?? "قطعة",
      quantity: it.quantity,
      unitPrice: costHidden
        ? "—"
        : useUsdLines
          ? (it.usdUnitPrice ?? "0")
          : (it.unitPrice ?? "0"),
      total: costHidden
        ? "—"
        : ((useUsdLines ? it.usdTotal : it.total) ?? "0"),
      barcode: it.barcode ?? null,
    })),
    subtotal: costHidden
      ? "—"
      : useUsdLines
        ? usdSubtotal.toFixed(2)
        : (d.subtotal ?? "0"),
    discountAmount: costHidden
      ? null
      : useUsdLines
        ? (d.usdInvoiceDiscount ?? "0")
        : (d.invoiceDiscount ?? "0"),
    taxAmount: costHidden
      ? null
      : useUsdLines
        ? usdTax.toFixed(2)
        : (d.taxAmount ?? "0"),
    taxRate: d.taxRatePercent != null ? Number(d.taxRatePercent) : null,
    total: costHidden ? "—" : d.total || "0",
    paidAmount: costHidden
      ? null
      : useUsdLines
        ? settlement.paidAmount
        : d.settlementType === "CASH"
          ? d.linkedCashPaidAmount
          : d.paidAmount,
    returnedAmount: costHidden
      ? null
      : useUsdLines
        ? settlement.returnedAmount
        : settlementIqd.returnedAmount,
    recognizedAmount: costHidden ? null : settlementIqd.invoiceTotalAmount,
    remainingAmount: remainingText,
  });
  if (!opened) {
    notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }
}

export async function printPurchaseOrderDetailThermal({
  order: d,
  statusLabel,
  costHidden,
  parsedNotesText,
  settlementIqd,
}: Pick<
  PurchaseOrderDetailPrintContext,
  "order" | "statusLabel" | "costHidden" | "parsedNotesText" | "settlementIqd"
>): Promise<void> {
  if (costHidden) return;
  try {
    const res = await printPurchaseOrderThermal({
      orderNumber: d.poNumber ?? `#${d.id}`,
      date: fmtDate(d.orderDate),
      statusLabel,
      supplierName: d.supplierName ?? "—",
      currency: d.agreedCurrency ?? "IQD",
      exchangeRate: d.agreedRate ?? null,
      usdTotal: d.usdTotal ?? null,
      notes: parsedNotesText ?? d.notes ?? null,
      items: d.items.map((it) => ({
        name: variantDisplayName({
          productName: it.productName ?? "",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        }),
        quantity: it.quantity,
        unitCost: it.unitPrice ?? "0",
        total: it.total ?? "0",
      })),
      subtotal: d.subtotal ?? "0",
      discount: d.invoiceDiscount ?? "0",
      total: d.total ?? "0",
      paidAmount:
        d.settlementType === "CASH"
          ? d.linkedCashPaidAmount
          : settlementIqd.paidAmount,
      remainingAmount: settlementIqd.remainingAmount,
    });
    if (!res.ok) {
      notify.err(
        "تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة",
      );
    }
  } catch (e) {
    notify.err(e);
  }
}
