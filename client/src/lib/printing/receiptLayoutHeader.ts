import {
  defaultMetaLabels,
  evaluatePrintCondition,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
} from "@shared/printDesignConfig";
import { CO } from "./brand";
import { getActivePrintDesign } from "./printDesignStore";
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

declare module "./printTemplates" {
  interface ReceiptBrowserData {
    customerPhone?: string | null;
    customerAddress?: string | null;
    branchName?: string | null;
  }
}

const normBrandText = (s: string) => s.replace(/\s+/g, " ").trim();

export function drawReceiptBrandHeader(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top = 8,
): number {
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const tplCtx = buildReceiptTemplateContext(data);
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  let y = top;

  const logoSize = design.showLogo ? Math.min(Math.max(design.logoSize, 32), W <= 384 ? 60 : 76) : 0;
  if (design.showLogo && assets.logo) {
    const natW = assets.logo.naturalWidth || logoSize;
    const natH = assets.logo.naturalHeight || logoSize;
    const scale = Math.min(logoSize / natW, logoSize / natH);
    const drawW = Math.round(natW * scale);
    const drawH = Math.round(natH * scale);
    if (design.logoPosition === "top" || design.logoPosition === "center") {
      const drawX = Math.round((W - drawW) / 2);
      ctx.drawImage(assets.logo, drawX, y, drawW, drawH);
      y += drawH + 6;
    } else if (design.logoPosition === "left") {
      const drawX = PAD + Math.round((logoSize - drawW) / 2);
      const drawY = y + Math.round((logoSize - drawH) / 2);
      ctx.drawImage(assets.logo, drawX, drawY, drawW, drawH);
    } else {
      const drawX = W - PAD - logoSize + Math.round((logoSize - drawW) / 2);
      const drawY = y + Math.round((logoSize - drawH) / 2);
      ctx.drawImage(assets.logo, drawX, drawY, drawW, drawH);
    }
  }
  const sideLogoReserve =
    design.showLogo && assets.logo && (design.logoPosition === "right" || design.logoPosition === "left")
      ? logoSize + 10
      : 0;
  const textWidth = W - PAD * 2 - sideLogoReserve;
  const center =
    design.showLogo && assets.logo && design.logoPosition === "left"
      ? PAD + sideLogoReserve + textWidth / 2
      : PAD + textWidth / 2;
  const coNameStr = String(CO.name || "").trim();
  const coShortStr = String(CO.short || "").trim();
  const isCustomDynamicShort =
    Boolean(coShortStr) &&
    coShortStr !== "مكتبة العربية" &&
    !coShortStr.includes("الرؤية");
  const rawPrimaryTitle =
    design.primaryTitle.trim() !== "مكتبة العربية"
      ? design.primaryTitle.trim()
      : isCustomDynamicShort
        ? coShortStr
        : "مكتبة العربية";
  const primaryTitle = resolvePrintTemplateVars(rawPrimaryTitle, tplCtx);
  const rawLegal = design.legalCompanyText?.trim()
    ? resolvePrintTemplateVars(design.legalCompanyText.trim(), tplCtx)
    : coNameStr && coNameStr !== primaryTitle
      ? coNameStr
      : coShortStr && coShortStr !== primaryTitle
        ? coShortStr
        : "";
  const legalCompany =
    design.showLegalCompany && rawLegal && normBrandText(rawLegal) !== normBrandText(primaryTitle)
      ? rawLegal
      : "";
  const rawSubtitle = design.showSubtitle
    ? resolvePrintTemplateVars(design.subtitleText?.trim() || CO.subtitle || "", tplCtx)
    : "";
  const subtitleStr =
    rawSubtitle &&
    normBrandText(rawSubtitle) !== normBrandText(primaryTitle) &&
    (!legalCompany || normBrandText(rawSubtitle) !== normBrandText(legalCompany)) &&
    !normBrandText(primaryTitle).includes(normBrandText(rawSubtitle))
      ? rawSubtitle
      : "";
  const titlePx = Math.min(Math.max(design.primaryTitleSize || 26, 18), 32);
  const legalPx = Math.min(Math.max(design.legalCompanySize || 14, 11), 19);
  const names = [
    {
      text: primaryTitle,
      font: `900 ${titlePx}px ${fontStack}`,
      lineHeight: titlePx + 2,
    },
    ...(legalCompany ? [{ text: legalCompany, font: `700 ${legalPx}px ${fontStack}`, lineHeight: legalPx + 4 }] : []),
    ...(subtitleStr ? [{ text: subtitleStr, font: `700 13px ${fontStack}`, lineHeight: 16 }] : []),
  ];
  let nameY = y;
  ctx.textAlign = "center";
  for (const row of names) {
    if (!row.text) continue;
    ctx.font = row.font;
    for (const line of receiptTextLines(ctx, row.text, textWidth)) {
      nameY += row.lineHeight;
      ctx.fillText(line, center, nameY);
    }
  }
  y =
    Math.max(
      nameY,
      y +
        (design.showLogo &&
        assets.logo &&
        design.logoPosition !== "top" &&
        design.logoPosition !== "center"
          ? logoSize
          : 0),
    ) + 9;
  receiptRule(ctx, y);
  return y + 4;
}

