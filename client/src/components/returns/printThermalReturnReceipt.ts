import { D, fmt, fmtQty, round2 } from "@/lib/money";
import { fmtBaghdadDateTime } from "@/lib/date";
import { printDoc, type PrintDoc } from "@/lib/printing/print";
import { CO, type PrintWindowOptions } from "@/lib/printing/brand";
import { printedItemSummary } from "@/lib/printing/printedItemSummary";
import { formatArabicMoneyWords } from "@/lib/printing/tafqit";
import type { PrintItemBlock } from "@/lib/printing/render";

export interface PrintSalesReturnData {
  /** Invoice relief without a customer account or any cash payout. */
  noCashNoAccount?: boolean;
  postedAt?: Date | string | null;
  payoutAmount?: string;
  debtOffsetAmount?: string;
  returnNumber: string;
  originalInvoiceNumber?: string | null;
  customerName: string;
  customerPhone?: string | null;
  disposition: "RESTOCK" | "DAMAGED";
  method: "CASH" | "CARD" | "SPLIT" | "STORE_CREDIT" | "CREDIT_OFFSET";
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
  reference?: string | null;
  totalAmount: string;
  items: Array<{
    name: string;
    unitName?: string | null;
    quantity: number;
    unitPrice: string;
    barcode?: string | null;
  }>;
}

export interface PrintPurchaseReturnData {
  postedAt?: Date | string | null;
  approvedBy?: string | null;
  origin?: "NATIVE" | "LEGACY" | "OWNER_EXCEPTION";
  returnNumber: string;
  supplierName: string;
  supplierPhone?: string | null;
  reference?: string | null;
  method: "CREDIT_OFFSET" | "CASH_IN" | "CARD_TRANSFER";
  totalAmount: string | null;
  items: Array<{
    name: string;
    unitName?: string | null;
    quantity: number;
    unitCost: string | null;
    lineTotal?: string | null;
    barcode?: string | null;
  }>;
}

const HIDDEN_AMOUNT_LABEL = "مخفي";

function parseOptionalMoney(value: string | null | undefined): ReturnType<typeof D> | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return D(trimmed);
  } catch {
    return null;
  }
}

/**
 * طباعة إيصال مرتجع مبيعات حراري فوري
 */
export async function printSalesReturnReceipt(
  data: PrintSalesReturnData,
  options?: PrintWindowOptions,
) {
  const methodLabel = data.noCashNoAccount
    ? "تخفيض المتبقي على الفاتورة — بلا استرداد مالي"
    : data.method === "CASH"
      ? "استرداد نقدي"
      : data.method === "CARD"
        ? "استرداد بالبطاقة"
        : data.method === "SPLIT"
          ? "استرداد مقسوم (نقدي + بطاقة)"
          : data.method === "CREDIT_OFFSET"
            ? "معادلة ذمم (خصم من حساب الزبون الآجل)"
            : "قسيمة رصيد متجر";

  const dispositionLabel =
    data.disposition === "RESTOCK"
      ? "إعادة للمخزون (للرف)"
      : "إتلاف وتسجيل خسارة تلف";

  const cashSourceLabel =
    (data.method === "CASH" || data.method === "SPLIT") && !data.noCashNoAccount
      ? data.cashBucket === "TREASURY"
        ? "خزينة الفرع"
        : data.shiftId != null
          ? `درج وردية #${data.shiftId}${data.shiftUserName ? ` (${data.shiftUserName})` : ""}`
          : data.cashBucket === "DRAWER"
            ? "درج الوردية"
            : null
      : null;

  const meta = [
    `الزبون: ${data.customerName}`,
    ...(data.customerPhone ? [`الهاتف: ${data.customerPhone}`] : []),
    ...(data.originalInvoiceNumber
      ? [`الفاتورة الأصلية: #${data.originalInvoiceNumber}`]
      : []),
    ...(cashSourceLabel ? [`مصدر الصرف النقدي: ${cashSourceLabel}`] : []),
    `الحالة المخزنية: ${dispositionLabel}`,
    `التاريخ: ${fmtBaghdadDateTime(data.postedAt ?? new Date())}`,
  ];

  const itemBlocks: PrintItemBlock[] = data.items.map((i) => ({
    name: i.name,
    quantityPrice: `${fmtQty(i.quantity)} × ${fmt(i.unitPrice)} د.ع`,
    total: `${fmt(round2(D(i.quantity).times(D(i.unitPrice))).toFixed(2))} د.ع`,
  }));

  const totals = [
    ...(data.items.length > 0
      ? [{ label: "ملخّص الأصناف", value: printedItemSummary(data.items) }]
      : []),
    { label: "قيمة المرتجع", value: `${fmt(data.totalAmount)} د.ع` },
    ...(D(data.totalAmount).gt(0)
      ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(data.totalAmount) }]
      : []),
    ...(data.payoutAmount != null
      ? [
          {
            label: "المبلغ المدفوع للزبون",
            value: `${fmt(data.payoutAmount)} د.ع`,
          },
        ]
      : []),
    ...(data.debtOffsetAmount != null && D(data.debtOffsetAmount).gt(0)
      ? [
          {
            label: "تخفيض المتبقي على الفاتورة",
            value: `${fmt(data.debtOffsetAmount)} د.ع`,
          },
        ]
      : []),
    { label: "طريقة الاسترداد", value: methodLabel },
    ...(data.reference ? [{ label: "رقم المرجع", value: data.reference }] : []),
  ];

  const doc: PrintDoc = {
    kind: "receipt",
    title: "إيصال مرتجع مبيعات",
    subtitle: data.returnNumber,
    meta,
    itemBlocks,
    totals,
    barcodeSet: {
      qrPayload: data.returnNumber,
      barcode128: data.returnNumber,
      displayLabel: `سند مرتجع مبيعات: ${data.returnNumber}`,
    },
    footer: `شكراً لتعاملكم معنا — ${CO.short}\nتوقيع المستلم / أمين الصندوق: ____________________`,
  };

  return printDoc(doc, options);
}

