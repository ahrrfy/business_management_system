import { paymentMethodTerm } from "@shared/terms";
import { fmtBaghdadDate, fmtBaghdadDateTime, fmtBaghdadTime } from "../../date";
import { moneyInput, round2 } from "../../money";
import {
  CAIRO_FONT,
  CO,
  FONT_ORIGIN,
  RECEIPT_PHONES,
  esc,
  fmt,
  logoUrl,
  openPrintWindow,
  type PrintWindowOptions,
} from "../brand";
import { cardBrandLogosHtml, isCardPaymentMethod } from "../cardBrandLogos";
import { getActivePrintDesign } from "../printDesignStore";
import {
  evaluatePrintCondition,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  sanitizeCustomPrintCss,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { RICH_FLOW_BLOCK_KINDS, renderRichFlowBlockHtml } from "../customPrintBlocksHtml";
import { renderFloatingElementsHtml } from "../floatingElementsHtml";
import { formatArabicMoneyWords } from "../tafqit";

function calcDuration(openedAt: Date | string | null, closedAt: Date | string): string {
  if (!openedAt) return "—";
  const ms = new Date(closedAt).getTime() - new Date(openedAt).getTime();
  if (ms < 0) return "—";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h === 0) return `${m} دقيقة`;
  return m > 0 ? `${h} ساعة ${m} دقيقة` : `${h} ساعة`;
}

/**
 * غلاف خاص بإيصالات الوردية على Epson 80mm (عرض الطباعة الفعلي في TM-T20III هو 72mm).
 */
