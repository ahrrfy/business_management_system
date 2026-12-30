import { purchasePaymentEvidencePrintText } from "@/components/purchases/PurchasePaymentEvidence";
import { fmtBaghdadDate, fmtBaghdadDateTime } from "@/lib/date";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import {
  releaseReservedPrintWindow,
  reservePrintWindow,
} from "@/lib/printing/brand";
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
  statusColor?: string;
  qrSvg?: string | null;
  costHidden: boolean;
  isUsd: boolean;
  cashSourceLabel: string | null;
  printedByName: string | null;
  parsedNotesText: string | null;
  settlement: PurchaseSettlementResult;
  settlementIqd: PurchaseSettlementResult;
  remainingText: string | null;
  notifyOnBlock?: boolean;
}

export function printPurchaseOrderDetailA4({
  order: d,
  statusLabel,
  statusColor,
  qrSvg,
  costHidden,
  isUsd,
  cashSourceLabel,
  printedByName,
  settlement,
  settlementIqd,
  remainingText,
  notifyOnBlock = true,
}: PurchaseOrderDetailPrintContext): boolean {
  const useUsdLines =
    isUsd &&
    (d.items.length === 0 ||
      d.items.every((it) => it.usdUnitPrice != null && it.usdTotal != null));
  const usdSubtotal = useUsdLines
    ? d.items
        .reduce((acc, it) => acc.plus(D(it.usdTotal ?? 0)), D(0))
        .toDecimalPlaces(2)
    : D(0);
  const rawUsdTax =
    useUsdLines && d.usdTotal != null
      ? D(d.usdTotal)
          .minus(usdSubtotal)
          .plus(D(d.usdInvoiceDiscount ?? 0))
          .toDecimalPlaces(2)
      : D(0);
  const usdTax = rawUsdTax.gt(0) ? rawUsdTax : D(0);
  const opened = printPurchaseInvoiceV2({
    qrSvg: qrSvg ?? null,
    invoiceNumber: d.poNumber ?? `#${d.id}`,
    invoiceDate: d.orderDate,
    statusLabel,
    ...(statusColor ? { statusColor } : {}),
    hideFinancials: costHidden,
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
    printRequestedAt: fmtBaghdadDateTime(new Date()),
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
    taxRate: d.taxRatePercent != null ? D(d.taxRatePercent).toNumber() : null,
    total: costHidden
      ? "—"
      : useUsdLines
        ? (d.usdTotal ?? "0")
        : (d.total || "0"),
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
    recognizedAmount: costHidden
      ? null
      : useUsdLines
        ? settlement.invoiceTotalAmount
        : settlementIqd.invoiceTotalAmount,
    remainingAmount: costHidden
      ? null
      : useUsdLines
        ? settlement.remainingAmount
        : remainingText,
  });
  if (!opened && notifyOnBlock) {
    notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }
  return opened;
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
  const isUsd = d.agreedCurrency === "USD";
  const settlement = !costHidden && isUsd ? getPurchaseSettlement(d) : null;
  reservePrintWindow("width=420,height=760");
  try {
    const res = await printPurchaseOrderThermal({
      orderNumber: d.poNumber ?? `#${d.id}`,
      date: fmtBaghdadDate(d.orderDate),
      statusLabel,
      supplierName: d.supplierName ?? "—",
      currency: d.agreedCurrency ?? "IQD",
      agreedCurrency: d.agreedCurrency ?? "IQD",
      exchangeRate: costHidden ? null : (d.agreedRate ?? null),
      usdTotal: costHidden ? null : (d.usdTotal ?? null),
      usdDiscount: costHidden ? null : (d.usdInvoiceDiscount ?? null),
      usdPaidAmount: costHidden || !isUsd ? null : (settlement?.paidAmount ?? null),
      usdRemainingAmount: costHidden || !isUsd ? null : (settlement?.remainingAmount ?? null),
      hideFinancials: costHidden,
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
        unitName: it.unitName ?? null,
        quantity: it.quantity,
        unitCost: costHidden ? null : (it.unitPrice ?? "0"),
        total: costHidden ? null : (it.total ?? "0"),
        usdUnitPrice: costHidden ? null : (it.usdUnitPrice ?? null),
        usdTotal: costHidden ? null : (it.usdTotal ?? null),
      })),
      subtotal: costHidden ? null : (d.subtotal ?? "0"),
      discount: costHidden ? null : (d.invoiceDiscount ?? "0"),
      total: costHidden ? null : (d.total ?? "0"),
      paidAmount: costHidden
        ? null
        : d.settlementType === "CASH"
          ? d.linkedCashPaidAmount
          : settlementIqd.paidAmount,
      remainingAmount: costHidden ? null : settlementIqd.remainingAmount,
    });
    if (!res.ok) {
      releaseReservedPrintWindow();
      notify.err(
        "تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة",
      );
    }
  } catch (e) {
    releaseReservedPrintWindow();
    notify.err(e);
  }
}
