import {
  purchaseTenderLabel,
  type PurchaseTenderInput,
} from "@shared/purchaseTender";
import { D, round2, toUnitPriceStr } from "@/lib/money";
import { fmtBaghdadDate, type DateInput } from "@/lib/date";
import { printPurchaseInvoiceV2 } from "@/lib/printing/printTemplatesV2";
import { calcLineTotal, type InvoiceLine } from "@/components/invoice";
import { type PriceCurrency } from "@shared/moneyPrecision";
import { getPurchaseSettlementIntentLabel } from "@shared/purchaseSettlement";
import { notify } from "@/lib/notify";
import {
  safeMoney,
  type PurchaseLandedCostResult,
} from "./PurchaseShippingCard";

export interface PrintPurchaseOrderOptions {
  title?: string;
  docNum: string | null;
  statusLabel: string;
  docDate: DateInput;
  branchName?: string;
  currency: PriceCurrency | string;
  agreedRate: string;
  paymentTerms?: string;
  tender?: PurchaseTenderInput | null;
  shippingCost: string;
  customsCost: string;
  notes: string;
  terms?: string;
  poReference?: string;
  supplierName: string;
  items: InvoiceLine[];
  docTotals: {
    grossSubtotal: string;
    subtotal: string;
    discount?: string;
    tax?: string;
    total: string;
  };
  landed: PurchaseLandedCostResult;
  showBranch?: boolean;
  taxRatePercent?: string | null;
}

export function printPurchaseOrderDoc({
  docNum,
  statusLabel,
  docDate,
  branchName,
  currency,
  agreedRate,
  paymentTerms,
  tender,
  shippingCost,
  customsCost,
  notes,
  terms,
  poReference,
  supplierName,
  items,
  docTotals,
  landed,
  showBranch = false,
  taxRatePercent,
}: PrintPurchaseOrderOptions): void {
  if (items.length === 0) {
    notify.warn("لا توجد بنود لطباعتها.");
    return;
  }
  const usd = currency === "USD";
  const rate = safeMoney(agreedRate);

  if (usd && !rate.gt(0)) {
    notify.warn("أدخل سعر الصرف المثبت للفاتورة قبل الطباعة.");
    return;
  }

  const fmtPriceDecimal = (v: string) =>
    toUnitPriceStr(safeMoney(v).toString(), currency as PriceCurrency);

  const noteParts = [
    notes.trim(),
    (terms ?? "").trim() ? `الشروط والأحكام: ${(terms ?? "").trim()}` : "",
    landed.hasLanded && landed.hasBase
      ? "الشحن والكمرك لا يُضافان إلى ذمّة المورّد ولا إلى تكلفة الصنف — يُسجَّلان مصروف نقلٍ على الشركة لحظة الاستلام."
      : "",
  ].filter(Boolean);

  const cashSourceLabel =
    paymentTerms === "CASH" && tender
      ? [
          purchaseTenderLabel(tender),
          tender.previousReceiptId
            ? `سند #${tender.previousReceiptId}`
            : "",
        ]
          .filter(Boolean)
          .join(" — ")
      : null;

  const ok = printPurchaseInvoiceV2({
    invoiceNumber: docNum || "مسودة",
    invoiceDate: fmtBaghdadDate(docDate),
    statusLabel,
    supplierName: supplierName || "—",
    warehouseName: showBranch && branchName ? branchName : null,
    paymentMethod: paymentTerms
      ? getPurchaseSettlementIntentLabel(paymentTerms)
      : null,
    cashSourceLabel,
    linkedPO: (poReference ?? "").trim() || null,
    agreedCurrency: usd ? "USD" : "IQD",
    agreedRate: usd && rate.gt(0) ? rate.toFixed(4) : null,
    usdTotal: usd ? round2(safeMoney(docTotals.total)).toFixed(2) : null,
    shippingCost: safeMoney(shippingCost).gt(0)
      ? round2(safeMoney(shippingCost)).toFixed(2)
      : null,
    customsCost: safeMoney(customsCost).gt(0)
      ? round2(safeMoney(customsCost)).toFixed(2)
      : null,
    notes: noteParts.length ? noteParts.join("\n") : null,
    subtotal: round2(
      safeMoney(docTotals.grossSubtotal || docTotals.subtotal),
    ).toFixed(2),
    discountAmount: safeMoney(docTotals.discount).gt(0)
      ? round2(safeMoney(docTotals.discount)).toFixed(2)
      : null,
    taxAmount: safeMoney(docTotals.tax).gt(0)
      ? round2(safeMoney(docTotals.tax)).toFixed(2)
      : null,
    taxRate: taxRatePercent ? D(taxRatePercent).toNumber() : null,
    total: usd
      ? round2(safeMoney(docTotals.total)).toFixed(2)
      : round2(landed.grand).toFixed(2),
    items: items.map((l) => ({
      productName: l.name,
      unitName: l.unit || "—",
      quantity: l.qty,
      unitPrice: fmtPriceDecimal(l.price),
      total: round2(D(calcLineTotal(l))).toFixed(2),
      barcode: l.barcode ?? null,
    })),
  });

  if (!ok) {
    notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }
}
