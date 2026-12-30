/**
 * مكوّنات HTML المشتركة لقوالب الطباعة — «مطبوعات مكتبة العربية» (تسليم ٥/٧/٢٦).
 *
 * التصميم المرجعي: صفحة A4 بمقاسات نقاطية صلبة (794×1123px @96dpi) بإطار زخرفة داخلي على بُعد 24px،
 * ترويسة موحّدة (شعار 96×96 + اسم شركة + ٣ أرقام قانونية) وتذييل مثبَّت أسفل الصفحة. جدول بحدود
 * خارجية سوداء 2px وداخلية 6B6E66 بسماكة 1.5px. الحبر أسود خالص. الأخضر رمز هوية. الأحمر للمتبقّي.
 *
 * كل الدوال هنا تُنتج سلاسل HTML مفصولة عن wrapA4Doc/wrapReceiptDoc — التغليف يوفّر @page وخط Cairo.
 * الأسماء القديمة (docHeader / docMeta / docTable / docSummary / docFooter / agingSummaryBars) مُبقاة
 * وأُعيد تشكيلها لتُخرج التصميم الجديد نفسه، فتلتقط شاشات التقارير القديمة اللمسة الجديدة تلقائياً.
 */
import { BRAND as B, CO, esc, fmt, logoUrl, CAIRO_FONT, FONT_ORIGIN } from "./brand";
import { getActivePrintDesign } from "./printDesignStore";
import {
  resolvePrintFontStack,
  sanitizeCustomPrintCss,
  type PrintSurfaceDesign,
} from "@shared/printDesignConfig";
import { sanitizeCompanyLogoUrl } from "@shared/companyIdentity";
import { code128Svg } from "./barcode";
import { docBarcode } from "@shared/documentNumber";
import { formatPaymentMethodPrintHtml, isCardPaymentMethod } from "./cardBrandLogos";

// ─── ثوابت التصميم ────────────────────────────────────────────────────────────

/** أبعاد الورقة A4 عند 96dpi (يعادل 210×297مم بالمرجع). */
export const PAGE_W = 794;
export const PAGE_H = 1123;
/** هامش أمان لإطار الزخرفة الداخلي (24px من كل جانب) — لا تُقلَّص وإلا ضاع النص في منطقة الطباعة الميتة. */
export const SAFETY_INSET = 24;

/** Compact payslip-only layout; content stays inside a 10 mm print-safe inset. */
const PAYSLIP_PAGE_STYLES = `
  #payslip-print-error{background:${B.alertBg};color:${B.alert};padding:8px 12px;font-size:12px;font-weight:700}
  .payslip-page{width:210mm !important;height:296mm !important;min-height:0 !important;display:block !important}
  .payslip-page .page-inset{inset:8mm !important}
  .payslip-frame{position:absolute;top:10mm;right:10mm;width:190mm;height:276mm}
  .payslip-frame[data-fitted="true"]{overflow:clip}
  .payslip-content{width:100%;transform-origin:top center;overflow-wrap:anywhere}
  .payslip-content,.payslip-content *{letter-spacing:normal !important}
  .payslip-page .page-body{padding:0;flex:initial}
  .payslip-page .page-footer{margin-top:8px;padding:4px 0 0}
  .payslip-page .page-footer > div:first-child{margin-bottom:4px !important}
  .payslip-header > div:first-child{gap:8px !important}
  .payslip-header > div:first-child > div:first-child{gap:8px !important}
  .payslip-header img{width:64px !important;height:64px !important;padding:4px !important}
  .payslip-header > div:first-child > div:last-child{min-width:310px !important}
  .payslip-header > div:first-child > div:last-child > div:nth-child(3){display:grid !important;grid-template-columns:1fr 1fr;gap:2px 10px !important;margin-top:5px !important}
  .payslip-header > div:first-child > div:last-child > div:nth-child(3) > div{gap:5px;min-width:0}
  .payslip-header > div:first-child > div:last-child > div:nth-child(4){margin-top:4px !important;padding:1px 9px !important}
  .payslip-header > div:last-child{margin-top:6px !important}
  .payslip-cards > div,.payslip-settlement > div{gap:8px !important;margin-top:6px !important}
  .payslip-cards > div > div,.payslip-settlement > div > div{padding:5px 8px !important}
  .payslip-cards > div > div > div:first-child,.payslip-settlement > div > div > div:first-child{margin-bottom:3px !important}
  .payslip-cards > div > div > div:nth-child(2),.payslip-settlement > div > div > div:nth-child(2){gap:1px !important}
  .payslip-settlement > div > div > div:nth-child(2){display:grid !important;grid-template-columns:1fr 1fr;column-gap:12px !important}
  .payslip-cards > div > div > div:nth-child(2) > div,.payslip-settlement > div > div > div:nth-child(2) > div{gap:6px;min-width:0;padding-bottom:1px !important;align-items:flex-start !important}
  .payslip-cards span,.payslip-settlement span{min-width:0;overflow-wrap:anywhere;white-space:normal !important}
  .payslip-cards > div > div > div:nth-child(2) > div > span:first-child,.payslip-settlement > div > div > div:nth-child(2) > div > span:first-child{flex:0 0 auto;white-space:nowrap !important}
  .payslip-cards > div > div > div:nth-child(2) > div > span:last-child,.payslip-settlement > div > div > div:nth-child(2) > div > span:last-child{flex:1 1 auto;text-align:left}
  .payslip-table table{width:100%;table-layout:fixed}
  .payslip-table th,.payslip-table td{padding:2px 5px !important;line-height:1.25;font-size:11px !important;overflow-wrap:anywhere}
  .payslip-equation > div,.payslip-note > div,.payslip-liabilities > div{margin-top:5px !important;padding:4px 8px !important}
  .payslip-total > div{margin-top:6px !important;padding:6px 10px !important}
  .payslip-words > div{margin-top:4px !important;padding:4px 8px !important}
  .payslip-audit > div{margin-top:5px !important;padding:4px 8px !important}
  .payslip-signatures > div:first-child{margin-top:8px !important;gap:16px !important}
  .payslip-signatures > div:first-child > div > div:first-child{height:22px !important}
  .payslip-signatures > div:last-child{margin-top:5px !important}
  @media print{
    body.payslip-print-pending .page,body.payslip-print-invalid .page{display:none !important}
    body.payslip-print-pending #payslip-print-error,body.payslip-print-invalid #payslip-print-error{display:block !important;margin:10mm;padding:5mm !important}
  }
`;
const PAYSLIP_PENDING_MESSAGE = '<div id="payslip-print-error" role="alert" hidden>لم يكتمل تجهيز القسيمة للطباعة. انتظر قليلاً أو أعد فتح المعاينة.</div>';

// ─── مغلّفات صفحة كاملة ──────────────────────────────────────────────────────

/**
 * غلاف HTML كامل لصفحة A4 بالتصميم المرجعي. المحتوى الوارد `body` = HTML شريحة‎ الصفحة
 * (تُنتج عبر `pageOpen()` … `pageClose()`) — نُبقي هذا الاسم للتوافق مع النداءات القائمة.
 */
