import type { InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { docBarcode } from "@shared/documentNumber";
import { fmtQty } from "@shared/quantityFormat";
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { moneyInput, positiveDiff } from "../../money";
import { fmtBaghdadDate } from "../../date";
import { code128Svg } from "../barcode";
import {
  CO,
  RECEIPT_PHONES,
  esc,
  fmtC,
  logoUrl,
  openPrintWindow,
  type PrintWindowOptions,
} from "../brand";
import type { DigitalReceiptDetail } from "../digitalReceiptLines";
import { wrapReceiptDoc } from "../docHtml";
import type { PromoPrintSummary } from "../promoPrintSummary";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import type { WorkOrderReceiptData } from "../workOrderRaster";
import { getActivePrintDesign } from "../printDesignStore";
import { renderFloatingElementsHtml } from "../floatingElementsHtml";
import { RICH_FLOW_BLOCK_KINDS, renderRichFlowBlockHtml } from "../customPrintBlocksHtml";
import {
  evaluatePrintCondition,
  resolvePrintTemplateVars,
  sanitizeCustomPrintCss,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";

function formatArabicReceiptDate(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(s) || /^\d{4}-\d{2}-\d{2}/.test(s)) return s;
  const formatted = fmtBaghdadDate(s);
  return formatted === "—" ? s : formatted;
}

export interface ReceiptBrowserData {
  invoiceId?: number;
  receiptNumber: string;
  /** وسم ظاهر يميّز النسخة الأصلية من إعادة الطباعة. */
  copyLabel?: string | null;
  date: string;
  time?: string | null;
  cashierName?: string | null;
  customerName?: string | null;
  workOrderNumber?: string | null;
  notes?: string | null;
  /** أثر النسخة المعدلة؛ يثبت رقم الأصل ومَن طلب/اعتمد التعديل على الحرارية. */
  revision?: {
    originalReceiptNumber: string;
    revisedAt: string;
    revisedByName: string;
    approvedByName?: string | null;
    approvedAt?: string | null;
  } | null;
  items: {
    name: string;
    specText?: string | null;
    unitName?: string | null;
    baseUnitName?: string | null;
    baseQuantity?: string | number | null;
    barcode?: string | null;
    sku?: string | null;
    quantity: number;
    price: string | number;
    total: string | number;
  }[];
  subtotal: string | number;
  /** خصم الفاتورة الكلي، إن وُجد. */
  discount?: string | number | null;
  tax?: string | number | null;
  /** تعديلُ التقريب النقديّ (± د.ع، النقد الكامل فقط) — يُطبع صريحاً كي يطابق حساب الإيصال إجماليه. */
  cashRounding?: string | number | null;
  total: string | number;
  paid?: string | number | null;
  change?: string | number | null;
  /** مبلغ الآجل/الذمة في البيع الآجل (يظهر صفّاً بارزاً بعد المدفوع) */
  credit?: string | number | null;
  /** Authoritative current invoice facts; original totals/items remain historical. */
  returnedTotal?: string | number | null;
  currentTotal?: string | number | null;
  remainingAmount?: string | number | null;
  status?: string | null;
  /** نمط الدفع (PREPAID/COD/CREDIT) — للتمييز بين المتبقي الآجل والمطلوب عند الاستلام (COD) */
  paymentMode?: string | null;
  collectCreditOnDelivery?: boolean | null;
  /** طريقة الدفع كنصّ جاهز للعرض (نقدي/بطاقة/تحويل/محفظة/صك/مختلطة) — تظهر في كتلة الإجماليات */
  paymentMethod?: string | null;
  /** تفصيل دفعات الفاتورة عند تعدّد طرق الدفع (MIXED) */
  paymentLegs?: Array<{
    method: string;
    amount: string | number;
    reference?: string | null;
    paymentIndex?: number | null;
  }> | null;
  /** البطاقات الرقمية (ش١٠): تفاصيل كل كرت — بلا أيّ حقلٍ ماليّ داخليّ (§١٢.٢). */
  digitalDetails?: DigitalReceiptDetail[] | null;
  /** إخفاء وسط أرقام الهواتف في النسخة المطبوعة (افتراضياً مُفعَّل). */
  maskPhones?: boolean;
  /** ٨/٨ — كتلة التوصيل على الإيصال: إفصاحٌ للزبون فقط. */
  delivery?: {
    partyName: string;
    fee: string | number;
    feeCollection: "COURIER" | "COUNTER" | "SHOP";
    address?: string | null;
  } | null;
  /** الأجور الإضافية المقبوضة ضمن نفس العملية (تُدمج في الإجمالي النهائي المطبوع دون تعديل invoices.total). */
  extraCharges?: InvoiceExtraChargesSummary | null;
  /** G3 (١١/٨): رقم الوردية التي أُنشئت أو قُبضت عليها الفاتورة — مرجعٌ تشغيليّ في الترويسة. */
  shiftId?: number | null;
  /** G3: مجموع العرابين المحتجزة على أوامر شغلٍ مرتبطة بهذه الفاتورة. */
  heldDeposits?: string | number | null;
  /** أمانة أجرة توصيل مقبوضة مع الفاتورة (لإظهار سطر مطابقة إجمالي المقبوض شاملاً التوصيل). */
  heldDeliveryFee?: string | number | null;
  /** وسيلة دفع أمانة أجرة التوصيل المقبوضة في الاستقبال (إن وُجدت) للتحكم بفتح درج النقد بدقة. */
  heldDeliveryFeeMethod?: string | null;
  /** قسيمة عودة تلقائية (Bounce-Back Coupon) تُطبع بأسفل الإيصال الحراري */
  bounceBackCoupon?: {
    code: string;
    headline: string;
    discountText: string;
    minSpendText?: string | null;
    validToText: string;
  } | null;
  /** ملخص المزايا والعروض الترويجية للطباعة التسويقية على الإيصال الحراري */
  promoSummary?: PromoPrintSummary | null;
}

export { buildBrowserReceiptHtml } from "../receiptLayoutHtml";

export function printBrowserReceipt(
  d: ReceiptBrowserData,
  options?: PrintWindowOptions,
): boolean {
  return options
    ? openPrintWindow(buildBrowserReceiptHtml(d), "width=380,height=700", options)
    : openPrintWindow(buildBrowserReceiptHtml(d), "width=380,height=700");
}

export function buildWorkOrderReceiptHtml(d: WorkOrderReceiptData): string {
  const woDesign = getActivePrintDesign().workOrder80;
  const logo = logoUrl();
  const machineBarcode = docBarcode("WO", d.orderNumber);
  const hideFin = Boolean(d.hideFinancials);
  const woCtx: PrintTemplateContext = {
    invoiceNumber: d.orderNumber,
    date: d.orderDate ? formatArabicReceiptDate(d.orderDate) : "",
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    cashierName: d.employeeName,
    total: hideFin ? "—" : fmtC(d.total),
    itemCount: 1,
    hasDiscount: false,
    hasDelivery: Boolean(d.hasDelivery),
    isCredit: hideFin ? false : moneyInput(d.balanceDue ?? 0).gt(0),
    numericTotal: hideFin ? 0 : Number(moneyInput(d.total).toFixed(0)),
    hideFinancials: hideFin,
  };

  const bcBlk = woDesign.blocks.find((b) => b.kind === "doc_barcode");
  const showBarcode =
    woDesign.showBarcode &&
    (!bcBlk || (bcBlk.visible && evaluatePrintCondition(bcBlk.condition, woCtx)));
  const metaBlk = woDesign.blocks.find((b) => b.kind === "meta_grid");
  const showMeta =
    !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, woCtx));
  const sigBlk = woDesign.blocks.find((b) => b.kind === "signatures");
  const showSignatures =
    !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, woCtx));

  let barSvg = "";
  if (showBarcode) {
    try {
      const bc = code128Svg(machineBarcode, { moduleWidth: 0.8, height: 35, showText: true });
      barSvg = bc.svg;
    } catch {
      /* بلا باركود */
    }
  }

  const statusLabel = workOrderStatusLabel(d.status);

  const infoRows: [string, string][] = [
    ["رقم الأمر", esc(d.orderNumber)],
    ...(d.orderDate ? [["تاريخ الاستلام", esc(formatArabicReceiptDate(d.orderDate))] as [string, string]] : []),
    ...(d.dueDate ? [["موعد التسليم", esc(formatArabicReceiptDate(d.dueDate))] as [string, string]] : []),
    ...(d.customerName ? [["العميل", esc(d.customerName)] as [string, string]] : []),
    ...(d.customerPhone ? [["الهاتف", esc(d.customerPhone)] as [string, string]] : []),
    ...(d.employeeName ? [["الموظف", esc(d.employeeName)] as [string, string]] : []),
    ...(d.status ? [["الحالة", statusLabel] as [string, string]] : []),
  ];
  if (d.hasDelivery != null) {
    infoRows.push(["طريقة الاستلام", d.hasDelivery ? "توصيل" : "استلام من الفرع"]);
    if (d.hasDelivery) {
      if (d.deliveryPartyName?.trim()) {
        infoRows.push(["جهة التوصيل", esc(d.deliveryPartyName.trim())]);
      }
      const recName = d.recipientName?.trim();
      if (recName && (!d.customerName?.trim() || recName !== d.customerName.trim())) {
        infoRows.push(["المستلم", esc(recName)]);
      }
      const recPhone = d.recipientPhone?.trim();
      if (recPhone && (!d.customerPhone?.trim() || recPhone !== d.customerPhone.trim())) {
        infoRows.push(["هاتف المستلم", esc(recPhone)]);
      }
      if (d.deliveryAddress?.trim()) {
        infoRows.push(["العنوان", esc(d.deliveryAddress.trim())]);
      }
      if (!hideFin) {
        const feeVal = d.deliveryFee != null ? moneyInput(d.deliveryFee) : null;
        if (d.deliveryFeeCollection === "SHOP") {
          infoRows.push(["أجرة التوصيل", "مجاناً (على المكتبة)"]);
        } else if (feeVal && feeVal.gt(0)) {
          const feeNote =
            d.deliveryFeeCollection === "COUNTER"
              ? `${fmtC(d.deliveryFee)} (مقبوضة بالفرع)`
              : `${fmtC(d.deliveryFee)} (عند التوصيل)`;
          infoRows.push(["أجرة التوصيل", feeNote]);
        }
      }
    }
  }

  const infoTableRows = infoRows
    .map(([l, v]) => {
      const isPhone = l.includes("الهاتف") || l.includes("هاتف") || /^[0-9+\s-]+$/.test(v);
      return `<tr>
      <td style="width:36%;font-weight:900;padding:1mm 1.5mm;border:1px solid #000;font-size:10px;color:#000;">${l}</td>
      <td style="font-weight:800;padding:1mm 1.5mm;border:1px solid #000;font-size:10px;color:#000;text-align:${isPhone ? "left" : "right"};direction:${isPhone ? "ltr" : "rtl"};unicode-bidi:isolate;overflow-wrap:anywhere;word-break:normal;">${v}</td>
    </tr>`;
    })
    .join("");

  const notesHtml = d.notes
    ? `<div style="margin:2mm 0;color:#000;">
         <div style="font-size:9.5px;font-weight:700;margin-bottom:1mm;">ملاحظات:</div>
         <div style="font-size:9.5px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal;">${esc(d.notes)}</div>
       </div>`
    : "";

  const contactRows = RECEIPT_PHONES.slice(0, 2)
    .map(
      (p) =>
        `<tr><td style="text-align:right;padding:0.8mm 0;color:#000;">${esc(p.l)}</td>
         <td style="text-align:left;padding:0.8mm 0;font-weight:700;color:#000;" dir="ltr">${esc(p.n)}</td></tr>`,
    )
    .join("");

  const sigLabels = woDesign.signatureLabels.length >= 2
    ? woDesign.signatureLabels
    : ["توقيع المسؤول", "توقيع العميل"];
  const richBlocksHtml = woDesign.blocks
    .filter((b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, woCtx))
    .map((b) => `<div style="margin:1.5mm 0;">${renderRichFlowBlockHtml(b, woDesign, woCtx, "thermal80")}</div>`)
    .join("");
  const floatingHtml = renderFloatingElementsHtml(woDesign.floatingElements, {
    surface: "thermal80",
    ctx: woCtx,
  });
  const safeCustomCss = sanitizeCustomPrintCss(woDesign.customCss);
  const frameStyle = woDesign.showPageFrame ? `border:${woDesign.borderWidthPx ?? 1}px solid #000;padding:2mm;` : "";
  const titleText = resolvePrintTemplateVars(woDesign.primaryTitle || "مكتبة العربية", woCtx);
  const subtitleText = woDesign.showSubtitle
    ? resolvePrintTemplateVars(woDesign.subtitleText || CO.subtitle, woCtx)
    : "";
  const footerText = resolvePrintTemplateVars(woDesign.footerNote || CO.footer, woCtx);
  const addressText = resolvePrintTemplateVars(
    woDesign.customAddressText || CO.address,
    woCtx,
  );
  const socialText =
    woDesign.showSocialHandle && woDesign.socialHandle?.trim()
      ? resolvePrintTemplateVars(woDesign.socialHandle.trim(), woCtx)
      : "";

  const body = `<div style="position:relative;${frameStyle}">
  <style>
  table.receipt-grid{width:100%;border-collapse:collapse;border:1.5px solid #000;margin:3px 0;table-layout:fixed}
  table.receipt-grid th{border:1px solid #000;font-size:11.5px;font-weight:900;padding:3px 2px;background:${woDesign.tableHeaderBg || "#000"};color:${woDesign.tableHeaderText || "#fff"}}
  table.receipt-grid td{padding:3px 2px;font-size:11px;font-weight:800;vertical-align:top;border:1px solid #000;color:#000}
  </style>
  ${safeCustomCss ? `<style>${safeCustomCss}</style>` : ""}
  ${floatingHtml}

  <div style="text-align:center;margin-bottom:3mm;color:#000;">
    ${woDesign.showLogo && logo ? `<img src="${esc(logo)}" style="height:${woDesign.logoSize || 40}px;width:auto;max-width:100%;object-fit:contain;margin-bottom:1.5mm;" onerror="this.style.display='none'">` : ""}
    <div style="font-size:${woDesign.primaryTitleSize || 17}px;font-weight:900;">${esc(titleText)}</div>
    ${woDesign.showLegalCompany && String(CO.name || "") && String(CO.name || "") !== titleText ? `<div style="font-size:10.5px;font-weight:700;">${esc(CO.name)}</div>` : ""}
    ${subtitleText ? `<div style="font-size:10px;font-weight:700;">${esc(subtitleText)}</div>` : ""}
  </div>

  ${barSvg ? `<div style="text-align:center;margin:2mm 0;">${barSvg}</div>` : ""}

  <div style="border-top:2px solid #000;border-bottom:2px solid #000;padding:2mm 0;text-align:center;margin:2mm 0;color:#000;">
    <span style="font-size:13px;font-weight:900;">${d.hideFinancials ? "بطاقة تشغيل ورشة — بلا أسعار" : "أمر شغل — المطبعة"}</span>
  </div>

  ${showMeta ? `<table class="receipt-grid" style="width:100%;font-size:10.5px;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;">
    <tbody>${infoTableRows}</tbody>
  </table>` : ""}

  <table class="receipt-grid" style="width:100%;font-size:11px;border-collapse:collapse;color:#000;table-layout:fixed;border:1.5px solid #000;margin:2mm 0;">
    <thead>
      <tr style="background:${woDesign.tableHeaderBg || "#000"};color:${woDesign.tableHeaderText || "#fff"};">
        <th style="text-align:right;padding:1.5mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:${d.hideFinancials ? "74%" : "52%"};">${esc(woDesign.tableColLabels.name || "الخدمة / البند")}</th>
        <th style="text-align:center;padding:1.5mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:${d.hideFinancials ? "26%" : "18%"};">${esc(woDesign.tableColLabels.qty || "الكمية")}</th>
        ${d.hideFinancials ? "" : `<th style="text-align:left;padding:1.5mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:30%;">${esc(woDesign.tableColLabels.total || "المبلغ")}</th>`}
      </tr>
    </thead>
    <tbody>
      <tr>
        <td style="padding:1.5mm 1mm;font-weight:800;border:1px solid #000;text-align:right;vertical-align:top;">
          <div style="font-weight:900;font-size:11.5px;overflow-wrap:anywhere;word-break:normal;">${esc(d.jobTitle || "أمر شغل")}</div>
          ${d.specs ? `<div style="font-size:9.5px;color:#000;margin-top:1mm;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal;">${esc(d.specs)}</div>` : ""}
        </td>
        <td style="padding:1.5mm 1mm;font-weight:800;border:1px solid #000;text-align:center;vertical-align:top;font-variant-numeric:tabular-nums;">
          ${d.quantity != null && String(d.quantity).trim() ? esc(fmtQty(d.quantity)) : "1"}
        </td>
        ${d.hideFinancials ? "" : `<td style="padding:1.5mm 1mm;font-weight:900;border:1px solid #000;text-align:left;direction:ltr;vertical-align:top;font-variant-numeric:tabular-nums;white-space:nowrap;">${fmtC(d.total)}</td>`}
      </tr>
    </tbody>
  </table>

  ${d.hideFinancials ? "" : `<table class="receipt-grid" style="width:100%;font-size:11px;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;">
    <tbody>
      <tr style="background:#000;color:#fff;font-weight:900;">
        <td style="border:1px solid #000;padding:1.5mm;font-size:12px;font-weight:900;color:#fff;">الإجمالي</td>
        <td style="border:1px solid #000;padding:1.5mm;direction:ltr;text-align:left;font-size:13px;font-weight:900;font-variant-numeric:tabular-nums;white-space:nowrap;color:#fff;">${fmtC(d.total)}</td>
      </tr>
      ${
        d.paidUpfront != null && moneyInput(d.paidUpfront).gt(0)
          ? `
      <tr>
        <td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">مدفوع مقدماً</td>
        <td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmtC(d.paidUpfront)}</td>
      </tr>`
          : ""
      }
      ${
        (d.balanceDue != null || d.paidUpfront != null) && moneyInput(d.total).gt(0)
          ? moneyInput(
              d.balanceDue ?? positiveDiff(d.total, d.paidUpfront ?? 0).toFixed(2),
            ).lte(0)
            ? `
      <tr style="border:2px solid #000;">
        <td colspan="2" style="font-weight:900;border:1px solid #000;padding:1.2mm 1.5mm;text-align:center;">مسدّد بالكامل مسبقاً</td>
      </tr>`
            : `
      <tr style="border:2px solid #000;">
        <td style="font-weight:900;border:1px solid #000;padding:1.2mm 1.5mm;">المتبقّي عند الاستلام</td>
        <td style="font-weight:900;border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmtC(d.balanceDue ?? positiveDiff(d.total, d.paidUpfront ?? 0).toFixed(2))}</td>
      </tr>`
          : ""
      }
    </tbody>
  </table>`}

  ${notesHtml}
  ${richBlocksHtml}

  ${showSignatures ? `<div style="border-bottom:1px dashed #000;margin:2mm 0;"></div>

  <div style="display:grid;grid-template-columns:repeat(${Math.min(3, sigLabels.length)},1fr);gap:6mm;margin:3mm 0 2mm;">
    ${sigLabels.map((lbl) => `<div style="text-align:center;border-top:1px solid #000;padding-top:1mm;font-size:9.5px;color:#000;font-weight:700;">${esc(lbl)}</div>`).join("")}
  </div>` : ""}

  <div style="border-bottom:1px dashed #000;margin:2mm 0;"></div>
  <div style="text-align:center;font-size:10px;font-weight:700;margin:1.5mm 0;color:#000;">${esc(footerText)}</div>
  ${
    woDesign.showPhones
      ? woDesign.customPhonesText?.trim()
        ? `<div style="text-align:center;font-size:9.5px;font-weight:700;margin:1mm 0;color:#000;" dir="ltr">${esc(resolvePrintTemplateVars(woDesign.customPhonesText, woCtx))}</div>`
        : `<table style="width:100%;font-size:9.5px;border-collapse:collapse;margin:1mm 0;color:#000;"><tbody>${contactRows}</tbody></table>`
      : ""
  }
  ${woDesign.showAddress ? `<div style="text-align:center;font-size:9.5px;color:#000;margin-top:1.5mm;">${esc(addressText)}</div>` : ""}
  ${socialText ? `<div style="text-align:center;font-size:9.5px;font-weight:700;color:#000;margin-top:1mm;" dir="ltr">${esc(socialText)}</div>` : ""}
  </div>`;

  return wrapReceiptDoc(
    `طلب خدمة ${d.orderNumber}`,
    body,
    woDesign.paperWidthMm === 58 ? 58 : 80,
  );
}

export function printBrowserWorkOrderReceipt(
  d: WorkOrderReceiptData,
  options?: PrintWindowOptions,
): boolean {
  const html = buildWorkOrderReceiptHtml(d);
  return options
    ? openPrintWindow(html, "width=380,height=750", options)
    : openPrintWindow(html, "width=380,height=750");
}
