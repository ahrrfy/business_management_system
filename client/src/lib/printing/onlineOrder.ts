import { printDoc } from "./print";
import { printedItemSummary } from "./printedItemSummary";
import { fmtQty } from "@shared/quantityFormat";
import { CAIRO_FONT, CO, FONT_ORIGIN, esc, fmt, logoUrl, openPrintWindow, type PrintWindowOptions } from "./brand";
import { fmtBaghdadDateTime } from "../date";
import { moneyInput } from "../money";
import { formatArabicMoneyWords } from "./tafqit";
import { code128Svg } from "./barcode";
import { docBarcode } from "@shared/documentNumber";
import { governorateById } from "@shared/governorates";
import { storefrontUrl } from "../siteHosts";
import { orderStatusLabel } from "@shared/onlineOrderStatus";
import { sanitizePrintAttachmentImageSrc } from "@shared/printDesignConfig";
import { printInvoiceA4, type InvoicePrintData } from "./printTemplates";

export interface OnlineOrderPrintData {
  orderNumber: string;
  customerName: string | null;
  customerPhone: string | null;
  governorate: string | null;
  addressText: string | null;
  customerNotes?: string | null;
  latitude?: string | null;
  longitude?: string | null;
  status: string;
  subtotal: string;
  deliveryFee: string;
  deliveryFree?: boolean;
  deliveryWaivedAmount?: string;
  total: string;
  createdAt: Date | string;
  items: {
    productName: string;
    variantLabel: string;
    imageUrl: string | null;
    unitName: string;
    quantity: string;
    unitPrice: string;
    total: string;
    customizationSummary?: string | null;
    previewAssetUrl?: string | null;
    logoAssetUrl?: string | null;
  }[];
  notes?: string | null;
  isReprint?: boolean;
  reprintedAt?: Date | string;
  reprintedBy?: string;
  barcode?: boolean;
  couponCode?: string | null;
  couponDiscount?: string | null;
  discountAmount?: string | null;
  labelToken?: string | null;
  qrUrl?: string | null;
}

const ORDER_NOTE_SEPARATOR = "\nملاحظة:";
const LEADING_ORDER_NOTE_PREFIX = "ملاحظة:";

function splitPrintShippingAddressAndNotes(rawAddress: string | null | undefined): {
  shippingAddress: string;
  notes: string;
} {
  const raw = rawAddress?.trim() ?? "";
  if (!raw) return { shippingAddress: "", notes: "" };
  const sepIdx = raw.indexOf(ORDER_NOTE_SEPARATOR);
  if (sepIdx >= 0) {
    return {
      shippingAddress: raw.slice(0, sepIdx).trim(),
      notes: raw.slice(sepIdx + ORDER_NOTE_SEPARATOR.length).trim(),
    };
  }
  if (raw.startsWith(LEADING_ORDER_NOTE_PREFIX)) {
    return {
      shippingAddress: "",
      notes: raw.slice(LEADING_ORDER_NOTE_PREFIX.length).trim(),
    };
  }
  return { shippingAddress: raw, notes: "" };
}

export function resolveOnlineOrderPrintAddressAndNotes(d: {
  addressText?: string | null;
  customerNotes?: string | null;
  notes?: string | null;
}): { shippingAddress: string | null; notes: string | null } {
  const split = splitPrintShippingAddressAndNotes(d.addressText);
  const directCustomerNotes = d.customerNotes?.trim() ? d.customerNotes.trim() : null;
  const fallbackNotes = d.notes?.trim() ? d.notes.trim() : null;
  return {
    shippingAddress: split.shippingAddress || null,
    notes: directCustomerNotes ?? fallbackNotes ?? (split.notes || null),
  };
}

const absoluteImage = (rawSrc: string | null | undefined): string => {
  const src = sanitizePrintAttachmentImageSrc(rawSrc ?? "") || "";
  if (!src) return "";
  if (typeof window !== "undefined" && src.startsWith("/") && !src.startsWith("//")) {
    return `${window.location.origin}${src}`;
  }
  return src;
};

