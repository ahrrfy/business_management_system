import { D } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { resolvePrintedExtraChargesTotals } from "@shared/checkoutCharges";
import {
  DEFAULT_TABLE_COL_ORDER,
  defaultThermalBlocks,
  evaluatePrintCondition,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  type PrintTableColKey,
} from "@shared/printDesignConfig";
import { fmtQty } from "@shared/quantityFormat";
import { fmt } from "./brand";
import { RICH_FLOW_BLOCK_KINDS } from "./customPrintBlocksHtml";
import { buildDigitalBlocks } from "./digitalReceiptLines";
import { imageDataToRaster, type Raster } from "./escpos";
import { getActivePrintDesign } from "./printDesignStore";
import { printedItemSummary } from "./printedItemSummary";
import type { ReceiptBrowserData } from "./printTemplates";
import {
  RECEIPT_PAD as PAD,
  activeReceiptWidth,
  receiptRule,
  receiptTextLines,
} from "./receiptLayout";
import {
  buildReceiptTemplateContext,
  receiptAssets,
  type ReceiptAssets,
} from "./receiptLayoutAssets";
import {
  drawFloatingElementsOnCanvas,
  drawReceiptQrAndContactsSection,
  drawReceiptRichFlowBlock,
} from "./receiptLayoutFooter";
import {
  drawReceiptBrandHeader,
  drawReceiptDocBarcode,
  drawReceiptMetaGrid,
  drawReceiptRevisionBanner,
} from "./receiptLayoutHeader";
import { invoicePrintAmounts } from "./receiptLayoutInvoiceAmounts";
import { drawReceiptTotals } from "./receiptLayoutTotals";

const RECEIPT_THRESHOLD = 160;

export interface ItemColumnSlot {
  key: "index" | "name" | "qty" | "price" | "total";
  left: number;
  right: number;
  center: number;
  width: number;
}

export function resolveItemColumnGeometry(
  W: number,
  showPriceCol = true,
  tableColOrder: readonly PrintTableColKey[] = DEFAULT_TABLE_COL_ORDER,
  showIndexCol = false,
) {
  const is58 = W <= 384;
  const gap = 6;
  const innerW = W - PAD * 2;
  const allowed = new Set<ItemColumnSlot["key"]>([
    ...(showIndexCol ? (["index"] as const) : []),
    "name",
    "qty",
    ...(showPriceCol ? (["price"] as const) : []),
    "total",
  ]);
  const orderedKeys: ItemColumnSlot["key"][] = [];
  const sourceOrder = tableColOrder?.length ? tableColOrder : DEFAULT_TABLE_COL_ORDER;
  for (const rawKey of sourceOrder) {
    if (
      (rawKey === "index" ||
        rawKey === "name" ||
        rawKey === "qty" ||
        rawKey === "price" ||
        rawKey === "total") &&
      allowed.has(rawKey) &&
      !orderedKeys.includes(rawKey)
    ) {
      orderedKeys.push(rawKey);
    }
  }
  for (const fallbackKey of ["index", "name", "qty", "price", "total"] as const) {
    if (allowed.has(fallbackKey) && !orderedKeys.includes(fallbackKey)) {
      orderedKeys.push(fallbackKey);
    }
  }

  const fixedWidths: Record<Exclude<ItemColumnSlot["key"], "name">, number> = is58
    ? {
        index: 24,
        qty: 38,
        price: showPriceCol ? 68 : 0,
        total: showPriceCol ? 78 : 104,
      }
    : {
        index: 30,
        qty: 50,
        price: showPriceCol ? 108 : 0,
        total: showPriceCol ? 118 : 156,
      };
  const nonNameSum = orderedKeys.reduce(
    (sum, k) => sum + (k === "name" ? 0 : fixedWidths[k]),
    0,
  );
  const totalGaps = Math.max(0, orderedKeys.length - 1) * gap;
  const nameWidth = Math.max(is58 ? 110 : 180, innerW - nonNameSum - totalGaps);

  const slots: ItemColumnSlot[] = [];
  let cursorRight = W - PAD;
  for (let i = 0; i < orderedKeys.length; i++) {
    const key = orderedKeys[i]!;
    const w = key === "name" ? nameWidth : fixedWidths[key];
    const isLast = i === orderedKeys.length - 1;
    const left = isLast ? PAD : Math.max(PAD, cursorRight - w);
    const actualW = Math.max(20, cursorRight - left);
    slots.push({
      key,
      left,
      right: cursorRight,
      center: left + actualW / 2,
      width: actualW,
    });
    cursorRight = left - gap;
  }

  const byKey = new Map(slots.map((s) => [s.key, s]));
  const nameSlot = byKey.get("name")!;
  const qtySlot = byKey.get("qty")!;
  const priceSlot = byKey.get("price");
  const totalSlot = byKey.get("total")!;
  const indexSlot = byKey.get("index");

  return {
    slots,
    indexSlot,
    nameSlot,
    qtySlot,
    priceSlot,
    totalSlot,
    colAmountX: totalSlot.left,
    colAmountMaxW: totalSlot.width,
    colPriceX: priceSlot?.left ?? PAD,
    colPriceMaxW: priceSlot?.width ?? 0,
    colQtyCenter: qtySlot.center,
    colQtyMaxW: qtySlot.width,
    colNameR: nameSlot.right,
    colNameW: nameSlot.width,
  };
}

