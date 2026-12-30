import { CO, RECEIPT_PHONES } from "./brand";
import type { ReceiptBrowserData } from "./printTemplates";
import {
  buildReceiptTemplateContext,
  type ReceiptAssets,
} from "./receiptLayoutAssets";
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
  evaluatePrintCondition,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  type PrintCanvasBlock,
  type PrintFloatingElement,
  type PrintFontFamily,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";

/** تحويل حجم QR بالمليمتر إلى نقاط حرارية (8 نقطة/مم) ضمن حدود آمنة لتخطيط العمودين. */
export function resolveThermalQrDots(qrSizeMm: number | undefined, W: number): number {
  const defaultQrMm = W <= 384 ? 14 : 17.5;
  // القيمة الافتراضية الموروثة 32مم في thermal80 تمثل الحجم قبل ضغط التذييل المدمج (17.5مم = 140px).
  const mm =
    typeof qrSizeMm === "number" && Number.isFinite(qrSizeMm) && qrSizeMm > 0 && qrSizeMm !== 32
      ? qrSizeMm
      : defaultQrMm;
  const rawDots = Math.round(mm * 8);
  const maxDots = W <= 384 ? 144 : 192;
  return Math.max(96, Math.min(maxDots, rawDots));
}

function drawCenteredLinesIn(
  ctx: CanvasRenderingContext2D,
  text: string,
  font: string,
  lineHeight: number,
  centerX: number,
  maxW: number,
  yPos: number,
): number {
  if (!text) return yPos;
  ctx.font = font;
  ctx.textAlign = "center";
  let curY = yPos;
  for (const line of receiptTextLines(ctx, text, maxW)) {
    ctx.fillText(line, centerX, curY);
    curY += lineHeight;
  }
  return curY;
}

