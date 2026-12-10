import { CO } from "./brand";
import type { ReceiptBrowserData } from "./printTemplates";
import type { ReceiptAssets } from "./receiptLayoutAssets";
import {
  RECEIPT_PAD as PAD,
  RECEIPT_WIDTH as W,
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
  let y = 8;
  const logoSize = 52;
  if (assets.logo)
    ctx.drawImage(assets.logo, W - PAD - logoSize, y, logoSize, logoSize);
  const textWidth = W - PAD * 2 - (assets.logo ? logoSize + 10 : 0);
  const center = PAD + textWidth / 2;
  const names = [
    {
      text: CO.short || CO.sub,
      font: "900 22px Cairo, sans-serif",
      lineHeight: 24,
    },
    { text: CO.subtitle, font: "800 16px Cairo, sans-serif", lineHeight: 19 },
    { text: CO.name, font: "700 14px Cairo, sans-serif", lineHeight: 17 },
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
  y = Math.max(nameY, y + (assets.logo ? logoSize : 0)) + 5;
  receiptRule(ctx, y);
  y += 5;
  if (assets.barcode) {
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
    const availRight = Math.max(120, W - PAD * 2 - leftWidth);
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
  if (data.cashierName || data.shiftId != null) {
    const shiftText = data.shiftId != null ? `الوردية: #${data.shiftId}` : "";
    if (data.cashierName && shiftText) {
      meta(`الكاشير: ${data.cashierName}`, shiftText);
    } else if (data.cashierName) {
      meta(`الكاشير: ${data.cashierName}`);
    } else {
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
