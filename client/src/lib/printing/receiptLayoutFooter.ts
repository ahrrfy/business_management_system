import { CO, RECEIPT_PHONES } from "./brand";
import type { ReceiptBrowserData } from "./printTemplates";
import type { ReceiptAssets } from "./receiptLayoutAssets";
import {
  RECEIPT_PAD as PAD,
  RECEIPT_WIDTH as W,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import { receiptStorefrontModel } from "./receiptStorefront";

/** Compact ~17.5mm (140px) storefront QR + 2-column compact contacts grid; zero information loss. */
export function drawReceiptFooter(
  ctx: CanvasRenderingContext2D,
  data: ReceiptBrowserData,
  assets: ReceiptAssets,
  top: number,
): number {
  let y = top + 2;
  receiptRule(ctx, y);
  const store = receiptStorefrontModel();
  const qrSize = 140; // ~17.5mm @ 203dpi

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

  if (assets.storefront) {
    const blockTop = y + 6;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(assets.storefront, PAD, blockTop, qrSize, qrSize);
    ctx.restore();

    const colLeft = PAD + qrSize + 12;
    const colW = W - PAD - colLeft;
    const colCenter = colLeft + colW / 2;
    let textY = blockTop + 22;
    textY = centeredIn("شكراً لتسوقكم معنا", "800 18px Cairo, sans-serif", 21, colCenter, colW, textY);
    textY = centeredIn("امسح الرمز للتسوق عبر متجرنا الإلكتروني", "800 15px Cairo, sans-serif", 19, colCenter, colW, textY);
    textY = centeredIn(store.displayUrl, "800 16px Cairo, sans-serif", 19, colCenter, colW, textY);
    textY = centeredIn(CO.address, "700 15px Cairo, sans-serif", 18, colCenter, colW, textY);
    y = Math.max(blockTop + qrSize, textY - 12) + 18;
  } else {
    y += 18;
    const fullW = W - PAD * 2;
    y = centeredIn("شكراً لتسوقكم معنا", "800 18px Cairo, sans-serif", 20, W / 2, fullW, y);
    y = centeredIn("امسح الرمز للتسوق عبر متجرنا الإلكتروني", "800 15px Cairo, sans-serif", 18, W / 2, fullW, y);
    y = centeredIn(store.displayUrl, "800 16px Cairo, sans-serif", 18, W / 2, fullW, y);
    y = centeredIn(CO.address, "700 15px Cairo, sans-serif", 18, W / 2, fullW, y);
  }

  // أرقام هواتف الفروع والأقسام في شبكة متراصة ثنائية الأعمدة
  if (RECEIPT_PHONES.length > 0) {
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

  receiptRule(ctx, y - 5, true);
  y += 12;
  const fullW = W - PAD * 2;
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
  return y - 6;
}
