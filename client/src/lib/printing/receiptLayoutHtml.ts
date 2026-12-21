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
import { receiptHeaderHtml } from "./receiptLayoutHtmlHeader";
import { receiptFooterHtml } from "./receiptLayoutHtmlFooter";
import { renderReceiptPromoBoxHtml } from "./promoPrintSummary";

function cleanCodArabicHtml(raw: string): string {
  return raw
    .replace(/(?:ال)?دفع عند الاستلام\s*\(COD\)/gi, "الدفع عند الاستلام")
    .replace(/\s*\(COD\)/gi, "")
    .replace(/\bCOD\b/gi, "الدفع عند الاستلام")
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

  const itemsSummaryRow =
    d.items.length > 0
      ? `<tr style="background:#f5f5f5;">
      <td colspan="4" style="padding:1mm 1.5mm;text-align:center;font-weight:900;font-size:10.5px;color:#000;border:1px solid #000;">
        ${esc(printedItemSummary(d.items))}
      </td>
    </tr>`
      : "";
  const itemRows =
    d.items
      .map(
        (it) => `
    <tr>
      <td style="padding:0.75mm 1mm;font-weight:900;font-size:11.5px;color:#000;line-height:1.25;border:1px solid #000;">
        <div>${esc(it.name)}</div>
        ${it.specText ? `<div style="font-size:9.5px;font-weight:700;color:#222;margin-top:0.5mm;white-space:pre-wrap;">${esc(it.specText)}</div>` : ""}
      </td>
      <td style="text-align:center;padding:0.75mm 1mm;font-weight:900;font-size:12px;color:#000;white-space:nowrap;font-variant-numeric:tabular-nums;border:1px solid #000;direction:ltr;">${fmtQty(it.quantity)}</td>
      <td style="text-align:left;padding:0.75mm 1mm;font-weight:800;font-size:11.5px;color:#000;direction:ltr;white-space:nowrap;font-variant-numeric:tabular-nums;border:1px solid #000;">${fmt(it.price)}</td>
      <td style="text-align:left;padding:0.75mm 1mm;font-weight:900;font-size:12px;color:#000;direction:ltr;white-space:nowrap;font-variant-numeric:tabular-nums;border:1px solid #000;">${fmt(it.total)}</td>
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
          <td colspan="2" style="border:1px solid #000;padding:0.8mm 1.5mm;text-align:center;font-weight:700;font-size:9.5px;color:#333;">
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

        const deliveryAddr = dl.address?.trim() || d.customerAddress?.trim();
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

  const body = `<div class="compact-receipt" style="width:100%;max-width:74mm;margin:0 auto;overflow-wrap:anywhere">

  ${receiptHeaderHtml(d, barSvg)}
  ${d.workOrderNumber ? `<div style="border:1.5px solid #000;padding:0.8mm 1.5mm;margin:1.2mm 0;text-align:center;font-size:10.5px;font-weight:900;">أمر الشغل: #${esc(d.workOrderNumber)}</div>` : ""}
  ${d.copyLabel ? `<div style="border:2px solid #000;padding:1mm 1.5mm;margin:1.5mm 0;text-align:center;font-size:10.5px;font-weight:900;">${esc(d.copyLabel)}</div>` : ""}
  ${
    d.revision
      ? `
  <table style="width:100%;border-collapse:collapse;border:2px solid #000;margin:2mm 0;font-size:10.5px;color:#000;">
    <thead><tr style="background:#000;color:#fff;"><th colspan="2" style="padding:1mm;font-weight:900;">فاتورة معدلة — بديلة عن: ${esc(d.revision.originalReceiptNumber)}</th></tr></thead>
    <tbody>
      <tr><td style="width:35%;font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">طلب التعديل</td><td style="font-weight:800;border:1px solid #000;padding:1mm 1.5mm;">${esc(d.revision.revisedByName)} — ${esc(d.revision.revisedAt)}</td></tr>
      ${d.revision.approvedByName ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">الاعتماد</td><td style="font-weight:800;border:1px solid #000;padding:1mm 1.5mm;">${esc(d.revision.approvedByName)}${d.revision.approvedAt ? ` — ${esc(d.revision.approvedAt)}` : ""}</td></tr>` : ""}
    </tbody>
  </table>`
      : ""
  }

  <table style="width:100%;font-size:11px;border-collapse:collapse;color:#000;table-layout:fixed;border:1.5px solid #000;margin:2mm 0;">
    <thead><tr style="background:#000;color:#fff;">
      <th style="text-align:right;padding:0.75mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;">المنتج</th>
      <th style="text-align:center;padding:0.75mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:9mm;">عدد</th>
      <th style="text-align:left;padding:0.75mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:16mm;">السعر</th>
      <th style="text-align:left;padding:0.75mm 1mm;font-weight:900;font-size:11.5px;border:1px solid #000;width:18mm;">المبلغ</th>
    </tr></thead>
    <tbody>${itemRows}</tbody>
  </table>

  ${digitalHtml}
  ${d.notes ? `<div style="border:1px solid #000;padding:1mm 1.5mm;margin:1.5mm 0;font-size:10px;font-weight:800;white-space:pre-wrap;">ملاحظات: ${esc(d.notes)}</div>` : ""}

  ${facts.dead ? `<div style="font-weight:900">الحالة: ${esc(facts.statusLabel)}</div>` : ""}
  <!-- جدول الإجماليات والتفقيط -->
  <table style="width:100%;font-size:11px;border-collapse:collapse;border:1.5px solid #000;margin:2mm 0;color:#000;break-inside:avoid;page-break-inside:avoid;">
    <tbody>
      ${hasSubtotalModifiers ? `<tr><td style="width:55%;font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">${extra.hasExtraCharges ? "مجموع الأصناف" : "المجموع"}</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.subtotal)}</td></tr>` : ""}
      ${moneyInput(d.discount).gt(0) ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">الخصم</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">-${fmt(d.discount)}</td></tr>` : ""}
      ${moneyInput(d.tax).gt(0) ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">الضريبة</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.tax)}</td></tr>` : ""}
      ${cashRoundingVal && !cashRoundingVal.isZero() ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">تقريب نقدي</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${cashRoundingVal.gt(0) ? "+" : ""}${fmt(d.cashRounding)}</td></tr>` : ""}
      ${extra.hasExtraCharges && d.extraCharges ? `${d.extraCharges.lines.map((l) => `<tr><td style="font-weight:800;border:1px solid #000;padding:0.8mm 1.5mm;font-size:10.5px;">• ${esc(l.description)}</td><td style="font-weight:900;border:1px solid #000;padding:0.8mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;font-size:10.5px;">${fmt(l.amount)}</td></tr>`).join("")}<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">إجمالي الأجور الإضافية</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.extraTotal)} د.ع</td></tr>` : ""}
      ${D(facts.returnedTotal).gt(0) ? `<tr><td style="border:1px solid #000;padding:1mm 1.5mm;">المرتجع</td><td dir="ltr" style="border:1px solid #000;padding:1mm 1.5mm;">${fmt(facts.returnedTotal)}</td></tr>` : ""}
      ${D(extra.extraRefunded).gt(0) ? `<tr><td style="border:1px solid #000;padding:1mm 1.5mm;">مسترد الأجور</td><td dir="ltr" style="border:1px solid #000;padding:1mm 1.5mm;">${fmt(extra.extraRefunded)}</td></tr>` : ""}
      ${revised ? `<tr><td style="border:1px solid #000;padding:1mm 1.5mm;">القيمة الحالية للفاتورة</td><td dir="ltr" style="border:1px solid #000;padding:1mm 1.5mm;">${fmt(extra.combinedCurrentTotal)}</td></tr>` : ""}
      <tr style="background:#000;color:#fff;font-weight:900;">
        <td style="border:1px solid #000;padding: 2.2mm 1.8mm; font-size: 14px; line-height: 1.35;">${revised ? "الإجمالي الأصلي" : "الإجمالي النهائي"}</td>
        <td style="border:1px solid #000;padding: 2.2mm 1.8mm; font-size: 18.5px; font-weight: 900; line-height: 1.35;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;white-space:nowrap;">${fmt(extra.combinedTotal)} د.ع</td>
      </tr>
      ${
        facts.dead || D(tafqitTarget).lte(0)
          ? ""
          : `<tr>
        <td colspan="2" style="text-align:center;font-weight:900;font-size:10px;line-height:1.45;padding:1.6mm 1.2mm;border:1px solid #000;">
          ${formatArabicMoneyWords(tafqitTarget)}
        </td>
      </tr>`
      }
      ${effectiveCombinedMethod ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">طريقة الدفع</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">${formatPaymentMethodPrintHtml(cleanCodArabicHtml(effectiveCombinedMethod), esc, { heightPx: 14 })}</td></tr>` : ""}
      ${!isZeroUpfrontCod && extra.combinedPaymentLegs && extra.combinedPaymentLegs.length > 1 ? extra.combinedPaymentLegs.map((leg) => `<tr><td style="font-weight:800;border:1px solid #000;padding:0.8mm 1.5mm;font-size:10.5px;">• ${formatPaymentMethodPrintHtml(`${cleanCodArabicHtml(leg.method)}${leg.reference ? ` (${leg.reference})` : ""}`, esc, { heightPx: 12 })}</td><td style="font-weight:900;border:1px solid #000;padding:0.8mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;font-size:10.5px;">${fmt(leg.amount)}</td></tr>`).join("") : ""}
      ${extra.combinedPaid != null && (d.paid != null || extra.hasExtraCharges) ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">المبلغ المدفوع</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedPaid)}</td></tr>` : ""}
      ${heldOrCounterFeeD.gt(0) ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">أجرة التوصيل (مدفوعة الآن للمندوب)</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(heldOrCounterFeeD.toFixed(2))} د.ع</td></tr>` : ""}
      ${totalCollectedWithDeliveryD ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1.1mm 1.5mm;">إجمالي المقبوض من العميل (شاملاً التوصيل)</td><td style="font-weight:900;border:1px solid #000;padding:1.1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(totalCollectedWithDeliveryD.toFixed(2))} د.ع</td></tr><tr><td colspan="2" style="font-weight:700;font-size:9.5px;color:#333;border:1px solid #000;padding:0.8mm 1.5mm;">ملاحظة: أجرة التوصيل تمرير للمندوب وليست ضمن مبيعات المكتبة</td></tr>` : ""}
      ${d.change != null ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">المبلغ المتبقي (الفكة)</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.change)}</td></tr>` : ""}
      ${moneyInput(d.heldDeposits).gt(0) ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">عربون محتجز</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(d.heldDeposits)}</td></tr>` : ""}
      ${D(extra.combinedRemaining).gt(0) ? (isCodMode && hasActiveDelivery ? `<tr><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;">متبقي الفاتورة (قبل التوصيل)</td><td style="font-weight:900;border:1px solid #000;padding:1mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedRemaining)} د.ع</td></tr>` : `<tr style="border:2px solid #000;"><td style="font-weight:900;border:1px solid #000;padding:1.2mm 1.5mm;">${isCodMode ? "المطلوب عند الاستلام" : "متبقٍّ (حساب آجل)"}</td><td style="font-weight:900;border:1px solid #000;padding:1.2mm 1.5mm;direction:ltr;text-align:left;font-variant-numeric:tabular-nums;">${fmt(extra.combinedRemaining)} د.ع</td></tr>`) : ""}
    </tbody>
  </table>

  ${renderReceiptPromoBoxHtml(d.promoSummary, facts.dead)}

  ${deliveryHtml}

  ${receiptFooterHtml(d)}</div>`;

  return wrapReceiptDoc(`إيصال ${d.receiptNumber}`, body);
}