function fitItemColFont(
  ctx: CanvasRenderingContext2D,
  weight: number,
  preferredPx: number,
  minPx: number,
  text: string,
  maxW: number,
  fontStack: string,
): number {
  let px = preferredPx;
  while (px > minPx) {
    ctx.font = `${weight} ${px}px ${fontStack}`;
    if (ctx.measureText(text).width <= maxW) return px;
    px -= 1;
  }
  ctx.font = `${weight} ${minPx}px ${fontStack}`;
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

function drawReceiptItemsSection(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  W: number,
  top: number,
  opts?: { addTopLead?: boolean; includeFallbackRevision?: boolean },
): number {
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const showPriceCol = design.showPriceCol !== false;
  const showIndexCol = Boolean(design.showIndexCol);
  const colLabels = design.tableColLabels;
  const geom = resolveItemColumnGeometry(
    W,
    showPriceCol,
    design.tableColOrder,
    showIndexCol,
  );
  let y = opts?.addTopLead ? top + 16 : top;

  if (opts?.includeFallbackRevision && d.revision) {
    y = drawReceiptRevisionBanner(ctx, d, y);
    receiptRule(ctx, y);
    y += 20;
  }

  if (d.workOrderNumber) {
    receiptRule(ctx, y);
    y += 26;
    ctx.font = `900 20px ${fontStack}`;
    ctx.textAlign = "center";
    ctx.fillText(`أمر الشغل: #${d.workOrderNumber}`, W / 2, y);
    y += 10;
    receiptRule(ctx, y);
    y += 24;
  }

  if (d.copyLabel) {
    receiptRule(ctx, y);
    y += 30;
    ctx.font = `900 22px ${fontStack}`;
    ctx.textAlign = "center";
    const copyLines = receiptTextLines(ctx, d.copyLabel, W - PAD * 2 - 24);
    copyLines.forEach((line, index) =>
      ctx.fillText(line, W / 2, y + index * 27),
    );
    y += Math.max(copyLines.length, 1) * 27;
    receiptRule(ctx, y);
    y += 28;
  }

  ctx.font = `900 20px ${fontStack}`;
  for (const slot of geom.slots) {
    if (slot.key === "index") {
      ctx.textAlign = "center";
      ctx.fillText(colLabels?.index || "#", slot.center, y);
    } else if (slot.key === "name") {
      ctx.textAlign = "right";
      ctx.fillText(colLabels?.name || "المنتج", slot.right, y);
    } else if (slot.key === "qty") {
      ctx.textAlign = "center";
      ctx.fillText(colLabels?.qty || "عدد", slot.center, y);
    } else if (slot.key === "price") {
      ctx.textAlign = "left";
      ctx.fillText(colLabels?.price || "السعر", slot.left, y);
    } else if (slot.key === "total") {
      ctx.textAlign = "left";
      ctx.fillText(colLabels?.total || "المبلغ", slot.left, y);
    }
  }
  y += 10;
  receiptRule(ctx, y);
  y += 20;

  for (let itemIdx = 0; itemIdx < d.items.length; itemIdx++) {
    const item = d.items[itemIdx]!;
    const unitTrimmed = item.unitName?.trim() || "";
    const itemDisplayName =
      unitTrimmed && unitTrimmed !== "قطعة" && !item.name.includes(unitTrimmed)
        ? `${item.name} (${unitTrimmed})`
        : item.name;
    ctx.font = `800 22px ${fontStack}`;
    const lines = receiptTextLines(ctx, itemDisplayName, geom.nameSlot.width);

    const qtyText = fmtQty(item.quantity);
    fitItemColFont(ctx, 900, 21, 13, qtyText, geom.qtySlot.width, fontStack);
    const qtyFont = ctx.font;

    const indexText = showIndexCol ? String(itemIdx + 1) : "";
    let indexFont = ctx.font;
    if (showIndexCol && geom.indexSlot) {
      fitItemColFont(ctx, 800, 19, 12, indexText, geom.indexSlot.width, fontStack);
      indexFont = ctx.font;
    }

    const priceText = showPriceCol ? fmt(item.price) : "";
    let priceFont = ctx.font;
    let priceW = 0;
    if (showPriceCol && geom.priceSlot) {
      fitItemColFont(ctx, 800, 21, 12, priceText, geom.priceSlot.width, fontStack);
      priceFont = ctx.font;
      priceW = ctx.measureText(priceText).width;
    }

    const amountText = fmt(item.total);
    fitItemColFont(ctx, 900, 22, 12, amountText, geom.totalSlot.width, fontStack);
    const amountFont = ctx.font;
    const amountW = ctx.measureText(amountText).width;

    const numbersCollide =
      amountW > geom.totalSlot.width + 2 ||
      (showPriceCol && geom.priceSlot ? priceW > geom.priceSlot.width + 2 : false);

    let extraNumericRows = 0;
    for (const slot of geom.slots) {
      if (slot.key === "index") {
        ctx.font = indexFont;
        ctx.textAlign = "center";
        ctx.fillText(indexText, slot.center, y);
      } else if (slot.key === "name") {
        ctx.font = `800 22px ${fontStack}`;
        ctx.textAlign = "right";
        lines.forEach((line, index) =>
          ctx.fillText(line, slot.right, y + index * 25),
        );
      } else if (slot.key === "qty") {
        ctx.font = qtyFont;
        ctx.textAlign = "center";
        ctx.fillText(qtyText, slot.center, y);
      } else if (slot.key === "price" && !numbersCollide) {
        ctx.font = priceFont;
        ctx.textAlign = "left";
        ctx.fillText(priceText, slot.left, y);
      } else if (slot.key === "total" && !numbersCollide) {
        ctx.font = amountFont;
        ctx.textAlign = "left";
        ctx.fillText(amountText, slot.left, y);
      }
    }

    if (numbersCollide) {
      const priceY = y + lines.length * 25;
      const safePriceX = geom.priceSlot
        ? Math.max(PAD, Math.min(geom.priceSlot.left, W - PAD - priceW))
        : PAD;
      const safeAmountX = Math.max(
        PAD,
        Math.min(geom.totalSlot.left, W - PAD - amountW),
      );
      if (showPriceCol && geom.priceSlot) {
        ctx.font = priceFont;
        ctx.textAlign = "left";
        ctx.fillText(priceText, safePriceX, priceY);
      }
      const priceAndAmountOverlap =
        showPriceCol &&
        geom.priceSlot != null &&
        safeAmountX < safePriceX + priceW + 6 &&
        safePriceX < safeAmountX + amountW + 6;
      const amountY = priceAndAmountOverlap ? priceY + 22 : priceY;
      ctx.font = amountFont;
      ctx.textAlign = "left";
      ctx.fillText(amountText, safeAmountX, amountY);
      extraNumericRows = priceAndAmountOverlap ? 44 : 22;
    }

    y += Math.max(lines.length, 1) * 25 + extraNumericRows;
    if (design.showBarcodeCol) {
      const bcVal = item.barcode?.trim() || item.sku?.trim() || "";
      if (bcVal) {
        ctx.font = `700 16px ${fontStack}`;
        ctx.textAlign = "right";
        ctx.fillText(`باركود: ${bcVal}`, geom.nameSlot.right, y);
        y += 20;
      }
    }
    if (item.specText) {
      ctx.font = `600 17px ${fontStack}`;
      const specLines = receiptTextLines(ctx, item.specText, geom.nameSlot.width);
      ctx.textAlign = "right";
      specLines.forEach((sLine, idx) =>
        ctx.fillText(sLine, geom.nameSlot.right, y + idx * 21),
      );
      y += specLines.length * 21 + 3;
    }
  }

  if (d.items.length > 0 && design.showItemsSummaryRow !== false) {
    y += 2;
    receiptRule(ctx, y, true);
    y += 23;
    ctx.font = `800 18px ${fontStack}`;
    ctx.textAlign = "center";
    const summaryLines = receiptTextLines(ctx, printedItemSummary(d.items));
    summaryLines.forEach((line, index) => ctx.fillText(line, W / 2, y + index * 22));
    y += 8 + Math.max(0, summaryLines.length - 1) * 22;
  }

  const digitalBlocks = buildDigitalBlocks(d.digitalDetails, {
    maskPhones: d.maskPhones,
  });
  if (digitalBlocks.length) {
    y += 2;
    receiptRule(ctx, y, true);
    y += 30;
    for (const block of digitalBlocks) {
      ctx.font = `900 21px ${fontStack}`;
      ctx.textAlign = "right";
      ctx.fillText(block.lineName, W - PAD, y);
      y += 26;
      for (const row of block.rows) {
        ctx.font = `800 19px ${fontStack}`;
        ctx.textAlign = "right";
        ctx.fillText(`${row.label}:`, W - PAD, y);
        ctx.font = `900 19px ${fontStack}`;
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
    ctx.font = `700 19px ${fontStack}`;
    ctx.textAlign = "right";
    const noteLines = receiptTextLines(ctx, `ملاحظات: ${d.notes}`, W - PAD * 2);
    noteLines.forEach((line, idx) =>
      ctx.fillText(line, W - PAD, y + idx * 24),
    );
    y += noteLines.length * 24 + 4;
  }

  y += 2;
  receiptRule(ctx, y, true);
  return y + 22;
}

function drawReceiptWatermarks(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  W: number,
  top: number,
  measuredHeight?: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const fontStack = resolvePrintFontStack(design.fontFamily) || '"Cairo", sans-serif';
  const tplCtx = buildReceiptTemplateContext(d);

  if (design.watermarkEnabled && design.watermarkText?.trim()) {
    const wmText = resolvePrintTemplateVars(design.watermarkText.trim(), tplCtx).trim();
    if (wmText) {
      const midY = Math.max(180, Math.round((measuredHeight ?? 520) / 2));
      const maxWmW = W - PAD * 2 - 16;
      ctx.save();
      ctx.fillStyle = "#555";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      fitItemColFont(ctx, 900, W <= 384 ? 26 : 36, 14, wmText, maxWmW, fontStack);
      if (typeof ctx.translate === "function" && typeof ctx.rotate === "function") {
        ctx.translate(W / 2, midY);
        ctx.rotate((-32 * Math.PI) / 180);
        ctx.translate(-W / 2, -midY);
      }
      ctx.fillText(wmText, W / 2, midY);
      ctx.restore();
      ctx.fillStyle = "#000";
      ctx.textBaseline = "alphabetic";
    }
  }

  let y = top;
  if (design.autoStatusWatermark) {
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
    const isCodMode = d.paymentMode === "COD" || d.collectCreditOnDelivery === true;
    const heldOrCounterFeeD = !facts.dead
      ? d.heldDeliveryFee != null
        ? D(d.heldDeliveryFee).clamp(0, Infinity)
        : d.delivery?.feeCollection === "COUNTER"
          ? D(d.delivery.fee ?? 0).clamp(0, Infinity)
          : D(0)
      : D(0);
    const statusBannerText = facts.dead
      ? `*** ${facts.statusLabel} ***`
      : D(extra.combinedRemaining).gt(0) && !(isCodMode && heldOrCounterFeeD.gt(0))
        ? isCodMode
          ? "الدفع عند الاستلام"
          : "فاتورة آجلة — يوجد متبقٍّ"
        : "";
    if (statusBannerText) {
      receiptRule(ctx, y, !facts.dead);
      let lineY = y + 22;
      ctx.font = `900 ${W <= 384 ? 17 : 19}px ${fontStack}`;
      ctx.textAlign = "center";
      for (const ln of receiptTextLines(ctx, statusBannerText, W - PAD * 2 - 12)) {
        ctx.fillText(ln, W / 2, lineY);
        lineY += 22;
      }
      const bottomRuleY = lineY - 12;
      receiptRule(ctx, bottomRuleY, !facts.dead);
      y = bottomRuleY + 8;
    }
  }
  return y;
}

function drawReceipt(
  ctx: CanvasRenderingContext2D,
  d: ReceiptBrowserData,
  assets: ReceiptAssets,
  W: number,
  measuredHeight?: number,
): number {
  const design = getActivePrintDesign().thermal80;
  const tplCtx = buildReceiptTemplateContext(d);
  ctx.fillStyle = "#000";
  ctx.direction = "rtl";
  ctx.textBaseline = "alphabetic";

  let y = drawReceiptWatermarks(ctx, d, W, 8, measuredHeight);

  const rawBlocks = design.blocks.length > 0 ? design.blocks : defaultThermalBlocks();
  const activeBlocks = rawBlocks.filter(
    (b) => b.visible && evaluatePrintCondition(b.condition, tplCtx),
  );
  const hasVisibleMeta = activeBlocks.some((b) => b.kind === "meta_grid");
  const isQrKind = (k: string) => k === "qr_verify" || k === "qr_verification";
  const isFooterKind = (k: string) => k === "footer_contacts" || k === "footer_legal";
  const isTotalsKind = (k: string) => k === "totals_box" || k === "totals_summary";

  let prevRenderedKind: string | null = null;
  for (let bi = 0; bi < activeBlocks.length; bi++) {
    const blk = activeBlocks[bi]!;
    const kind = blk.kind as string;
    const nextKind = bi + 1 < activeBlocks.length ? (activeBlocks[bi + 1]!.kind as string) : null;

    if (kind === "brand_header") {
      y = drawReceiptBrandHeader(ctx, d, assets, y);
      prevRenderedKind = kind;
    } else if (kind === "doc_barcode") {
      y = drawReceiptDocBarcode(ctx, d, assets, y, {
        addBottomRule: nextKind != null && nextKind !== "meta_grid",
      });
      prevRenderedKind = kind;
    } else if (kind === "meta_grid") {
      y = drawReceiptMetaGrid(ctx, d, y, {
        addTopLead: prevRenderedKind !== "doc_barcode",
        includeRevision: true,
      });
      prevRenderedKind = kind;
    } else if (kind === "items_table") {
      y = drawReceiptItemsSection(ctx, d, W, y, {
        addTopLead: prevRenderedKind === null || prevRenderedKind === "brand_header",
        includeFallbackRevision: !hasVisibleMeta,
      });
      prevRenderedKind = kind;
    } else if (isTotalsKind(kind)) {
      if (prevRenderedKind === null || prevRenderedKind === "brand_header") {
        y += 16;
      }
      y = drawReceiptTotals(ctx, d, assets, y);
      prevRenderedKind = kind;
    } else if (isQrKind(kind)) {
      if (nextKind != null && isFooterKind(nextKind)) {
        y = drawReceiptQrAndContactsSection(ctx, d, assets, y, {
          showQrBlock: true,
          showFooterContacts: true,
        });
        bi += 1;
        prevRenderedKind = nextKind;
      } else {
        y = drawReceiptQrAndContactsSection(ctx, d, assets, y, {
          showQrBlock: true,
          showFooterContacts: false,
        });
        prevRenderedKind = kind;
      }
    } else if (isFooterKind(kind)) {
      y = drawReceiptQrAndContactsSection(ctx, d, assets, y, {
        showQrBlock: false,
        showFooterContacts: true,
      });
      prevRenderedKind = kind;
    } else if (
      kind === "signatures" ||
      kind === "signature_strip" ||
      RICH_FLOW_BLOCK_KINDS.has(blk.kind)
    ) {
      y = drawReceiptRichFlowBlock(ctx, blk, design, tplCtx, W, y);
      prevRenderedKind = kind;
    }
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
  drawReceipt(ctx, d, assets, W, height);
  const design = getActivePrintDesign().thermal80;
  if (design.showPageFrame && height > 8) {
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = Math.max(1, design.borderWidthPx ?? 1);
    if (typeof ctx.strokeRect === "function") {
      ctx.strokeRect(4, 4, W - 8, height - 4);
    } else {
      ctx.beginPath();
      ctx.moveTo(4, 4);
      ctx.lineTo(W - 4, 4);
      ctx.lineTo(W - 4, height);
      ctx.lineTo(4, height);
      ctx.closePath();
      ctx.stroke();
    }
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