export function drawReceiptDocBarcode(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
  opts?: { addBottomRule?: boolean },
): number {
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  let y = top;
  if (design.showBarcode && assets.barcode) {
    const width = Math.min(assets.barcode.width, W - PAD * 2);
    const barcodeHeight = Math.max(48, Math.min(assets.barcode.height || 48, 72));
    ctx.drawImage(
      assets.barcode.image,
      Math.round((W - width) / 2),
      y,
      width,
      barcodeHeight,
    );
    y += barcodeHeight;
    if (design.showBarcodeText !== false) {
      y += 15;
      ctx.font = `800 15px ${fontStack}`;
      ctx.textAlign = "center";
      ctx.fillText(`\u2066${data.receiptNumber}\u2069`, W / 2, y);
      y += 16;
    } else {
      y += 17;
    }
  } else {
    y += 16;
  }
  if (opts?.addBottomRule) {
    receiptRule(ctx, y - 6);
    y += 14;
  }
  return y;
}

export function drawReceiptRevisionBanner(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  top: number,
): number {
  if (!data.revision) return top;
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  let y = top;
  receiptRule(ctx, y);
  y += 19;
  ctx.textAlign = "right";
  ctx.font = `800 16px ${fontStack}`;
  const revision = data.revision;
  for (const text of [
    `فاتورة معدلة — بديلة عن ${revision.originalReceiptNumber}`,
    `طلبها: ${revision.revisedByName} — ${revision.revisedAt}`,
    revision.approvedByName
      ? `اعتمدها: ${revision.approvedByName}${revision.approvedAt ? ` — ${revision.approvedAt}` : ""}`
      : "",
  ]) {
    for (const line of receiptTextLines(ctx, text)) {
      ctx.fillText(line, W - PAD, y);
      y += 20;
    }
  }
  return y;
}