export function wrapA4Doc(
  title: string,
  bodyContent: string,
  options: {
    orientation?: "portrait" | "landscape";
    autoPrint?: boolean;
    layout?: "payslip";
    surfaceDesign?: PrintSurfaceDesign;
  } = {},
): string {
  const landscape = options.orientation === "landscape";
  const payslip = options.layout === "payslip";
  const pageWidth = landscape ? PAGE_H : PAGE_W;
  const pageHeight = landscape ? PAGE_W : PAGE_H;
  const a4Design = options.surfaceDesign ?? getActivePrintDesign().a4;
  const bodyPadTop = payslip ? 0 : Math.round(Math.max(20, a4Design.marginTopMm * 2.7));
  const bodyPadSide = payslip ? 0 : Math.round(Math.max(24, a4Design.marginSideMm * 3.5));
  const footerPadBottom = payslip ? 0 : Math.round(Math.max(16, a4Design.marginBottomMm * 2));
  const lineHeight = payslip ? 1.55 : a4Design.lineHeight;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
${CAIRO_FONT}
<style>
  *,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
  *{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;color-adjust:exact !important}
  html,body{font-family:'Cairo',sans-serif;background:#fff;color:#000;direction:rtl}
  @page{size:A4 ${landscape ? "landscape" : "portrait"};margin:0}
  body{margin:0;padding:0;font-family:'Cairo',sans-serif}
  .page{width:${pageWidth}px;min-height:${pageHeight}px;background:#fff;position:relative;
    margin:0 auto;font-family:${payslip ? "'Cairo',sans-serif" : resolvePrintFontStack(a4Design.fontFamily)};color:#000;direction:rtl;font-size:11.5px;line-height:${lineHeight};
    display:flex;flex-direction:column;}
  /* إطار الزخرفة الداخلي على بعد 24px من حواف الصفحة. على الشاشة يظهر كإطار واحد؛ على الطباعة
     يُخفى لأن position:absolute مع inset لا يتعامل جيداً مع الصفحات المتعدّدة (يمتدّ سطرياً بين
     الصفحات). في الطباعة يعوّض الإطار بهامش الأمان الطبيعي عبر @page margin. */
  .page-inset{position:absolute;top:${SAFETY_INSET}px;right:${SAFETY_INSET}px;bottom:${SAFETY_INSET}px;left:${SAFETY_INSET}px;border:1px solid ${B.borderMist};pointer-events:none;z-index:2;}
  .page-body{position:relative;z-index:1;padding:${bodyPadTop}px ${bodyPadSide}px 0;flex:1 0 auto;}
  /* التذييل يدفعه margin-top:auto لأسفل .page (flex column) ⇒ يبقى ملتصقاً بالحافة السفلى للصفحة
     الأولى للمستند ذي الصفحة الواحدة، ويتدفّق مع نهاية آخر صفحة للمستندات الطويلة (كشف/تقرير). */
  .page-footer{margin-top:auto;padding:14px ${bodyPadSide}px ${footerPadBottom}px;z-index:1;position:relative;}
  table{border-collapse:collapse}
  thead{display:table-header-group} tfoot{display:table-footer-group}
  tr,td,th{page-break-inside:avoid;break-inside:avoid}
  /* على الورق الفعلي: لا ظلال، إطار الزخرفة يُلغى، الحواف الآمنة وترقيم الصفحات تلقائياً. */
  .table-wrap{margin-top:13px;border:2px solid ${B.ink};border-radius:4px;overflow:hidden}
  @media print { ${payslip ? "" : "@page { margin: 8mm 0 12mm; @bottom-center { content: \"صفحة \" counter(page) \" من \" counter(pages); font-family: 'Cairo', sans-serif; font-size: 9.5px; color: #333; } } .page { display: block !important; min-height: auto !important; } .table-wrap { overflow: visible !important; } "}*{box-shadow:none !important} body{background:#fff} .page-inset{display:none !important} .doc-toolbar{display:none !important} }
  .doc-toolbar {
    position: sticky;
    top: 0;
    z-index: 9999;
    background: #1C1F1D;
    color: #fff;
    padding: 10px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    box-shadow: 0 2px 10px rgba(0,0,0,0.2);
    font-family: 'Cairo', sans-serif;
  }
  .doc-toolbar-info {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .doc-toolbar-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #fff;
  }
  .doc-toolbar-badge {
    font-size: 11px;
    color: #CFE7DE;
    background: rgba(207,231,222,0.12);
    padding: 3px 10px;
    border-radius: 4px;
    border: 1px solid rgba(207,231,222,0.25);
  }
  .doc-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .doc-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    font-size: 12px;
    font-weight: 700;
    font-family: inherit;
    border-radius: 6px;
    border: none;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.1s ease;
  }
  .doc-btn:active {
    transform: scale(0.97);
  }
  .doc-btn-primary {
    background: #0D6B52;
    color: #fff;
  }
  .doc-btn-primary:hover {
    background: #094F3C;
  }
  .doc-btn-save {
    background: #2563EB;
    color: #fff;
  }
  .doc-btn-save:hover {
    background: #1D4ED8;
  }
  .doc-btn-close {
    background: rgba(255,255,255,0.12);
    color: #E2E2DD;
  }
  .doc-btn-close:hover {
    background: rgba(255,255,255,0.22);
  }
  @keyframes doc-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .doc-spinner { animation: doc-spin 0.8s linear infinite; }
  body.doc-exporting-pdf { background: #fff !important; }
  body.doc-exporting-pdf .doc-toolbar { display: none !important; }
  body.doc-exporting-pdf .page { margin: 0 !important; box-shadow: none !important; }
  ${payslip ? PAYSLIP_PAGE_STYLES : ""}
  ${!payslip ? sanitizeCustomPrintCss(a4Design.customCss) : ""}
</style>
</head>
<body${payslip ? ' class="payslip-print-pending"' : ""}>
<div class="doc-toolbar" dir="rtl"
  data-title="${esc(title)}"
  data-page-width="${pageWidth}"
  data-page-height="${pageHeight}"
  data-landscape="${landscape ? "true" : "false"}"
  data-auto-print="${options.autoPrint !== false ? "true" : "false"}"
  ${payslip ? 'data-payslip="true"' : ""}>
  <div class="doc-toolbar-info">
    <span class="doc-toolbar-title">${esc(title)}</span>
    <span class="doc-toolbar-badge">معاينة المستند الرسمي A4</span>
  </div>
  <div class="doc-toolbar-actions">
    <button id="doc-btn-print" class="doc-btn doc-btn-primary" type="button">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>
      <span>طباعة المستند</span>
    </button>
    <button id="doc-btn-save-pdf" class="doc-btn doc-btn-save" type="button" title="اختر «حفظ بتنسيق PDF» من نافذة الطباعة">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>
      <span>حفظ PDF</span>
    </button>
    <button id="doc-btn-close" class="doc-btn doc-btn-close" type="button">
      <span>إغلاق المعاينة</span>
    </button>
  </div>
</div>
${payslip ? PAYSLIP_PENDING_MESSAGE : ""}
<div class="page${payslip ? " payslip-page" : ""}">
  ${!payslip && a4Design.showPageFrame ? '<div class="page-inset"></div>' : ""}
  ${
    !payslip && a4Design.watermarkEnabled && a4Design.watermarkText.trim()
      ? `<div aria-hidden="true" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:0;overflow:hidden"><div style="transform:rotate(-32deg);font-size:68px;font-weight:900;color:${a4Design.accentHex || "#0A6B53"};opacity:${Math.min(0.25, Math.max(0.03, a4Design.watermarkOpacity / 100))};white-space:nowrap;user-select:none">${esc(a4Design.watermarkText.trim())}</div></div>`
      : ""
  }
  ${bodyContent}
</div>
<script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script>
</body></html>`;
}

/**
 * غلاف HTML لمستند A4 متعدد الصفحات (مثل كشوفات الرواتب المجمعة للموظفين).
 * كل صفحة في `pagesContent` تُغلَّف بـ `<div class="page">` مستقلّة مع فاصل صفحات إلزامي.
 */
export function wrapMultiA4Doc(
  title: string,
  pagesContent: string[],
  options: {
    orientation?: "portrait" | "landscape";
    badgeLabel?: string;
    autoPrint?: boolean;
    layout?: "payslip";
    surfaceDesign?: PrintSurfaceDesign;
  } = {},
): string {
  const landscape = options.orientation === "landscape";
  const payslip = options.layout === "payslip";
  const pageWidth = landscape ? PAGE_H : PAGE_W;
  const pageHeight = landscape ? PAGE_W : PAGE_H;
  const a4Design = options.surfaceDesign ?? getActivePrintDesign().a4;
  const bodyPadTop = payslip ? 0 : Math.round(Math.max(20, a4Design.marginTopMm * 2.7));
  const bodyPadSide = payslip ? 0 : Math.round(Math.max(24, a4Design.marginSideMm * 3.5));
  const footerPadBottom = payslip ? 0 : Math.round(Math.max(16, a4Design.marginBottomMm * 2));
  const lineHeight = payslip ? 1.55 : a4Design.lineHeight;
  const badge =
    options.badgeLabel ??
    `معاينة المستند الرسمي A4 — ${pagesContent.length} صفحة`;
  const watermarkHtml =
    !payslip && a4Design.watermarkEnabled && a4Design.watermarkText.trim()
      ? `<div aria-hidden="true" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:0;overflow:hidden"><div style="transform:rotate(-32deg);font-size:68px;font-weight:900;color:${a4Design.accentHex || "#0A6B53"};opacity:${Math.min(0.25, Math.max(0.03, a4Design.watermarkOpacity / 100))};white-space:nowrap;user-select:none">${esc(a4Design.watermarkText.trim())}</div></div>`
      : "";

  const pagesHtml = pagesContent
    .map(
      (body, idx) => `
<div class="page${payslip ? " payslip-page" : ""}" data-page-index="${idx + 1}">
  ${!payslip && a4Design.showPageFrame ? '<div class="page-inset"></div>' : ""}
  ${watermarkHtml}
  ${body}
</div>`,
    )
    .join("\n");

  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
${CAIRO_FONT}
<style>
  *,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
  *{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;color-adjust:exact !important}
  html,body{font-family:'Cairo',sans-serif;background:#EAE9E4;color:#000;direction:rtl}
  @page{size:A4 ${landscape ? "landscape" : "portrait"};margin:0}
  body{margin:0;padding:0;font-family:'Cairo',sans-serif}
  .page{width:${pageWidth}px;min-height:${pageHeight}px;background:#fff;position:relative;
    margin:20px auto;font-family:${payslip ? "'Cairo',sans-serif" : resolvePrintFontStack(a4Design.fontFamily)};color:#000;direction:rtl;font-size:11.5px;line-height:${lineHeight};
    display:flex;flex-direction:column;box-shadow:0 4px 18px rgba(0,0,0,0.12);page-break-after:always;break-after:page;}
  .page:last-child{margin-bottom:30px;page-break-after:avoid;break-after:avoid;}
  .page-inset{position:absolute;top:${SAFETY_INSET}px;right:${SAFETY_INSET}px;bottom:${SAFETY_INSET}px;left:${SAFETY_INSET}px;border:1px solid ${B.borderMist};pointer-events:none;z-index:2;}
  .page-body{position:relative;z-index:1;padding:${bodyPadTop}px ${bodyPadSide}px 0;flex:1 0 auto;}
  .page-footer{margin-top:auto;padding:14px ${bodyPadSide}px ${footerPadBottom}px;z-index:1;position:relative;}
  table{border-collapse:collapse}
  thead{display:table-header-group} tfoot{display:table-footer-group}
  tr,td,th{page-break-inside:avoid;break-inside:avoid}
  .table-wrap{margin-top:13px;border:2px solid ${B.ink};border-radius:4px;overflow:hidden}
  @media print {
    ${payslip ? "" : "@page { margin: 8mm 0 12mm; @bottom-center { content: \"صفحة \" counter(page) \" من \" counter(pages); font-family: 'Cairo', sans-serif; font-size: 9.5px; color: #333; } }"}
    *{box-shadow:none !important}
    body{background:#fff !important}
    .page-inset{display:none !important}
    .doc-toolbar{display:none !important}
    .table-wrap{overflow:visible !important}
    .page{display:block !important;min-height:auto !important;margin:0 !important;box-shadow:none !important;page-break-after:always !important;break-after:page !important;}
    .page:last-child{page-break-after:auto !important;break-after:auto !important;}
  }
  .doc-toolbar {
    position: sticky;
    top: 0;
    z-index: 9999;
    background: #1C1F1D;
    color: #fff;
    padding: 10px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    box-shadow: 0 2px 10px rgba(0,0,0,0.2);
    font-family: 'Cairo', sans-serif;
  }
  .doc-toolbar-info {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .doc-toolbar-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #fff;
  }
  .doc-toolbar-badge {
    font-size: 11px;
    color: #CFE7DE;
    background: rgba(207,231,222,0.12);
    padding: 3px 10px;
    border-radius: 4px;
    border: 1px solid rgba(207,231,222,0.25);
  }
  .doc-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .doc-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    font-size: 12px;
    font-weight: 700;
    font-family: inherit;
    border-radius: 6px;
    border: none;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.1s ease;
  }
  .doc-btn:active {
    transform: scale(0.97);
  }
  .doc-btn-primary {
    background: #0D6B52;
    color: #fff;
  }
  .doc-btn-primary:hover {
    background: #094F3C;
  }
  .doc-btn-save {
    background: #2563EB;
    color: #fff;
  }
  .doc-btn-save:hover {
    background: #1D4ED8;
  }
  .doc-btn-close {
    background: rgba(255,255,255,0.12);
    color: #E2E2DD;
  }
  .doc-btn-close:hover {
    background: rgba(255,255,255,0.22);
  }
  @keyframes doc-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .doc-spinner { animation: doc-spin 0.8s linear infinite; }
  body.doc-exporting-pdf { background: #fff !important; }
  body.doc-exporting-pdf .doc-toolbar { display: none !important; }
  body.doc-exporting-pdf .page { margin: 0 !important; box-shadow: none !important; }
  ${payslip ? PAYSLIP_PAGE_STYLES : ""}
  ${!payslip ? sanitizeCustomPrintCss(a4Design.customCss) : ""}
</style>
</head>
<body${payslip ? ' class="payslip-print-pending"' : ""}>
<div class="doc-toolbar" dir="rtl"
  data-title="${esc(title)}"
  data-page-width="${pageWidth}"
  data-page-height="${pageHeight}"
  data-landscape="${landscape ? "true" : "false"}"
  data-auto-print="${options.autoPrint !== false ? "true" : "false"}"
  data-multi="true" ${payslip ? 'data-payslip="true"' : ""}>
  <div class="doc-toolbar-info">
    <span class="doc-toolbar-title">${esc(title)}</span>
    <span class="doc-toolbar-badge">${esc(badge)}</span>
  </div>
  <div class="doc-toolbar-actions">
    <button id="doc-btn-print" class="doc-btn doc-btn-primary" type="button">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>
      <span>طباعة المستند</span>
    </button>
    <button id="doc-btn-save-pdf" class="doc-btn doc-btn-save" type="button" title="اختر «حفظ بتنسيق PDF» من نافذة الطباعة">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>
      <span>حفظ PDF</span>
    </button>
    <button id="doc-btn-close" class="doc-btn doc-btn-close" type="button">
      <span>إغلاق المعاينة</span>
    </button>
  </div>
</div>
${payslip ? PAYSLIP_PENDING_MESSAGE : ""}
<div id="doc-pages-container">
${pagesHtml}
</div>
<script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script>
</body></html>`;
}

/** مغلّف HTML لإيصال حراري 80mm (كما كان — لا تغيير في وحدة نقطة البيع). */
export function wrapReceiptDoc(
  title: string,
  bodyContent: string,
  widthMm: 58 | 80 = 80,
): string {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
${CAIRO_FONT}
<style>
  *,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
  *{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;color-adjust:exact !important}
  @page{size:${widthMm}mm auto;margin:0}
  body{font-family:'Cairo',sans-serif;width:${widthMm}mm;box-sizing:border-box;background:#fff;color:#000;margin:0;padding:3mm 3mm 6mm;font-size:11.5px;font-weight:700;line-height:1.5;overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}
  @media print{body{width:${widthMm}mm;padding:3mm 3mm 6mm}}
</style>
<body data-auto-print="true" data-auto-close="true" data-print-delay="150">
${bodyContent}
<script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script>
</body></html>`;
}

// ─── إعدادات المستند (يحقنها المُتصل من إعدادات الشركة) ─────────────────────

export interface CompanySettings {
  name?: string;
  sub?: string;
  taxId?: string;
  commercialRegistry?: string;
  chamberLicense?: string;
  address?: string;
  phones?: readonly { l: string; n: string }[];
  footerLine?: string;
  /** يُعرض في يمين التذييل — REF <رقم> أو HASH <بصمة>. القيمة الجاهزة نصيّاً. */
  footerRef?: string;
  logoUrl?: string | null;
}

function coFrom(cs?: CompanySettings) {
  const baseFooter = cs?.footerLine || CO.footerLine;
  const customFooter = CO.footer?.trim();
  const footer = cs?.footerLine
    ? cs.footerLine
    : customFooter && !baseFooter.includes(customFooter)
      ? `${customFooter} · ${baseFooter}`
      : baseFooter;
  return {
    name: cs?.name || CO.name,
    sub: cs?.sub || CO.sub,
    taxId: (cs?.taxId ?? CO.taxId).trim(),
    cr: (cs?.commercialRegistry ?? CO.commercialRegistry).trim(),
    lic: (cs?.chamberLicense ?? CO.chamberLicense).trim(),
    address: (cs?.address ?? CO.address).trim(),
    phones: cs?.phones ?? CO.phones,
    footer,
  };
}

// ─── ترويسة المستند ──────────────────────────────────────────────────────────

export interface DocHeaderBarcode {
  /** القيمة النصية المراد ترميزها (مثل "INV-22333" أو "22333") */
  value: string;
  /** SVG جاهز (اختياري، إن غاب يُنشأ عبر code128Svg) */
  svg?: string | null;
  /** تسمية توضيحية أسفل الباركود */
  caption?: string | null;
  /** موضع الباركود بالنسبة للرقم: بجانب الرقم أو تحته (الافتراضي "beside") */
  placement?: "beside" | "below";
}

export interface DocHeaderMeta {
  /** عنوان المستند بالعربية — "فاتورة مبيعات"، "سند قبض"، … */
  title: string;
  /** الحقول اليمنى تحت العنوان: رقم المستند، التاريخ، مدة، …. */
  fields: { label: string; value: string }[];
  /** شارة الحالة الاختيارية أسفل الحقول اليمنى — نص + لون. */
  badge?: { label: string; color?: string } | null;
  /** سطر تعريف ثانوي تحت العنوان (مثلاً «بيان تفصيلي — يوضح محتوى كل فاتورة»). */
  subtitle?: string | null;
  /** باركود رقم المستند (اختياري) — إما كائن DocHeaderBarcode أو نص القيمة مباشرة */
  barcode?: DocHeaderBarcode | string | null;
}

/**
 * ترويسة موحَّدة: شعار 96×96 + اسم الشركة والأرقام القانونية على اليسار، وعنوان المستند بخط سميك
 * مع خط سفلي أخضر + جدول حقول + شارة حالة على اليمين. تنتهي بخط أفقي 1.5px أسود عرض 100%.
 */
function resolveAbsoluteLogoUrl(raw: string | null | undefined): string {
  const safe = sanitizeCompanyLogoUrl(raw);
  if (!safe) return logoUrl();
  if (safe.startsWith("/") && !safe.startsWith("//") && FONT_ORIGIN) {
    return `${FONT_ORIGIN}${safe}`;
  }
  return safe;
}

function isLikelyAsciiOrNumericValue(v: string | null | undefined): boolean {
  const s = String(v ?? "").trim();
  if (!s) return false;
  return !/[\u0600-\u06FF]/.test(s) && s.length <= 36;
}

export function pageHeader(
  meta: DocHeaderMeta,
  cs?: CompanySettings,
  surfaceDesign?: PrintSurfaceDesign,
): string {
  const c = coFrom(cs);
  const logo = resolveAbsoluteLogoUrl(cs?.logoUrl);
  const badgeColor = meta.badge?.color ?? B.orange;

  const rawBarcode = meta.barcode;
  const barcodeObj: DocHeaderBarcode | null = rawBarcode
    ? typeof rawBarcode === "string"
      ? { value: rawBarcode, placement: "beside" }
      : rawBarcode
    : null;

  const placement = barcodeObj?.placement ?? "beside";

  let barcodeSvg: string | null = null;
  if (barcodeObj) {
    if (barcodeObj.svg) {
      barcodeSvg = barcodeObj.svg;
    } else if (barcodeObj.value) {
      try {
        barcodeSvg = code128Svg(barcodeObj.value, {
          moduleWidth: placement === "beside" ? 0.9 : 0.95,
          height: 22,
          quietZone: 4,
          showText: false,
        }).svg;
      } catch {
        barcodeSvg = null;
      }
    }
  }

  // نحدد الحقل المستهدف للباركود: الحقل الذي يحوي اسمه «رقم» أو «مرجع» أو الحقل الأول
  const barcodeTargetIdx = meta.fields.findIndex(
    (f) => f.label.includes("رقم") || f.label.includes("مرجع"),
  );
  const targetIdx = barcodeTargetIdx >= 0 ? barcodeTargetIdx : 0;

  const fields = meta.fields
    .map((f, idx) => {
      const valStyle = isLikelyAsciiOrNumericValue(f.value)
        ? "direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums"
        : "unicode-bidi:plaintext";
      const isTarget = barcodeObj && barcodeSvg && idx === targetIdx;
      if (!isTarget) {
        return `
    <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;font-size:11.25px">
      <span style="color:#000;font-weight:600;white-space:nowrap">${esc(f.label)}</span>
      <span style="font-weight:800;color:#000;font-size:12px;${valStyle}">${esc(f.value)}</span>
    </div>`;
      }

      if (placement === "below") {
        const captionHtml = barcodeObj.caption
          ? `<span style="font-size:9px;color:#333;font-family:monospace;letter-spacing:0.4px">${esc(barcodeObj.caption)}</span>`
          : "";
        return `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;font-size:11.25px">
      <span style="color:#000;font-weight:600;padding-top:1px;white-space:nowrap">${esc(f.label)}</span>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:2px">
        <span style="font-weight:800;color:#000;font-size:12px;${valStyle}">${esc(f.value)}</span>
        <div style="line-height:0;margin-top:1px" title="${esc(barcodeObj.value)}">${barcodeSvg}</div>
        ${captionHtml}
      </div>
    </div>`;
      }

      // placement === 'beside' (الافتراضي)
      return `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:11.25px">
      <span style="color:#000;font-weight:600;white-space:nowrap">${esc(f.label)}</span>
      <div style="display:flex;align-items:center;gap:8px">
        <div style="line-height:0;background:#fff;border-radius:2px" title="${esc(barcodeObj.value)}">${barcodeSvg}</div>
        <span style="font-weight:800;color:#000;font-size:12px;${valStyle}">${esc(f.value)}</span>
      </div>
    </div>`;
    })
    .join("");

  const badge = meta.badge
    ? `<div style="margin-top:8px;display:inline-block;padding:3px 12px;border:1px solid ${badgeColor};border-radius:20px;white-space:nowrap;font-size:10.25px;font-weight:800;color:${badgeColor}">${esc(meta.badge.label)}</div>`
    : "";

  const subtitle = meta.subtitle
    ? `<div style="font-size:10.25px;color:#333;font-weight:700;margin-top:3px">${esc(meta.subtitle)}</div>`
    : "";

  const a4Design = surfaceDesign ?? getActivePrintDesign().a4;
  const primaryTitle = a4Design.primaryTitle.trim() || c.sub;
  const logoPx = Math.min(Math.max(a4Design.logoSize || 92, 48), 110);
  const titlePx = Math.min(Math.max(a4Design.primaryTitleSize || 22, 16), 30);
  const legalPx = Math.min(Math.max(a4Design.legalCompanySize || 12, 10), 18);
  const accent = /^#[0-9A-Fa-f]{6}$/.test(a4Design.accentHex || "") ? a4Design.accentHex : B.green;
  const legalNameText = a4Design.legalCompanyText?.trim() || c.name;
  const subtitleLine =
    a4Design.showSubtitle && a4Design.subtitleText?.trim() && a4Design.subtitleText.trim() !== (meta.subtitle ?? "").trim()
      ? a4Design.subtitleText.trim()
      : "";
  const legalIds: string[] = [];
  if (c.taxId) legalIds.push(`<span style="font-size:10px;color:#000;font-weight:600">الرقم الضريبي <b dir="ltr" style="color:#000;font-weight:800;unicode-bidi:isolate">${esc(c.taxId)}</b></span>`);
  if (c.cr) legalIds.push(`<span style="font-size:10px;color:#000;font-weight:600">السجل التجاري <b dir="ltr" style="color:#000;font-weight:800;unicode-bidi:isolate">${esc(c.cr)}</b></span>`);
  if (c.lic) legalIds.push(`<span style="font-size:10px;color:#000;font-weight:600">إجازة الغرفة <b dir="ltr" style="color:#000;font-weight:800;unicode-bidi:isolate">${esc(c.lic)}</b></span>`);
  const legalIdsHtml = legalIds.length
    ? `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;padding-top:5px;border-top:1px solid #E5E5DF;max-width:340px">${legalIds.join("")}</div>`
    : "";
  const brandFlexDir =
    a4Design.logoPosition === "left"
      ? "flex-direction:row-reverse"
      : a4Design.logoPosition === "top" || a4Design.logoPosition === "center"
        ? "flex-direction:column;align-items:center;text-align:center"
        : "";
  const gapPx = Math.min(Math.max(a4Design.logoGapPx || 14, 6), 28);

  return `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px">
  <div style="display:flex;gap:${gapPx}px;align-items:flex-start;min-width:0;${brandFlexDir}">
    ${a4Design.showLogo ? `<img src="${esc(logo)}" alt="شعار ${esc(primaryTitle)}" style="width:${logoPx}px;height:${logoPx}px;object-fit:contain;border:1.5px solid ${B.borderLogo};border-radius:6px;padding:6px;flex-shrink:0" data-hide-on-error="true" />` : ""}
    <div style="min-width:0">
      <div style="font-size:${titlePx}px;font-weight:900;color:${B.ink};line-height:1.25;letter-spacing:-0.01em">${esc(primaryTitle)}</div>
      ${a4Design.showLegalCompany && legalNameText && legalNameText !== primaryTitle ? `<div style="font-size:${legalPx}px;font-weight:700;color:${accent};margin-top:2px">${esc(legalNameText)}</div>` : ""}
      ${subtitleLine ? `<div style="font-size:10.5px;font-weight:600;color:#333;margin-top:2px">${esc(subtitleLine)}</div>` : ""}
      ${legalIdsHtml}
    </div>
  </div>
  <div style="text-align:left;flex-shrink:0;max-width:340px;min-width:250px">
    <div style="font-size:22px;font-weight:800;color:${B.ink};display:inline-block;position:relative;padding-bottom:6px;line-height:1.25">
      ${esc(meta.title)}
      <div style="position:absolute;bottom:0;right:0;left:0;height:3px;background:${accent}"></div>
    </div>
    ${subtitle}
    <div style="margin-top:9px;display:flex;flex-direction:column;gap:4px">${fields}</div>
    ${badge}
  </div>
</div>
<div style="height:1.5px;background:${B.ink};margin-top:12px"></div>`;
}

// ─── بطاقات معلومات (بطاقتان جنب بعض) ────────────────────────────────────────

export interface InfoCard {
  title: string;
  /** «green» = عنوان أخضر + خطّ داخلي أخضر. «gray» = عنوان أسود + خطّ داخلي رمادي (الطرف الثاني). */
  variant?: "green" | "gray";
  fields: { label: string; value: string; rawHtml?: boolean }[];
  /** خلاصة عريضة بديلة عن الجدول (استعمل هذا لسندات القبض/الدفع). */
  bigLine?: { primary: string; secondary?: string };
}

/** شبكة بطاقتين بمقاس 1fr:1fr. يمين=أخضر (بيانات الطرف)، يسار=رمادي (تفاصيل تشغيلية). */
export function infoCards(cards: InfoCard[]): string {
  const cell = (card: InfoCard) => {
    const isGreen = (card.variant ?? "green") === "green";
    const accent = isGreen ? B.green : "#8B8E89";
    const titleColor = isGreen ? B.green : "#000";

    const fieldsHtml = card.fields.length > 0
      ? `<div style="display:flex;flex-direction:column;gap:6px${card.bigLine ? `;margin-top:8px;padding-top:6px;border-top:1px dashed ${B.borderLight}` : ""}">${card.fields
          .map((f, i, all) => {
            const last = i === all.length - 1;
            const isPhone = /هاتف|رقم/.test(f.label);
            const isNumericVal =
              !f.rawHtml &&
              !isPhone &&
              /^[+\-−]?\s*[\d,]+(?:\.\d+)?(?:\s*(?:د\.ع|\$|٪|%))?$/.test(String(f.value ?? "").trim());
            const isPaymentField = /طريقة الدفع|طريقة الصرف|طريقة الاسترداد|الطريقة/.test(f.label);
            const isCardLegLabel = /دفعة/.test(f.label) && isCardPaymentMethod(f.label);
            const renderedLabel = isCardLegLabel
              ? formatPaymentMethodPrintHtml(f.label, esc, { heightPx: 14 })
              : esc(f.label);
            const renderedValue = f.rawHtml
              ? f.value
              : isPaymentField && isCardPaymentMethod(f.value)
                ? formatPaymentMethodPrintHtml(f.value, esc, { heightPx: 15 })
                : esc(f.value);
            return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;${last ? "" : `border-bottom:1px dashed ${B.borderLight};padding-bottom:5px`}">
              <span style="color:#000">${renderedLabel}</span>
              <span style="font-weight:800;color:#000;font-size:${isPhone || isNumericVal ? "12.25px" : "11.5px"};${isPhone || isNumericVal ? "direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums;" : ""}">${renderedValue}</span>
            </div>`;
          })
          .join("")}</div>`
      : "";

    const body = card.bigLine
      ? `<div style="font-size:14.25px;font-weight:900;color:${B.ink};line-height:1.4">${esc(card.bigLine.primary)}</div>${card.bigLine.secondary ? `<div style="font-size:10.75px;color:#000;margin-top:4px">${esc(card.bigLine.secondary)}</div>` : ""}${fieldsHtml}`
      : fieldsHtml;

    return `<div style="border:1px solid ${B.border};border-inline-start:3px solid ${accent};border-radius:4px;padding:11px 14px">
      <div style="font-size:10.25px;font-weight:800;color:${titleColor};letter-spacing:.3px;margin-bottom:8px">${esc(card.title)}</div>
      ${body}
    </div>`;
  };

  const cols = cards.length === 1 ? "1fr" : cards.length === 3 ? "repeat(3, 1fr)" : "1fr 1fr";
  return `<div style="display:grid;grid-template-columns:${cols};gap:14px;margin-top:13px">${cards.map(cell).join("")}</div>`;
}

// ─── جدول البنود بالتصميم المرجعي ────────────────────────────────────────────

export interface DocTableCol {
  key: string;
  label: string;
  /** عرض عمود بالبكسل (يقابل width في الـHTML المرجعي). اترك undefined ⇒ يمتدّ. */
  width?: number;
  /** لون النص. اُعتبِر «money» و «amount» و «tax» ألوان معياريّة أدناه. */
  color?: string;
  /** لتمييز عمود الإجمالي بالأخضر السميك. */
  emphasize?: boolean;
  /** حجم الخطّ بالبكسل (11.25/11.75/12/12.75 — يطابق سلّم التصميم). */
  size?: number;
  /** تجاوز الهروب لتضمين HTML خام (كالباركود SVG). */
  align?: "right" | "center" | "left";
  numeric?: boolean;
  rawHtml?: boolean;
}

export interface DocTableOpts {
  /** عرض عمود الترقيم "م" — يفتراض 32px. */
  indexWidth?: number;
  /** إخفاء عمود الترقيم كلياً (لجداول التقارير الخاصة كأعمار الذمم). */
  hideIndex?: boolean;
  /** تذييل «الإجمالي» (تُدرَج مباشرةً كصف tfoot). */
  totalsRow?: {
    label: string;
    cells: {
      key: string;
      value: string;
      color?: string;
      emphasize?: boolean;
    }[];
  } | null;
  /** لا يُطبَّق border-bottom على tbody rows (كشف الحساب: صف قيم + صف تفاصيل شفافين على بعضهما). */
  suppressRowBorderBottom?: boolean;
}

/**
 * جدول بنود بالتصميم المرجعي: حدود خارجية سوداء 2px + رأس `#0D3B2E` أبيض 10.75px + خلايا داخلية
 * بسماكة 1.5px لون `#6B6E66` + تناوب صفوف white/`#F6F6F2`. تُمرَّر الصفوف كسجلات مفاتيح النصّية.
 */
export function docTableV2(
  columns: DocTableCol[],
  rows: Record<string, string>[],
  opts: DocTableOpts = {},
): string {
  const idxW = opts.indexWidth ?? 32;
  const showIdx = !opts.hideIndex;

  const th = (label: string, width?: number) =>
    `<th style="vertical-align:middle;padding:7px 8px;text-align:center;font-size:11.5px;font-weight:800;color:#fff;border:1.5px solid rgba(255,255,255,.5);letter-spacing:.2px;${width ? `width:${width}px;` : ""}">${esc(label)}</th>`;

  const head = `<tr style="background:${B.greenDark}">${showIdx ? th("م", idxW) : ""}${columns.map((c) => th(c.label, c.width)).join("")}</tr>`;

  const bodyRows = rows
    .map((r, ri) => {
      const bg = ri % 2 === 0 ? "#fff" : B.zebra;
      const brdBot = opts.suppressRowBorderBottom ? "border-bottom:none;" : "";

      const idxCell = showIdx
        ? `<td style="vertical-align:middle;padding:6px;text-align:center;font-size:11.25px;color:#000;font-weight:700;border:1.5px solid ${B.borderDk};${brdBot}">${ri + 1}</td>`
        : "";

      const cells = columns
        .map((c) => {
          const size = c.size ?? 12.25;
          const color = c.color ?? "#000";
          const isMoneyKey =
            /price|total|tax|amount|debit|credit|balance|remaining|paid|qty|quantity|revenue|cost|profit|gross|net|deduction|overtime|commission|value|cod|custody|unpaid|overdue|hours|gain|proceeds|inputs|labor|waste|earn|deduct|prev|now|rem|sched|payable|ot|rest|rate|due|adv|sales|returns|carry|base|target|ach|bonus|iqd|usd|fx|fee|diff|carrying|per|counted|d0_30|d31_60|d61_90|d91p|unbucketed/i.test(
              c.key,
            );
          const rawVal = r[c.key] ?? "";
          const looksSignedNumeric =
            !c.rawHtml &&
            typeof rawVal === "string" &&
            /^[+\-−]?\s*[\d,]+(?:\.\d+)?(?:\s*(?:د\.ع|\$|٪|%|س|يوم|قطعة))?$/.test(rawVal.trim());
          const isMoney = c.numeric === true || isMoneyKey || (c.align === "left" && looksSignedNumeric);
          const isUnit = /^(unit|unitName|uom)$/i.test(c.key);
          const isCenteredKey = /^(seq|check|code|sku|barcode|ref|date|status)$/i.test(c.key);
          const align =
            c.align === "left"
              ? "text-align:left"
              : c.align === "center"
                ? "text-align:center"
                : c.align === "right"
                  ? "text-align:right"
                  : isMoney || isUnit || isCenteredKey || c.rawHtml
                    ? "text-align:center"
                    : "text-align:right";
          const font = isMoney
            ? "direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums;"
            : isUnit
              ? "white-space:nowrap;"
              : "overflow-wrap:anywhere;word-break:break-word;";
          const weight = c.emphasize
            ? "font-weight:800"
            : isMoney
              ? "font-weight:800"
              : "font-weight:700";
          const finalColor = c.emphasize && !c.color ? B.green : color;
          const finalSize = c.emphasize ? 13 : size;
          const content = c.rawHtml ? rawVal : esc(rawVal);
          return `<td style="vertical-align:middle;padding:6px;${align};font-size:${finalSize}px;color:${finalColor};${weight};border:1.5px solid ${B.borderDk};${brdBot}${font}">${content}</td>`;
        })
        .join("");

      return `<tr style="background:${bg}">${idxCell}${cells}</tr>`;
    })
    .join("");

  let foot = "";
  if (opts.totalsRow) {
    // خلايا الإجمالي — نتعامل مع عمود ملخّص (colspan) + خلايا فردية للأعمدة المطابقة.
    const cellByKey = new Map(opts.totalsRow.cells.map((c) => [c.key, c]));
    // نحسب "labelSpan": عدد الأعمدة من البداية التي لا قيمة إجمالي لها = تُدمَج تحت خلية «الإجمالي».
    let labelSpan = 0;
    const totalColsCount = (showIdx ? 1 : 0) + columns.length;
    for (const c of showIdx
      ? [{ key: "__idx__" } as { key: string }, ...columns]
      : columns) {
      if (!cellByKey.has(c.key)) labelSpan++;
      else break;
    }
    const trailing = totalColsCount - labelSpan - opts.totalsRow.cells.length;
    const emphasize = (c: {
      emphasize?: boolean;
      color?: string;
      value: string;
    }) => {
      const color = c.color ?? B.ink;
      return `<td style="vertical-align:middle;padding:6px;text-align:center;font-size:11.25px;font-weight:900;color:${color};border:1.5px solid ${B.borderDk};border-top:3px solid ${B.ink};direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${esc(c.value)}</td>`;
    };
    foot = `<tfoot><tr style="background:#F2F2EC">
      <td colspan="${labelSpan}" style="vertical-align:middle;padding:6px;text-align:center;font-size:10.75px;font-weight:800;color:${B.ink};border:1.5px solid ${B.borderDk};border-top:3px solid ${B.ink}">${esc(opts.totalsRow.label)}</td>
      ${opts.totalsRow.cells.map(emphasize).join("")}
      ${trailing > 0 ? `<td colspan="${trailing}" style="border:1.5px solid ${B.borderDk};border-top:3px solid ${B.ink}"></td>` : ""}
    </tr></tfoot>`;
  }

  return `<div class="table-wrap">
    <table style="width:100%;border-collapse:collapse;table-layout:fixed">
      <thead>${head}</thead>
      <tbody>${bodyRows}</tbody>
      ${foot}
    </table>
  </div>`;
}

// ─── صف تفصيلي داخل جدول (لكشف الحساب المفصّل) ────────────────────────────

/** صفٌّ من عمودٍ واحد ممتدّ يشرح محتوى الصف السابق (فاتورة/سند). */
export function docTableDetailRow(
  zebraIndex: number,
  typeLabel: string,
  typeColor: string,
  details: string,
  cols: number,
): string {
  const bg = zebraIndex % 2 === 0 ? "#fff" : B.zebra;
  return `<tr style="background:${bg}">
    <td colspan="${cols}" style="vertical-align:middle;padding:6px 12px 9px;text-align:right;font-size:10px;color:${B.textFaint};border:1.5px solid ${B.borderDk};border-top:none;line-height:1.65">
      <span style="font-weight:800;color:${typeColor}">${esc(typeLabel)} — </span>${esc(details)}
    </td>
  </tr>`;
}

// ─── صندوق الإجماليات (مبلغ فرعي → خصم → ضريبة → شريط الإجمالي) ────────────

export interface TotalsRowLine {
  label: string;
  value: string;
  /** كهرماني للخصم؛ اتركه اسم اللون الجاهز. */
  color?: string;
  /** بادئة ± أمام القيمة. */
  sign?: "+" | "−";
}

export interface TotalsBox {
  lines: TotalsRowLine[];
  /** شريط الإجمالي الأخضر الداكن — يظهر بعد lines. */
  grandTotal: { label: string; value: string; unit?: string | null };
  /** خلاصة الدفع تحت الشريط: المدفوع + المتبقّي (اختياري) + إفصاحات التوصيل العابر + الرصيد بعد الفاتورة. */
  paid?: { label: string; value: string } | null;
  remaining?: { label: string; value: string } | null;
  /** أسطر إفصاح تظهر أسفل الإجمالي المستحق (مثل أجرة التوصيل العابرة التي لا تدخل في إجمالي الفاتورة). */
  postGrandLines?: TotalsRowLine[];
  balance?: {
    beforeLabel: string;
    before: string;
    afterLabel: string;
    after: string;
    direction: string;
    directionColor?: string;
  } | null;
}

/** يُنتَج على يسار الصفحة (`justify-content:flex-end`) بعرض 290px. */
export function totalsBox(t: TotalsBox): string {
  const line = (
    l: TotalsRowLine,
  ) => `<div style="display:flex;justify-content:space-between;padding:5px 2px;font-size:11.75px;border-bottom:1px dashed ${B.border}">
    <span style="color:#000">${esc(l.label)}</span>
    <span style="font-weight:${l.color ? "700" : "800"};color:${l.color ?? "#000"};font-size:12.75px;direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${l.sign ? `${l.sign} ` : ""}${esc(l.value)}</span>
  </div>`;

  const grandUnit =
    t.grandTotal.unit === undefined ? "د.ع" : t.grandTotal.unit;
  const grandValSize = t.grandTotal.value.length > 18 ? "14.5px" : t.grandTotal.value.length > 13 ? "17.5px" : "21px";
  const grandBar = `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:11px 14px;margin-top:7px;background:${B.greenDark};border-radius:4px">
    <span style="font-size:13.5px;font-weight:700;color:${B.greenAccentText}">${esc(t.grandTotal.label)}</span>
    <span style="font-size:${grandValSize};font-weight:900;color:#fff;direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;text-align:left;overflow-wrap:anywhere">${esc(t.grandTotal.value)}${grandUnit ? ` <span style="font-size:11.5px;font-weight:700">${esc(grandUnit)}</span>` : ""}</span>
  </div>`;

  const paidLine = t.paid
    ? `<div style="display:flex;justify-content:space-between;padding:6px 2px 0;font-size:11.25px">
    <span style="color:#000">${esc(t.paid.label)}</span>
    <span style="font-weight:800;color:#000;font-size:12.75px;direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${esc(t.paid.value)}</span>
  </div>`
    : "";

  const remLine = t.remaining
    ? `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;margin-top:5px;background:${B.alertBg};border:1px solid ${B.alertBorder};border-radius:4px;font-size:11.75px">
    <span style="color:${B.alert};font-weight:800;white-space:nowrap">${esc(t.remaining.label)}</span>
    <span style="font-weight:900;color:${B.alert};direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${esc(t.remaining.value)}</span>
  </div>`
    : "";

  const postLinesHtml =
    t.postGrandLines && t.postGrandLines.length > 0
      ? `<div style="margin-top:6px;padding-top:4px;border-top:1px dashed ${B.border}">${t.postGrandLines.map(line).join("")}</div>`
      : "";

  const balLine = t.balance
    ? `<div style="margin-top:7px;padding-top:6px;border-top:1px dashed #C9CAC2">
    <div style="display:flex;justify-content:space-between;align-items:baseline">
      <span style="font-size:9.75px;color:${B.textFaint};font-weight:700">${esc(t.balance.afterLabel)}</span>
      <span style="font-size:13.5px;font-weight:900;color:#000;direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${esc(t.balance.after)} <span style="font-size:9.5px;font-weight:800;color:${t.balance.directionColor ?? B.alert}">(${esc(t.balance.direction)})</span></span>
    </div>
    <div style="font-size:9.5px;color:#333;margin-top:2px">${esc(t.balance.beforeLabel)}: <span dir="ltr" style="unicode-bidi:isolate;font-variant-numeric:tabular-nums">${esc(t.balance.before)}</span> د.ع قبل هذه الفاتورة</div>
  </div>`
    : "";

  return `<div style="display:flex;justify-content:flex-end;margin-top:10px">
    <div style="width:290px">
      ${t.lines.map(line).join("")}
      ${grandBar}
      ${paidLine}
      ${remLine}
      ${postLinesHtml}
      ${balLine}
    </div>
  </div>`;
}

/** شريط إجمالي فقط (بلا سطور فرعية) — لأوامر الشغل والعرض المُبسَّط والسندات. */
export function grandTotalBar(
  label: string,
  value: string,
  opts: { big?: boolean } = {},
): string {
  const pad = opts.big ? "14px 18px" : "10px 14px";
  const labelSize = opts.big ? "13.75px" : "12.75px";
  const valSize = opts.big ? "21.5px" : "18.5px";
  const unitSize = opts.big ? "12.25px" : "11.75px";
  return `<div style="margin-top:16px;display:flex;justify-content:space-between;align-items:center;padding:${pad};background:${B.greenDark};border-radius:4px">
    <span style="font-size:${labelSize};font-weight:700;color:${B.greenAccentText}">${esc(label)}</span>
    <span style="font-size:${valSize};font-weight:900;color:#fff;direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums">${esc(value)} <span style="font-size:${unitSize};font-weight:700">د.ع</span></span>
  </div>`;
}

// ─── سطر التفقيط ─────────────────────────────────────────────────────────────

/** صندوق «المبلغ كتابةً (تفقيطاً)» بحدود متقطّعة وخلفية FCFCFA. */
export function tafqitLine(
  words: string,
  label = "المبلغ كتابةً (تفقيطاً):",
): string {
  return `<div style="margin-top:8px;padding:6px 14px;border:1px dashed #C9CAC2;border-radius:4px;background:#FCFCFA">
    <span style="font-size:10.75px;font-weight:800;color:#000">${esc(label)} </span>
    <span style="font-size:12.75px;font-weight:800;color:#000">${esc(words)}</span>
  </div>`;
}

// ─── التوقيعات و QR ──────────────────────────────────────────────────────────

export interface SignatureItem {
  kind: "sig" | "stamp";
  /** نص التسمية أسفل خط التوقيع. غير مستعمل لـstamp. */
  label?: string;
  /** عرض الخانة بالبكسل. افتراضي 120 للتوقيع، 48 للختم. */
  width?: number;
}

export interface SignatureBlock {
  /** خانات التوقيع/الختم بالترتيب من اليمين إلى اليسار. */
  items: SignatureItem[];
  /** QR على أقصى اليمين (اختياري). ابعث SVG جاهزاً (من qr.ts) أو null عند عدم توفره. */
  qrSvg?: string | null;
  /** نص وصف تحت QR. */
  qrCaption?: string | null;
  /** حجم QR بالبكسل — 42 لفواتير عادية، 52 للسندات. */
  qrSize?: number;
  /** ارتفاع «مساحة التوقيع» فوق الخط الأسود بالبكسل. افتراضي 22 (السندات 28). */
  spaceHeight?: number;
  /** حجم خط التسمية. افتراضي 10.25 (السندات 9.75). */
  labelSize?: number;
}

/** يعرض QR (يمين) + خانات التوقيع/الختم. كل خانة = فراغ فوق + خط أفقي 1px أسود + تسمية. */
export function signaturesBlock(b: SignatureBlock): string {
  const qrSize = b.qrSize ?? 42;
  const qr = typeof b.qrSvg === "string" ? b.qrSvg : "";
  const qrCaption = b.qrCaption
    ? `<div style="font-size:${qrSize >= 52 ? 8.25 : 7.75}px;color:#000;text-align:center;max-width:${qrSize >= 52 ? 80 : 118}px;line-height:1.2">${esc(b.qrCaption)}</div>`
    : "";
  const qrBlock = qr
    ? `<div style="display:flex;flex-direction:column;align-items:center;gap:5px;flex-shrink:0">${qr}${qrCaption}</div>`
    : "<div></div>";

  const spaceH = b.spaceHeight ?? 22;
  const labelSize = b.labelSize ?? 10.25;

  const cells = b.items
    .map((it) => {
      if (it.kind === "stamp") {
        const w = it.width ?? 48;
        return `<div style="width:${w}px;height:${w}px;border:1px dashed #C9CAC2;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:9.25px;color:${B.textFaint};text-align:center;line-height:1.4">ختم<br />الشركة</div>`;
      }
      const w = it.width ?? 120;
      return `<div style="text-align:center;width:${w}px">
      <div style="height:${spaceH}px"></div>
      <div style="border-top:1px solid ${B.ink};padding-top:5px;font-size:${labelSize}px;color:#000;font-weight:600">${esc(it.label ?? "")}</div>
    </div>`;
    })
    .join("");

  return `<div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:6px;gap:18px">
    ${qrBlock}
    <div style="display:flex;gap:22px;flex:1;justify-content:flex-end;align-items:flex-end">${cells}</div>
  </div>`;
}

// ─── التذييل المثبَّت أسفل الصفحة ────────────────────────────────────────────

/** يُدمَج داخل `.page-footer` تلقائياً في `pageClose(footer)`. */
export function pageFooter(
  cs?: CompanySettings,
  opts: { rightText?: string; surfaceDesign?: PrintSurfaceDesign } = {},
): string {
  const a4 = opts.surfaceDesign ?? getActivePrintDesign().a4;
  const footerBlk = a4.blocks.find((b) => b.kind === "footer_contacts");
  if (footerBlk && !footerBlk.visible) return "";
  const c = coFrom(cs);
  const rawRight = opts.rightText ?? cs?.footerRef ?? "";
  const right = rawRight
    .replace(/^REF\s+/i, "المرجع: ")
    .replace(/\bHASH\s+/gi, "البصمة: ");
  const accent = /^#[0-9A-Fa-f]{6}$/.test(a4.accentHex || "") ? a4.accentHex : B.border;
  const note = cs?.footerLine?.trim() || a4.footerNote.trim() || c.footer;
  const policy = a4.returnPolicyText.trim();
  const social = a4.showSocialHandle ? a4.socialHandle.trim() : "";
  const addressText = a4.showAddress ? (a4.customAddressText.trim() || c.address) : "";
  const showPhones = a4.showPhones !== false;
  const customPhones = showPhones ? a4.customPhonesText.trim() : "";
  const phonesList = showPhones
    ? customPhones
      ? `<span dir="ltr" style="unicode-bidi:isolate">${esc(customPhones)}</span>`
      : c.phones
          .filter((p) => p.n.trim())
          .map((p) => `${esc(p.l)}: <b dir="ltr" style="unicode-bidi:isolate;font-variant-numeric:tabular-nums">${esc(p.n)}</b>`)
          .join(" · ")
    : "";
  const contactLine = [
    addressText ? esc(addressText) : "",
    phonesList,
  ]
    .filter(Boolean)
    .join(" — ");
  const fSize = Math.min(Math.max(a4.footerFontSize || 10, 9.5), 14);
  return `<div class="page-footer">
    <div style="height:1.5px;background:${accent};margin-bottom:8px"></div>
    <div style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:8px">
      <div style="font-size:${fSize}px;color:#000;font-weight:700;line-height:1.55">
        <div>${esc(note)}</div>
        ${contactLine ? `<div style="font-size:${Math.max(9.5, fSize - 0.5)}px;color:#222;font-weight:600;margin-top:2px">${contactLine}</div>` : ""}
        ${policy ? `<div style="font-size:${Math.max(9.5, fSize - 0.5)}px;color:#333;font-weight:600;margin-top:2px">${esc(policy)}</div>` : ""}
        ${social ? `<div dir="ltr" style="font-size:${Math.max(9.5, fSize - 0.5)}px;color:#222;font-weight:700;margin-top:2px;unicode-bidi:isolate;text-align:right">${esc(social)}</div>` : ""}
      </div>
      <div style="font-size:9.5px;color:#333;unicode-bidi:plaintext;white-space:nowrap">${esc(right)}</div>
    </div>
  </div>`;
}

// ─── مغلّف جسم الصفحة ────────────────────────────────────────────────────────

/** يفتح `.page-body`. المحتوى المُدرج يظهر داخل حشوة 32/42/0. */
export function pageBodyOpen(): string {
  return `<div class="page-body">`;
}
export function pageBodyClose(): string {
  return `</div>`;
}

// ═════════════════════════════════════════════════════════════════════════════
// دوال تغليف مساعدة مشتركة للتقارير وقوالب الإنتاج وأعمار الذمم.
// ═════════════════════════════════════════════════════════════════════════════

/** توافق خلفي — ترويسة بمعامَلات مسطّحة (title/رقم/تاريخ) مع دعم باركود رقم المستند الافتراضي بالنموذج 1. */
export function docHeader(
  title: string,
  docNum?: string | null,
  docDate?: string | null,
  extra?: { label: string; value: string }[],
  barcode?: DocHeaderBarcode | string | boolean | null,
  placement?: "beside" | "below",
  cs?: CompanySettings,
): string {
  const fields: { label: string; value: string }[] = [];
  if (docNum) fields.push({ label: "رقم المستند", value: docNum });
  if (docDate) fields.push({ label: "التاريخ", value: docDate });
  if (extra) fields.push(...extra);

  let resolvedBarcode: DocHeaderBarcode | string | null = null;
  const getAutoPrefix = (): string => {
    if (title.includes("شراء") || title.includes("مشتريات")) return "PO";
    if (title.includes("سند") || title.includes("قبض") || title.includes("صرف"))
      return "VCH";
    if (title.includes("مناقلة") || title.includes("تحويل")) return "TRN";
    if (title.includes("استبدال")) return "EXC";
    if (title.includes("هدية")) return "GIFT";
    if (title.includes("طلب")) return "ORD";
    if (title.includes("أمانة")) return "CNS";
    if (title.includes("شغل")) return "WO";
    if (title.includes("عرض")) return "QUO";
    return "INV";
  };

  if (barcode !== undefined) {
    if (barcode === false || barcode === null) {
      resolvedBarcode = null;
    } else if (typeof barcode === "object") {
      resolvedBarcode = {
        ...barcode,
        placement: placement ?? barcode.placement ?? "beside",
      };
    } else if (typeof barcode === "string") {
      resolvedBarcode = { value: barcode, placement: placement ?? "beside" };
    } else if (barcode === true && docNum) {
      resolvedBarcode = {
        value: docBarcode(getAutoPrefix(), docNum),
        placement: placement ?? "beside",
      };
    }
  } else if (docNum) {
    resolvedBarcode = {
      value: docBarcode(getAutoPrefix(), docNum),
      placement: placement ?? "beside",
    };
  }

  return `${pageBodyOpen()}${pageHeader({ title, fields, barcode: resolvedBarcode }, cs)}`;
}

/** توافق خلفي — بطاقات المعلومات القديمة (title+fields). */
export interface MetaSection {
  title?: string;
  variant?: "green" | "gray";
  fields: { label: string; value: string }[];
}
export function docMeta(sections: MetaSection[]): string {
  return infoCards(
    sections.map((s, i) => ({
      title: s.title ?? "",
      variant: s.variant ?? (i === 0 ? "green" : "gray"),
      fields: s.fields,
    })),
  );
}

/** توافق خلفي — نوع عمود قديم يُترجَم إلى DocTableCol. */
export interface TableCol {
  key: string;
  label: string;
  width?: string;
  align?: "right" | "left" | "center";
  bold?: boolean;
  numeric?: boolean;
}

/** يترجم عرض mm/pt/px إلى عدد بكسل تقريبيّاً. */
function widthToPx(w?: string): number | undefined {
  if (!w) return undefined;
  const m = /([\d.]+)(mm|px|pt)?/.exec(w);
  if (!m) return undefined;
  const n = Number(m[1]);
  switch (m[2]) {
    case "mm":
      return Math.round(n * 3.78);
    case "pt":
      return Math.round(n * 1.333);
    default:
      return Math.round(n);
  }
}

/** توافق خلفي — الجدول القديم بأعمدة وصفوف مبسّطة. */
export function docTable(
  columns: TableCol[],
  rows: Record<string, string>[],
  showIndex = true,
): string {
  return docTableV2(
    columns.map((c) => ({
      key: c.key,
      label: c.label,
      width: widthToPx(c.width),
      align: c.align,
      emphasize: c.bold,
      numeric: c.numeric,
    })),
    rows,
    { hideIndex: !showIndex },
  );
}

/** توافق خلفي — صندوق الملخّص القديم كسطور بسيطة. */
export interface SummaryItem {
  label: string;
  value: string;
  bold?: boolean;
  large?: boolean;
  /** صريح false لمنع إضافة «د.ع» على الأعداد والنسب والتقييمات. */
  currency?: boolean;
  /** وحدة مخصصة بديلة لـ «د.ع» عند الحاجة. */
  unit?: string | null;
}
const NON_CURRENCY_VALUE_RE = /(%|٪|\/|يوم|أيام|مادة|مواد|صنف|أصناف|سجل|سجلات|حركة|حركات|موظف|موظفين|ساعة|ساعات|طلب|طلبات|سطر|سطور|قطعة|مدين|دائن)/;
function isCurrencySummaryItem(it: SummaryItem): boolean {
  if (it.currency === false || it.unit !== undefined) return false;
  if (it.currency === true) return true;
  if (/د\.ع/.test(it.value)) return true;
  if (NON_CURRENCY_VALUE_RE.test(it.value)) return false;
  if (/^(عدد|إجمالي المعلّق|مخزون منخفض|سندات|متوسط الدرجة|نسبة|معدل|أسطر|منتجات بخطر|بلا تكلفة|فجوات|حالات)/i.test(it.label.trim())) {
    return false;
  }
  return true;
}
/** يزيل لاحقة « د.ع» من نصّ مالي مُنسَّق (fmtC)، لأن `totalsBox`/`grandTotalBar` يضيفانها ⇒ نتفادى التكرار. */
function stripIQDSuffix(v: string): string {
  return v.replace(/\s*د\.ع\s*$/, "");
}
export function docSummary(items: SummaryItem[], qrSvg?: string): string {
  if (items.length === 0) return "";
  const explicitLargeIdx = items.findIndex((it) => it.large === true);
  const grandIdx = explicitLargeIdx >= 0 ? explicitLargeIdx : items.length - 1;
  const grand = items[grandIdx]!;
  const beforeItems = items.slice(0, grandIdx);
  const afterItems = items.slice(grandIdx + 1);
  const toLine = (it: SummaryItem) => ({
    label: it.label,
    value: isCurrencySummaryItem(it) ? stripIQDSuffix(it.value) : it.value,
  });
  const grandUnit = grand.unit !== undefined ? grand.unit : isCurrencySummaryItem(grand) ? "د.ع" : null;
  const box = totalsBox({
    lines: beforeItems.map(toLine),
    grandTotal: {
      label: grand.label ?? "الإجمالي",
      value: isCurrencySummaryItem(grand) ? stripIQDSuffix(grand.value) : grand.value,
      unit: grandUnit,
    },
    postGrandLines: afterItems.length ? afterItems.map(toLine) : undefined,
  });
  if (!qrSvg) return box;
  return `<div style="display:flex;justify-content:space-between;align-items:flex-start;margin-top:10px;gap:16px">
    <div style="display:flex;flex-direction:column;align-items:center;gap:5px">${qrSvg}</div>
    <div style="flex:1">${box}</div>
  </div>`;
}

/** توافق خلفي — التذييل القديم كان يُدرَج ضمن `.page-body`؛ الآن يُدرَج مباشرةً في `.page` كتذييل مثبَّت. */
export function docFooter(cs?: CompanySettings): string {
  return `${pageBodyClose()}${pageFooter(cs)}`;
}

/** توافق خلفي — أشرطة أعمار الذمم كما كانت (مستعملة في aging reports فقط). */
export function agingSummaryBars(
  pcts: { label: string; val: number; color: string }[],
  total: number,
): string {
  const cards = pcts
    .map(
      (p) => `
    <div style="flex:1;background:${p.color}12;border:1px solid ${p.color}30;border-radius:4px;padding:2.5mm;text-align:center;">
      <div style="font-size:10px;color:#333;font-weight:700;margin-bottom:1mm;">${esc(p.label)}</div>
      <div style="font-size:12.5px;font-weight:800;color:${p.color};direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;">${fmt(p.val)}</div>
      <div style="font-size:9.5px;color:#333;font-weight:700;">${total ? Math.round((p.val / total) * 100) : 0}%</div>
    </div>`,
    )
    .join("");

  const totalCard = `<div style="flex:1.2;background:${B.greenPale};border:1px solid ${B.greenLight};border-radius:4px;padding:2.5mm;text-align:center;">
    <div style="font-size:10px;color:#333;font-weight:700;margin-bottom:1mm;">الإجمالي</div>
    <div style="font-size:13.5px;font-weight:900;color:${B.green};direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;">${fmt(total)}</div>
    <div style="font-size:9.5px;color:#333;font-weight:700;">د.ع</div>
  </div>`;

  const stackBar = pcts
    .map((p) => {
      const w = total ? (p.val / total) * 100 : 0;
      return w > 0
        ? `<div style="width:${w}%;background:${p.color};min-width:2px;" title="${esc(p.label)}"></div>`
        : "";
    })
    .join("");

  return `<div style="display:flex;gap:2mm;margin-bottom:5mm;">${cards}${totalCard}</div>
<div style="height:5mm;display:flex;border-radius:3px;overflow:hidden;margin-bottom:5mm;">${stackBar}</div>`;
}