function wrapShiftReceiptDoc(title: string, bodyContent: string, widthMm = 72, fontStack = "'Cairo',sans-serif", customCss = ""): string {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(title)}</title>
${CAIRO_FONT}
<style>
  *,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
  *{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;color-adjust:exact !important}
  @page{size:auto;margin:0}
  html{direction:rtl;background:#fff}
  body{font-family:${fontStack};width:${widthMm}mm;max-width:${widthMm}mm;background:#fff;color:#000;
    margin:0 auto;padding:2mm;font-size:11px;line-height:1.6;direction:rtl;overflow:visible}
  .shift-close-report{width:100%;direction:rtl;overflow:visible}
  .shift-close-report>*,.shift-close-report div,.shift-close-report span{min-width:0}
  .shift-close-report [style*="direction:ltr"]{unicode-bidi:isolate;white-space:nowrap}
  .shift-close-report [data-shift-row]{column-gap:8px;line-height:1.55;min-height:27px}
  .shift-close-report [data-shift-row]>:last-child{max-width:64%;overflow-wrap:anywhere}
  .shift-close-report [data-payment-row]{column-gap:4px;line-height:1.55;min-height:27px}
  @media print{
    html,body{width:${widthMm}mm;max-width:${widthMm}mm}
    body{margin:0 auto;padding:2mm}
  }
  ${customCss}
</style>
</head>
<body data-auto-print="true" data-auto-close="true" data-print-delay="100"><main class="shift-close-report">${bodyContent}</main>
<script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script>
</body></html>`;
}

export interface ShiftOpenData {
  shiftId: number;
  openingBalance: number;
  cashierName: string;
  branchName: string;
  openedAt: Date;
  departmentName?: string;
}

export function buildShiftOpenHtml(d: ShiftOpenData): string {
  const shDesign = getActivePrintDesign().shiftClose80;
  const shWidthMm = shDesign.paperWidthMm <= 58 ? 54 : 72;
  const shFont = resolvePrintFontStack(shDesign.fontFamily);
  const shCss = sanitizeCustomPrintCss(shDesign.customCss);
  const logo = logoUrl();
  const date = fmtBaghdadDate(d.openedAt);
  const time = fmtBaghdadTime(d.openedAt);
  const printed = fmtBaghdadDateTime(d.openedAt);
  const openCtx: PrintTemplateContext = {
    invoiceNumber: String(d.shiftId),
    date,
    time,
    cashierName: d.cashierName,
    shiftId: d.shiftId,
    total: fmt(d.openingBalance),
    numericTotal: moneyInput(d.openingBalance ?? 0).toDecimalPlaces(0).toNumber(),
  };
  const metaBlk = shDesign.blocks.find((b) => b.kind === "meta_grid");
  const showMeta = !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, openCtx));
  const sigBlk = shDesign.blocks.find((b) => b.kind === "signatures");
  const showSignatures = !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, openCtx));
  const footerBlk = shDesign.blocks.find((b) => b.kind === "footer_contacts");
  const showFooterContacts = !footerBlk || (footerBlk.visible && evaluatePrintCondition(footerBlk.condition, openCtx));
  const titleText = resolvePrintTemplateVars(shDesign.primaryTitle?.trim() || CO.short || CO.sub, openCtx);
  const legalName = String(CO.name || "").trim();
  const subtitleText = shDesign.showSubtitle
    ? resolvePrintTemplateVars(shDesign.subtitleText?.trim() || CO.subtitle, openCtx)
    : "";
  const addressText = shDesign.showAddress
    ? resolvePrintTemplateVars(shDesign.customAddressText?.trim() || CO.address, openCtx)
    : "";
  const socialText =
    shDesign.showSocialHandle && shDesign.socialHandle?.trim()
      ? resolvePrintTemplateVars(shDesign.socialHandle.trim(), openCtx)
      : "";
  const footerText = resolvePrintTemplateVars(shDesign.footerNote?.trim() || CO.footer, openCtx);
  const richBlocksHtml = shDesign.blocks
    .filter((b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, openCtx))
    .map((b) => `<div style="margin:1.5mm 0;">${renderRichFlowBlockHtml(b, shDesign, openCtx, "thermal80")}</div>`)
    .join("");
  const floatingHtml = renderFloatingElementsHtml(shDesign.floatingElements, {
    surface: "thermal80",
    ctx: openCtx,
  });
  const frameStyle = shDesign.showPageFrame ? `border:${shDesign.borderWidthPx ?? 1}px solid #000;padding:1.5mm;` : "";

  const metaRows = [
    ...(shDesign.showShift !== false ? [[esc(shDesign.metaLabels?.invoiceNo?.trim() || "رقم الوردية"), `#${d.shiftId}`]] : []),
    ...(d.departmentName ? [["القسم", esc(d.departmentName)]] : []),
    [esc(shDesign.metaLabels?.date?.trim() || "التاريخ"), date],
    ["وقت الفتح", time],
    ...(shDesign.showCashier !== false ? [[esc(shDesign.metaLabels?.cashier?.trim() || "الكاشير"), esc(d.cashierName)]] : []),
    ["الفرع", esc(d.branchName)],
    ["طُبعت في", esc(printed)],
  ]
    .map(
      ([l, v]) => `
    <tr>
      <td style="width:38%;font-weight:900;border:1px solid #000;padding:1mm 1.5mm;font-size:11px;color:#000;">${l}</td>
      <td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;font-size:11px;color:#000;">${v}</td>
    </tr>
  `,
    )
    .join("");

  const phones = shDesign.showPhones
    ? shDesign.customPhonesText?.trim()
      ? `<div><strong dir="ltr" style="unicode-bidi:isolate;">${esc(resolvePrintTemplateVars(shDesign.customPhonesText.trim(), openCtx))}</strong></div>`
      : RECEIPT_PHONES.slice(0, 2)
          .map((p) => `<div>${esc(p.l)}: <strong dir="ltr" style="unicode-bidi:isolate;">${esc(p.n)}</strong></div>`)
          .join("")
    : "";

  const body = `
  <div style="position:relative;${frameStyle}">
  ${floatingHtml}
  <div style="text-align:center;padding:2mm 0;color:#000;">
    ${shDesign.showLogo ? `<img src="${esc(logo)}" style="width:${shDesign.logoSize}px;height:${shDesign.logoSize}px;object-fit:contain;margin-bottom:2px;filter:grayscale(100%) contrast(1.15);" alt="" onerror="this.style.display='none'">` : ""}
    <div style="font-size:${shDesign.primaryTitleSize}px;font-weight:900;color:#000;">${esc(titleText)}</div>
    ${shDesign.showLegalCompany && legalName && legalName !== titleText ? `<div style="font-size:10px;font-weight:800;margin-top:1px;color:#000;">${esc(legalName)}</div>` : ""}
    ${subtitleText ? `<div style="font-size:12px;font-weight:900;margin-top:1px;color:#000;">${esc(subtitleText)}</div>` : ""}
    ${addressText ? `<div style="font-size:9.5px;font-weight:800;margin-top:2px;line-height:1.3;color:#000;">${esc(addressText)}</div>` : ""}
  </div>

  <div style="border-top:2px solid #000;border-bottom:2px solid #000;text-align:center;padding:1.5mm 0;margin:2mm 0;">
    <div style="font-size:15px;font-weight:900;letter-spacing:.5px;color:#000;">فتح الوردية</div>
    <div style="font-size:11px;font-weight:800;color:#000;">بيان الرصيد الافتتاحي للصندوق</div>
  </div>

  ${showMeta ? `<table style="width:100%;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;">
    <tbody>${metaRows}</tbody>
  </table>` : ""}

  <div style="border:2.5px solid #000;text-align:center;padding:2.5mm 2mm;margin:2.5mm 0;background:#fff;color:#000;">
    <div style="font-size:11px;font-weight:900;color:#000;margin-bottom:1mm;">الرصيد الافتتاحي للصندوق</div>
    <div style="font-size:32px;font-weight:900;direction:ltr;line-height:1;letter-spacing:-1px;font-variant-numeric:tabular-nums;color:#000;">${fmt(d.openingBalance)}</div>
    <div style="font-size:12px;font-weight:900;color:#000;margin-top:1mm;">دينار عراقي</div>
    ${
      shDesign.showTafqeet !== false
        ? `<div style="font-size:10px;font-weight:900;color:#000;margin-top:1.5mm;padding-top:1.5mm;border-top:1px dashed #000;">
      ${formatArabicMoneyWords(d.openingBalance)}
    </div>`
        : ""
    }
  </div>

  <table style="width:100%;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;">
    <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1mm;font-weight:900;font-size:11px;border:1px solid #000;">إقرار الكاشير باستلام العهدة النقدية</th></tr></thead>
    <tbody>
      <tr>
        <td style="width:45%;font-weight:900;padding:1.5mm;border:1px solid #000;font-size:11.5px;">المبلغ المستلم نقداً</td>
        <td style="font-weight:900;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;padding:1.5mm;border:1px solid #000;font-size:13px;">${fmt(d.openingBalance)} د.ع</td>
      </tr>
    </tbody>
  </table>

  ${richBlocksHtml}

  ${
    showSignatures
      ? `<table style="width:100%;border-collapse:collapse;border:1.5px solid #000;margin:3mm 0;color:#000;">
    <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1mm;font-weight:900;font-size:10.5px;border:1px solid #000;">التوقيع والاعتماد الميداني</th></tr></thead>
    <tbody>
      <tr>
        <td style="width:50%;text-align:center;padding:2mm 1.5mm;border:1px solid #000;">
          <div style="font-size:9.5px;font-weight:900;margin-bottom:12mm;">${esc(shDesign.signatureLabels[0] ?? "توقيع الكاشير المستلم")}</div>
          <div style="border-top:1px solid #000;padding-top:1mm;font-size:9.5px;font-weight:800;">الاسم: ${esc(d.cashierName)}</div>
        </td>
        <td style="width:50%;text-align:center;padding:2mm 1.5mm;border:1px solid #000;">
          <div style="font-size:9.5px;font-weight:900;margin-bottom:12mm;">${esc(shDesign.signatureLabels[1] ?? "توقيع المشرف / الإدارة")}</div>
          <div style="border-top:1px solid #000;padding-top:1mm;font-size:9.5px;font-weight:800;">الختم أو الاعتماد</div>
        </td>
      </tr>
    </tbody>
  </table>`
      : ""
  }

  ${
    showFooterContacts
      ? `<div style="height:1.5px;background:#000;margin:2mm 0;"></div>
  <div style="text-align:center;font-size:${shDesign.footerFontSize}px;font-weight:800;line-height:1.5;padding-bottom:1mm;color:#000;">
    <div style="font-weight:900;font-size:11.5px;">${esc(footerText)}</div>
    ${phones}
    ${socialText ? `<div dir="ltr" style="unicode-bidi:isolate;">${esc(socialText)}</div>` : ""}
  </div>`
      : ""
  }
  </div>`;

  return wrapShiftReceiptDoc(`فتح الوردية #${d.shiftId}`, body, shWidthMm, shFont, shCss);
}

