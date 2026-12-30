import { resolvePrintFontStack, type PrintFontFamily } from "@shared/printDesignConfig";
import { getActivePrintDesign } from "./printDesignStore";
import { wrapMeasuredText, type TextMeasureLike } from "./render";

export const RECEIPT_WIDTH = 576;
export const RECEIPT_WIDTH_58 = 384;
export const RECEIPT_PAD = 12;
export const RECEIPT_DPI = 203;
export const resolveReceiptDotsWidth = (paperWidthMm?: number | null): number =>
  paperWidthMm === 58 ? RECEIPT_WIDTH_58 : RECEIPT_WIDTH;
export const activeReceiptWidth = (): number =>
  resolveReceiptDotsWidth(getActivePrintDesign().thermal80.paperWidthMm);
export const activeReceiptFontStack = (
  fontFamily: PrintFontFamily | undefined = getActivePrintDesign().thermal80.fontFamily,
): string => resolvePrintFontStack(fontFamily) || '"Cairo", sans-serif';
export const receiptDotsToMm = (dots: number) => (dots * 25.4) / RECEIPT_DPI;
export const receiptTextLines = (
  ctx: TextMeasureLike,
  text: string,
  width = activeReceiptWidth() - RECEIPT_PAD * 2,
) => wrapMeasuredText(ctx, text, width);

export function receiptRule(
  ctx: CanvasRenderingContext2D,
  y: number,
  dashed = false,
  receiptWidth = activeReceiptWidth(),
) {
  ctx.save();
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 1;
  ctx.setLineDash(dashed ? [5, 4] : []);
  ctx.beginPath();
  ctx.moveTo(RECEIPT_PAD, y);
  ctx.lineTo(receiptWidth - RECEIPT_PAD, y);
  ctx.stroke();
  ctx.restore();
}

/** Wrap both columns rather than shrinking financial text or drawing over its neighbour. */
export function receiptPair(
  ctx: CanvasRenderingContext2D,
  y: number,
  label: string,
  value: string,
  strong = false,
  receiptWidth = activeReceiptWidth(),
) {
  const totalAvail = receiptWidth - RECEIPT_PAD * 2 - 16;
  const halfWidth = totalAvail / 2;
  const fontStack = activeReceiptFontStack();
  const labelFont = `${strong ? "900" : "800"} 20px ${fontStack}`;
  const valueFont = `900 20px ${fontStack}`;
  ctx.font = labelFont;
  const rawLabelW = ctx.measureText(label).width;
  ctx.font = valueFont;
  const rawValueW = ctx.measureText(value).width;

  let labelMaxW = halfWidth;
  let valueMaxW = halfWidth;
  if (rawLabelW + rawValueW <= totalAvail) {
    labelMaxW = Math.min(totalAvail - Math.ceil(rawValueW), Math.ceil(rawLabelW) + 2);
    valueMaxW = totalAvail - labelMaxW;
  } else if (rawValueW + 2 < halfWidth) {
    valueMaxW = Math.max(96, Math.ceil(rawValueW) + 2);
    labelMaxW = totalAvail - valueMaxW;
  } else if (rawLabelW + 2 < halfWidth) {
    labelMaxW = Math.max(96, Math.ceil(rawLabelW) + 2);
    valueMaxW = totalAvail - labelMaxW;
  }

  ctx.font = labelFont;
  const labels = receiptTextLines(ctx, label, labelMaxW);
  ctx.font = valueFont;
  const values = receiptTextLines(ctx, value, valueMaxW);
  ctx.textAlign = "right";
  labels.forEach((line, index) =>
    ctx.fillText(line, receiptWidth - RECEIPT_PAD, y + index * 23),
  );
  ctx.textAlign = "left";
  values.forEach((line, index) =>
    ctx.fillText(line, RECEIPT_PAD, y + index * 23),
  );
  return y + Math.max(labels.length, values.length, 1) * 23;
}
