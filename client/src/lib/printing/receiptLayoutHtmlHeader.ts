import {
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { CO, esc, logoUrl } from "./brand";
import type { ReceiptBrowserData } from "./printTemplates";

const normBrandText = (s: string) => s.replace(/\s+/g, " ").trim();

export function receiptStyleTag(design: PrintSurfaceDesign): string {
  const is58 = design.paperWidthMm === 58;
  const stackedLogo = design.logoPosition === "top" || design.logoPosition === "center";
  const reverseLogo = design.logoPosition === "left";
  const flexDir = stackedLogo ? "column" : reverseLogo ? "row-reverse" : "row";
  const bw = `${design.borderWidthPx ?? 1}px`;
  const borderCss = design.borderStyle === "none" ? "none" : `${bw} ${design.borderStyle} #000`;
  const logoPx = Math.round(Math.min(Math.max(design.logoSize, 28), is58 ? 72 : 120) * (is58 ? 0.65 : 0.85));
  const gapPx = Math.round((design.logoGapPx ?? 10) * 0.75);
  return `<style>
    @page{size:${design.paperWidthMm}mm auto;margin:${design.marginTopMm}mm ${design.marginSideMm}mm ${design.marginBottomMm}mm}
    body{line-height:${design.lineHeight};font-family:${resolvePrintFontStack(design.fontFamily)} !important}
    .receipt-brand{display:flex;flex-direction:${flexDir};align-items:center;gap:${gapPx}px;text-align:center}
    .receipt-brand img{width:${logoPx}px;height:${logoPx}px;object-fit:contain;filter:grayscale(100%) contrast(1.15);flex-shrink:0}
    .receipt-brand div{flex:1;min-width:0;line-height:${Math.max(1.18, design.lineHeight - 0.1)}}
    .receipt-meta{width:100%;border-collapse:collapse;font-size:${is58 ? Math.max(8.5, design.metaFontSize - 1.5) : design.metaFontSize}px}
    .receipt-meta td{border:${borderCss === "none" ? `${bw} solid #000` : borderCss};padding:0.6mm 0.8mm;overflow-wrap:anywhere}
    .receipt-barcode{text-align:center}
    .receipt-barcode svg{max-width:100%;height:${Math.max(8, Math.round((design.barcodeHeightPx ?? 28) * 0.29))}mm}
  </style>`;
}

export function receiptBrandHeaderHtml(
  design: PrintSurfaceDesign,
  ctx: PrintTemplateContext = {},
): string {
  const is58 = design.paperWidthMm === 58;
  const primaryTitle = resolvePrintTemplateVars(design.primaryTitle.trim() || "مكتبة العربية", ctx);
  const coNameStr = resolvePrintTemplateVars(
    design.legalCompanyText.trim() || String(CO.name || "").trim(),
    ctx,
  );
  const rawSubtitle = resolvePrintTemplateVars(
    design.subtitleText.trim() || CO.subtitle,
    ctx,
  );
  const showLegal =
    design.showLegalCompany &&
    Boolean(coNameStr) &&
    normBrandText(coNameStr) !== normBrandText(primaryTitle);
  const showSub =
    design.showSubtitle &&
    Boolean(rawSubtitle) &&
    normBrandText(rawSubtitle) !== normBrandText(primaryTitle) &&
    (!showLegal || normBrandText(rawSubtitle) !== normBrandText(coNameStr)) &&
    !normBrandText(primaryTitle).includes(normBrandText(rawSubtitle));
  const titlePx = Math.round(Math.min(Math.max(design.primaryTitleSize, 16), 36) * (is58 ? 0.68 : 0.85));
  const legalPx = Math.round(Math.min(Math.max(design.legalCompanySize, 9), 22) * (is58 ? 0.72 : 0.85));
  return `<div class="receipt-brand">${design.showLogo ? `<img src="${esc(logoUrl())}" alt="" onerror="this.style.display='none'">` : ""}
    <div>
      <b style="font-size:${titlePx}px;font-weight:900;display:block;letter-spacing:-0.01em">${esc(primaryTitle)}</b>
      ${showLegal ? `<div style="font-size:${legalPx}px;font-weight:700">${esc(coNameStr)}</div>` : ""}
      ${showSub ? `<div style="font-size:${is58 ? 8 : 9}px">${esc(rawSubtitle)}</div>` : ""}
    </div>
  </div>`;
}

export function receiptBarcodeHtml(
  barcode: string,
  design: PrintSurfaceDesign,
  receiptNumber?: string,
): string {
  if (!design.showBarcode || !barcode) return "";
  return `<div class="receipt-barcode">${barcode}${design.showBarcodeText && receiptNumber ? `<div dir="ltr" style="font-size:9px;font-weight:800;letter-spacing:0.08em;margin-top:0.4mm">${esc(receiptNumber)}</div>` : ""}</div>`;
}

export function receiptMetaGridHtml(data: ReceiptBrowserData, design: PrintSurfaceDesign): string {
  const deliveryExtra = data.delivery as
    | (NonNullable<ReceiptBrowserData["delivery"]> & {
        recipientPhone?: string | null;
      })
    | null
    | undefined;
  const customerPhone =
    data.customerPhone?.trim() || deliveryExtra?.recipientPhone?.trim() || "";
  const standaloneAddr =
    !data.delivery?.address?.trim() ? data.customerAddress?.trim() || "" : "";
  const L = design.metaLabels;
  const pairs: [string, string, boolean?][] = [
    [L.invoiceNo, `\u2066#${data.receiptNumber}\u2069`, true],
    [L.date, `${data.date}${data.time ? ` · ${data.time}` : ""}`, true],
  ];
  if (data.branchName?.trim()) pairs.push(["الفرع", data.branchName.trim()]);
  if (design.showCashier && data.cashierName) pairs.push([L.cashier, data.cashierName]);
  if (design.showShift && data.shiftId != null) pairs.push([L.shift, `\u2066#${data.shiftId}\u2069`, true]);
  if (data.customerName) pairs.push([L.customer, data.customerName]);
  if (design.showCustomerPhone && customerPhone) pairs.push([L.phone, customerPhone, true]);
  if (design.showCustomerAddress && standaloneAddr) pairs.push([L.address, standaloneAddr]);

  if (design.metaColumns === 1) {
    return `<table class="receipt-meta"><tbody>${pairs
      .map(
        ([k, v, ltr]) =>
          `<tr><td style="width:36%;font-weight:800">${esc(k)}</td><td${ltr ? ' style="text-align:left"' : ""}><b${ltr ? ' dir="ltr" style="unicode-bidi:isolate;display:inline-block"' : ""}>${esc(v)}</b></td></tr>`,
      )
      .join("")}</tbody></table>`;
  }

  const rows: string[] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const a = pairs[i]!;
    const b = pairs[i + 1];
    if (b) {
      rows.push(
        `<tr><td>${esc(a[0])}: <b${a[2] ? ' dir="ltr" style="unicode-bidi:isolate;display:inline-block"' : ""}>${esc(a[1])}</b></td><td>${esc(b[0])}: <b${b[2] ? ' dir="ltr" style="unicode-bidi:isolate;display:inline-block"' : ""}>${esc(b[1])}</b></td></tr>`,
      );
    } else {
      rows.push(
        `<tr><td colspan="2">${esc(a[0])}: <b${a[2] ? ' dir="ltr" style="unicode-bidi:isolate;display:inline-block"' : ""}>${esc(a[1])}</b></td></tr>`,
      );
    }
  }
  return `<table class="receipt-meta"><tbody>${rows.join("")}</tbody></table>`;
}
