import { imageDataToRaster, type Raster } from "./escpos";
import { fmt } from "./brand";
import { fmtQty } from "@shared/quantityFormat";
import { printedItemSummary } from "./printedItemSummary";
import type { ReceiptBrowserData } from "./printTemplates";
import { buildDigitalBlocks } from "./digitalReceiptLines";
import {
  RECEIPT_PAD as PAD,
  activeReceiptWidth,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import { getActivePrintDesign } from "./printDesignStore";
import { receiptAssets, type ReceiptAssets } from "./receiptLayoutAssets";
import { drawReceiptHeader } from "./receiptLayoutHeader";
import { drawReceiptFooter } from "./receiptLayoutFooter";
import { drawReceiptTotals } from "./receiptLayoutTotals";
const RECEIPT_THRESHOLD = 160;

function resolveItemColumnGeometry(W: number, showPriceCol = true) {
  if (W <= 384) {
    const colAmountX = PAD;
    const colAmountMaxW = showPriceCol ? 78 : 104;
    const colPriceX = PAD + 82;
    const colPriceMaxW = showPriceCol ? 68 : 0;
    const colQtyCenter = showPriceCol ? PAD + 174 : PAD + 132;
    const colQtyMaxW = 38;
    const colNameR = W - PAD;
    const colNameW = colNameR - (colQtyCenter + 22);
    return {
      colAmountX,
      colAmountMaxW,
      colPriceX,
      colPriceMaxW,
      colQtyCenter,
      colQtyMaxW,
      colNameR,
      colNameW,
    };
  }
  const colAmountX = PAD;
  const colAmountMaxW = showPriceCol ? 118 : 156;
  const colPriceX = PAD + 124;
  const colPriceMaxW = showPriceCol ? 108 : 0;
  const colQtyCenter = showPriceCol ? PAD + 258 : PAD + 190;
  const colQtyMaxW = 50;
  const colNameR = W - PAD;
  const colNameW = colNameR - (colQtyCenter + 28);
  return {
    colAmountX,
    colAmountMaxW,
    colPriceX,
    colPriceMaxW,
    colQtyCenter,
    colQtyMaxW,
    colNameR,
    colNameW,
  };
}

function fitItemColFont(
  ctx: CanvasRenderingContext2D,
  weight: number,
  preferredPx: number,
  minPx: number,
  text: string,
  maxW: number,
): number {
  let px = preferredPx;
  while (px > minPx) {
    ctx.font = `${weight} ${px}px Cairo, sans-serif`;
    if (ctx.measureText(text).width <= maxW) return px;
    px -= 1;
  }
  ctx.font = `${weight} ${minPx}px Cairo, sans-serif`;
  return minPx;
}
async function ensureFonts(): Promise<void> {
  try {
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (!fonts) return;
    const sample = "مكتبة العربية للطباعة 0123 IQD";
    await Promise.all(
      [
        "400 21px Cairo",
        "600 19px Cairo",
        "700 21px Cairo",
        "800 25px Cairo",
        "900 29px Cairo",
        "900 38px Cairo",
      ].map((f) => fonts.load(f, sample).catch(() => undefined)),
    );
  } catch {
    /* تدهور سلس — يُرسم بالخط المتاح */
  }
}
export function wrapLines(
  ctx: { measureText(s: string): { width: number } },
  s: string,
  maxW: number,
  maxLines = 2,
): string[] {
  const words = String(s).split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  let lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (!cur || ctx.measureText(cand).width <= maxW) cur = cand;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  const overflowed = lines.length > maxLines;
  lines = lines.slice(0, maxLines);
  let last = lines[lines.length - 1] + (overflowed ? "…" : "");
  while (last.length > 2 && ctx.measureText(last).width > maxW)
    last = last.slice(0, -2) + "…";
  lines[lines.length - 1] = last;
  return lines;
}
function drawReceipt(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  assets: ReceiptAssets,
  W: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const showPriceCol = design.showPriceCol !== false;
  const colLabels = design.tableColLabels;
  const {
    colAmountX: COL_AMOUNT_X,
    colAmountMaxW: COL_AMOUNT_MAX_W,
    colPriceX: COL_PRICE_X,
    colPriceMaxW: COL_PRICE_MAX_W,
    colQtyCenter: COL_QTY_CENTER,
    colQtyMaxW: COL_QTY_MAX_W,
    colNameR: COL_NAME_R,
    colNameW: COL_NAME_W,
  } = resolveItemColumnGeometry(W, showPriceCol);
  ctx.fillStyle = "#000";
  ctx.direction = "rtl";
  ctx.textBaseline = "alphabetic";
  let y = drawReceiptHeader(ctx, d, assets);

  if (d.workOrderNumber) {
    receiptRule(ctx, y);
    y += 26;
    ctx.font = "900 20px Cairo, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(`أمر الشغل: #${d.workOrderNumber}`, W / 2, y);
    y += 10;
    receiptRule(ctx, y);
    y += 24;
  }

  if (d.copyLabel) {
    receiptRule(ctx, y);
    y += 30;
    ctx.font = "900 22px Cairo, sans-serif";
    ctx.textAlign = "center";
    const copyLines = receiptTextLines(ctx, d.copyLabel, W - PAD * 2 - 24);
    copyLines.forEach((line, index) =>
      ctx.fillText(line, W / 2, y + index * 27),
    );
    y += Math.max(copyLines.length, 1) * 27;
    receiptRule(ctx, y);
    y += 28;
  }

  ctx.font = "900 20px Cairo, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(colLabels?.name || "المنتج", COL_NAME_R, y);
  ctx.textAlign = "center";
  ctx.fillText(colLabels?.qty || "عدد", COL_QTY_CENTER, y);
  ctx.textAlign = "left";
  if (showPriceCol) {
    ctx.fillText(colLabels?.price || "السعر", COL_PRICE_X, y);
  }
  ctx.fillText(colLabels?.total || "المبلغ", COL_AMOUNT_X, y);
  y += 10;
  receiptRule(ctx, y);
  y += 20;
  for (let itemIdx = 0; itemIdx < d.items.length; itemIdx++) {
    const item = d.items[itemIdx]!;
    const rawItemName = design.showIndexCol ? `${itemIdx + 1}. ${item.name}` : item.name;
    const itemDisplayName =
      design.showUnitCol && item.unitName?.trim() && !rawItemName.includes(item.unitName.trim())
        ? rawItemName
        : rawItemName;
    ctx.font = "800 22px Cairo, sans-serif";
    const lines = receiptTextLines(ctx, itemDisplayName, COL_NAME_W);
    ctx.textAlign = "right";
    lines.forEach((line, index) =>
      ctx.fillText(line, COL_NAME_R, y + index * 25),
    );
    const qtyText = fmtQty(item.quantity);
    fitItemColFont(ctx, 900, 21, 13, qtyText, COL_QTY_MAX_W);
    const qtyW = ctx.measureText(qtyText).width;
    ctx.textAlign = "center";
    ctx.fillText(qtyText, COL_QTY_CENTER, y);

    const priceText = showPriceCol ? fmt(item.price) : "";
    let priceFont = ctx.font;
    let priceW = 0;
    if (showPriceCol) {
      fitItemColFont(ctx, 800, 21, 12, priceText, COL_PRICE_MAX_W);
      priceFont = ctx.font;
      priceW = ctx.measureText(priceText).width;
    }

    const amountText = fmt(item.total);
    fitItemColFont(ctx, 900, 22, 12, amountText, COL_AMOUNT_MAX_W);
    const amountFont = ctx.font;
    const amountW = ctx.measureText(amountText).width;

    const qtyLeft = COL_QTY_CENTER - qtyW / 2;
    const numbersCollide = showPriceCol
      ? COL_AMOUNT_X + amountW + 4 > COL_PRICE_X ||
        COL_PRICE_X + priceW + 4 > qtyLeft
      : COL_AMOUNT_X + amountW + 4 > qtyLeft;

    let extraNumericRows = 0;
    ctx.textAlign = "left";
    if (!numbersCollide) {
      if (showPriceCol) {
        ctx.font = priceFont;
        ctx.fillText(priceText, COL_PRICE_X, y);
      }
      ctx.font = amountFont;
      ctx.fillText(amountText, COL_AMOUNT_X, y);
    } else {
      const priceY = y + lines.length * 25;
      if (showPriceCol) {
        ctx.font = priceFont;
        ctx.fillText(priceText, COL_PRICE_X, priceY);
      }
      const amountY =
        showPriceCol && COL_AMOUNT_X + amountW + 6 > COL_PRICE_X ? priceY + 22 : priceY;
      ctx.font = amountFont;
      ctx.fillText(amountText, COL_AMOUNT_X, amountY);
      extraNumericRows =
        showPriceCol && COL_AMOUNT_X + amountW + 6 > COL_PRICE_X ? 44 : 22;
    }
    y += Math.max(lines.length, 1) * 25 + extraNumericRows;
    if (item.specText) {
      ctx.font = "600 17px Cairo, sans-serif";
      const specLines = receiptTextLines(ctx, item.specText, COL_NAME_W);
      ctx.textAlign = "right";
      specLines.forEach((sLine, idx) =>
        ctx.fillText(sLine, COL_NAME_R, y + idx * 21),
      );
      y += specLines.length * 21 + 3;
    }
  }
  if (d.items.length > 0 && design.showItemsSummaryRow !== false) {
    y += 2;
    receiptRule(ctx, y, true);
    y += 23;
    ctx.font = "800 18px Cairo, sans-serif";
    ctx.textAlign = "center";
    const summaryLines = receiptTextLines(ctx, printedItemSummary(d.items));
    summaryLines.forEach((line, index) => ctx.fillText(line, W / 2, y + index * 22));
    y += 8 + Math.max(0, summaryLines.length - 1) * 22;
  }
  // ───── ٤-ب) تفاصيل الكروت الرقمية (ش١٠) ─────
  // نفس الأسطر التي يبنيها قالب المتصفّح (`digitalReceiptLines`) — مصدرٌ واحد فلا ينحرف المساران.
  // لا حصة مزوّد ولا ربح ولا رصيد محفظة: النوع نفسه لا يحملها (§١٢.٢).
  const digitalBlocks = buildDigitalBlocks(d.digitalDetails, {
    maskPhones: d.maskPhones,
  });
  if (digitalBlocks.length) {
    y += 2;
    receiptRule(ctx, y, true);
    y += 30;
    for (const block of digitalBlocks) {
      ctx.font = "900 21px Cairo, sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(block.lineName, W - PAD, y);
      y += 26;
      for (const row of block.rows) {
        ctx.font = "800 19px Cairo, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText(`${row.label}:`, W - PAD, y);
        ctx.font = "900 19px Cairo, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(row.value, PAD, y);
        y += 25;
      }
      y += 4;
    }
  }

  if (d.notes) {
    y += 4;
    receiptRule(ctx, y, true);
    y += 25;
    ctx.font = "700 19px Cairo, sans-serif";
    ctx.textAlign = "right";
    const noteLines = receiptTextLines(ctx, `ملاحظات: ${d.notes}`, W - PAD * 2);
    noteLines.forEach((line, idx) =>
      ctx.fillText(line, W - PAD, y + idx * 24),
    );
    y += noteLines.length * 24 + 4;
  }

  y += 2;
  receiptRule(ctx, y, true);
  y += 22;

  y = drawReceiptTotals(ctx, d, assets, y);
  return drawReceiptFooter(ctx, d, assets, y);
}
/** Measure at the loaded font widths before allocating; long names/receipts never rely on a guessed height. */
export async function receiptToCanvas(
  d: ReceiptBrowserData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();
  const W = activeReceiptWidth();
  const assets = await receiptAssets(d);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const height = Math.ceil(drawReceipt(ctx, d, assets, W)) + 10;
  canvas.height = height + 4;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, canvas.height);
  drawReceipt(ctx, d, assets, W);
  const design = getActivePrintDesign().thermal80;
  if (design.showPageFrame && height > 8) {
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = Math.max(1, design.borderWidthPx ?? 1);
    ctx.strokeRect(4, 4, W - 8, height - 4);
    ctx.restore();
  }
  return { canvas, height };
}
export async function receiptToRaster(
  d: ReceiptBrowserData,
): Promise<Raster | null> {
  const drawn = await receiptToCanvas(d);
  if (!drawn) return null;
  const ctx = drawn.canvas.getContext("2d");
  if (!ctx) return null;
  const width = drawn.canvas.width;
  const image = ctx.getImageData(0, 0, width, drawn.height);
  return imageDataToRaster(
    { width, height: drawn.height, data: image.data },
    RECEIPT_THRESHOLD,
  );
}