export function printShiftOpenBrowser(
  d: ShiftOpenData,
  options?: PrintWindowOptions,
): boolean {
  return options
    ? openPrintWindow(buildShiftOpenHtml(d), "width=380,height=720", options)
    : openPrintWindow(buildShiftOpenHtml(d), "width=380,height=720");
}

export interface ShiftCloseData {
  shiftId: number;
  openedAt: Date | string | null;
  closedAt: Date;
  cashierName: string;
  branchName: string;
  departmentName?: string;
  openingBalance: string | number;
  invoiceCount: number;
  salesTotal: string | number;
  discountsTotal?: string | number | null;
  returnsTotal?: string | number | null;
  payments: {
    method: string;
    direction: "IN" | "OUT";
    count: number;
    total: string | number;
  }[];
  expectedCash: string | number;
  countedCash: string | number;
  variance: string | number;
  cashSalesTotal?: string | number | null;
  priorCollectionsTotal?: string | number | null;
  remittancesInTotal?: string | number | null;
  cashRefundsTotal?: string | number | null;
  expensesTotal?: string | number | null;
  cashDropsTotal?: string | number | null;
  varianceReason?: string | null;
  approvedByName?: string | null;
  heldDepositsCount?: number | null;
  heldDepositsTotal?: string | number | null;
  treasuryReturn?: {
    amount: string | number;
    referenceNumber: string;
  } | null;
  shopPaidDeliverySummary?: {
    totalCount: number;
    totalAmount: string | number;
    promoCount: number;
    promoAmount: string | number;
    manualWaiverCount: number;
    manualWaiverAmount: string | number;
  } | null;
}

