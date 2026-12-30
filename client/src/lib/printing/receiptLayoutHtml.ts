import { D, moneyInput } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { resolvePrintedExtraChargesTotals } from "@shared/checkoutCharges";
import { invoicePrintAmounts } from "./receiptLayoutInvoiceAmounts";
import { esc, fmt } from "./brand";
import { fmtQty } from "@shared/quantityFormat";
import { printedItemSummary } from "./printedItemSummary";
import { code128Svg } from "./barcode";
import { formatArabicMoneyWords } from "./tafqit";
import { formatPaymentMethodPrintHtml } from "./cardBrandLogos";
import { buildDigitalBlocks } from "./digitalReceiptLines";
import { wrapReceiptDoc } from "./docHtml";
import type { ReceiptBrowserData } from "./printTemplates";
import {
  receiptBarcodeHtml,
  receiptBrandHeaderHtml,
  receiptMetaGridHtml,
  receiptStyleTag,
} from "./receiptLayoutHtmlHeader";
import {
  receiptContactsFooterHtml,
  receiptFooterStyleTag,
  receiptQrBlockHtml,
} from "./receiptLayoutHtmlFooter";
import { getActivePrintDesign } from "./printDesignStore";
import { renderFloatingElementsHtml } from "./floatingElementsHtml";
import { RICH_FLOW_BLOCK_KINDS, renderRichFlowBlockHtml } from "./customPrintBlocksHtml";
import {
  evaluatePrintCondition,
  resolvePrintTemplateVars,
  sanitizeCustomPrintCss,
  type PrintCanvasBlock,
  type PrintDividerStyle,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { renderReceiptPromoBoxHtml } from "./promoPrintSummary";

function cleanCodArabicHtml(raw: string): string {
  return raw
    .replace(/(?:ال)?دفع عند الاستلام\s*\(COD\)/gi, "الدفع عند الاستلام")
    .replace(/\s*\(COD\)/gi, "")
    .replace(/\bCOD\b/gi, "الدفع عند الاستلام")
    .replace(
      /(?<![A-Za-z0-9_-])(CASH|CARD|CHECK|TRANSFER|WALLET|TELECOM|EXCHANGE|MIXED)(?![A-Za-z0-9_-])/gi,
      (token) => paymentMethodLabel(token.toUpperCase()),
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function buildBrowserReceiptHtml(d: ReceiptBrowserData): string {
  const facts = invoicePrintAmounts({
    total: d.total,
    paidAmount: d.paid,
    returnedTotal: d.returnedTotal,
    currentTotal: d.currentTotal,
    remainingAmount: d.remainingAmount ?? d.credit,
    status: d.status,
    paymentMode: d.paymentMode,
    collectCreditOnDelivery: d.collectCreditOnDelivery,
    extraCharges: d.extraCharges,
  });
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: d.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: d.paid,
    goodsRemaining: facts.remainingAmount,
    courierGoodsDue: facts.courierGoodsDue,
    paymentMode: d.paymentMode,
    collectCreditOnDelivery: d.collectCreditOnDelivery,
    isDead: facts.dead,
    paymentMethod: d.paymentMethod,
    paymentLegs: d.paymentLegs,
    extraCharges: d.extraCharges,
    formatMethod: paymentMethodLabel,
  });
  const revised =
    D(facts.returnedTotal).gt(0) ||
    !D(facts.currentTotal).eq(D(d.total)) ||
    D(extra.extraRefunded).gt(0);
  let barSvg = "";
  try {
    const bc = code128Svg(d.receiptNumber, {
      moduleWidth: 0.8,
      height: 26.5,
      showText: false,
    });
    barSvg = bc.svg;
  } catch {
    /* ignore */
  }

  const design = getActivePrintDesign().thermal80;
  const is58 = design.paperWidthMm === 58;
  const cellPad =
    design.density === "compact"
      ? "0.45mm 0.8mm"
      : design.density === "relaxed"
        ? "1.2mm 1.2mm"
        : "0.75mm 1mm";
  const bw = `${design.borderWidthPx ?? 1}px`;
  const borderCss = design.borderStyle === "none" ? `${bw} solid #000` : `${bw} ${design.borderStyle} #000`;
  const colLabels = design.tableColLabels;
  const rawOrder = design.tableColOrder?.length
    ? design.tableColOrder
    : (["index", "name", "unit", "qty", "price", "total"] as const);
  const activeCols = rawOrder.filter((k) => {
    if (k === "barcode") return design.showBarcodeCol;
    if (k === "index") return design.showIndexCol;
    if (k === "unit") return design.showUnitCol;
    if (k === "price") return design.showPriceCol;
    return true;
  });
  const colSpanCount = activeCols.length;
  const itemsSummaryRow =
    design.showItemsSummaryRow && d.items.length > 0
      ? `<tr style="background:#f5f5f5;">
      <td colspan="${colSpanCount}" style="padding:1mm 1.5mm;text-align:center;font-weight:900;font-size:10.5px;color:#000;border:${borderCss};">
        ${esc(printedItemSummary(d.items))}
      </td>
    </tr>`
      : "";
  const bodyFs = is58 ? Math.max(9, design.tableBodyFontSize - 1) : design.tableBodyFontSize;
  const headFs = is58 ? Math.max(9, design.tableHeaderFontSize - 1) : design.tableHeaderFontSize;
  const cw = design.tableColWidths;
  const rawColWeights: Record<string, number> = {
    index: 7,
    name: cw.name,
    barcode: 18,
    unit: cw.unit,
    qty: cw.qty,
    price: cw.price,
    total: cw.total,
  };
  const totalWeight = activeCols.reduce((sum, k) => sum + (rawColWeights[k] ?? 10), 0) || 100;
  const colPctMap: Record<string, number> = {};
  let assignedPct = 0;
  for (const k of activeCols) {
    const pct = Math.max(5, Math.round(((rawColWeights[k] ?? 10) / totalWeight) * 100));
    colPctMap[k] = pct;
    assignedPct += pct;
  }
  const adjustKey = activeCols.includes("name") ? "name" : activeCols[0];
  if (adjustKey && assignedPct !== 100) {
    colPctMap[adjustKey] = Math.max(5, (colPctMap[adjustKey] ?? 20) + (100 - assignedPct));
  }
  const renderThermalTh = (k: string): string => {
    const wPct = `${colPctMap[k] ?? 15}%`;
    switch (k) {
      case "index":
        return `<th style="text-align:center;padding:${cellPad};font-weight:900;font-size:${headFs}px;border:1px solid #000;width:${wPct};">${esc(colLabels.index)}</th>`;
      case "name":
        return `<th style="text-align:right;padding:${cellPad};font-weight:900;font-size:${headFs}px;border:1px solid #000;width:${wPct};">${esc(colLabels.name)}</th>`;
      case "barcode":
        return `<th style="text-align:center;padding:${cellPad};font-weight:900;font-size:${headFs - 0.5}px;border:1px solid #000;width:${wPct};">${esc(colLabels.barcode)}</th>`;
      case "unit":
        return `<th style="text-align:center;padding:${cellPad};font-weight:900;font-size:${headFs - 0.5}px;border:1px solid #000;width:${wPct};">${esc(colLabels.unit)}</th>`;
      case "qty":
        return `<th style="text-align:center;padding:${cellPad};font-weight:900;font-size:${headFs}px;border:1px solid #000;width:${wPct};">${esc(colLabels.qty)}</th>`;
      case "price":
        return `<th style="text-align:left;padding:${cellPad};font-weight:900;font-size:${headFs}px;border:1px solid #000;width:${wPct};">${esc(colLabels.price)}</th>`;
      case "total":
        return `<th style="text-align:left;padding:${cellPad};font-weight:900;font-size:${headFs}px;border:1px solid #000;width:${wPct};">${esc(colLabels.total)}</th>`;
      default:
        return "";
    }
  };
  const renderThermalTd = (k: string, it: ReceiptBrowserData["items"][number], idx: number): string => {
    switch (k) {
      case "index":
        return `<td style="text-align:center;padding:${cellPad};font-weight:800;font-size:${bodyFs - 0.5}px;color:#000;border:${borderCss};">${idx + 1}</td>`;
      case "name": {
        const u = it.unitName?.trim() || "";
        let nameText = it.name;
        if (design.showUnitCol && u) {
          const escRe = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          nameText = nameText.replace(new RegExp(`(?:\\s*—\\s*|\\s+)\\(${escRe}\\)(?=\\s*—|$)`), "");
        } else if (!design.showUnitCol && u && u !== "قطعة" && !nameText.includes(u)) {
          nameText = `${nameText} (${u})`;
        }
        return `<td style="padding:${cellPad};font-weight:900;font-size:${bodyFs}px;color:#000;line-height:1.25;border:${borderCss};">
        <div>${esc(nameText)}</div>
        ${it.specText ? `<div style="font-size:9.5px;font-weight:700;color:#000;margin-top:0.5mm;white-space:pre-wrap;">${esc(it.specText)}</div>` : ""}
      </td>`;
      }
      case "barcode": {
        const bcVal =
          (it as { barcode?: string | null; sku?: string | null }).barcode?.trim() ||
          (it as { sku?: string | null }).sku?.trim() ||
          "—";
        return `<td dir="ltr" style="text-align:center;padding:${cellPad};font-weight:700;font-size:${Math.max(8, bodyFs - 1.5)}px;color:#000;border:${borderCss};overflow-wrap:anywhere;">${esc(bcVal)}</td>`;
      }
      case "unit":
        return `<td style="text-align:center;padding:${cellPad};font-weight:800;font-size:${bodyFs - 1}px;color:#000;border:${borderCss};">${esc(it.unitName || "قطعة")}</td>`;
      case "qty":
        return `<td style="text-align:center;padding:${cellPad};font-weight:900;font-size:${bodyFs}px;color:#000;white-space:nowrap;font-variant-numeric:tabular-nums;border:${borderCss};direction:ltr;">${fmtQty(it.quantity)}</td>`;
      case "price":
        return `<td style="text-align:left;padding:${cellPad};font-weight:800;font-size:${bodyFs - 0.5}px;color:#000;direction:ltr;white-space:nowrap;font-variant-numeric:tabular-nums;border:${borderCss};">${fmt(it.price)}</td>`;
      case "total":
        return `<td style="text-align:left;padding:${cellPad};font-weight:900;font-size:${bodyFs}px;color:#000;direction:ltr;white-space:nowrap;font-variant-numeric:tabular-nums;border:${borderCss};">${fmt(it.total)}</td>`;
      default:
        return "";
    }
  };
  const itemRows =
    d.items
      .map(
        (it, idx) => `
    <tr${design.tableZebra && idx % 2 === 1 ? ' style="background:#f5f5f5;"' : ""}>
      ${activeCols.map((k) => renderThermalTd(k, it, idx)).join("")}
    </tr>
  `,
      )
      .join("") + itemsSummaryRow;

  // البطاقات الرقمية
  const digitalBlocks = buildDigitalBlocks(d.digitalDetails, {
    maskPhones: d.maskPhones,
  });
  const digitalHtml = digitalBlocks.length
    ? `<table style="width:100%;font-size:10.5px;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;">
        <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1mm;font-weight:900;border:1px solid #000;text-align:right;">بيانات الشحن الرقمي</th></tr></thead>
        <tbody>` +
      digitalBlocks
        .map(
          (b) => `
        <tr><td colspan="2" style="font-weight:900;padding:1mm 1.5mm;background:#000;color:#fff;border:1px solid #000;">${esc(b.lineName)}</td></tr>
        ${b.rows
          .map(
            (r) => `<tr>
          <td style="width:38%;font-weight:800;padding:1mm 1.5mm;border:1px solid #000;">${esc(r.label)}</td>
          <td style="font-weight:900;padding:1mm 1.5mm;direction:${/هاتف|رقم|ID/.test(r.label) ? "ltr" : "rtl"};text-align:${/هاتف|رقم|ID/.test(r.label) ? "left" : "right"};border:1px solid #000;">${esc(r.value)}</td>
        </tr>`,
          )
          .join("")}
      `,
        )
        .join("") +
      `</tbody></table>`
    : "";

  // كتلة التوصيل
  const deliveryHtml = d.delivery
    ? (() => {
        const dl = d.delivery!;
        const fee = D(dl.fee || 0);
        const shop = dl.feeCollection === "SHOP";
        const who =
          dl.feeCollection === "COUNTER"
            ? "مقبوضة في الاستقبال"
            : shop
              ? d.promoSummary?.freeShipping
                ? "عرض توصيل مجاني على حساب المكتبة"
                : "على المكتبة — مجاناً للزبون"
              : "يقبضها المندوب من الزبون";
        const remainingInvoice = D(extra.combinedCourierDue);
        const hasCredit =
          !facts.dead &&
          d.paymentMode === "CREDIT" &&
          d.collectCreditOnDelivery !== true &&
          D(extra.combinedRemaining).gt(0);
        const courierFee = dl.feeCollection === "COURIER" ? fee : D(0);
        const totalToCollect = remainingInvoice.plus(courierFee);

        let customerDueRow = "";
        if (facts.dead) {
          customerDueRow = "";
        } else if (totalToCollect.isZero()) {
          customerDueRow = `
        <tr style="background:#000;color:#fff;font-weight:900;">
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;">${hasCredit ? "حساب آجل — لا يُقبض شيء" : "المطلوب من الزبون"}</td>
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">0 د.ع${hasCredit ? "" : " (مدفوع بالكامل)"}</td>
        </tr>`;
        } else if (remainingInvoice.isZero() && courierFee.gt(0)) {
          customerDueRow = `
        <tr style="background:#000;color:#fff;font-weight:900;">
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;">يدفع الزبون (أجرة التوصيل فقط)</td>
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(courierFee.toFixed(2))} د.ع</td>
        </tr>
        <tr>
          <td colspan="2" style="border:1px solid #000;padding:1mm 1.5mm;text-align:center;font-weight:800;font-size:10px;background:#f5f5f5;">
            ${hasCredit ? "رصيد البضاعة آجل؛ لا يحصله المندوب" : extra.hasExtraCharges ? "الفاتورة مدفوعة مسبقاً بالكامل" : "البضاعة مدفوعة مسبقاً بالكامل"}
          </td>
        </tr>`;
        } else if (courierFee.gt(0)) {
          customerDueRow = `
        <tr style="background:#000;color:#fff;font-weight:900;">
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;">المطلوب عند الاستلام شاملاً التوصيل</td>
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(totalToCollect.toFixed(2))} د.ع</td>
        </tr>
        <tr>
          <td colspan="2" style="border:1px solid #000;padding:0.8mm 1.5mm;text-align:center;font-weight:700;font-size:9.5px;color:#000;">
            (متبقي الفاتورة: ${fmt(remainingInvoice.toFixed(2))} + أجرة التوصيل: ${fmt(courierFee.toFixed(2))})
          </td>
        </tr>`;
        } else {
          customerDueRow = `
        <tr style="background:#000;color:#fff;font-weight:900;">
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;">المطلوب قبضه عند الاستلام</td>
          <td style="border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(remainingInvoice.toFixed(2))} د.ع</td>
        </tr>`;
        }

        if (hasCredit && courierFee.isZero()) {
          customerDueRow += `<tr><td colspan="2" style="border:1px solid #000;padding:1mm 1.5mm;text-align:center;font-weight:800;font-size:10px;">رصيد البضاعة آجل؛ لا يحصله المندوب</td></tr>`;
        }

        const deliveryAddr =
          dl.address?.trim() ||
          (design.showCustomerAddress !== false ? d.customerAddress?.trim() : "");
        return `
    <table style="width:100%;font-size:11px;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;break-inside:avoid;page-break-inside:avoid;">
      <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1.2mm;font-weight:900;border:1px solid #000;">بيانات التوصيل</th></tr></thead>
      <tbody>
        <tr><td style="width:35%;font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">الجهة</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">${esc(dl.partyName)}</td></tr>
        ${deliveryAddr ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">العنوان</td><td style="font-weight:800;border:1px solid #000;padding:1mm 1.5mm;">${esc(deliveryAddr)}</td></tr>` : ""}
        <tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">أجرة التوصيل</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">${shop ? "مجاناً" : fmt(fee.toFixed(2))}${facts.dead ? "" : ` (${who})`}</td></tr>
        ${customerDueRow}
      </tbody>
    </table>`;
      })()
    : "";

  const cashRoundingVal = d.cashRounding != null ? moneyInput(d.cashRounding) : null;
  const hasSubtotalModifiers =
    moneyInput(d.discount).gt(0) ||
    moneyInput(d.tax).gt(0) ||
    Boolean(cashRoundingVal && !cashRoundingVal.isZero()) ||
    extra.hasExtraCharges ||
    Boolean(d.delivery) ||
    revised ||
    !moneyInput(d.subtotal).eq(moneyInput(extra.combinedTotal));
  const isCodMode = d.paymentMode === "COD" || d.collectCreditOnDelivery === true;
  const hasActiveDelivery = Boolean(!facts.dead && d.delivery);
  const tafqitTarget = revised ? extra.combinedCurrentTotal : extra.combinedTotal;
  const heldOrCounterFeeD = !facts.dead
    ? d.heldDeliveryFee != null
      ? D(d.heldDeliveryFee).clamp(0, Infinity)
      : d.delivery?.feeCollection === "COUNTER"
        ? D(d.delivery.fee ?? 0).clamp(0, Infinity)
        : D(0)
    : D(0);
  const isZeroUpfrontCod =
    isCodMode &&
    D(extra.combinedPaid ?? 0).lte(0) &&
    heldOrCounterFeeD.lte(0) &&
    D(extra.combinedRemaining).gt(0);
  const effectiveCombinedMethod = isZeroUpfrontCod
    ? "الدفع عند الاستلام"
    : extra.combinedPaymentMethod;
  const totalCollectedWithDeliveryD =
    heldOrCounterFeeD.gt(0)
      ? D(extra.combinedPaid ?? 0).plus(heldOrCounterFeeD)
      : null;

  const tplCtx: PrintTemplateContext = {
    invoiceNumber: d.receiptNumber,
    date: d.date,
    time: d.time,
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    cashierName: d.cashierName,
    shiftId: d.shiftId,
    total: `${fmt(extra.combinedTotal)} د.ع`,
    itemCount: d.items.length,
    hasDiscount: moneyInput(d.discount).gt(0),
    hasDelivery: Boolean(d.delivery),
    isCredit: D(extra.combinedRemaining).gt(0),
    numericTotal: Number(D(extra.combinedTotal).toFixed(0)),
  };

  const divCss = (st: PrintDividerStyle | undefined): string =>
    !st || st === "none" ? "" : `${st === "double" ? "3px" : bw} ${st} #000`;
  const fwMap = { normal: 400, medium: 600, bold: 700, extrabold: 900 } as const;

  const wrapBlock = (blk: PrintCanvasBlock, inner: string): string => {
    if (!inner.trim()) return "";
    const pt = blk.paddingTop ?? 3;
    const pb = blk.paddingBottom ?? 3;
    const px = blk.paddingX ?? 0;
    const mt = blk.marginTop ?? 0;
    const mb = blk.marginBottom ?? 0;
    const bt = divCss(blk.dividerTop);
    const bb = divCss(blk.dividerBottom);
    const extraBorder = blk.borderWidth ? `border:${blk.borderWidth}px solid #000;border-radius:${blk.borderRadius ?? 3}px;` : "";
    const typo = `${blk.italic ? "font-style:italic;" : ""}${blk.underline ? "text-decoration:underline;" : ""}`;
    return `<div data-print-block="${esc(blk.kind)}" style="margin-top:${mt}px;margin-bottom:${mb}px;padding:${pt}px ${px}px ${pb}px;text-align:${blk.align};${bt ? `border-top:${bt};` : ""}${bb ? `border-bottom:${bb};` : ""}${extraBorder}${typo}">${inner}</div>`;
  };

  const itemsTableHtml = `${d.workOrderNumber ? `<div style="border:1.5px solid #000;padding:0.8mm 1.5mm;margin:1.2mm 0;text-align:center;font-size:10.5px;font-weight:900;">أمر الشغل: #${esc(d.workOrderNumber)}</div>` : ""}
  ${d.copyLabel ? `<div style="border:2px solid #000;padding:1mm 1.5mm;margin:1.5mm 0;text-align:center;font-size:10.5px;font-weight:900;">${esc(d.copyLabel)}</div>` : ""}
  ${
    d.revision
      ? `<table style="width:100%;border-collapse:collapse;border:2px solid #000;margin:2mm 0;font-size:10.5px;color:#000;">
    <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1mm;font-weight:900;">فاتورة معدلة — بديلة عن: ${esc(d.revision.originalReceiptNumber)}</th></tr></thead>
    <tbody>
      <tr><td style="width:35%;font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">طلب التعديل</td><td style="font-weight:800;border:1px solid #000;padding:1mm 1.5mm;">${esc(d.revision.revisedByName)} — ${esc(d.revision.revisedAt)}</td></tr>
      ${d.revision.approvedByName ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">الاعتماد</td><td style="font-weight:800;border:1px solid #000;padding:1mm 1.5mm;">${esc(d.revision.approvedByName)}${d.revision.approvedAt ? ` — ${esc(d.revision.approvedAt)}` : ""}</td></tr>` : ""}
    </tbody>
  </table>`
      : ""
  }
  <table style="width:100%;font-size:${bodyFs}px;border-collapse:collapse;color:#000;table-layout:fixed;border:1.5px solid #000;margin:1mm 0;">
    <thead><tr style="background:${design.tableHeaderBg || "#000"};color:${design.tableHeaderText || "#fff"};">
      ${activeCols.map((k) => renderThermalTh(k)).join("")}
    </tr></thead>
    <tbody>${itemRows}</tbody>
  </table>
  ${digitalHtml}
  ${d.notes ? `<div style="border:1px solid #000;padding:1mm 1.5mm;margin:1.5mm 0;font-size:10px;font-weight:800;white-space:pre-wrap;">ملاحظات: ${esc(d.notes)}</div>` : ""}`;

  const grandStyle =
    design.totalsBoxStyle === "outlined"
      ? "background:#fff;color:#000;border:2.5px double #000;font-weight:900;"
      : design.totalsBoxStyle === "minimal"
        ? "background:#f5f5f5;color:#000;border-top:2px solid #000;border-bottom:2px solid #000;font-weight:900;"
        : "background:#000;color:#fff;font-weight:900;";
  const grandFs = is58 ? Math.max(13, design.totalsGrandFontSize - 3) : design.totalsGrandFontSize;

  const totalsBoxHtml = `${facts.dead ? `<div style="font-weight:900">الحالة: ${esc(facts.statusLabel)}</div>` : ""}
  <table style="width:100%;font-size:${is58 ? 10 : 11}px;border-collapse:collapse;border:1.5px solid #000;margin:1mm 0;color:#000;break-inside:avoid;page-break-inside:avoid;">
    <tbody>
      ${design.showSubtotalRow && hasSubtotalModifiers ? `<tr><td style="width:55%;font-weight:900;border:${borderCss};padding:1mm 1.5mm;">${extra.hasExtraCharges ? "مجموع الأصناف" : "المجموع"}</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.subtotal)}</td></tr>` : ""}
      ${design.showDiscountRow && moneyInput(d.discount).gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">الخصم</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">-${fmt(d.discount)}</td></tr>` : ""}
      ${moneyInput(d.tax).gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">الضريبة</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.tax)}</td></tr>` : ""}
      ${cashRoundingVal && !cashRoundingVal.isZero() ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">تقريب نقدي</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${cashRoundingVal.gt(0) ? "+" : ""}${fmt(d.cashRounding)}</td></tr>` : ""}
      ${extra.hasExtraCharges && d.extraCharges ? `${d.extraCharges.lines.map((l) => `<tr><td style="font-weight:800;border:${borderCss};padding:0.8mm 1.5mm;font-size:10.5px;">• ${esc(l.description)}</td><td style="font-weight:900;border:${borderCss};padding:0.8mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;font-size:10.5px;">${fmt(l.amount)}</td></tr>`).join("")}<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">إجمالي الأجور الإضافية</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.extraTotal)} د.ع</td></tr>` : ""}
      ${D(facts.returnedTotal).gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">المرتجع</td><td dir="ltr" style="border:${borderCss};padding:1mm 1.5mm;text-align:left;font-weight:900;font-variant-numeric:tabular-nums;">${fmt(facts.returnedTotal)}</td></tr>` : ""}
      ${D(extra.extraRefunded).gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">مسترد الأجور</td><td dir="ltr" style="border:${borderCss};padding:1mm 1.5mm;text-align:left;font-weight:900;font-variant-numeric:tabular-nums;">${fmt(extra.extraRefunded)}</td></tr>` : ""}
      ${revised ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">القيمة الحالية للفاتورة</td><td dir="ltr" style="border:${borderCss};padding:1mm 1.5mm;text-align:left;font-weight:900;font-variant-numeric:tabular-nums;">${fmt(extra.combinedCurrentTotal)}</td></tr>` : ""}
      <tr style="${grandStyle}">
        <td style="border:1px solid #000;padding: 2.2mm 1.8mm; font-size: ${Math.max(11, grandFs - 4)}px; line-height: 1.35;">${revised ? "الإجمالي الأصلي" : "الإجمالي النهائي"}</td>
        <td style="border:1px solid #000;padding: 2.2mm 1.8mm; font-size: ${grandFs}px; font-weight: 900; line-height: 1.35;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;white-space:nowrap;">${fmt(extra.combinedTotal)} د.ع</td>
      </tr>
      ${
        !design.showTafqeet || facts.dead || D(tafqitTarget).lte(0)
          ? ""
          : `<tr>
        <td colspan="2" style="text-align:center;font-weight:900;font-size:10px;line-height:1.45;padding:1.4mm 1.2mm;border:${borderCss};">
          ${formatArabicMoneyWords(tafqitTarget)}
        </td>
      </tr>`
      }
      ${design.showPaymentMethodRow && effectiveCombinedMethod ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">طريقة الدفع</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">${formatPaymentMethodPrintHtml(cleanCodArabicHtml(effectiveCombinedMethod), esc, { heightPx: 14 })}</td></tr>` : ""}
      ${design.showPaymentMethodRow && !isZeroUpfrontCod && extra.combinedPaymentLegs && extra.combinedPaymentLegs.length > 1 ? extra.combinedPaymentLegs.map((leg) => `<tr><td style="font-weight:800;border:${borderCss};padding:0.8mm 1.5mm;font-size:10.5px;">• ${formatPaymentMethodPrintHtml(cleanCodArabicHtml(leg.method), esc, { heightPx: 12 })}${leg.reference ? ` (${esc(leg.reference)})` : ""}</td><td style="font-weight:900;border:${borderCss};padding:0.8mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;font-size:10.5px;">${fmt(leg.amount)}</td></tr>`).join("") : ""}
      ${design.showPaidRow && extra.combinedPaid != null && (d.paid != null || extra.hasExtraCharges) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">المبلغ المدفوع</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedPaid)}</td></tr>` : ""}
      ${heldOrCounterFeeD.gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">أجرة التوصيل (مدفوعة الآن للمندوب)</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(heldOrCounterFeeD.toFixed(2))} د.ع</td></tr>` : ""}
      ${totalCollectedWithDeliveryD ? `<tr><td style="font-weight:900;border:${borderCss};padding:1.1mm 1.5mm;">إجمالي المقبوض من العميل (شاملاً التوصيل)</td><td style="font-weight:900;border:${borderCss};padding:1.1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(totalCollectedWithDeliveryD.toFixed(2))} د.ع</td></tr><tr><td colspan="2" style="font-weight:700;font-size:9.5px;color:#000;border:${borderCss};padding:0.8mm 1.5mm;">ملاحظة: أجرة التوصيل تمرير للمندوب وليست ضمن مبيعات المكتبة</td></tr>` : ""}
      ${d.change != null ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">المبلغ المتبقي (الفكة)</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.change)}</td></tr>` : ""}
      ${moneyInput(d.heldDeposits).gt(0) ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">عربون محتجز</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.heldDeposits)}</td></tr>` : ""}
      ${D(extra.combinedRemaining).gt(0) ? (isCodMode && hasActiveDelivery ? `<tr><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;">متبقي الفاتورة (قبل التوصيل)</td><td style="font-weight:900;border:${borderCss};padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedRemaining)} د.ع</td></tr>` : `<tr style="border:2px solid #000;"><td style="font-weight:900;border:${borderCss};padding:1.2mm 1.5mm;">${isCodMode ? "المطلوب عند الاستلام" : "متبقٍّ (حساب آجل)"}</td><td style="font-weight:900;border:${borderCss};padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedRemaining)} د.ع</td></tr>`) : ""}
    </tbody>
  </table>
  ${renderReceiptPromoBoxHtml(d.promoSummary, facts.dead)}
  ${deliveryHtml}`;

  const hasVisibleQrBlock = design.blocks.some(
    (b) => b.kind === "qr_verify" && b.visible && evaluatePrintCondition(b.condition, tplCtx),
  );
  const renderedBlocks = design.blocks
    .filter((b) => b.visible && evaluatePrintCondition(b.condition, tplCtx))
    .map((blk) => {
      switch (blk.kind) {
        case "brand_header":
          return wrapBlock(blk, receiptBrandHeaderHtml(design, tplCtx));
        case "doc_barcode":
          return wrapBlock(blk, receiptBarcodeHtml(barSvg, design, d.receiptNumber));
        case "meta_grid":
          return wrapBlock(blk, receiptMetaGridHtml(d, design));
        case "items_table":
          return wrapBlock(blk, itemsTableHtml);
        case "totals_box":
          return wrapBlock(blk, totalsBoxHtml);
        case "qr_verify":
          return wrapBlock(blk, receiptQrBlockHtml(design, tplCtx));
        case "footer_contacts":
          return wrapBlock(blk, receiptContactsFooterHtml(d, design, tplCtx, { includeHeadline: !hasVisibleQrBlock }));
        default:
          if (RICH_FLOW_BLOCK_KINDS.has(blk.kind)) {
            return wrapBlock(blk, renderRichFlowBlockHtml(blk, design, tplCtx, "thermal80"));
          }
          return "";
      }
    })
    .join("");

  const maxWidthMm = is58 ? 52 : 74;
  const frameStyle = design.showPageFrame ? `border:${bw} solid #000;padding:2mm;` : "";
  const safeCustomCss = sanitizeCustomPrintCss(design.customCss);
  const watermarkText = design.watermarkEnabled && design.watermarkText?.trim()
    ? resolvePrintTemplateVars(design.watermarkText.trim(), tplCtx)
    : "";
  const watermarkOpacity = Math.max(0.03, Math.min(0.35, (design.watermarkOpacity || 8) / 100));
  const watermarkHtml = watermarkText
    ? `<div aria-hidden="true" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden;pointer-events:none;z-index:0"><span style="font-size:${is58 ? 20 : 28}px;font-weight:900;color:#000;opacity:${watermarkOpacity.toFixed(2)};transform:rotate(-32deg);white-space:nowrap">${esc(watermarkText)}</span></div>`
    : "";
  const autoStatusBanner =
    design.autoStatusWatermark
      ? facts.dead
        ? `<div style="border:2px double #000;padding:1mm;margin:1mm 0;text-align:center;font-size:11px;font-weight:900;letter-spacing:0.04em">*** ${esc(facts.statusLabel)} ***</div>`
        : D(extra.combinedRemaining).gt(0) && !(isCodMode && heldOrCounterFeeD.gt(0))
          ? `<div style="border:1.5px dashed #000;padding:0.8mm;margin:1mm 0;text-align:center;font-size:10px;font-weight:900">${isCodMode ? "الدفع عند الاستلام" : "فاتورة آجلة — يوجد متبقٍّ"}</div>`
          : ""
      : "";
  const floatingHtml = renderFloatingElementsHtml(design.floatingElements, {
    surface: "thermal80",
    ctx: tplCtx,
  });
  const body = `<div class="compact-receipt" style="position:relative;width:100%;max-width:${maxWidthMm}mm;margin:0 auto;overflow-wrap:anywhere;${frameStyle}">
  ${receiptStyleTag(design)}
  ${receiptFooterStyleTag(design)}
  ${safeCustomCss ? `<style>${safeCustomCss}</style>` : ""}
  ${watermarkHtml}
  ${floatingHtml}
  ${autoStatusBanner}
  ${renderedBlocks}
  </div>`;

  return wrapReceiptDoc(
    `إيصال ${d.receiptNumber}`,
    body,
    design.paperWidthMm === 58 ? 58 : 80,
  );
}
