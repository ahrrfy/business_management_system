import { fmtBaghdadDate } from "@/lib/date";
import { D, fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import {
  CO,
  releaseReservedPrintWindow,
  reservePrintWindow,
} from "@/lib/printing/brand";
import { qrCodeSvgSync } from "@/lib/printing/qr";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printPurchaseOrderThermal as printPurchaseOrderThermalReceipt } from "@/lib/printing/thermalAdminReceipts";
import type { trpc } from "@/lib/trpc";
import { splitDocumentNotes } from "@/components/invoice";
import { printPurchaseOrderDetailA4 } from "@/components/purchases/purchaseOrderDetailPrint";
import { getPurchaseSettlement } from "@shared/purchaseSettlement";
import { purchaseTenderLabel } from "@shared/purchaseTender";
import { variantDisplayName } from "@shared/variantDisplay";

type Utils = ReturnType<typeof trpc.useUtils>;

export function printPurchasesRegister(
  rows: ReadonlyArray<{
    poNumber: string;
    supplierName?: string | null;
    orderDate: string | Date;
    status: string;
    total: string | number | null;
    agreedCurrency?: string | null;
    usdTotal?: string | number | null;
  }>,
  statusLabels: Record<string, string>,
): void {
  const ok = printReportDoc({
    title: "سجل أوامر الشراء والمشتريات",
    orientation: "landscape",
    notifyOnBlock: false,
    columns: [
      { key: "poNumber", label: "رقم الأمر" },
      { key: "supplier", label: "المورد" },
      { key: "date", label: "التاريخ", align: "center" },
      { key: "status", label: "الحالة", align: "center" },
      { key: "total", label: "الإجمالي", align: "left", numeric: true },
    ],
    rows: rows.map((p) => ({
      poNumber: p.poNumber,
      supplier: p.supplierName ?? "—",
      date: fmtBaghdadDate(p.orderDate),
      status: statusLabels[p.status] ?? p.status,
      total:
        p.total == null
          ? "—"
          : p.agreedCurrency === "USD" && p.usdTotal != null
            ? `$${fmt(p.usdTotal)}`
            : `${fmt(p.total)} د.ع`,
    })),
    emptyText: "لا أوامر شراء مطابقة.",
  });
    if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
}

export async function printPurchaseOrderA4(
  utils: Utils,
  purchaseOrderId: number,
  statusLabels: Record<string, string>,
  printedByName: string | null = null,
): Promise<void> {
  reservePrintWindow();
  try {
    const d = await utils.purchases.get.fetch({ purchaseOrderId });
    if (!d) {
      releaseReservedPrintWindow();
      notify.err("تعذّر جلب أمر الشراء");
      return;
    }
    const costHidden = d.total == null;
    const isUsd = d.agreedCurrency === "USD";
    const settlement = getPurchaseSettlement(d);
    const settlementIqd = getPurchaseSettlement({ ...d, agreedCurrency: "IQD" });
    const parsedNotes = splitDocumentNotes(d.notes);
    const cashSourceLabel = d.tender
      ? purchaseTenderLabel(d.tender)
      : d.legacyCashSource?.mode === "DRAWER"
        ? `نقد من الوردية${d.legacyCashSource.shiftId ? ` #${d.legacyCashSource.shiftId}` : ""}`
        : d.legacyCashSource?.mode === "TREASURY"
          ? "نقد من خزنة الفرع"
          : null;
    const statusColor =
      d.status === "RECEIVED" || d.status === "SHORT_CLOSED"
        ? "#0D6B52"
        : d.status === "CANCELLED"
          ? "#8A1F11"
          : "#92400E";
    const qrSvg =
      qrCodeSvgSync(
        [
          CO.sub,
          `أمر شراء: ${d.poNumber ?? `#${d.id}`}`,
          ...(costHidden
            ? []
            : [
                `الإجمالي: ${isUsd && d.usdTotal != null ? `$${fmt(d.usdTotal)}` : `${fmt(d.total ?? 0)} د.ع`}`,
              ]),
        ].join("\n"),
        { size: 88, margin: 1 },
      ) || null;
    const opened = printPurchaseOrderDetailA4({
      order: d,
      statusLabel: PO_STATUS_SUMMARY(d.status, statusLabels, costHidden, settlement),
      statusColor,
      qrSvg,
      costHidden,
      isUsd,
      cashSourceLabel,
      printedByName,
      parsedNotesText: parsedNotes.notes ?? null,
      settlement,
      settlementIqd,
      remainingText: costHidden ? null : D(settlementIqd.remainingAmount).toFixed(2),
      notifyOnBlock: false,
    });
    if (!opened) {
      releaseReservedPrintWindow();
      notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
    }
  } catch (e) {
    releaseReservedPrintWindow();
    notify.err(e);
  }
}

function PO_STATUS_SUMMARY(
  status: string,
  statusLabels: Record<string, string>,
  costHidden: boolean,
  settlement: ReturnType<typeof getPurchaseSettlement>,
): string {
  const base = statusLabels[status] ?? status;
  if (costHidden) return `${base} · ${settlement.intentLabel}`;
  return `${base} · ${settlement.intentLabel} · ${settlement.statusLabel}${settlement.requiresReview ? " · يحتاج مراجعة دليل السداد" : ""}`;
}

export async function printPurchaseOrderThermal(
  utils: Utils,
  purchaseOrderId: number,
  statusLabels: Record<string, string>,
): Promise<void> {
  reservePrintWindow("width=420,height=760");
  try {
    const d = await utils.purchases.get.fetch({ purchaseOrderId });
    if (!d) {
      releaseReservedPrintWindow();
      return;
    }
    const costHidden = d.total == null;
    const isUsd = d.agreedCurrency === "USD";
    const settlement = costHidden ? null : getPurchaseSettlement(d);
    const settlementIqd = costHidden
      ? null
      : getPurchaseSettlement({ ...d, agreedCurrency: "IQD" });
    const parsedNotes = splitDocumentNotes(d.notes);
    const res = await printPurchaseOrderThermalReceipt({
      orderNumber: d.poNumber ?? `#${d.id}`,
      date: fmtBaghdadDate(d.orderDate),
      statusLabel: statusLabels[d.status] ?? d.status,
      supplierName: d.supplierName ?? "—",
      agreedCurrency: d.agreedCurrency ?? "IQD",
      exchangeRate: costHidden ? null : (d.agreedRate ?? null),
      usdTotal: costHidden ? null : (d.usdTotal ?? null),
      usdDiscount: costHidden ? null : (d.usdInvoiceDiscount ?? null),
      usdPaidAmount: costHidden || !isUsd ? null : settlement?.paidAmount ?? null,
      usdRemainingAmount:
        costHidden || !isUsd ? null : settlement?.remainingAmount ?? null,
      hideFinancials: costHidden,
      notes: parsedNotes.notes ?? d.notes ?? null,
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
      total: d.total,
      paidAmount: costHidden
        ? null
        : d.settlementType === "CASH"
          ? d.linkedCashPaidAmount
          : settlementIqd?.paidAmount ?? null,
      remainingAmount: costHidden ? null : (settlementIqd?.remainingAmount ?? null),
    });
    if (!res.ok) {
      releaseReservedPrintWindow();
      notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
    }
  } catch (e) {
    releaseReservedPrintWindow();
    notify.err(e);
  }
}
