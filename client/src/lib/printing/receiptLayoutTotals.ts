import { D, moneyInput } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { resolvePrintedExtraChargesTotals } from "@shared/checkoutCharges";
import { invoicePrintAmounts } from "./receiptLayoutInvoiceAmounts";
import { fmt } from "./brand";
import { isCardPaymentMethod } from "./cardBrandLogos";
import type { ReceiptBrowserData } from "./printTemplates";
import type { ReceiptAssets } from "./receiptLayoutAssets";
import {
  RECEIPT_PAD as PAD,
  RECEIPT_WIDTH as W,
  receiptPair,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import { formatArabicMoneyWords } from "./tafqit";
import { hasActivePromoSummary } from "./promoPrintSummary";
export function drawReceiptTotals(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
): number {
  const facts = invoicePrintAmounts({
    total: d.total,
    paidAmount: d.paid,
    returnedTotal: d.returnedTotal,
    currentTotal: d.currentTotal,
    remainingAmount: d.remainingAmount ?? d.credit,
    status: d.status,
    paymentMode: d.paymentMode,
    collectCreditOnDelivery: d.collectCreditOnDelivery,
  });
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: d.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: d.paid,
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
  let y = top;
  const totRow = (label: string, value: string, strong = false) => {
    y = receiptPair(ctx, y, label, value, strong);
  };
  totRow(extra.hasExtraCharges ? "مجموع الأصناف:" : "المجموع:", fmt(d.subtotal));
  if (moneyInput(d.discount).gt(0)) totRow("الخصم:", `-${fmt(d.discount)}`);
  if (moneyInput(d.tax).gt(0)) totRow("الضريبة:", fmt(d.tax));
  // تقريب نقديّ IQD (٢٢/٨) — إفصاحٌ عن تعديل التقريب كي يطابق حساب الإيصال إجماليه المطبوع:
  // (المجموع − الخصم + الضريبة ± التقريب = الإجمالي). قبل هذا كان المطبوع 2,800 − 280 = 2,500
  // بينما الحساب 2,520، والفارقُ −20 مخفيّ. يظهر بإشارته (+/−) صراحةً.
  if (d.cashRounding != null && !moneyInput(d.cashRounding).isZero()) {
    const val = moneyInput(d.cashRounding);
    totRow("تقريب نقديّ:", `${val.gt(0) ? "+" : ""}${fmt(d.cashRounding)}`);
  }
  if (extra.hasExtraCharges && d.extraCharges) {
    for (const line of d.extraCharges.lines) {
      totRow(`• ${line.description}:`, fmt(line.amount));
    }
    totRow("مجموع الأجور الإضافية:", `+${fmt(extra.extraTotal)} د.ع`, true);
  }

  if (D(facts.returnedTotal).gt(0))
    totRow("المرتجع:", fmt(facts.returnedTotal));
  if (D(extra.extraRefunded).gt(0))
    totRow("مسترد الأجور:", fmt(extra.extraRefunded));
  if (revised) totRow("القيمة الحالية:", fmt(extra.combinedCurrentTotal), true);
  if (facts.dead) totRow("الحالة:", facts.statusLabel, true);

  y += 2;
  ctx.save();
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 2;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(PAD, y);
  ctx.lineTo(W - PAD, y);
  ctx.stroke();
  ctx.restore();
  y += 32;
  const grandLabel = revised
    ? "الإجمالي الأصلي:"
    : extra.hasExtraCharges
      ? "الإجمالي النهائي:"
      : "الإجمالي:";
  const grandValue = `${fmt(extra.combinedTotal)} د.ع`;
  ctx.font = "900 32px Cairo, sans-serif";
  const labelW = ctx.measureText(grandLabel).width;
  ctx.font = "900 38px Cairo, sans-serif";
  const valW = ctx.measureText(grandValue).width;
  if (labelW + valW <= W - PAD * 2 - 16) {
    ctx.font = "900 32px Cairo, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(grandLabel, W - PAD, y);
    ctx.font = "900 38px Cairo, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(grandValue, PAD, y);
  } else {
    ctx.font = "900 32px Cairo, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(grandLabel, W - PAD, y);
    y += 42;
    ctx.font = "900 38px Cairo, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(grandValue, PAD, y);
  }
  if (!facts.dead) {
    ctx.font = "700 17px Cairo, sans-serif";
    ctx.textAlign = "center";
    for (const wordLine of receiptTextLines(
      ctx,
      formatArabicMoneyWords(revised ? extra.combinedCurrentTotal : extra.combinedTotal),
    )) {
      y += 20;
      ctx.fillText(wordLine, W / 2, y);
    }
  }
  y += 6;
  receiptRule(ctx, y);
  y += 19;

  const cardImg = assets.card;
  if (extra.combinedPaymentMethod) {
    const displayMethod =
      extra.combinedPaymentMethod.trim().toUpperCase() === "CARD"
        ? "بطاقة"
        : extra.combinedPaymentMethod;
    if (isCardPaymentMethod(extra.combinedPaymentMethod)) {
      ctx.font = "900 22px Cairo, sans-serif";
      ctx.textAlign = "right";
      ctx.fillText("طريقة الدفع:", W - PAD, y);
      ctx.font = "900 22px Cairo, sans-serif";
      ctx.textAlign = "left";
      const logoW = 66;
      const logoH = 22;
      if (cardImg) {
        ctx.drawImage(cardImg, PAD, y - 18, logoW, logoH);
        ctx.fillText(displayMethod, PAD + logoW + 8, y);
      } else {
        ctx.fillText(displayMethod, PAD, y);
      }
      y += 30;
    } else {
      totRow("طريقة الدفع:", displayMethod, true);
    }
  }
  if (extra.combinedPaymentLegs && extra.combinedPaymentLegs.length > 1) {
    for (const leg of extra.combinedPaymentLegs) {
      const legLabel = `  • ${leg.method}${leg.reference ? ` (${leg.reference})` : ""}:`;
      if (isCardPaymentMethod(leg.method) && cardImg) {
        const logoW = 54;
        const logoH = 18;
        ctx.font = "700 20px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText(legLabel, W - PAD - logoW - 6, y);
        ctx.drawImage(cardImg, W - PAD - logoW, y - 16, logoW, logoH);
        ctx.font = "800 22px Cairo, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(fmt(leg.amount), PAD, y);
        y += 30;
      } else {
        totRow(legLabel, fmt(leg.amount));
      }
    }
  }
  if (extra.combinedPaid != null && (d.paid != null || extra.hasExtraCharges))
    totRow("المدفوع:", fmt(extra.combinedPaid), true);
  if (d.change != null) totRow("الباقي:", fmt(d.change), true);
  if (moneyInput(d.heldDeposits).gt(0))
    totRow("عربون محتجز:", fmt(d.heldDeposits), true);
  // G3: «متبقٍّ (آجل)» — سطرٌ خاصّ بارز مع خطٍّ متقطّع أعلاه، أكبر خطاً من بقيّة الإجماليات.
  if (D(facts.remainingAmount).gt(0)) {
    y += 4;
    receiptRule(ctx, y, true);
    y += 30;
    ctx.font = "900 26px Cairo, sans-serif";
    const creditLabel =
      (d.paymentMode === "COD" || d.collectCreditOnDelivery === true) ? "المطلوب عند الاستلام (COD):" : "متبقٍّ (آجل):";
    ctx.textAlign = "right";
    ctx.fillText(creditLabel, W - PAD, y);
    ctx.textAlign = "left";
    ctx.fillText(`${fmt(facts.remainingAmount)} د.ع`, PAD, y);
    y += 30;
  }

  // بطاقة العروض والتوفير الترويجية على إيصال ESC/POS النقطي
  if (!facts.dead && hasActivePromoSummary(d.promoSummary) && d.promoSummary) {
    const ps = d.promoSummary;
    const merchD = moneyInput(ps.merchandiseSavings);
    const invDiscD = moneyInput(ps.invoiceDiscount);
    const waivedD = moneyInput(ps.waivedDeliveryAmount);
    const totalSavD = moneyInput(ps.totalSavings).gt(0)
      ? moneyInput(ps.totalSavings)
      : merchD.plus(invDiscD).plus(waivedD);
    y += 4;
    receiptRule(ctx, y, true);
    y += 30;
    ctx.font = "900 23px Cairo, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("مزايا العروض وتوفيرك اليوم", W / 2, y);
    y += 28;
    if (ps.offerNames && ps.offerNames.length > 0) {
      ctx.font = "800 18px Cairo, sans-serif";
      for (const line of receiptTextLines(
        ctx,
        `العروض: ${ps.offerNames.join(" • ")}`,
      )) {
        ctx.textAlign = "center";
        ctx.fillText(line, W / 2, y);
        y += 24;
      }
    }
    if (merchD.gt(0)) {
      totRow("توفير الأصناف:", `${fmt(merchD.toFixed(2))} د.ع`, true);
    }
    if (ps.freeShipping) {
      totRow(
        "هدية التوصيل:",
        waivedD.gt(0)
          ? `مجاناً (وفّرت ${fmt(waivedD.toFixed(2))})`
          : "مجاناً بالكامل",
        true,
      );
    }
    if (totalSavD.gt(0)) {
      totRow("إجمالي توفيرك:", `${fmt(totalSavD.toFixed(2))} د.ع`, true);
    }
  }

  // ٨/٨ — كتلة التوصيل: إفصاحٌ للزبون (الجهة/الأجرة/مَن يقبض/يدفع الزبون). الأجرة خارج `total`
  // دائماً (تمريرٌ لا إيراد) — «يدفع الزبون» = الإجمالي + الأجرة (إلا SHOP فمجّاني).
  if (d.delivery) {
    const dl = d.delivery;
    const fee = D(dl.fee || 0);
    const shop = dl.feeCollection === "SHOP";
    y += 4;
    receiptRule(ctx, y, true);
    y += 32;
    ctx.font = "800 24px Cairo, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("التوصيل", W / 2, y);
    y += 30;
    totRow("جهة التوصيل:", dl.partyName, true);
    if (dl.address) totRow("العنوان:", dl.address);
    const who =
      dl.feeCollection === "COUNTER"
        ? "مقبوضة الآن"
        : shop
          ? "على المكتبة"
          : "يقبضها المندوب";
    totRow(
      "أجرة التوصيل:",
      shop
        ? "مجاناً"
        : `${fmt(fee.toFixed(2))}${facts.dead ? "" : ` (${who})`}`,
      true,
    );

    const remainingMerchandise = D(facts.courierGoodsDue);
    const hasCredit = D(facts.creditDue).gt(0);
    const courierFee = dl.feeCollection === "COURIER" ? fee : D(0);
    const totalToCollect = remainingMerchandise.plus(courierFee);

    if (!facts.dead) {
      if (totalToCollect.isZero()) {
        ctx.font = "900 23px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText(hasCredit ? "المطلوب عند الاستلام:" : "المطلوب من الزبون:", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(hasCredit ? "0 د.ع" : "0 د.ع (مدفوع بالكامل)", PAD, y);
        y += 32;
      } else if (remainingMerchandise.isZero() && courierFee.gt(0)) {
        ctx.font = "900 23px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("يدفع الزبون (أجرة التوصيل فقط):", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(`${fmt(courierFee.toFixed(2))} د.ع`, PAD, y);
        y += 28;
        ctx.font = "700 17px Cairo, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(hasCredit ? "رصيد البضاعة آجل؛ لا يحصله المندوب" : "البضاعة مدفوعة مسبقاً بالكامل", W / 2, y);
        y += 26;
      } else if (courierFee.gt(0)) {
        ctx.font = "900 24px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("يدفع الزبون شاملاً التوصيل:", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(`${fmt(totalToCollect.toFixed(2))} د.ع`, PAD, y);
        y += 28;
        ctx.font = "700 16px Cairo, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(
          `(متبقي البضاعة: ${fmt(remainingMerchandise.toFixed(2))} + أجرة التوصيل: ${fmt(courierFee.toFixed(2))})`,
          W / 2,
          y,
        );
        y += 26;
      } else {
        ctx.font = "900 24px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("يدفع الزبون (متبقي البضاعة):", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(`${fmt(remainingMerchandise.toFixed(2))} د.ع`, PAD, y);
        y += 32;
      }
      if (hasCredit && courierFee.isZero()) {
        ctx.font = "700 17px Cairo, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("رصيد البضاعة آجل؛ لا يحصله المندوب", W / 2, y);
        y += 26;
      }
    }
  }

  y += 2;
  receiptRule(ctx, y, true);
  y += 38;

  return y;
}