/**
 * بناء مستند سند إرجاع مشتريات للمورد (يدعم المبالغ المخفية عند غياب صلاحية التكلفة)
 */
export function buildPurchaseReturnVoucherDoc(data: PrintPurchaseReturnData): PrintDoc {
  const methodLabel =
    data.method === "CREDIT_OFFSET"
      ? "معادلة ذمم (خصم من رصيد المورد)"
      : data.method === "CASH_IN"
        ? "مردود نقدي (قبض نقد من المورد)"
        : "حوالة / تحويل بنكي";

  const meta = [
    `المورد: ${data.supplierName}`,
    ...(data.supplierPhone ? [`هاتف المورد: ${data.supplierPhone}`] : []),
    ...(data.reference ? [`مرجع دليل المورد: ${data.reference}`] : []),
    ...(data.origin === "OWNER_EXCEPTION"
      ? ["استثناء موثق باعتماد المالك — بلا مصدر شراء مسجل"]
      : []),
    ...(data.approvedBy ? [`اعتمد بواسطة: ${data.approvedBy}`] : []),
    ...(data.postedAt
      ? [`تاريخ الترحيل: ${fmtBaghdadDateTime(new Date(data.postedAt))}`]
      : ["تاريخ الترحيل غير متاح"]),
  ];

  const itemBlocks: PrintItemBlock[] = data.items.map((i) => {
    const unitCostDec = parseOptionalMoney(i.unitCost);
    const lineTotalDec =
      i.lineTotal !== undefined
        ? parseOptionalMoney(i.lineTotal)
        : unitCostDec != null
          ? round2(D(i.quantity).times(unitCostDec))
          : null;
    return {
      name: i.name,
      quantityPrice:
        unitCostDec == null
          ? `${fmtQty(i.quantity)} × ${HIDDEN_AMOUNT_LABEL}`
          : `${fmtQty(i.quantity)} × ${fmt(unitCostDec.toFixed(2))} د.ع`,
      total:
        lineTotalDec == null
          ? HIDDEN_AMOUNT_LABEL
          : `${fmt(lineTotalDec.toFixed(2))} د.ع`,
    };
  });

  const totalAmountDec = parseOptionalMoney(data.totalAmount);
  const totals = [
    ...(data.items.length > 0
      ? [{ label: "ملخّص الأصناف", value: printedItemSummary(data.items) }]
      : []),
    {
      label: "إجمالي قيمة المرتجع للمورد",
      value:
        totalAmountDec == null
          ? HIDDEN_AMOUNT_LABEL
          : `${fmt(totalAmountDec.toFixed(2))} د.ع`,
    },
    ...(totalAmountDec != null && totalAmountDec.gt(0)
      ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(totalAmountDec.toFixed(2)) }]
      : []),
    { label: "طريقة التسوية", value: methodLabel },
  ];

  return {
    kind: "receipt",
    title: "سند مرتجع مشتريات",
    subtitle: data.returnNumber,
    meta,
    itemBlocks,
    totals,
    barcodeSet: {
      qrPayload: data.returnNumber,
      barcode128: data.returnNumber,
      displayLabel: `مرتجع مشتريات للمورد: ${data.returnNumber}`,
    },
    footer: `سند رسمي صادر من قسم المشتريات والمخازن — ${CO.short}\nتوقيع المورد / المستلم: ____________________`,
  };
}

/**
 * طباعة سند إرجاع مشتريات للمورد
 */
export async function printPurchaseReturnVoucher(
  data: PrintPurchaseReturnData,
  options?: PrintWindowOptions,
) {
  return printDoc(buildPurchaseReturnVoucherDoc(data), options);
}
