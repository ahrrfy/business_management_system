import { CO, RECEIPT_PHONES } from "./brand";
import type { ReceiptBrowserData } from "./printTemplates";
import type { ReceiptAssets } from "./receiptLayoutAssets";
import {
  RECEIPT_PAD as PAD,
  resolveReceiptDotsWidth,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import { receiptStorefrontModel } from "./receiptStorefront";
import { getActivePrintDesign } from "./printDesignStore";
import { RICH_FLOW_BLOCK_KINDS } from "./customPrintBlocksHtml";
import {
  defaultPrintDesignConfig,
  evaluatePrintCondition,
  resolvePrintTemplateVars,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";

/** Compact ~17.5mm (140px) storefront QR + 2-column compact contacts grid + live Print Studio blocks & stamps. */
export function drawReceiptFooter(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  const defDesign = defaultPrintDesignConfig().thermal80;
  const tplCtx: PrintTemplateContext = {
    invoiceNumber: data.receiptNumber,
    date: data.date,
    time: data.time,
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    cashierName: data.cashierName,
    shiftId: data.shiftId,
    total: String(data.total ?? ""),
    itemCount: data.items.length,
    hasDiscount: Number(data.discount ?? 0) > 0,
    hasDelivery: Boolean(data.delivery),
    isCredit: Number(data.remainingAmount ?? data.credit ?? 0) > 0,
    numericTotal: Number(data.total ?? 0) || 0,
  };

  let y = top + 2;
  receiptRule(ctx, y);
  const store = receiptStorefrontModel();
  const qrSize = W <= 384 ? 112 : 140;

  const centeredIn = (
    text: string,
    font: string,
    lineHeight: number,
    centerX: number,
    maxW: number,
    yPos: number,
  ): number => {
    if (!text) return yPos;
    ctx.font = font;
    ctx.textAlign = "center";
    let curY = yPos;
    for (const line of receiptTextLines(ctx, text, maxW)) {
      ctx.fillText(line, centerX, curY);
      curY += lineHeight;
    }
    return curY;
  };

  const footerHeadline =
    design.footerNote && design.footerNote !== defDesign.footerNote
      ? resolvePrintTemplateVars(design.footerNote, tplCtx)
      : "شكراً لتسوقكم معنا";
  const qrCaptionText =
    design.qrCaption && design.qrCaption !== defDesign.qrCaption
      ? resolvePrintTemplateVars(design.qrCaption, tplCtx)
      : "امسح الرمز للتسوق عبر متجرنا الإلكتروني";
  const addressText =
    design.showAddress
      ? design.customAddressText?.trim()
        ? resolvePrintTemplateVars(design.customAddressText, tplCtx)
        : CO.address
      : "";

  const qrBlock = design.blocks.find((b) => b.kind === "qr_verify");
  const showQrBlock = !qrBlock || (qrBlock.visible && evaluatePrintCondition(qrBlock.condition, tplCtx));

  if (showQrBlock && assets.storefront) {
    const blockTop = y + 6;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(assets.storefront, PAD, blockTop, qrSize, qrSize);
    ctx.restore();

    const colLeft = PAD + qrSize + 12;
    const colW = W - PAD - colLeft;
    const colCenter = colLeft + colW / 2;
    let textY = blockTop + 22;
    textY = centeredIn(footerHeadline, "800 18px Cairo, sans-serif", 21, colCenter, colW, textY);
    textY = centeredIn(qrCaptionText, "800 15px Cairo, sans-serif", 19, colCenter, colW, textY);
    textY = centeredIn(store.displayUrl, "800 16px Cairo, sans-serif", 19, colCenter, colW, textY);
    if (addressText) {
      textY = centeredIn(addressText, "700 15px Cairo, sans-serif", 18, colCenter, colW, textY);
    }
    y = Math.max(blockTop + qrSize, textY - 12) + 18;
  } else {
    y += 18;
    const fullW = W - PAD * 2;
    y = centeredIn(footerHeadline, "800 18px Cairo, sans-serif", 20, W / 2, fullW, y);
    if (showQrBlock) {
      y = centeredIn(qrCaptionText, "800 15px Cairo, sans-serif", 18, W / 2, fullW, y);
      y = centeredIn(store.displayUrl, "800 16px Cairo, sans-serif", 18, W / 2, fullW, y);
    }
    if (addressText) {
      y = centeredIn(addressText, "700 15px Cairo, sans-serif", 18, W / 2, fullW, y);
    }
  }

  // أرقام هواتف الفروع والأقسام في شبكة متراصة ثنائية الأعمدة
  const fullW = W - PAD * 2;
  if (design.showPhones && design.customPhonesText?.trim()) {
    y = centeredIn(
      resolvePrintTemplateVars(design.customPhonesText, tplCtx),
      "800 15px Cairo, sans-serif",
      19,
      W / 2,
      fullW,
      y,
    );
  } else if (design.showPhones && RECEIPT_PHONES.length > 0) {
    const colGap = 16;
    const colW = (W - PAD * 2 - colGap) / 2;
    for (let index = 0; index < RECEIPT_PHONES.length; index += 2) {
      const contacts = RECEIPT_PHONES.slice(index, index + 2);
      const measured = contacts.map((contact) => {
        ctx.font = "700 14px Cairo, sans-serif";
        const labelW = ctx.measureText(contact.l).width;
        const labelLines = receiptTextLines(ctx, contact.l, colW);
        ctx.font = "900 15px Cairo, sans-serif";
        const numW = ctx.measureText(contact.n).width;
        const numLines = receiptTextLines(ctx, contact.n, colW);
        const fitsInline =
          labelLines.length === 1 &&
          numLines.length === 1 &&
          labelW + numW + 8 <= colW;
        return { contact, labelLines, numLines, fitsInline };
      });

      if (measured.every((m) => m.fitsInline)) {
        measured.forEach(({ contact }, column) => {
          const colLeft = column === 0 ? W - PAD - colW : PAD;
          const colRight = colLeft + colW;
          ctx.font = "700 14px Cairo, sans-serif";
          ctx.textAlign = "right";
          ctx.fillText(contact.l, colRight, y);
          ctx.font = "900 15px Cairo, sans-serif";
          ctx.textAlign = "left";
          ctx.fillText(contact.n, colLeft, y);
        });
        y += 19;
      } else {
        const labelH = Math.max(...measured.map((m) => m.labelLines.length), 1) * 16;
        const numOffset = Math.max(labelH + 3, 18);
        const numH = Math.max(...measured.map((m) => m.numLines.length), 1) * 18;
        measured.forEach(({ labelLines, numLines }, column) => {
          const colLeft = column === 0 ? W - PAD - colW : PAD;
          const center = colLeft + colW / 2;
          ctx.textAlign = "center";
          ctx.font = "700 14px Cairo, sans-serif";
          labelLines.forEach((line, li) => ctx.fillText(line, center, y + li * 16));
          ctx.font = "900 15px Cairo, sans-serif";
          numLines.forEach((line, ni) =>
            ctx.fillText(line, center, y + numOffset + ni * 18),
          );
        });
        y += numOffset + numH;
      }
    }
  }

  // كتل المحتوى المخصصة من استوديو المطبوعات (عروض، شروط، كوبون، ملاحظات، ساعات العمل)
  const richBlocks = design.blocks.filter(
    (b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, tplCtx),
  );
  for (const blk of richBlocks) {
    if (blk.kind === "custom_divider") {
      receiptRule(ctx, y + 4, blk.dividerTop === "dashed");
      y += 14;
      continue;
    }
    const title = blk.title ? resolvePrintTemplateVars(blk.title, tplCtx) : "";
    const bodyText = blk.text ? resolvePrintTemplateVars(blk.text, tplCtx) : "";
    const kvLines = (blk.rows ?? [])
      .filter((r) => r.label.trim() || r.value.trim())
      .map((r) => `${resolvePrintTemplateVars(r.label, tplCtx)}: ${resolvePrintTemplateVars(r.value, tplCtx)}`);
    const linesToDraw = [title, bodyText, ...kvLines].filter((s) => s.trim().length > 0);
    if (linesToDraw.length === 0) continue;

    const boxTop = y + 4;
    let innerY = boxTop + 20;
    const innerW = fullW - 20;
    if (title) {
      innerY = centeredIn(title, "900 16px Cairo, sans-serif", 20, W / 2, innerW, innerY);
    }
    if (bodyText) {
      innerY = centeredIn(bodyText, "700 14px Cairo, sans-serif", 18, W / 2, innerW, innerY);
    }
    for (const kv of kvLines) {
      innerY = centeredIn(kv, "800 14px Cairo, sans-serif", 18, W / 2, innerW, innerY);
    }
    const boxBottom = innerY - 4;
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = blk.kind === "coupon_box" ? 2 : 1.5;
    if (blk.kind === "coupon_box") {
      ctx.setLineDash([6, 4]);
    }
    ctx.strokeRect(PAD + 2, boxTop, fullW - 4, Math.max(24, boxBottom - boxTop));
    ctx.restore();
    y = boxBottom + 12;
  }

  receiptRule(ctx, y - 5, true);
  y += 12;
  if (design.returnPolicyText && design.returnPolicyText !== defDesign.returnPolicyText) {
    y = centeredIn(
      resolvePrintTemplateVars(design.returnPolicyText, tplCtx),
      "800 15px Cairo, sans-serif",
      18,
      W / 2,
      fullW,
      y,
    );
  } else {
    y = centeredIn(
      "نعتذر عن قبول الاسترجاع — والاستبدال متاح",
      "800 15px Cairo, sans-serif",
      18,
      W / 2,
      fullW,
      y,
    );
    y = centeredIn(
      "خلال 48 ساعة بشرط سلامة المنتج بـ100%",
      "800 15px Cairo, sans-serif",
      18,
      W / 2,
      fullW,
      y,
    );
  }

  if (data.bounceBackCoupon) {
    const coupon = data.bounceBackCoupon;
    receiptRule(ctx, y - 4, true);
    y += 18;
    y = centeredIn(coupon.headline, "900 18px Cairo, sans-serif", 21, W / 2, fullW, y);
    y = centeredIn(`خصم ${coupon.discountText}`, "900 20px Cairo, sans-serif", 23, W / 2, fullW, y);
    y = centeredIn(coupon.code, "900 20px Cairo, sans-serif", 23, W / 2, fullW, y);
    if (coupon.minSpendText)
      y = centeredIn(coupon.minSpendText, "800 16px Cairo, sans-serif", 19, W / 2, fullW, y);
    y = centeredIn(coupon.validToText, "800 16px Cairo, sans-serif", 19, W / 2, fullW, y);
    y = centeredIn(
      "احتفظ بهذه القسيمة وقدّمها للكاشير في زيارتك القادمة",
      "700 15px Cairo, sans-serif",
      18,
      W / 2,
      fullW,
      y,
    );
  }

  // عناصر الأختام والنصوص الحرة 2D على الإيصال الحراري الصامت
  const visibleFloats = (design.floatingElements ?? []).filter(
    (el) => el.type === "stamp" || el.type === "text" || el.type === "badge",
  );
  for (const el of visibleFloats) {
    const label = resolvePrintTemplateVars(el.text || "", tplCtx).trim();
    if (!label) continue;
    const scaleX = W / (design.paperWidthMm === 58 ? 268 : 368);
    const boxW = Math.min(fullW - 12, Math.max(80, el.widthPx * scaleX));
    const boxH = Math.max(30, el.heightPx * scaleX);
    const cx = Math.min(W - PAD - 20, Math.max(PAD + 20, (el.xPct / 100) * W + boxW / 2));
    const cy = Math.min(Math.max(40, el.yPx * scaleX), Math.max(40, y - 24));
    ctx.save();
    ctx.translate(cx, cy);
    if (el.rotation) {
      ctx.rotate((el.rotation * Math.PI) / 180);
    }
    const rawOpacity =
      typeof el.opacity === "number" ? (el.opacity > 1 ? el.opacity / 100 : el.opacity) : 0.35;
    ctx.globalAlpha = Math.max(0.05, Math.min(1, rawOpacity));
    ctx.strokeStyle = "#000";
    ctx.fillStyle = "#000";
    if (el.type === "stamp" || el.type === "badge") {
      ctx.lineWidth = el.type === "stamp" ? 3 : 2;
      ctx.strokeRect(-boxW / 2, -boxH / 2, boxW, boxH);
    }
    ctx.font = `900 ${Math.round(Math.max(14, (el.fontSize || 13) * 1.35))}px Cairo, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, 0, 0, boxW - 10);
    ctx.restore();
  }

  return y - 6;
}