export function buildOnlineOrderThermalDoc(d: OnlineOrderPrintData) {
  const mapPayload = d.latitude && d.longitude
    ? `https://maps.google.com/?q=${encodeURIComponent(`${d.latitude},${d.longitude}`)}`
    : null;

  const govName = d.governorate ? (governorateById(d.governorate)?.name ?? d.governorate) : null;
  const { shippingAddress, notes: resolvedNotes } = resolveOnlineOrderPrintAddressAndNotes(d);
  const address = [govName, shippingAddress].filter(Boolean).join(" — ");

  return {
    kind: "receipt" as const,
    includeBrandHeader: true,
    title: d.isReprint ? "طلب متجر (إعادة طباعة)" : "طلب متجر إلكتروني",
    subtitle: `رقم الطلب: #${d.orderNumber} · التاريخ: ${fmtBaghdadDateTime(d.createdAt)}`,
    meta: [
      `الزبون: ${d.customerName ?? "عميل"}`,
      d.customerPhone ? `الهاتف: ${d.customerPhone}` : "",
      address ? `العنوان: ${address}` : "",
      resolvedNotes ? `ملاحظات: ${resolvedNotes}` : "",
      d.latitude && d.longitude ? `الموقع: مثبت على الخريطة (امسح QR للملاحة)` : "",
      d.isReprint ? `نسخة معاد طباعتها${d.reprintedBy ? ` بواسطة: ${d.reprintedBy}` : ""}${d.reprintedAt ? ` في: ${fmtBaghdadDateTime(d.reprintedAt)}` : ""}` : "",
    ].filter(Boolean),
    columns: ["المنتج والمواصفات", "الكمية", "المبلغ"],
    rows: d.items.map((item) => [
      `${item.productName}${item.variantLabel ? ` — ${item.variantLabel}` : ""}${item.unitName ? ` (${item.unitName})` : ""}${item.customizationSummary ? `\nتخصيص: ${item.customizationSummary}` : ""}`,
      `×${fmtQty(item.quantity)}`,
      `${fmt(item.total)} د.ع`,
    ]),
    totals: [
      ...(d.items.length > 0
        ? [{ label: "ملخّص الأصناف", value: printedItemSummary(d.items) }]
        : []),
      { label: "مجموع السلع", value: `${fmt(d.subtotal)} د.ع` },
      ...(moneyInput(d.discountAmount ?? d.couponDiscount ?? 0).gt(0)
        ? [{
            label: d.couponCode ? `خصم الكوبون (${d.couponCode})` : "الخصم",
            value: `- ${fmt(d.discountAmount ?? d.couponDiscount)} د.ع`,
          }]
        : []),
      {
        label: "أجرة التوصيل",
        value: d.deliveryFree
          ? (moneyInput(d.deliveryWaivedAmount).gt(0)
            ? `مجاناً (وفرت ${fmt(d.deliveryWaivedAmount)} د.ع)`
            : "مجاناً")
          : `${fmt(d.deliveryFee)} د.ع`,
      },
      { label: "المطلوب عند الاستلام", value: `${fmt(d.total)} د.ع` },
      { label: "المبلغ كتابةً", value: formatArabicMoneyWords(d.total) },
    ],
    footer: mapPayload
      ? `امسح رمز QR لموقع التوصيل المباشر على الخريطة · ${CO.footer}`
      : `طلب متجر — الدفع نقداً عند الاستلام · ${CO.footer}`,
    barcodeSet: {
      barcode128: d.orderNumber,
      qrPayload: mapPayload || d.orderNumber,
      displayLabel: `${d.orderNumber}\n${CO.short} — ${CO.phones[0]?.n ?? ""}`,
    },
  };
}

/** إيصال حراري موجز للطلب، مناسب للمراجعة السريعة أو إرفاقه بالطرد. */
export async function printOnlineOrderThermal(
  d: OnlineOrderPrintData,
  options?: PrintWindowOptions,
): Promise<void> {
  await printDoc(buildOnlineOrderThermalDoc(d), options);
}

