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
  activeReceiptWidth,
  receiptPair,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import { formatArabicMoneyWords } from "./tafqit";
import { hasActivePromoSummary } from "./promoPrintSummary";
import { getActivePrintDesign } from "./printDesignStore";

function cleanCodArabic(raw: string): string {
  return raw
    .replace(/(?:ال)?دفع عند الاستلام\s*\(COD\)/gi, "الدفع عند الاستلام")
    .replace(/\s*\(COD\)/gi, "")
    .replace(/\bCOD\b/gi, "الدفع عند الاستلام")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function drawReceiptTotals(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const W = activeReceiptWidth();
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
  let y = top;
  const totRow = (label: string, value: string, strong = false) => {
    y = receiptPair(ctx, y, label, value, strong);
  };
  const drawWidePair = (label: string, value: string, font: string, rowStep = 30) => {
    ctx.font = font;
    const labelW = ctx.measureText(label).width;
    const valW = ctx.measureText(value).width;
    if (labelW + valW <= W - PAD * 2 - 16) {
      ctx.textAlign = "right";
      ctx.fillText(label, W - PAD, y);
      ctx.textAlign = "left";
      ctx.fillText(value, PAD, y);
      y += rowStep;
    } else {
      const fontPxMatch = font.match(/(\d+(?:\.\d+)?)px/);
      const fontPx = fontPxMatch ? Number(fontPxMatch[1]) : 22;
      const valMetrics = ctx.measureText(value) as TextMetrics & {
        actualBoundingBoxAscent?: number;
        actualBoundingBoxDescent?: number;
      };
      const lineAscent = Math.max(
        fontPx * 0.8,
        Number.isFinite(valMetrics.actualBoundingBoxAscent)
          ? Number(valMetrics.actualBoundingBoxAscent)
          : 0,
      );
      const lineDescent = Math.max(
        fontPx * 0.35,
        Number.isFinite(valMetrics.actualBoundingBoxDescent)
          ? Number(valMetrics.actualBoundingBoxDescent)
          : 0,
      );
      const wrapStep = Math.max(32, rowStep, Math.ceil(lineAscent + lineDescent + 6));
      const labelLines = receiptTextLines(ctx, label, W - PAD * 2);
      ctx.textAlign = "right";
      for (const line of labelLines) {
        ctx.fillText(line, W - PAD, y);
        y += wrapStep;
      }
      const valLines = receiptTextLines(ctx, value, W - PAD * 2);
      ctx.textAlign = "left";
      valLines.forEach((line, idx) => {
        ctx.fillText(line, PAD, y + idx * wrapStep);
      });
      y += Math.max(valLines.length, 1) * wrapStep + 4;
    }
  };
  const drawCenteredWrapped = (text: string, font: string, lineHeight = 22) => {
    ctx.font = font;
    ctx.textAlign = "center";
    for (const line of receiptTextLines(ctx, text, W - PAD * 2)) {
      ctx.fillText(line, W / 2, y);
      y += lineHeight;
    }
  };

  const hasSubtotalModifiers =
    moneyInput(d.discount).gt(0) ||
    moneyInput(d.tax).gt(0) ||
    (d.cashRounding != null && !moneyInput(d.cashRounding).isZero()) ||
    extra.hasExtraCharges ||
    Boolean(d.delivery) ||
    revised ||
    !moneyInput(d.subtotal).eq(moneyInput(extra.combinedTotal));
  if (design.showSubtotalRow !== false && hasSubtotalModifiers) {
    totRow(extra.hasExtraCharges ? "مجموع الأصناف:" : "المجموع:", fmt(d.subtotal));
  }
  if (design.showDiscountRow !== false && moneyInput(d.discount).gt(0))
    totRow("الخصم:", `\u2066-${fmt(d.discount)}\u2069`);
  if (moneyInput(d.tax).gt(0)) totRow("الضريبة:", fmt(d.tax));
  // تقريب نقديّ IQD (٢٢/٨) — إفصاحٌ عن تعديل التقريب كي يطابق حساب الإيصال إجماليه المطبوع:
  // (المجموع − الخصم + الضريبة ± التقريب = الإجمالي). قبل هذا كان المطبوع 2,800 − 280 = 2,500
  // بينما الحساب 2,520، والفارقُ −20 مخفيّ. يظهر بإشارته (+/−) صراحةً مع عزل BiDi.
  if (d.cashRounding != null && !moneyInput(d.cashRounding).isZero()) {
    const val = moneyInput(d.cashRounding);
    totRow("تقريب نقديّ:", `\u2066${val.gt(0) ? "+" : ""}${fmt(d.cashRounding)}\u2069`);
  }
  if (extra.hasExtraCharges && d.extraCharges) {
    for (const line of d.extraCharges.lines) {
      totRow(`• ${line.description}:`, fmt(line.amount));
    }
    totRow("إجمالي الأجور الإضافية:", `${fmt(extra.extraTotal)} د.ع`, true);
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
  const labelMetrics = ctx.measureText(grandLabel) as TextMetrics & {
    actualBoundingBoxDescent?: number;
  };
  const labelW = labelMetrics.width;
  ctx.font = "900 38px Cairo, sans-serif";
  const valMetrics = ctx.measureText(grandValue) as TextMetrics & {
    actualBoundingBoxDescent?: number;
  };
  const valW = valMetrics.width;
  const singleLineGrand = labelW + valW <= W - PAD * 2 - 16;
  const grandDescent = Math.max(
    14,
    Number.isFinite(valMetrics.actualBoundingBoxDescent)
      ? Number(valMetrics.actualBoundingBoxDescent)
      : 0,
    singleLineGrand && Number.isFinite(labelMetrics.actualBoundingBoxDescent)
      ? Number(labelMetrics.actualBoundingBoxDescent)
      : 0,
  );
  if (singleLineGrand) {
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
  const tafqitTarget = revised ? extra.combinedCurrentTotal : extra.combinedTotal;
  if (design.showTafqeet !== false && !facts.dead && D(tafqitTarget).gt(0)) {
    ctx.font = "700 17px Cairo, sans-serif";
    ctx.textAlign = "center";
    const tafqitLines = receiptTextLines(
      ctx,
      formatArabicMoneyWords(tafqitTarget),
    );
    if (tafqitLines.length > 0) {
      const firstTafqitMetrics = ctx.measureText(tafqitLines[0]!) as TextMetrics & {
        actualBoundingBoxAscent?: number;
      };
      const tafqitAscent = Math.max(
        16,
        Number.isFinite(firstTafqitMetrics.actualBoundingBoxAscent)
          ? Number(firstTafqitMetrics.actualBoundingBoxAscent)
          : 0,
      );
      const minFirstAdvance = Math.max(40, Math.ceil(grandDescent + tafqitAscent + 12));
      y += minFirstAdvance;
      tafqitLines.forEach((wordLine, idx) => {
        if (idx > 0) y += 24;
        ctx.fillText(wordLine, W / 2, y);
      });
      const lastTafqitMetrics = ctx.measureText(
        tafqitLines[tafqitLines.length - 1]!,
      ) as TextMetrics & { actualBoundingBoxDescent?: number };
      const lastDescent = Math.max(
        6,
        Number.isFinite(lastTafqitMetrics.actualBoundingBoxDescent)
          ? Number(lastTafqitMetrics.actualBoundingBoxDescent)
          : 0,
      );
      y += Math.ceil(lastDescent) + 8;
    } else {
      y += Math.ceil(grandDescent) + 8;
    }
  } else {
    y += Math.ceil(grandDescent) + 8;
  }
  receiptRule(ctx, y);
  y += 22;

  const isZeroUpfrontCod =
    (d.paymentMode === "COD" || d.collectCreditOnDelivery === true) &&
    D(extra.combinedPaid ?? 0).lte(0) &&
    D(extra.combinedRemaining).gt(0);
  const effectiveCombinedMethod = isZeroUpfrontCod
    ? "الدفع عند الاستلام"
    : extra.combinedPaymentMethod;
  const cardImg = assets.card;
  if (design.showPaymentMethodRow !== false && effectiveCombinedMethod) {
    const normalizedMethod = cleanCodArabic(effectiveCombinedMethod);
    const displayMethod =
      normalizedMethod.trim().toUpperCase() === "CARD"
        ? "بطاقة"
        : normalizedMethod;
    if (isCardPaymentMethod(effectiveCombinedMethod)) {
      ctx.font = "900 22px Cairo, sans-serif";
      const pmLabelW = ctx.measureText("طريقة الدفع:").width;
      const pmValW = ctx.measureText(displayMethod).width;
      const logoW = 66;
      const logoH = 22;
      const logoSpan = cardImg ? logoW + 8 : 0;
      if (pmLabelW + logoSpan + pmValW <= W - PAD * 2 - 12) {
        ctx.textAlign = "right";
        ctx.fillText("طريقة الدفع:", W - PAD, y);
        ctx.textAlign = "left";
        if (cardImg) {
          ctx.drawImage(cardImg, PAD, y - 18, logoW, logoH);
          ctx.fillText(displayMethod, PAD + logoW + 8, y);
        } else {
          ctx.fillText(displayMethod, PAD, y);
        }
        y += 30;
      } else {
        ctx.textAlign = "right";
        ctx.fillText("طريقة الدفع:", W - PAD, y);
        y += 30;
        if (cardImg) {
          ctx.drawImage(cardImg, PAD, y - 18, logoW, logoH);
        }
        const methodLines = receiptTextLines(ctx, displayMethod, W - PAD * 2 - logoSpan);
        ctx.textAlign = "left";
        methodLines.forEach((line, idx) => {
          ctx.fillText(line, PAD + logoSpan, y + idx * 30);
        });
        y += Math.max(methodLines.length, 1) * 30 + 4;
      }
    } else {
      totRow("طريقة الدفع:", displayMethod, true);
    }
  }
  if (
    design.showPaymentMethodRow !== false &&
    extra.combinedPaymentLegs &&
    extra.combinedPaymentLegs.length > 1
  ) {
    for (const leg of extra.combinedPaymentLegs) {
      const legMethodAr = cleanCodArabic(leg.method);
      const legLabel = `  • ${legMethodAr}${leg.reference ? ` (${leg.reference})` : ""}:`;
      if (isCardPaymentMethod(leg.method) && cardImg) {
        const logoW = 54;
        const logoH = 18;
        const amtText = fmt(leg.amount);
        ctx.font = "800 22px Cairo, sans-serif";
        const amtW = ctx.measureText(amtText).width;
        const maxLabelW = Math.max(120, W - PAD * 2 - logoW - 14 - amtW);
        ctx.font = "700 20px Cairo, sans-serif";
        const labelLines = receiptTextLines(ctx, legLabel, maxLabelW);
        ctx.textAlign = "right";
        labelLines.forEach((line, idx) => {
          ctx.fillText(line, W - PAD - logoW - 6, y + idx * 26);
        });
        ctx.drawImage(cardImg, W - PAD - logoW, y - 16, logoW, logoH);
        ctx.font = "800 22px Cairo, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(amtText, PAD, y);
        y += Math.max(labelLines.length * 26, 30);
      } else {
        totRow(legLabel, fmt(leg.amount));
      }
    }
  }
  if (
    design.showPaidRow !== false &&
    extra.combinedPaid != null &&
    (d.paid != null || extra.hasExtraCharges)
  )
    totRow("المدفوع:", fmt(extra.combinedPaid), true);
  const heldOrCounterFeeD = !facts.dead
    ? d.heldDeliveryFee != null
      ? D(d.heldDeliveryFee).clamp(0, Infinity)
      : d.delivery?.feeCollection === "COUNTER"
        ? D(d.delivery.fee ?? 0).clamp(0, Infinity)
        : D(0)
    : D(0);
  if (heldOrCounterFeeD.gt(0)) {
    const goodsPaidD = D(extra.combinedPaid ?? 0);
    const totalWithDelivery = goodsPaidD.plus(heldOrCounterFeeD);
    totRow(
      "أجرة التوصيل (مدفوعة الآن للمندوب):",
      `${fmt(heldOrCounterFeeD.toFixed(2))} د.ع`,
      true,
    );
    totRow(
      "إجمالي المقبوض الآن (مواد + توصيل):",
      `${fmt(totalWithDelivery.toFixed(2))} د.ع`,
      true,
    );
    ctx.font = "600 17px Cairo, sans-serif";
    ctx.textAlign = "right";
    ctx.fillStyle = "#333";
    for (const noteLine of receiptTextLines(
      ctx,
      "ملاحظة: أجرة التوصيل تمرير للمندوب وليست ضمن مبيعات المكتبة",
      W - PAD * 2,
    )) {
      ctx.fillText(noteLine, W - PAD, y);
      y += 22;
    }
    ctx.fillStyle = "#000";
    y += 2;
  }
  if (d.change != null) totRow("الباقي:", fmt(d.change), true);
  if (moneyInput(d.heldDeposits).gt(0))
    totRow("عربون محتجز:", fmt(d.heldDeposits), true);
  const isCodMode = d.paymentMode === "COD" || d.collectCreditOnDelivery === true;
  const hasActiveDelivery = Boolean(!facts.dead && d.delivery);
  if (D(extra.combinedRemaining).gt(0)) {
    if (isCodMode && hasActiveDelivery) {
      drawWidePair("متبقي الفاتورة (قبل التوصيل):", `${fmt(extra.combinedRemaining)} د.ع`, "800 20px Cairo, sans-serif", 24);
    } else {
      y += 4;
      receiptRule(ctx, y, true);
      y += 28;
      const creditLabel = isCodMode
        ? "المطلوب عند الاستلام:"
        : "متبقٍّ (آجل):";
      drawWidePair(creditLabel, `${fmt(extra.combinedRemaining)} د.ع`, "900 25px Cairo, sans-serif", 28);
    }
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
      drawCenteredWrapped(`العروض: ${ps.offerNames.join(" • ")}`, "800 18px Cairo, sans-serif", 24);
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

  // ٨/٨ — كتلة التوصيل: إفصاحٌ للزبون (الجهة/الأجرة/مَن يقبض/المطلوب عند الاستلام).
  if (d.delivery) {
    const dl = d.delivery;
    const fee = D(dl.fee || 0);
    const shop = dl.feeCollection === "SHOP";
    y += 4;
    receiptRule(ctx, y, true);
    y += 28;
    ctx.font = "800 22px Cairo, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("التوصيل", W / 2, y);
    y += 26;
    totRow("جهة التوصيل:", dl.partyName, true);
    const deliveryAddr =
      dl.address?.trim() ||
      (design.showCustomerAddress !== false ? d.customerAddress?.trim() : "");
    if (deliveryAddr) totRow("العنوان:", deliveryAddr);
    const who =
      dl.feeCollection === "COUNTER"
        ? "مقبوضة الآن"
        : shop
          ? "على المكتبة"
          : "يقبضها المندوب";
    totRow(
      "أجرة التوصيل:",
      shop
        ? "مجاناً — على المكتبة"
        : `${fmt(fee.toFixed(2))}${facts.dead ? "" : ` (${who})`}`,
      true,
    );

    const remainingInvoice = D(extra.combinedCourierDue);
    const hasCredit =
      !facts.dead &&
      d.paymentMode === "CREDIT" &&
      d.collectCreditOnDelivery !== true &&
      D(extra.combinedRemaining).gt(0);
    const courierFee = dl.feeCollection === "COURIER" ? fee : D(0);
    const totalToCollect = remainingInvoice.plus(courierFee);

    if (!facts.dead) {
      y += 4;
      if (totalToCollect.isZero()) {
        drawWidePair(
          hasCredit ? "حساب آجل — لا يُقبض شيء:" : "المطلوب من الزبون:",
          hasCredit ? "0 د.ع" : "0 د.ع (مدفوع بالكامل)",
          "900 23px Cairo, sans-serif",
          32,
        );
      } else if (remainingInvoice.isZero() && courierFee.gt(0)) {
        drawWidePair(
          "يدفع الزبون (أجرة التوصيل فقط):",
          `${fmt(courierFee.toFixed(2))} د.ع`,
          "900 23px Cairo, sans-serif",
          28,
        );
        drawCenteredWrapped(
          hasCredit
            ? "رصيد البضاعة آجل؛ لا يحصله المندوب"
            : extra.hasExtraCharges
              ? "الفاتورة مدفوعة مسبقاً بالكامل"
              : "البضاعة مدفوعة مسبقاً بالكامل",
          "700 17px Cairo, sans-serif",
          26,
        );
      } else if (courierFee.gt(0)) {
        y += 8;
        const boxTop = y - 21;
        drawWidePair(
          "المطلوب عند الاستلام شاملاً التوصيل:",
          `${fmt(totalToCollect.toFixed(2))} د.ع`,
          "900 23px Cairo, sans-serif",
          28,
        );
        const boxHeight = y - boxTop - 15;
        const bx = PAD - 4;
        const bw = W - (PAD - 4) * 2;
        const bh = Math.max(34, boxHeight);
        ctx.save();
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(bx, boxTop);
        ctx.lineTo(bx + bw, boxTop);
        ctx.lineTo(bx + bw, boxTop + bh);
        ctx.lineTo(bx, boxTop + bh);
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
        y += 6;
        drawCenteredWrapped(
          `(متبقي الفاتورة: ${fmt(remainingInvoice.toFixed(2))} + أجرة التوصيل: ${fmt(courierFee.toFixed(2))})`,
          "700 16px Cairo, sans-serif",
          22,
        );
      } else {
        drawWidePair(
          "المطلوب قبضه عند الاستلام:",
          `${fmt(remainingInvoice.toFixed(2))} د.ع`,
          "900 23px Cairo, sans-serif",
          28,
        );
      }
      if (hasCredit && courierFee.isZero()) {
        drawCenteredWrapped(
          "رصيد البضاعة آجل؛ لا يحصله المندوب",
          "700 17px Cairo, sans-serif",
          26,
        );
      }
    }
  }

  return y;
}