export function drawReceiptMetaGrid(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  top: number,
  opts?: { addTopLead?: boolean; includeRevision?: boolean },
): number {
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  let y = opts?.addTopLead ? top + 16 : top;

  const meta = (right: string, left = "", strong = false) => {
    ctx.font = `${strong ? "900" : "700"} 18px ${fontStack}`;
    const leftWidth = left ? ctx.measureText(left).width + 14 : 0;
    const remRight = W - PAD * 2 - leftWidth;
    if (left && right && (remRight < 130 || ctx.measureText(right).width > remRight)) {
      const rightLines = receiptTextLines(ctx, right, W - PAD * 2);
      ctx.textAlign = "right";
      rightLines.forEach((line, index) => ctx.fillText(line, W - PAD, y + index * 21));
      y += Math.max(rightLines.length, 1) * 21;
      const leftLines = receiptTextLines(ctx, left, W - PAD * 2);
      ctx.textAlign = "left";
      leftLines.forEach((line, index) => ctx.fillText(line, PAD, y + index * 21));
      y += Math.max(leftLines.length, 1) * 21;
      return;
    }
    const availRight = Math.max(110, remRight);
    const lines = right ? receiptTextLines(ctx, right, availRight) : [];
    if (lines.length) {
      ctx.textAlign = "right";
      lines.forEach((line, index) => ctx.fillText(line, W - PAD, y + index * 21));
    }
    if (left) {
      ctx.textAlign = "left";
      ctx.fillText(left, PAD, y);
    }
    y += Math.max(lines.length, 1) * 21;
  };

  const defMeta = defaultMetaLabels();
  const L = design.metaLabels;
  const invLbl = L?.invoiceNo && L.invoiceNo !== defMeta.invoiceNo ? L.invoiceNo : "رقم";
  const cashLbl = L?.cashier || "الكاشير";
  const shLbl = L?.shift || "الوردية";
  const custLbl = L?.customer || "العميل";
  const phLbl = L?.phone && L.phone !== defMeta.phone ? L.phone : "هاتف";
  const addrLbl = L?.address || "العنوان";

  const dateTimeStr = [data.date, data.time?.trim()].filter(Boolean).join(" · ");
  meta(`${invLbl}: \u2066${data.receiptNumber}\u2069`, dateTimeStr ? `\u2066${dateTimeStr}\u2069` : "");
  if (data.branchName?.trim()) {
    meta(`الفرع: ${data.branchName.trim()}`);
  }
  if ((design.showCashier && data.cashierName) || (design.showShift && data.shiftId != null)) {
    const shiftText = design.showShift && data.shiftId != null ? `${shLbl}: #${data.shiftId}` : "";
    const cashierText = design.showCashier && data.cashierName ? `${cashLbl}: ${data.cashierName}` : "";
    if (cashierText && shiftText) {
      meta(cashierText, shiftText);
    } else if (cashierText) {
      meta(cashierText);
    } else if (shiftText) {
      meta(shiftText);
    }
  }
  const deliveryExtra = data.delivery as
    | (NonNullable<ReceiptBrowserData["delivery"]> & {
        recipientPhone?: string | null;
      })
    | null
    | undefined;
  const rawPhone =
    data.customerPhone?.trim() || deliveryExtra?.recipientPhone?.trim() || "";
  const customerPhone = design.showCustomerPhone !== false ? rawPhone : "";
  if (data.customerName && customerPhone) {
    meta(`${custLbl}: ${data.customerName}`, `${phLbl}: \u2066${customerPhone}\u2069`, true);
  } else if (data.customerName) {
    meta(`${custLbl}: ${data.customerName}`, "", true);
  } else if (customerPhone) {
    meta(`${phLbl} العميل: \u2066${customerPhone}\u2069`, "", true);
  }
  const standaloneAddr =
    design.showCustomerAddress !== false && !data.delivery?.address?.trim()
      ? data.customerAddress?.trim() || ""
      : "";
  if (standaloneAddr) {
    meta(`${addrLbl}: ${standaloneAddr}`);
  }

  if (opts?.includeRevision !== false && data.revision) {
    y = drawReceiptRevisionBanner(ctx, data, y);
  }
  receiptRule(ctx, y);
  return y + 20;
}

export function drawReceiptHeader(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
): number {
  const design = getActivePrintDesign().thermal80;
  const tplCtx = buildReceiptTemplateContext(data);
  let y = 8;

  const brandBlk = design.blocks.find((b) => b.kind === "brand_header");
  const showBrand = !brandBlk || (brandBlk.visible && evaluatePrintCondition(brandBlk.condition, tplCtx));
  const bcBlk = design.blocks.find((b) => b.kind === "doc_barcode");
  const showBarcode =
    design.showBarcode &&
    (!bcBlk || (bcBlk.visible && evaluatePrintCondition(bcBlk.condition, tplCtx)));
  const metaBlk = design.blocks.find((b) => b.kind === "meta_grid");
  const showMeta = !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, tplCtx));

  if (showBrand) {
    y = drawReceiptBrandHeader(ctx, data, assets, y);
  }
  if (showBarcode) {
    y = drawReceiptDocBarcode(ctx, data, assets, y);
  } else {
    y += 16;
  }
  if (showMeta) {
    return drawReceiptMetaGrid(ctx, data, y, { addTopLead: false, includeRevision: true });
  }
  if (data.revision) {
    y = drawReceiptRevisionBanner(ctx, data, y);
  }
  receiptRule(ctx, y);
  return y + 20;
}