export function buildOnlineOrderPreparationA4Html(d: OnlineOrderPrintData): string {
  const govName = d.governorate ? (governorateById(d.governorate)?.name ?? d.governorate) : null;
  const { shippingAddress, notes: resolvedNotes } = resolveOnlineOrderPrintAddressAndNotes(d);
  const products = d.items.map((item, index) => {
    const image =
      absoluteImage(item.previewAssetUrl) ||
      absoluteImage(item.logoAssetUrl) ||
      absoluteImage(item.imageUrl);
    return `<article class="item">
      <div class="num">${index + 1}</div>
      ${image ? `<img src="${esc(image)}" alt="${esc(item.productName)}" />` : `<div class="no-image">لا توجد صورة</div>`}
      <div class="info"><h3>${esc(item.productName)}</h3>${item.variantLabel ? `<p class="variant">${esc(item.variantLabel)}</p>` : ""}<p>الوحدة: ${esc(item.unitName || "قطعة")}</p>${item.customizationSummary ? `<p class="customization"><b>التخصيص:</b> ${esc(item.customizationSummary)}</p>` : ""}</div>
      <div class="qty">×${esc(fmtQty(item.quantity))}</div>
    </article>`;
  }).join("");
  let barcodeHtml = "";
  if (d.barcode !== false) {
    try {
      const res = code128Svg(docBarcode("ORD", d.orderNumber), {
        height: 22,
        moduleWidth: 0.9,
        quietZone: 4,
        showText: false,
      });
      barcodeHtml = `<span style="display:inline-flex;align-items:center;vertical-align:middle;">${res.svg}</span>`;
    } catch {
      /* بلا باركود عند تعذر التوليد */
    }
  }

  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>ورقة تجهيز ${esc(d.orderNumber)}</title>${CAIRO_FONT}
  <style>
    @page{size:A4 portrait;margin:10mm}*{box-sizing:border-box}body{font-family:'Cairo',sans-serif;color:#111;margin:0;font-size:12px}.head{border-bottom:3px solid #0A6B53;padding-bottom:6mm;display:flex;justify-content:space-between;align-items:flex-start;gap:8mm}.brand-wrap{display:flex;align-items:center;gap:4mm}.brand-wrap img{width:46px;height:46px;object-fit:contain}.brand{font-size:20px;font-weight:900}.sub{color:#333;font-size:11px}.title{text-align:left}.title h1{margin:0;font-size:22px}.title p{margin:2px 0;font-weight:800}.boxes{display:grid;grid-template-columns:1fr 1fr;gap:4mm;margin:6mm 0}.box{border:1px solid #bfc8c3;border-radius:3mm;padding:4mm}.box b{display:block;color:#0A6B53;margin-bottom:1mm}.customer{font-size:14px;font-weight:800}.items-title{font-size:16px;font-weight:900;margin:5mm 0 3mm}.item{display:grid;grid-template-columns:8mm 25mm 1fr 22mm;gap:4mm;align-items:center;border:1.5px solid #222;border-radius:3mm;padding:3mm;margin-bottom:3mm;break-inside:avoid}.item img,.no-image{width:25mm;height:25mm;object-fit:cover;border-radius:2mm;background:#f1f3f2}.no-image{display:grid;place-items:center;text-align:center;font-size:10px;color:#555}.num{font-size:16px;font-weight:900;text-align:center}.info h3{margin:0;font-size:14px}.info p{margin:1mm 0 0;color:#333}.variant{font-weight:900;color:#0A6B53}.customization{border:1px solid #9fc8bb;border-radius:2mm;background:#eef8f4;padding:2mm;color:#173f35!important}.qty{font-size:24px;font-weight:900;text-align:center;border-right:1px dashed #666;padding-right:3mm}.foot{display:flex;justify-content:space-between;align-items:center;border-top:2px solid #111;margin-top:6mm;padding-top:4mm;font-weight:800}.summary-strip{font-size:12px;color:#111;font-weight:800;margin:2mm 0 4mm}@media print{body{print-color-adjust:exact;-webkit-print-color-adjust:exact}}
  </style></head><body data-auto-print="true" data-auto-close="true" data-print-delay="80"><header class="head"><div class="brand-wrap"><img src="${esc(logoUrl())}" alt="شعار ${esc(CO.short)}" data-hide-on-error="true" /><div><div class="brand">${esc(CO.short)}</div><div class="sub">${esc(CO.address)} · <span dir="ltr" style="unicode-bidi:isolate">${esc(CO.phones[0]?.n ?? "")}</span></div></div></div><div class="title"><h1>ورقة تجهيز الطلب</h1><div style="display:inline-flex;align-items:center;gap:6px;margin:2px 0;"><span dir="ltr" style="font-weight:800;font-size:13px;">${esc(d.orderNumber)}</span>${barcodeHtml}</div><p>${esc(fmtBaghdadDateTime(d.createdAt))}</p></div></header>
  <section class="boxes"><div class="box"><b>بيانات المستلم</b><div class="customer">${esc(d.customerName ?? "—")}</div><div dir="ltr" style="unicode-bidi:isolate">${esc(d.customerPhone ?? "—")}</div></div><div class="box"><b>عنوان التسليم</b><div>${esc([govName, shippingAddress].filter(Boolean).join(" — ") || "—")}</div>${resolvedNotes ? `<div style="margin-top:2mm;font-size:11px;color:#222"><b>ملاحظات العميل</b><div>${esc(resolvedNotes)}</div></div>` : ""}${d.latitude && d.longitude ? `<div style="margin-top:2mm;font-size:11px;font-weight:bold;color:#0A6B53">الموقع على الخريطة: <a href="https://maps.google.com/?q=${encodeURIComponent(`${d.latitude},${d.longitude}`)}" target="_blank" rel="noopener noreferrer" style="color:#0A6B53;text-decoration:underline">فتح خرائط Google (${esc(d.latitude)}, ${esc(d.longitude)})</a></div>` : ""}</div></section>
  <h2 class="items-title">المنتجات المطلوب تجهيزها (${d.items.length})</h2><div class="summary-strip">${esc(printedItemSummary(d.items.map((it) => ({ quantity: it.quantity, unitName: it.unitName }))))}</div>${products}<footer class="foot"><span>الحالة: ${esc(orderStatusLabel(d.status))}</span><span>نسخة مخزنية — بلا أسعار (التحصيل على وصل الشحن/الفاتورة)</span></footer>
  <script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script></body></html>`;
}

/** ورقة تجهيز A4: الصورة والخصائص والكمية بجانب كل صنف لتقليل خطأ الالتقاط. */
export function printOnlineOrderPreparationA4(d: OnlineOrderPrintData): void {
  openPrintWindow(buildOnlineOrderPreparationA4Html(d), "width=900,height=1100");
}

/** تجهيز بيانات فاتورة المتجر بالتصميم الموحد (A4) — لفواتير الاستقبال. */
export function buildOnlineOrderInvoicePrintData(d: OnlineOrderPrintData): InvoicePrintData {
  const govName = d.governorate ? (governorateById(d.governorate)?.name ?? d.governorate) : null;
  const { shippingAddress, notes: resolvedNotes } = resolveOnlineOrderPrintAddressAndNotes(d);
  const address = [govName, shippingAddress].filter(Boolean).join(" — ") || null;
  const discountVal = d.discountAmount ?? d.couponDiscount ?? undefined;
  const couponNote = d.couponCode ? `كوبون خصم: ${d.couponCode}` : null;
  const notes = [resolvedNotes, couponNote].filter(Boolean).join(" | ") || null;
  const qrTarget = d.qrUrl?.trim()
    || (d.labelToken
      ? `${storefrontUrl()}?order=${encodeURIComponent(d.orderNumber)}&token=${encodeURIComponent(d.labelToken)}`
      : undefined);

  return {
    invoiceNumber: d.orderNumber,
    invoiceDate: d.createdAt,
    customerName: d.customerName?.trim() ? d.customerName.trim() : "عميل نقدي",
    customerPhone: d.customerPhone?.trim() || null,
    customerAddress: address,
    notes,
    paymentMethod: "الدفع عند الاستلام",
    paymentMode: "COD",
    barcode: d.barcode !== false ? docBarcode("ORD", d.orderNumber) : null,
    items: d.items.map((item) => {
      const variantPart = item.variantLabel?.trim() ? ` — ${item.variantLabel.trim()}` : "";
      const customPart = item.customizationSummary?.trim() ? ` (تخصيص: ${item.customizationSummary.trim()})` : "";
      return {
        productName: `${item.productName.trim()}${variantPart}${customPart}`,
        unitName: item.unitName?.trim() || undefined,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        total: item.total,
      };
    }),
    subtotal: d.subtotal,
    discountAmount: discountVal && moneyInput(discountVal).gt(0) ? String(discountVal) : undefined,
    deliveryFee: d.deliveryFee,
    deliveryFree: d.deliveryFree,
    deliveryWaivedAmount: d.deliveryWaivedAmount,
    total: d.total,
    paidAmount: d.status === "DELIVERED" ? d.total : "0",
    customerBalance: undefined,
    qrUrl: qrTarget,
    qrPayload: d.orderNumber,
  };
}

/** طباعة فاتورة المتجر بالتصميم الموحد (A4) — لفواتير الاستقبال. */
export async function printOnlineOrderInvoiceA4(d: OnlineOrderPrintData): Promise<void> {
  await printInvoiceA4(buildOnlineOrderInvoicePrintData(d));
}
