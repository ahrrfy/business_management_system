import { CO } from "./brand";
import { getActivePrintDesign } from "./printDesignStore";
import type { ReceiptBrowserData } from "./printTemplates";
import type { ReceiptAssets } from "./receiptLayoutAssets";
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
  }
}

export function drawReceiptHeader(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
): number {
  const design = getActivePrintDesign().thermal80;
  const W = resolveReceiptDotsWidth(design.paperWidthMm);
  let y = 8;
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
    } else {
      const drawX = W - PAD - logoSize + Math.round((logoSize - drawW) / 2);
      const drawY = y + Math.round((logoSize - drawH) / 2);
      ctx.drawImage(assets.logo, drawX, drawY, drawW, drawH);
    }
  }
  const sideLogoReserve = design.showLogo && assets.logo && design.logoPosition === "right" ? logoSize + 10 : 0;
  const textWidth = W - PAD * 2 - sideLogoReserve;
  const center = PAD + textWidth / 2;
  const coNameStr = String(CO.name || "").trim();
  const coShortStr = String(CO.short || "").trim();
  const isCustomDynamicShort =
    Boolean(coShortStr) &&
    coShortStr !== "مكتبة العربية" &&
    !coShortStr.includes("الرؤية");
  const primaryTitle =
    design.primaryTitle.trim() !== "مكتبة العربية"
      ? design.primaryTitle.trim()
      : isCustomDynamicShort
        ? coShortStr
        : "مكتبة العربية";
  const legalCompany = design.showLegalCompany
    ? (coNameStr && coNameStr !== primaryTitle ? coNameStr : coShortStr && coShortStr !== primaryTitle ? coShortStr : "")
    : "";
  const titlePx = Math.min(Math.max(design.primaryTitleSize || 26, 18), 32);
  const legalPx = Math.min(Math.max(design.legalCompanySize || 14, 11), 19);
  const names = [
    {
      text: primaryTitle,
      font: `900 ${titlePx}px Cairo, sans-serif`,
      lineHeight: titlePx + 2,
    },
    ...(legalCompany ? [{ text: legalCompany, font: `700 ${legalPx}px Cairo, sans-serif`, lineHeight: legalPx + 4 }] : []),
    ...(design.showSubtitle && CO.subtitle ? [{ text: CO.subtitle, font: "700 13px Cairo, sans-serif", lineHeight: 16 }] : []),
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
  y = Math.max(nameY, y + (assets.logo ? logoSize : 0)) + 9;
  receiptRule(ctx, y);
  y += 4;
  if (design.showBarcode && assets.barcode) {
    const width = Math.min(assets.barcode.width, W - PAD * 2);
    const barcodeHeight = Math.min(assets.barcode.height || 42, 42);
    ctx.drawImage(
      assets.barcode.image,
      Math.round((W - width) / 2),
      y,
      width,
      barcodeHeight,
    );
    y += barcodeHeight + 17;
  } else y += 16;
  const meta = (right: string, left = "", strong = false) => {
    ctx.font = `${strong ? "900" : "700"} 18px Cairo, sans-serif`;
    const leftWidth = left ? ctx.measureText(left).width + 14 : 0;
    const remRight = W - PAD * 2 - leftWidth;
    if (left && right && remRight < 110) {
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
  const dateTimeStr = [data.date, data.time?.trim()].filter(Boolean).join(" · ");
  meta(`رقم: ${data.receiptNumber}`, dateTimeStr);
  if ((design.showCashier && data.cashierName) || (design.showShift && data.shiftId != null)) {
    const shiftText = design.showShift && data.shiftId != null ? `الوردية: #${data.shiftId}` : "";
    const cashierText = design.showCashier && data.cashierName ? `الكاشير: ${data.cashierName}` : "";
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
  const customerPhone =
    data.customerPhone?.trim() || deliveryExtra?.recipientPhone?.trim() || "";
  if (data.customerName && customerPhone) {
    meta(`العميل: ${data.customerName}`, `هاتف: \u2066${customerPhone}\u2069`, true);
  } else if (data.customerName) {
    meta(`العميل: ${data.customerName}`, "", true);
  } else if (customerPhone) {
    meta(`هاتف العميل: \u2066${customerPhone}\u2069`, "", true);
  }
  const standaloneAddr =
    !data.delivery?.address?.trim() ? data.customerAddress?.trim() || "" : "";
  if (standaloneAddr) {
    meta(`العنوان: ${standaloneAddr}`);
  }
  if (data.revision) {
    receiptRule(ctx, y);
    y += 19;
    ctx.textAlign = "right";
    ctx.font = "800 16px Cairo, sans-serif";
    const revision = data.revision;
    for (const text of [
      `فاتورة معدلة — بديلة عن ${revision.originalReceiptNumber}`,
      `طلبها: ${revision.revisedByName} — ${revision.revisedAt}`,
      revision.approvedByName
        ? `اعتمدها: ${revision.approvedByName}${revision.approvedAt ? ` — ${revision.approvedAt}` : ""}`
        : "",
    ])
      for (const line of receiptTextLines(ctx, text)) {
        ctx.fillText(line, W - PAD, y);
        y += 20;
      }
  }
  receiptRule(ctx, y);
  return y + 20;
}