export function drawReceiptRichFlowBlock(
  ctx: CanvasRenderingContext2D,
  blk: PrintCanvasBlock,
  design: PrintSurfaceDesign,
  tplCtx: PrintTemplateContext,
  W: number,
  top: number,
): number {
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const fullW = W - PAD * 2;
  let y = top;
  if (blk.kind === "custom_divider") {
    receiptRule(ctx, y + 4, blk.dividerTop === "dashed");
    return y + 18;
  }
  if (blk.kind === "signatures" || blk.kind === "signature_strip") {
    const sigLabels =
      design.signatureLabels.length >= 1
        ? design.signatureLabels.slice(0, 3)
        : ["توقيع المستلم", "المبيعات / المحاسب"];
    receiptRule(ctx, y + 2, true);
    y += 28;
    ctx.font = `700 16px ${fontStack}`;
    ctx.textAlign = "center";
    const colW = fullW / sigLabels.length;
    sigLabels.forEach((lbl, idx) => {
      const colLeft = PAD + idx * colW;
      ctx.fillText(lbl, colLeft + colW / 2, y, colW - 8);
    });
    y += 18;
    sigLabels.forEach((_, idx) => {
      const colLeft = PAD + idx * colW;
      ctx.fillRect(colLeft + 10, y, Math.max(24, colW - 20), 2);
    });
    return y + 22;
  }

  const title = blk.title ? resolvePrintTemplateVars(blk.title, tplCtx) : "";
  const bodyText = blk.text ? resolvePrintTemplateVars(blk.text, tplCtx) : "";
  const kvLines = (blk.rows ?? [])
    .filter((r) => r.label.trim() || r.value.trim())
    .map((r) => `${resolvePrintTemplateVars(r.label, tplCtx)}: ${resolvePrintTemplateVars(r.value, tplCtx)}`);
  const linesToDraw = [title, bodyText, ...kvLines].filter((s) => s.trim().length > 0);
  if (linesToDraw.length === 0) return y;

  const boxTop = y + 4;
  let innerY = boxTop + 20;
  const innerW = fullW - 20;
  if (title) {
    innerY = drawCenteredLinesIn(ctx, title, `900 16px ${fontStack}`, 20, W / 2, innerW, innerY);
  }
  if (bodyText) {
    innerY = drawCenteredLinesIn(ctx, bodyText, `700 14px ${fontStack}`, 18, W / 2, innerW, innerY);
  }
  for (const kv of kvLines) {
    innerY = drawCenteredLinesIn(ctx, kv, `800 14px ${fontStack}`, 18, W / 2, innerW, innerY);
  }
  const boxBottom = innerY - 4;
  const bx = PAD + 2;
  const bw = fullW - 4;
  const bh = Math.max(24, boxBottom - boxTop);
  ctx.save();
  ctx.strokeStyle = "#000";
  ctx.lineWidth = blk.kind === "coupon_box" ? 2 : 1.5;
  if (blk.kind === "coupon_box") {
    ctx.setLineDash([6, 4]);
  }
  if (typeof ctx.strokeRect === "function") {
    ctx.strokeRect(bx, boxTop, bw, bh);
  } else {
    ctx.beginPath();
    ctx.moveTo(bx, boxTop);
    ctx.lineTo(bx + bw, boxTop);
    ctx.lineTo(bx + bw, boxTop + bh);
    ctx.lineTo(bx, boxTop + bh);
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
  return boxBottom + 20;
}

export function drawReceiptQrAndContactsSection(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
  opts: { showQrBlock: boolean; showFooterContacts: boolean },
): number {
  const { showQrBlock, showFooterContacts } = opts;
  if (!showQrBlock && !showFooterContacts && !data.bounceBackCoupon) {
    return top;
  }
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  const tplCtx = buildReceiptTemplateContext(data);

  let y = top + 2;
  receiptRule(ctx, y);
  const store = receiptStorefrontModel();
  const qrSize = resolveThermalQrDots(design.qrSizeMm, W);

  const centeredIn = (
    text: string,
    font: string,
    lineHeight: number,
    centerX: number,
    maxW: number,
    yPos: number,
  ): number => drawCenteredLinesIn(ctx, text, font, lineHeight, centerX, maxW, yPos);

  const footerHeadline = resolvePrintTemplateVars(
    design.footerNote.trim() || "شكراً لتعاملكم مع مكتبة ومطبعة العربية",
    tplCtx,
  );
  const qrCaptionText = resolvePrintTemplateVars(
    design.qrCaption.trim() || "امسح الرمز للتسوق عبر متجرنا الإلكتروني",
    tplCtx,
  );
  const addressText =
    design.showAddress
      ? design.customAddressText?.trim()
        ? resolvePrintTemplateVars(design.customAddressText, tplCtx)
        : CO.address
      : "";
  const socialText =
    design.showSocialHandle && design.socialHandle?.trim()
      ? resolvePrintTemplateVars(design.socialHandle.trim(), tplCtx)
      : "";
  const returnPolicyText = design.returnPolicyText.trim()
    ? resolvePrintTemplateVars(design.returnPolicyText.trim(), tplCtx)
    : "";

  if (showQrBlock && assets.storefront) {
    const blockTop = y + 6;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(assets.storefront, PAD, blockTop, qrSize, qrSize);
    ctx.restore();

    const colLeft = PAD + qrSize + 12;
    const colW = W - PAD - colLeft;
    const colCenter = colLeft + colW / 2;
    let textY = blockTop + 20;
    if (showFooterContacts) {
      textY = centeredIn(footerHeadline, `800 17px ${fontStack}`, 20, colCenter, colW, textY);
    }
    textY = centeredIn(qrCaptionText, `800 14px ${fontStack}`, 18, colCenter, colW, textY);
    textY = centeredIn(`\u2066${store.displayUrl}\u2069`, `800 15px ${fontStack}`, 18, colCenter, colW, textY);
    if (showFooterContacts && addressText) {
      textY = centeredIn(addressText, `700 14px ${fontStack}`, 17, colCenter, colW, textY);
    }
    if (showFooterContacts && socialText) {
      textY = centeredIn(`\u2066${socialText}\u2069`, `800 14px ${fontStack}`, 17, colCenter, colW, textY);
    }
    y = Math.max(blockTop + qrSize, textY - 12) + 18;
  } else {
    y += 18;
    const fullW = W - PAD * 2;
    if (showFooterContacts) {
      y = centeredIn(footerHeadline, `800 18px ${fontStack}`, 20, W / 2, fullW, y);
    }
    if (showQrBlock) {
      y = centeredIn(qrCaptionText, `800 15px ${fontStack}`, 18, W / 2, fullW, y);
      y = centeredIn(`\u2066${store.displayUrl}\u2069`, `800 16px ${fontStack}`, 18, W / 2, fullW, y);
    }
    if (showFooterContacts && addressText) {
      y = centeredIn(addressText, `700 15px ${fontStack}`, 18, W / 2, fullW, y);
    }
    if (showFooterContacts && socialText) {
      y = centeredIn(`\u2066${socialText}\u2069`, `800 14px ${fontStack}`, 17, W / 2, fullW, y);
    }
  }

  // أرقام هواتف الفروع والأقسام في شبكة متراصة ثنائية الأعمدة (والرقم الفردي الأخير يتوسّط العرض)
  const fullW = W - PAD * 2;
  if (showFooterContacts && design.showPhones && design.customPhonesText?.trim()) {
    y = centeredIn(
      `\u2066${resolvePrintTemplateVars(design.customPhonesText, tplCtx)}\u2069`,
      `800 15px ${fontStack}`,
      19,
      W / 2,
      fullW,
      y,
    );
  } else if (showFooterContacts && design.showPhones && RECEIPT_PHONES.length > 0) {
    const colGap = 16;
    const colW = (W - PAD * 2 - colGap) / 2;
    for (let index = 0; index < RECEIPT_PHONES.length; index += 2) {
      const contacts = RECEIPT_PHONES.slice(index, index + 2);
      if (contacts.length === 1) {
        const contact = contacts[0]!;
        const isoNum = `\u2066${contact.n}\u2069`;
        const inline = `${contact.l}: ${isoNum}`;
        ctx.font = `800 15px ${fontStack}`;
        if (ctx.measureText(inline).width <= fullW) {
          ctx.textAlign = "center";
          ctx.fillText(inline, W / 2, y);
          y += 19;
        } else {
          y = centeredIn(contact.l, `700 14px ${fontStack}`, 16, W / 2, fullW, y);
          y = centeredIn(isoNum, `900 15px ${fontStack}`, 18, W / 2, fullW, y);
        }
        continue;
      }
      const measured = contacts.map((contact) => {
        const isoNum = `\u2066${contact.n}\u2069`;
        ctx.font = `700 14px ${fontStack}`;
        const labelW = ctx.measureText(contact.l).width;
        const labelLines = receiptTextLines(ctx, contact.l, colW);
        ctx.font = `900 15px ${fontStack}`;
        const numW = ctx.measureText(isoNum).width;
        const numLines = receiptTextLines(ctx, isoNum, colW);
        const fitsInline =
          labelLines.length === 1 &&
          numLines.length === 1 &&
          labelW + numW + 8 <= colW;
        return { contact, isoNum, labelLines, numLines, fitsInline };
      });

      if (measured.every((m) => m.fitsInline)) {
        measured.forEach(({ contact, isoNum }, column) => {
          const colLeft = column === 0 ? W - PAD - colW : PAD;
          const colRight = colLeft + colW;
          ctx.font = `700 14px ${fontStack}`;
          ctx.textAlign = "right";
          ctx.fillText(contact.l, colRight, y);
          ctx.font = `900 15px ${fontStack}`;
          ctx.textAlign = "left";
          ctx.fillText(isoNum, colLeft, y);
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
          ctx.font = `700 14px ${fontStack}`;
          labelLines.forEach((line, li) => ctx.fillText(line, center, y + li * 16));
          ctx.font = `900 15px ${fontStack}`;
          numLines.forEach((line, ni) =>
            ctx.fillText(line, center, y + numOffset + ni * 18),
          );
        });
        y += numOffset + numH;
      }
    }
  }

  if (showFooterContacts && returnPolicyText) {
    receiptRule(ctx, y - 5, true);
    y += 12;
    y = centeredIn(returnPolicyText, `800 15px ${fontStack}`, 18, W / 2, fullW, y);
  }

  if (showFooterContacts && data.bounceBackCoupon) {
    const coupon = data.bounceBackCoupon;
    receiptRule(ctx, y - 4, true);
    y += 18;
    y = centeredIn(coupon.headline, `900 18px ${fontStack}`, 21, W / 2, fullW, y);
    y = centeredIn(`خصم ${coupon.discountText}`, `900 20px ${fontStack}`, 23, W / 2, fullW, y);
    y = centeredIn(coupon.code, `900 20px ${fontStack}`, 23, W / 2, fullW, y);
    if (coupon.minSpendText)
      y = centeredIn(coupon.minSpendText, `800 16px ${fontStack}`, 19, W / 2, fullW, y);
    y = centeredIn(coupon.validToText, `800 16px ${fontStack}`, 19, W / 2, fullW, y);
    y = centeredIn(
      "احتفظ بهذه القسيمة وقدّمها للكاشير في زيارتك القادمة",
      `700 15px ${fontStack}`,
      18,
      W / 2,
      fullW,
      y,
    );
  }

  return y;
}

/** Compact storefront QR + 2-column compact contacts grid + live Print Studio blocks & stamps. */
export function drawReceiptFooter(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  const tplCtx = buildReceiptTemplateContext(data);

  const qrBlock = design.blocks.find((b) => b.kind === "qr_verify");
  const showQrBlock = !qrBlock || (qrBlock.visible && evaluatePrintCondition(qrBlock.condition, tplCtx));
  const footerBlk = design.blocks.find((b) => b.kind === "footer_contacts");
  const showFooterContacts =
    !footerBlk || (footerBlk.visible && evaluatePrintCondition(footerBlk.condition, tplCtx));

  let y = drawReceiptQrAndContactsSection(ctx, data, assets, top, {
    showQrBlock,
    showFooterContacts,
  });

  const richBlocks = design.blocks.filter(
    (b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, tplCtx),
  );
  for (const blk of richBlocks) {
    y = drawReceiptRichFlowBlock(ctx, blk, design, tplCtx, W, y);
  }

  return drawFloatingElementsOnCanvas(
    ctx,
    design.floatingElements,
    assets.floatingImages,
    tplCtx,
    W,
    design.paperWidthMm,
    y - 6,
    design.fontFamily,
  );
}

/** رسم عناصر الطبقة الحرة 2D (صور/تواقيع، QR، باركود، أختام، شارات، صناديق، خطوط، نصوص) على أي راسم حراري نقطي. */
export function drawFloatingElementsOnCanvas(
  ctx: CanvasRenderingContext2D,
  elements: PrintFloatingElement[] | undefined,
  floatingImages: Record<string, HTMLImageElement> | undefined,
  tplCtx: PrintTemplateContext,
  W: number,
  paperWidthMm: number,
  baseBottomY: number,
  fontFamily?: PrintFontFamily,
): number {
  const fontStack =
    resolvePrintFontStack(fontFamily ?? getActivePrintDesign().thermal80.fontFamily) ||
    '"Cairo", sans-serif';
  const visibleFloats = elements ?? [];
  let maxFloatBottom = baseBottomY;
  const fullW = W - PAD * 2;
  const scaleX = W / (paperWidthMm === 58 ? 268 : 368);
  for (const el of visibleFloats) {
    const label = resolvePrintTemplateVars(el.text || el.label || "", tplCtx).trim();
    const floatImg = floatingImages?.[el.id] ?? null;
    if (
      (el.type === "stamp" || el.type === "text" || el.type === "badge") &&
      !label
    ) {
      continue;
    }
    if (el.type === "image" && !floatImg) continue;

    const minW = el.type === "qr" || el.type === "image" ? 36 : 60;
    const minH = el.type === "line" ? 4 : 26;
    const boxW = Math.min(fullW - 4, Math.max(minW, Math.round(el.widthPx * scaleX)));
    const boxH = Math.max(minH, Math.round(el.heightPx * scaleX));
    const leftEdge = Math.min(
      W - PAD - boxW,
      Math.max(PAD, Math.round((el.xPct / 100) * W)),
    );
    const topEdge = Math.max(8, Math.round(el.yPx * scaleX));
    const cx = leftEdge + boxW / 2;
    const cy = topEdge + boxH / 2;
    maxFloatBottom = Math.max(maxFloatBottom, topEdge + boxH + 6);

    ctx.save();
    ctx.translate(cx, cy);
    if (el.rotation) {
      ctx.rotate((el.rotation * Math.PI) / 180);
    }
    const rawOpacity =
      typeof el.opacity === "number" ? (el.opacity > 1 ? el.opacity / 100 : el.opacity) : 1;
    // منع اختفاء الأختام والعناصر الحرة تحت عتبة 1bpp (160) عند الشفافية <= 37%.
    ctx.globalAlpha = rawOpacity <= 0 ? 0 : Math.max(0.5, Math.min(1, rawOpacity));
    ctx.strokeStyle = "#000";
    ctx.fillStyle = "#000";

    if (el.type === "image" && floatImg) {
      const natW = floatImg.naturalWidth || boxW;
      const natH = floatImg.naturalHeight || boxH;
      const fit = Math.min(boxW / natW, boxH / natH);
      const dw = Math.round(natW * fit);
      const dh = Math.round(natH * fit);
      ctx.drawImage(floatImg, -dw / 2, -dh / 2, dw, dh);
    } else if (el.type === "qr") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(-boxW / 2, -boxH / 2, boxW, boxH);
      const hasCaption = Boolean(el.text?.trim());
      const qrBox = Math.max(28, Math.min(boxW - 6, boxH - (hasCaption ? 20 : 6)));
      if (floatImg) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(
          floatImg,
          -qrBox / 2,
          hasCaption ? -boxH / 2 + 3 : -qrBox / 2,
          qrBox,
          qrBox,
        );
      }
      if (hasCaption && label) {
        ctx.fillStyle = "#000";
        ctx.font = `800 12px ${fontStack}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(label, 0, boxH / 2 - 2, boxW - 6);
      }
    } else if (el.type === "barcode") {
      if (floatImg) {
        ctx.fillStyle = "#fff";
        ctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(floatImg, -boxW / 2, -boxH / 2, boxW, boxH);
      } else if (label) {
        ctx.font = `700 15px ${fontStack}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, 0, 0, boxW - 6);
      }
    } else if (el.type === "line") {
      const lw = Math.max(1, Math.round((el.borderWidth ?? 2) * scaleX * 0.75));
      ctx.fillRect(-boxW / 2, -lw / 2, boxW, lw);
    } else if (el.type === "box") {
      ctx.lineWidth = Math.max(1, el.borderWidth ?? 2);
      ctx.strokeRect(-boxW / 2, -boxH / 2, boxW, boxH);
    } else if (el.type === "badge") {
      ctx.fillStyle = "#000";
      ctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);
      ctx.fillStyle = "#fff";
      ctx.font = `900 ${Math.round(Math.max(13, (el.fontSize || 12) * 1.25))}px ${fontStack}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 0, 0, boxW - 10);
    } else {
      if (el.type === "stamp" || (el.borderWidth ?? 0) > 0) {
        ctx.lineWidth = el.type === "stamp" ? 3 : Math.max(1, el.borderWidth ?? 1);
        ctx.strokeRect(-boxW / 2, -boxH / 2, boxW, boxH);
      }
      ctx.font = `900 ${Math.round(Math.max(14, (el.fontSize || 13) * 1.35))}px ${fontStack}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 0, 0, boxW - 10);
    }
    ctx.restore();
  }

  return maxFloatBottom;
}