export function buildShiftCloseHtml(d: ShiftCloseData): string {
  const shDesign = getActivePrintDesign().shiftClose80;
  const shWidthMm = shDesign.paperWidthMm <= 58 ? 54 : 72;
  const shFont = resolvePrintFontStack(shDesign.fontFamily);
  const shCss = sanitizeCustomPrintCss(shDesign.customCss);
  const logo = logoUrl();
  const openedStr = d.openedAt ? fmtBaghdadDateTime(d.openedAt) : "—";
  const closedStr = fmtBaghdadDateTime(d.closedAt);
  const duration = calcDuration(d.openedAt, d.closedAt);
  const iqdHtml = (val: string | number, prefix = "") =>
    `<span style="unicode-bidi:isolate;" dir="ltr">${prefix}${fmt(val)}</span> د.ع`;

  const metaRows: [string, string, "rtl" | "ltr"][] = [];
  if (shDesign.showShift !== false) {
    metaRows.push([shDesign.metaLabels?.invoiceNo?.trim() || "رقم الوردية", `#${d.shiftId}`, "ltr"]);
  }
  if (d.departmentName) {
    metaRows.push(["القسم", esc(d.departmentName), "rtl"]);
  }
  if (shDesign.showCashier !== false) {
    metaRows.push([shDesign.metaLabels?.cashier?.trim() || "الكاشير", esc(d.cashierName), "rtl"]);
  }
  metaRows.push(
    ["الفرع", esc(d.branchName), "rtl"],
    ["فُتحت", esc(openedStr), "rtl"],
    ["أُغلقت", esc(closedStr), "rtl"],
    ["مدة الوردية", esc(duration), "rtl"],
  );
  const metaRowsHtml = metaRows
    .map(
      ([l, v, direction]) => `
    <tr>
      <td style="width:36%;font-weight:800;border-bottom:1px dashed #000;padding:1.1mm 0.5mm;font-size:10.5px;color:#000;">${esc(l)}</td>
      <td dir="${direction}" style="font-weight:900;border-bottom:1px dashed #000;padding:1.1mm 0.5mm;font-size:11px;text-align:left;direction:${direction};unicode-bidi:isolate;color:#000;">${v}</td>
    </tr>
  `,
    )
    .join("");

  const activePayments = d.payments.filter((p) => !moneyInput(p.total).isZero());
  let cardInTotal = round2(moneyInput(0));
  let cardOutTotal = round2(moneyInput(0));
  let cardTxCount = 0;
  let hasCardRow = false;
  for (const p of activePayments) {
    if (!isCardPaymentMethod(p.method)) continue;
    hasCardRow = true;
    cardTxCount += p.count;
    if (p.direction === "IN") cardInTotal = round2(cardInTotal.plus(moneyInput(p.total)));
    else cardOutTotal = round2(cardOutTotal.plus(moneyInput(p.total)));
  }
  const cardNetTotal = round2(cardInTotal.minus(cardOutTotal));

  const payRows = activePayments
    .map((p) => {
      const label = `${paymentMethodTerm(p.method)?.compact ?? p.method} ${p.direction === "IN" ? "وارد" : "صادر"}`;
      const amtStr = p.direction === "OUT" ? `( ${fmt(p.total)} )` : fmt(p.total);
      const labelHtml = isCardPaymentMethod(p.method)
        ? `<span style="display:inline-flex;align-items:center;gap:4px;vertical-align:middle;"><span>${esc(label)}</span>${cardBrandLogosHtml({ heightPx: 13 })}</span>`
        : esc(label);
      return `<tr>
        <td style="padding:1.2mm 1mm;font-weight:900;font-size:11px;border-bottom:1px dashed #000;color:#000;">${labelHtml}</td>
        <td dir="ltr" style="text-align:center;padding:1.2mm 1mm;font-weight:800;font-size:11px;border-bottom:1px dashed #000;unicode-bidi:isolate;color:#000;">${p.count}</td>
        <td dir="ltr" style="text-align:left;direction:ltr;unicode-bidi:isolate;font-weight:900;font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap;padding:1.2mm 1mm;border-bottom:1px dashed #000;color:#000;">${amtStr}</td>
      </tr>`;
    })
    .join("");

  const discounts = round2(moneyInput(d.discountsTotal));
  const returns = round2(moneyInput(d.returnsTotal));
  const netSales = round2(moneyInput(d.salesTotal).minus(returns));
  const shCtx: PrintTemplateContext = {
    invoiceNumber: String(d.shiftId),
    date: closedStr,
    cashierName: d.cashierName,
    shiftId: d.shiftId,
    total: fmt(netSales.toFixed(2)),
    itemCount: d.invoiceCount,
    hasDiscount: discounts.gt(0),
    hasDelivery: false,
    isCredit: false,
    numericTotal: Number(netSales.toFixed(0)),
  };

  const varDec = round2(moneyInput(d.variance));
  const varIsZero = varDec.isZero();
  const varLabel = varIsZero
    ? "مطابق تماماً"
    : varDec.gt(0)
      ? "الفرق (زيادة بالصندوق)"
      : "الفرق (عجز بالصندوق)";
  const varValHtml = varIsZero
    ? iqdHtml(0)
    : iqdHtml(varDec.abs().toFixed(2), varDec.gt(0) ? "+" : "−");
  const handoverAmount = d.treasuryReturn?.amount ?? d.countedCash;

  const phones = shDesign.showPhones
    ? (shDesign.customPhonesText?.trim()
        ? `<div><strong dir="ltr" style="unicode-bidi:isolate;">${esc(resolvePrintTemplateVars(shDesign.customPhonesText.trim(), shCtx))}</strong></div>`
        : RECEIPT_PHONES.slice(0, 2)
            .map(
              (p) =>
                `<div>${esc(p.l)}: <strong dir="ltr" style="unicode-bidi:isolate;">${esc(p.n)}</strong></div>`,
            )
            .join(""))
    : "";
  const addressHtml = shDesign.showAddress
    ? `<div>${esc(resolvePrintTemplateVars(shDesign.customAddressText?.trim() || CO.address, shCtx))}</div>`
    : "";
  const socialHtml =
    shDesign.showSocialHandle && shDesign.socialHandle?.trim()
      ? `<div dir="ltr" style="unicode-bidi:isolate;">${esc(resolvePrintTemplateVars(shDesign.socialHandle.trim(), shCtx))}</div>`
      : "";
  const richBlocksHtml = shDesign.blocks
    .filter((b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, shCtx))
    .map((b) => `<div style="margin:1.5mm 0;">${renderRichFlowBlockHtml(b, shDesign, shCtx, "thermal80")}</div>`)
    .join("");
  const floatingHtml = renderFloatingElementsHtml(shDesign.floatingElements, {
    surface: "thermal80",
    ctx: shCtx,
  });
  const frameStyle = shDesign.showPageFrame ? `border:${shDesign.borderWidthPx ?? 1}px solid #000;padding:1.5mm;` : "";
  const titleText = resolvePrintTemplateVars(shDesign.primaryTitle || CO.short || CO.sub, shCtx);
  const legalName = String(CO.name || "").trim();
  const subtitleText = shDesign.showSubtitle
    ? resolvePrintTemplateVars(shDesign.subtitleText?.trim() || CO.subtitle, shCtx)
    : "";
  const footerText = resolvePrintTemplateVars(
    shDesign.footerNote?.trim() || "نهاية الوردية — شكراً لجهودكم",
    shCtx,
  );

  const sectionTitle = (title: string) =>
    `<div style="font-size:11.5px;font-weight:900;background:#f2f2f2;border-right:3px solid #000;padding:1mm 2mm;margin:2.5mm 0 1mm;color:#000;">${title}</div>`;

  const metaBlk = shDesign.blocks.find((b) => b.kind === "meta_grid");
  const showMeta = !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, shCtx));
  const sigBlk = shDesign.blocks.find((b) => b.kind === "signatures");
  const showSignatures = !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, shCtx));
  const footerBlk = shDesign.blocks.find((b) => b.kind === "footer_contacts");
  const showFooterContacts = !footerBlk || (footerBlk.visible && evaluatePrintCondition(footerBlk.condition, shCtx));

  const kvRow = (label: string, valHtml: string, bold = false) => `
    <tr>
      <td style="padding:1.1mm 0.5mm;font-weight:${bold ? 900 : 800};font-size:${bold ? "11.5px" : "11px"};border-bottom:1px dashed #000;color:#000;">${label}</td>
      <td style="padding:1.1mm 0.5mm;font-weight:900;font-size:${bold ? "12.5px" : "11.5px"};text-align:left;direction:rtl;font-variant-numeric:tabular-nums;white-space:nowrap;border-bottom:1px dashed #000;color:#000;">${valHtml}</td>
    </tr>`;

  const body = `
  <div style="position:relative;${frameStyle}">
  ${floatingHtml}
  <div style="text-align:center;padding:1.5mm 0;">
    ${shDesign.showLogo ? `<img src="${esc(logo)}" style="width:${shDesign.logoSize}px;height:${shDesign.logoSize}px;object-fit:contain;margin-bottom:2px;filter:grayscale(100%) contrast(1.15);" alt="" onerror="this.style.display='none'">` : ""}
    <div style="font-size:${shDesign.primaryTitleSize}px;font-weight:900;color:#000;">${esc(titleText)}</div>
    ${shDesign.showLegalCompany && legalName && legalName !== titleText ? `<div style="font-size:10.5px;font-weight:700;margin-top:1px;color:#000;">${esc(legalName)}</div>` : ""}
    ${subtitleText ? `<div style="font-size:11.5px;font-weight:800;margin-top:1px;color:#000;">${esc(subtitleText)}</div>` : ""}
  </div>

  <div style="border-top:2px solid #000;border-bottom:2px solid #000;text-align:center;padding:1.2mm 0;margin:1.5mm 0;">
    <div style="font-size:14.5px;font-weight:900;">تقرير إغلاق الوردية</div>
  </div>

  <div style="border:2px solid #000;border-radius:4px;padding:2mm;margin:2mm 0;background:#fff;color:#000;">
    <div style="text-align:center;font-size:11px;font-weight:800;margin-bottom:1mm;">
      ${d.treasuryReturn ? "المبلغ النقدي المسلّم للخزينة" : "صافي النقد المعدود في الدرج"}
    </div>
    <div style="text-align:center;font-size:20px;font-weight:900;font-variant-numeric:tabular-nums;padding:0.5mm 0;border-bottom:1.5px solid #000;margin-bottom:1.5mm;">
      ${iqdHtml(handoverAmount)}
    </div>
    <table style="width:100%;border-collapse:collapse;color:#000;">
      <tbody>
        ${kvRow("الرصيد الافتتاحي بالدرج", iqdHtml(d.openingBalance))}
        ${d.cashSalesTotal != null ? kvRow("+ مبيعات نقدية", iqdHtml(d.cashSalesTotal, "+")) : ""}
        ${d.priorCollectionsTotal != null ? kvRow("+ تحصيلات ذمم وعرابين نقدية", iqdHtml(d.priorCollectionsTotal, "+")) : ""}
        ${d.remittancesInTotal != null ? kvRow("+ توريد مناديب نقدي", iqdHtml(d.remittancesInTotal, "+")) : ""}
        ${d.cashRefundsTotal != null ? kvRow("− مرتجعات واستردادات نقدية", iqdHtml(d.cashRefundsTotal, "−")) : ""}
        ${d.expensesTotal != null ? kvRow("− مصاريف من الدرج", iqdHtml(d.expensesTotal, "−")) : ""}
        ${d.cashDropsTotal != null ? kvRow("− إسقاطات نقدية للخزينة", iqdHtml(d.cashDropsTotal, "−")) : ""}
        ${kvRow("النقد المتوقع بالدرج", iqdHtml(d.expectedCash), true)}
        ${kvRow("النقد الفعلي المعدود", iqdHtml(d.countedCash), true)}
        <tr>
          <td style="padding:1.2mm 0.5mm 0.4mm;font-weight:900;font-size:11.5px;">${esc(varLabel)}</td>
          <td style="padding:1.2mm 0.5mm 0.4mm;font-weight:900;font-size:13px;text-align:left;direction:rtl;font-variant-numeric:tabular-nums;white-space:nowrap;">${varValHtml}</td>
        </tr>
        ${d.varianceReason?.trim() ? kvRow("سبب الفرق", esc(d.varianceReason.trim())) : ""}
        ${d.approvedByName?.trim() ? kvRow("اعتماد المشرف", esc(d.approvedByName.trim())) : ""}
        ${
          d.treasuryReturn
            ? `
        <tr>
          <td style="padding:1mm 0.5mm 0;font-weight:800;font-size:10px;color:#000;">رقم سند الترحيل</td>
          <td dir="ltr" style="padding:1mm 0.5mm 0;font-weight:900;font-size:10.5px;text-align:left;unicode-bidi:isolate;">${esc(d.treasuryReturn.referenceNumber)}</td>
        </tr>`
            : ""
        }
      </tbody>
    </table>
  </div>

  ${showMeta ? `${sectionTitle("بيانات الوردية")}
  <table style="width:100%;border-collapse:collapse;color:#000;">
    <tbody>${metaRowsHtml}</tbody>
  </table>` : ""}

  ${sectionTitle("ملخّص المبيعات")}
  <table style="width:100%;border-collapse:collapse;color:#000;">
    <tbody>
      ${kvRow("عدد الفواتير", `${d.invoiceCount} فاتورة`)}
      ${kvRow("إجمالي المبيعات", iqdHtml(d.salesTotal))}
      ${discounts.gt(0) ? kvRow("خصومات ممنوحة (ضمن الإجمالي)", iqdHtml(discounts.toFixed(2))) : ""}
      ${returns.gt(0) ? kvRow("المرتجعات", iqdHtml(returns.toFixed(2), "−")) : ""}
      ${moneyInput(d.heldDepositsCount).gt(0) ? kvRow(`عرابين طلبات محجوزة (${d.heldDepositsCount})`, iqdHtml(d.heldDepositsTotal ?? 0)) : ""}
      <tr style="background:#000;color:#fff;">
        <td style="padding:1.4mm 1.5mm;font-weight:900;font-size:12px;">صافي المبيعات</td>
        <td style="padding:1.4mm 1.5mm;font-weight:900;font-size:13.5px;text-align:left;direction:rtl;font-variant-numeric:tabular-nums;white-space:nowrap;">${iqdHtml(netSales.toFixed(2))}</td>
      </tr>
      ${
        shDesign.showTafqeet !== false
          ? `<tr>
        <td colspan="2" style="text-align:center;font-weight:800;font-size:9.5px;padding:1mm 0.5mm;color:#000;">
          ${formatArabicMoneyWords(netSales.toFixed(2))}
        </td>
      </tr>`
          : ""
      }
    </tbody>
  </table>

  ${sectionTitle("تفصيل طرق الدفع")}
  <table style="width:100%;font-size:11px;border-collapse:collapse;color:#000;">
    <thead>
      <tr style="border-bottom:1.5px solid #000;">
        <th style="text-align:right;padding:1mm;font-weight:900;">الطريقة</th>
        <th style="text-align:center;padding:1mm;font-weight:900;width:36px;">عدد</th>
        <th style="text-align:left;padding:1mm;font-weight:900;width:84px;">المبلغ</th>
      </tr>
    </thead>
    <tbody>
      ${payRows || '<tr><td colspan="3" style="font-size:11px;padding:2mm;text-align:center;">لا توجد حركات قبض أو صرف</td></tr>'}
      ${
        hasCardRow
          ? `
      <tr style="background:#f5f5f5;">
        <td colspan="2" style="padding:1.2mm 1mm;font-weight:900;font-size:11px;border-top:1px solid #000;">صافي مقبوضات البطاقة</td>
        <td style="padding:1.2mm 1mm;font-weight:900;font-size:11.5px;text-align:left;direction:rtl;font-variant-numeric:tabular-nums;white-space:nowrap;border-top:1px solid #000;">${iqdHtml(cardNetTotal.toFixed(2))}</td>
      </tr>`
          : ""
      }
    </tbody>
  </table>

  ${
    hasCardRow
      ? `
  <div style="border:2px solid #000;border-radius:4px;padding:1.8mm 2mm;margin:2.5mm 0;background:#fff;color:#000;">
    <div style="font-size:11.5px;font-weight:900;text-align:center;border-bottom:1.5px solid #000;padding-bottom:1mm;margin-bottom:1mm;">مطابقة جهاز البطاقة (الماستر)</div>
    <table style="width:100%;border-collapse:collapse;color:#000;">
      <tbody>
        ${kvRow("عدد حركات البطاقة", `${cardTxCount} حركة`)}
        ${kvRow("صافي شريط البطاقة", iqdHtml(cardNetTotal.toFixed(2)), true)}
      </tbody>
    </table>
  </div>`
      : ""
  }

  ${
    d.shopPaidDeliverySummary && d.shopPaidDeliverySummary.totalCount > 0
      ? `
  <div style="border:1.5px solid #000;border-radius:4px;padding:1.8mm 2mm;margin:2.5mm 0;background:#fff;color:#000;">
    <div style="font-size:11px;font-weight:900;text-align:center;border-bottom:1px solid #000;padding-bottom:1mm;margin-bottom:1mm;">افصاح التوصيل المجاني على المكتبة</div>
    <table style="width:100%;border-collapse:collapse;color:#000;">
      <tbody>
        ${kvRow("توصيل مجاني بعرض تلقائي", `${d.shopPaidDeliverySummary.promoCount} طلب · ${iqdHtml(d.shopPaidDeliverySummary.promoAmount)}`)}
        ${kvRow("توصيل مجاني باعفاء يدوي", `${d.shopPaidDeliverySummary.manualWaiverCount} طلب · ${iqdHtml(d.shopPaidDeliverySummary.manualWaiverAmount)}`, d.shopPaidDeliverySummary.manualWaiverCount > 0)}
      </tbody>
    </table>
  </div>`
      : ""
  }

  ${richBlocksHtml}
  ${
    showSignatures
      ? `<div style="display:flex;justify-content:space-between;gap:4mm;margin:4mm 0 2mm;padding-top:2mm;color:#000;">
    <div style="flex:1;text-align:center;">
      <div style="font-size:10px;font-weight:900;margin-bottom:10mm;">${esc(shDesign.signatureLabels[0] ?? "توقيع الكاشير")}</div>
      <div style="border-top:1px solid #000;padding-top:1mm;font-size:9.5px;font-weight:800;">${esc(d.cashierName)}</div>
    </div>
    <div style="flex:1;text-align:center;">
      <div style="font-size:10px;font-weight:900;margin-bottom:10mm;">${esc(shDesign.signatureLabels[1] ?? "توقيع المشرف")}</div>
      <div style="border-top:1px solid #000;padding-top:1mm;font-size:9.5px;font-weight:800;">الاعتماد</div>
    </div>
  </div>`
      : ""
  }

  <div style="text-align:center;font-size:9.5px;font-weight:800;margin:2mm 0;color:#000;">
    تاريخ الإغلاق: <span dir="rtl" style="font-weight:900;unicode-bidi:isolate;">${esc(closedStr)}</span> · نسخة أصلية — إغلاق وردية
  </div>

  ${
    showFooterContacts
      ? `<div style="height:1.5px;background:#000;margin:1.5mm 0;"></div>

  <div style="text-align:center;font-size:${shDesign.footerFontSize}px;font-weight:800;line-height:1.5;padding-bottom:1mm;color:#000;">
    <div style="font-weight:900;font-size:11.5px;">${esc(footerText)}</div>
    ${phones}
    ${addressHtml}
    ${socialHtml}
  </div>`
      : ""
  }
  </div>`;

  return wrapShiftReceiptDoc(`إغلاق الوردية #${d.shiftId}`, body, shWidthMm, shFont, shCss);
}

export function printShiftCloseBrowser(
  d: ShiftCloseData,
  options?: PrintWindowOptions,
): boolean {
  return options
    ? openPrintWindow(buildShiftCloseHtml(d), "width=380,height=920", options)
    : openPrintWindow(buildShiftCloseHtml(d), "width=380,height=920");
}
