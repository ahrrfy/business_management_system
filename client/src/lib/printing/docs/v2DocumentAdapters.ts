import type { InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { variantDisplayName } from "@shared/variantDisplay";
import { workOrderStatusLabel, workOrderStatusPrintColor } from "@shared/workOrderStatus";
import { CO, type PrintWindowOptions } from "../brand";
import type { DocHeaderBarcode } from "../docHtml";
import {
  printQuotationV2,
  printSalesInvoiceV2,
  printWorkOrderV2,
} from "@/lib/printing/printTemplatesV2";
import type { PromoPrintSummary } from "../promoPrintSummary";
import { qrCodeSvg, qrCodeSvgSync } from "../qr";
import { invoicePrintAmounts } from "../receiptLayoutInvoiceAmounts";
import { resolveQrUrl } from "../render";
import { publicVerificationOrigin } from "@/lib/siteHosts";

export const COMPANY_SETTINGS = {
  get taxId() {
    return CO.taxId;
  },
  get commercialRegistry() {
    return CO.commercialRegistry;
  },
  get chamberLicense() {
    return CO.chamberLicense;
  },
};

export interface InvoicePrintData {
  invoiceNumber: string;
  invoiceDate?: string | Date | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  /** الرقم الضريبي **للشركة** (من إعدادات النظام) — يُطبع في «معلومات ضريبية» بجانب رقم العميل. */
  companyTaxId?: string | null;
  paymentMethod?: string | null;
  salespersonName?: string | null;
  workOrderNumber?: string | null;
  notes?: string | null;
  items: {
    productName: string;
    specText?: string | null;
    unitName?: string | null;
    baseUnitName?: string | null;
    baseQuantity?: string | number | null;
    quantity: string | number;
    unitPrice: string | number;
    total: string | number;
    /** حصة السطر من ضريبة الفاتورة (اختياري، decimal-string 2dp). */
    taxAmount?: string | number | null;
    /** هدايا الفاتورة (0149): سطرٌ مُهدىً — يُطبَع «مجاناً» بدل صفرٍ يُقرأ خطأَ تسعير. */
    isGift?: boolean | null;
    /** باركود المنتج (يُستبدل به عمود الضريبة عند عدم تفعيلها). */
    barcode?: string | null;
    /** SVG جاهز للباركود إن وُجد. */
    barcodeSvg?: string | null;
  }[];
  /** تحكم صريح بإظهار عمود الباركود بدل الضريبة (الافتراضي: true عندما لا توجد ضريبة على الفاتورة). */
  showBarcodeColumn?: boolean;
  /** إفصاح التوصيل (0152): أجرةٌ مقبوضة / توصيلٌ مُهدىً بقيمته / لا توصيل. */
  deliveryFee?: string | number | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  /** ٨/٨ — توصيل الاستقبال (COURIER/COD): الأجرة على الإرسالية لا الفاتورة — عرضٌ فقط. */
  courierDelivery?: {
    partyName: string;
    fee: string | number;
    feeCollection: "COURIER" | "COUNTER" | "SHOP";
  } | null;
  subtotal: string | number;
  discountAmount?: string | number | null;
  taxAmount?: string | number | null;
  taxRate?: number | null;
  cashRounding?: string | number | null;
  cashRoundingAdjustment?: string | number | null;
  heldDeliveryFee?: string | number | null;
  total: string | number;
  paidAmount?: string | number | null;
  /** Current server facts; historical total and items stay unchanged. */
  remainingAmount?: string | number | null;
  currentTotal?: string | number | null;
  returnedTotal?: string | number | null;
  status?: string | null;
  /** رصيد العميل الحالي في دفتر الأستاذ (يُشتق منه الرصيد النهائي بعد الفاتورة والكان قبلها). */
  customerBalance?: string | number | null;
  /** رصيد العميل قبل هذه الفاتورة بصورة صريحة إن عُرف. */
  customerBalanceBefore?: string | number | null;
  /** رصيد العميل النهائي (الذمة الكلية) بعد هذه الفاتورة بصورة صريحة إن عُرف. */
  customerBalanceAfter?: string | number | null;
  /** رابط QR جاهز للتحقق الرقمي (اختياري، مثلاً https://.../verify?ref=...). */
  qrUrl?: string | null;
  /** حمولة QR المشفرة من الخادم أو معرّف المستند (اختياري) — تُحوَّل تلقائياً إلى رابط عبر resolveQrUrl. */
  qrPayload?: string | null;
  /** باركود رقم الفاتورة للطباعة الرسمية (اختياري). إما كائن DocHeaderBarcode أو نص القيمة أو true/false */
  barcode?: DocHeaderBarcode | string | boolean | null;
  /** موضع الباركود: بجانب الرقم أو تحته (الافتراضي "beside") */
  barcodePlacement?: "beside" | "below";
  /** نمط الدفع (PREPAID/COD/CREDIT) — يميّز فواتير الدفع عند الاستلام عن الفواتير الآجلة. */
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  /** تفصيل دفعات الفاتورة عند تعدّد طرق الدفع (MIXED) */
  paymentLegs?: Array<{
    method: string;
    amount: string | number;
    reference?: string | null;
    paymentIndex?: number | null;
  }> | null;
  /** وسم ظاهر يميّز النسخة الأصلية من إعادة الطباعة المبنية على القيم الحالية. */
  copyLabel?: string | null;
  /** ملخص المزايا والعروض الترويجية للطباعة التسويقية على الفاتورة. */
  promoSummary?: PromoPrintSummary | null;
  /** الأجور الإضافية المقبوضة ضمن نفس العملية. */
  extraCharges?: InvoiceExtraChargesSummary | null;
}

export async function printInvoiceA4(
  d: InvoicePrintData,
  options?: PrintWindowOptions,
): Promise<boolean> {
  const origin = publicVerificationOrigin(
    typeof window !== "undefined" ? window.location.origin : "",
  );
  const qrTarget =
    d.qrUrl?.trim() ||
    (d.qrPayload?.trim()
      ? resolveQrUrl(d.qrPayload.trim())
      : origin
        ? `${origin}/verify?ref=${encodeURIComponent(d.invoiceNumber)}`
        : `/verify?ref=${encodeURIComponent(d.invoiceNumber)}`);
  const qrSvg = await qrCodeSvg(qrTarget, { size: 88, margin: 1 }).catch(() => "");

  const facts = invoicePrintAmounts(d);
  const { statusLabel, statusColor } = facts;

  return printSalesInvoiceV2(
    {
      invoiceNumber: d.invoiceNumber,
      invoiceDate: d.invoiceDate,
      barcode: d.barcode,
      barcodePlacement: d.barcodePlacement,
      showBarcodeColumn: d.showBarcodeColumn,
      statusLabel,
      statusColor,
      customerName: d.customerName,
      customerAddress: d.customerAddress,
      customerPhone: d.customerPhone,
      customerTaxId: d.customerTaxId ?? null,
      workOrderNumber: d.workOrderNumber ?? null,
      notes: d.notes ?? null,
      paymentMode: d.paymentMode ?? null,
      collectCreditOnDelivery: d.collectCreditOnDelivery ?? null,
      paymentMethod: d.paymentMethod,
      paymentLegs: d.paymentLegs ?? null,
      copyLabel: d.copyLabel ?? null,
      promoSummary: d.promoSummary ?? null,
      salesRep: d.salespersonName,
      customerBalanceBefore: facts.balanceBefore,
      customerBalanceAfter: facts.balanceAfter,
      items: d.items.map((it) => ({
        productName: it.productName,
        specText: it.specText ?? null,
        unitName: it.unitName,
        baseUnitName: it.baseUnitName,
        baseQuantity: it.baseQuantity,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        taxAmount: it.taxAmount ?? null,
        total: it.total,
        isGift: it.isGift ?? null,
        barcode: it.barcode ?? null,
        barcodeSvg: it.barcodeSvg ?? null,
      })),
      deliveryFee: d.deliveryFee ?? null,
      deliveryFree: d.deliveryFree ?? null,
      deliveryWaivedAmount: d.deliveryWaivedAmount ?? null,
      courierDelivery: d.courierDelivery ?? null,
      subtotal: d.subtotal,
      discountAmount: d.discountAmount ?? null,
      taxAmount: d.taxAmount ?? null,
      taxRate: d.taxRate ?? null,
      cashRounding: d.cashRounding ?? d.cashRoundingAdjustment ?? null,
      heldDeliveryFee: d.heldDeliveryFee ?? null,
      total: d.total,
      currentTotal: facts.currentTotal,
      returnedTotal: facts.returnedTotal,
      remainingAmount: facts.remainingAmount,
      status: d.status,
      paidAmount: d.paidAmount ?? null,
      extraCharges: d.extraCharges ?? null,
      qrSvg: qrSvg || null,
      settings: {
        taxId: d.companyTaxId ?? COMPANY_SETTINGS.taxId,
        commercialRegistry: COMPANY_SETTINGS.commercialRegistry,
        chamberLicense: COMPANY_SETTINGS.chamberLicense,
      },
    },
    options,
  );
}

export interface QuotationPrintData {
  quoteNumber: string;
  quoteDate?: string | null;
  validUntil?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  contactPerson?: string | null;
  notes?: string | null;
  items: {
    productName: string;
    variantName?: string | null;
    color?: string | null;
    size?: string | null;
    variantKind?: string | null;
    description?: string | null;
    unitName?: string | null;
    quantity: string | number;
    unitPrice: string | number;
    taxAmount?: string | number | null;
    total: string | number;
    barcode?: string | null;
    barcodeSvg?: string | null;
  }[];
  showBarcodeColumn?: boolean;
  subtotal: string | number;
  discountAmount?: string | number | null;
  taxAmount?: string | number | null;
  taxRate?: number | null;
  cashRounding?: string | number | null;
  cashRoundingAdjustment?: string | number | null;
  heldDeliveryFee?: string | number | null;
  total: string | number;
  qrUrl?: string | null;
  qrPayload?: string | null;
  barcode?: DocHeaderBarcode | string | boolean | null;
  barcodePlacement?: "beside" | "below";
}

export async function printQuotation(
  d: QuotationPrintData,
  options?: PrintWindowOptions,
): Promise<boolean> {
  const origin = publicVerificationOrigin(
    typeof window !== "undefined" ? window.location.origin : "",
  );
  const qrTarget =
    d.qrUrl?.trim() ||
    (d.qrPayload?.trim()
      ? resolveQrUrl(d.qrPayload.trim())
      : origin
        ? `${origin}/verify?ref=${encodeURIComponent(d.quoteNumber)}`
        : `/verify?ref=${encodeURIComponent(d.quoteNumber)}`);
  const qrSvg = qrCodeSvgSync(qrTarget, { size: 88, margin: 1 });
  return printQuotationV2(
    {
      qrSvg: qrSvg || null,
      quoteNumber: d.quoteNumber,
      quoteDate: d.quoteDate,
      validUntil: d.validUntil,
      barcode: d.barcode,
      barcodePlacement: d.barcodePlacement,
      showBarcodeColumn: d.showBarcodeColumn,
      customerName: d.customerName,
      customerAddress: d.customerAddress ?? null,
      contactPerson: d.contactPerson,
      customerPhone: d.customerPhone,
      items: d.items.map((it) => ({
        productName: [
          variantDisplayName({
            productName: it.productName,
            variantName: it.variantName,
            color: it.color,
            size: it.size,
            variantKind: it.variantKind,
          }),
          it.description,
        ]
          .filter(Boolean)
          .join(" — "),
        unitName: it.unitName ?? null,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        taxAmount: it.taxAmount ?? null,
        total: it.total,
        barcode: it.barcode ?? null,
        barcodeSvg: it.barcodeSvg ?? null,
      })),
      subtotal: d.subtotal,
      discountAmount: d.discountAmount ?? null,
      taxAmount: d.taxAmount ?? null,
      taxRate: d.taxRate ?? null,
      total: d.total,
      terms: d.notes ?? null,
      settings: COMPANY_SETTINGS,
    },
    options,
  );
}

export interface WorkOrderPrintData {
  woNumber: string;
  woDate?: string | null;
  dueDate?: string | null;
  status?: string | null;
  employeeName?: string | null;
  customerName?: string | null;
  contactPerson?: string | null;
  customerPhone?: string | null;
  jobType?: string | null;
  specs?: string | null;
  notes?: string | null;
  items: {
    name: string;
    unit?: string | null;
    quantity: string | number;
    unitPrice: string | number;
    total: string | number;
  }[];
  subtotal: string | number;
  taxAmount?: string | number | null;
  total: string | number;
  deposit?: string | number | null;
  remainingDue?: string | number | null;
  extraTotal?: string | number | null;
  extraCharges?: Array<{ label: string; amount: string | number }> | null;
  hasDelivery?: boolean | null;
  deliveryFee?: string | number | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  hideFinancials?: boolean;
}

export function printWorkOrder(d: WorkOrderPrintData): boolean {
  const statusLabel = workOrderStatusLabel(d.status);
  const statusColor = workOrderStatusPrintColor(d.status);
  return printWorkOrderV2({
    woNumber: d.woNumber,
    woDate: d.woDate,
    dueDate: d.dueDate,
    statusLabel: statusLabel || null,
    statusColor,
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    employeeName: d.employeeName,
    jobType: d.jobType,
    jobSpecs: d.specs,
    items: d.items.map((it) => ({
      name: it.name,
      unit: it.unit ?? null,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      total: it.total,
    })),
    total: d.total,
    deposit: d.deposit ?? null,
    remainingDue: d.remainingDue ?? null,
    extraTotal: d.extraTotal ?? null,
    extraCharges: d.extraCharges ?? null,
    hasDelivery: d.hasDelivery ?? null,
    deliveryFee: d.deliveryFee ?? null,
    deliveryFeeCollection: d.deliveryFeeCollection ?? null,
    operationNotes: d.notes,
    hideFinancials: d.hideFinancials,
    settings: COMPANY_SETTINGS,
  });
}
