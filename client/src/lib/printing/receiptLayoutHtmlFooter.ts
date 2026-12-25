import {
  resolvePrintTemplateVars,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { CO, RECEIPT_PHONES, esc } from "./brand";
import { getActivePrintDesign } from "./printDesignStore";
import type { ReceiptBrowserData } from "./printTemplates";
import {
  receiptStorefrontModel,
  receiptStorefrontSvg,
} from "./receiptStorefront";

export function receiptFooterStyleTag(design?: PrintSurfaceDesign): string {
  const store = receiptStorefrontModel();
  const qrSize = design?.qrSizeMm ?? store.sizeMm;
  const fSize = design?.footerFontSize ?? 10;
  return `<style>
    .receipt-footer{text-align:center;font-weight:800;font-size:${fSize}px;padding-top:1mm;padding-bottom:1.5mm;line-height:1.35;overflow-wrap:anywhere;break-inside:avoid;page-break-inside:avoid}
    .receipt-storefront-qr{margin:1mm auto;width:${qrSize.toFixed(1)}mm;height:${qrSize.toFixed(1)}mm}
    .receipt-storefront-qr svg{display:block;width:100%;height:100%}
    .receipt-contacts{display:grid;grid-template-columns:1fr 1fr;gap:0.8mm 2mm;margin:1.2mm 0;font-size:${Math.max(8, fSize - 1.5)}px;break-inside:avoid;page-break-inside:avoid}
    .receipt-contacts b{display:block;font-size:${fSize}px;unicode-bidi:isolate}
    .receipt-policy{border-top:0.2mm dashed #000;padding-top:1.2mm;margin-top:1.2mm;font-size:${Math.max(8, fSize - 1.5)}px;break-inside:avoid;page-break-inside:avoid}
    .receipt-coupon{border-top:0.2mm dashed #000;margin-top:1.2mm;padding-top:1.2mm;overflow-wrap:anywhere;break-inside:avoid;page-break-inside:avoid}
  </style>`;
}

export function receiptQrBlockHtml(
  design?: PrintSurfaceDesign,
  ctx: PrintTemplateContext = {},
): string {
  const store = receiptStorefrontModel();
  const caption = resolvePrintTemplateVars(
    design?.qrCaption?.trim() || "امسح الرمز للتسوق عبر متجرنا الإلكتروني",
    ctx,
  );
  return `<div class="receipt-footer">
    <div class="receipt-storefront-qr">${receiptStorefrontSvg()}</div>
    <div style="font-size:9px">${esc(caption)}</div>
    <div dir="ltr" style="font-size:9.5px;unicode-bidi:isolate">${esc(store.displayUrl)}</div>
  </div>`;
}

export function receiptContactsFooterHtml(
  data: ReceiptBrowserData,
  design: PrintSurfaceDesign,
  ctx: PrintTemplateContext = {},
): string {
  const customPhones = design.customPhonesText.trim();
  const contacts = design.showPhones
    ? customPhones
      ? `<div dir="ltr" style="font-size:${design.footerFontSize}px;margin:1mm 0;unicode-bidi:isolate">${esc(resolvePrintTemplateVars(customPhones, ctx))}</div>`
      : `<div class="receipt-contacts">${RECEIPT_PHONES.map(
          (contact) =>
            `<div><div>${esc(contact.l)}</div><b dir="ltr">${esc(contact.n)}</b></div>`,
        ).join("")}</div>`
    : "";
  const coupon = data.bounceBackCoupon;
  const note = resolvePrintTemplateVars(
    design.footerNote.trim() || "شكراً لتعاملكم مع مكتبة ومطبعة العربية",
    ctx,
  );
  const policy = resolvePrintTemplateVars(design.returnPolicyText.trim(), ctx);
  const social = design.showSocialHandle ? resolvePrintTemplateVars(design.socialHandle.trim(), ctx) : "";
  const addr = resolvePrintTemplateVars(design.customAddressText.trim() || CO.address, ctx);

  return `<footer class="receipt-footer">
    <div>${esc(note)}</div>
    ${contacts}
    ${design.showAddress && addr ? `<div style="font-size:${Math.max(8, design.footerFontSize - 1.5)}px">${esc(addr)}</div>` : ""}
    ${social ? `<div dir="ltr" style="font-size:${Math.max(8, design.footerFontSize - 1.5)}px;margin-top:0.6mm;unicode-bidi:isolate">${esc(social)}</div>` : ""}
    ${policy ? `<div class="receipt-policy">${esc(policy)}</div>` : ""}
    ${
      coupon
        ? `<div class="receipt-coupon">
      <div>${esc(coupon.headline)}</div><b>خصم ${esc(coupon.discountText)}</b>
      <div dir="ltr" style="font-size:12px">${esc(coupon.code)}</div>
      ${coupon.minSpendText ? `<div>${esc(coupon.minSpendText)}</div>` : ""}
      <div>${esc(coupon.validToText)}</div>
      <div style="font-size:8.5px">احتفظ بهذه القسيمة وقدّمها للكاشير في زيارتك القادمة</div>
    </div>`
        : ""
    }
  </footer>`;
}

export function receiptFooterHtml(data: ReceiptBrowserData): string {
  const design = getActivePrintDesign().thermal80;
  return `${receiptFooterStyleTag(design)}${receiptQrBlockHtml(design)}${receiptContactsFooterHtml(data, design)}`;
}
