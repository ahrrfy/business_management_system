/**
 * server/services/barcodePdfService.ts — خدمة توليد PDF الباركود المتجهي عالي الدقة (Vector / 300+ DPI).
 *
 * مخصصة للمصانع والمنتجات المصنَّعة ومصممي التغليف:
 * 1. رسم القضبان بنواقل متجهة رياضية حقيقية (PDF vector paths) بدقة لا متناهية (تتجاوز 300 و600 و1200 DPI).
 * 2. احترام مناطق الهدوء القياسية (Quiet Zones) وفق معايير GS1 وISO/IEC.
 * 3. دعم المقاسات الصناعية الأكثر انتشاراً:
 *    - 50×30 مم: القياس العالمي المعتمد لملصقات المنتجات وعلب التصنيع.
 *    - 50×25 مم: ملصق مدمج (2×1 إنش).
 *    - 60×40 مم: ملصق الصناديق والكراتين.
 *    - artwork: باركود صافٍ متّجه مع أرقامه (للمطابع وبرامج التصميم كـ Illustrator / CorelDraw).
 *    - a4: ورقة A4 تضم شبكة من 24 ملصقاً جاهزة للطباعة على ورق الملصقات المكتبي.
 * 4. تسمية الملف تلقائياً باسم المنتج المكتوب لتسهيل الحفظ والتنظيم.
 */

import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFFont, PDFPage, rgb, StandardFonts } from "pdf-lib";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  calculateBarcodeBars,
  buildBarcodePdfFilename,
  buildBatchBarcodePdfFilename,
} from "@shared/barcodeEncoding";
import { COMPANY_IDENTITY as CO } from "@shared/companyIdentity";
import {
  BARCODE_ONLY_HEIGHT_THRESHOLD_MM,
  BARCODE_ONLY_PAD_Y_MM,
  labelHorizontalPaddingMm,
  snappedBarcodeWidthMm,
} from "@shared/barcodeLabelPolicy";

export type BarcodePdfPreset = "50x30" | "50x25" | "60x40" | "artwork" | "a4";

export interface GenerateBarcodePdfInput {
  barcode: string;
  productName?: string | null;
  unitName?: string | null;
  retailPrice?: string | number | null;
  brand?: string | null;
  modelName?: string | null;
  sku?: string | null;
  showName?: boolean;
  showPrice?: boolean;
  preset?: BarcodePdfPreset;
  widthMm?: number;
  heightMm?: number;
}

export interface GenerateBarcodePdfResult {
  pdfBytes: Uint8Array;
  base64: string;
  filename: string;
}

export interface BarcodeBatchItemInput {
  barcode: string;
  productName?: string | null;
  unitName?: string | null;
  retailPrice?: string | number | null;
  brand?: string | null;
  modelName?: string | null;
  sku?: string | null;
  showName?: boolean;
  showPrice?: boolean;
  count: number;
}

export interface GenerateBarcodeBatchPdfInput {
  items: BarcodeBatchItemInput[];
  layout?: "individual_pages" | "a4_grid";
  widthMm?: number;
  heightMm?: number;
  showName?: boolean;
  showPrice?: boolean;
}

export interface GenerateBarcodeBatchPdfResult {
  pdfBytes: Uint8Array;
  base64: string;
  filename: string;
  totalLabels: number;
}

// ── تحويل المليمتر لنقاط PDF (1 mm = 72 / 25.4 pt) ──
const MM_TO_PT = 72 / 25.4;

const BLACK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const GRAY_DARK = rgb(0.2, 0.2, 0.2);
const GRAY_MUTED = rgb(0.45, 0.45, 0.45);
const BORDER_LIGHT = rgb(0.85, 0.85, 0.85);

const RTL_SCRIPT_RE = /[\u0621-\u064A\u066E-\u06D3\u06D5\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_BRACKET_MIRROR: Record<string, string> = {
  "(": ")",
  ")": "(",
  "[": "]",
  "]": "[",
  "{": "}",
  "}": "{",
};

function formatRtlBidiSegment(segment: string): string {
  if (!segment) return segment;
  if (!RTL_SCRIPT_RE.test(segment)) {
    return Array.from(segment)
      .reverse()
      .map((ch) => RTL_BRACKET_MIRROR[ch] ?? ch)
      .join("");
  }
  return segment.replace(/[()[\]{}]/g, (ch) => RTL_BRACKET_MIRROR[ch] ?? ch);
}

const LTR_ATOM_SRC = String.raw`(?:(?<![0-9A-Za-z\u0600-\u06FF])[+-](?=[0-9]))?[0-9A-Za-z]+(?:[+\-.,/:_@]+[0-9A-Za-z]+)*%?`;
const LTR_PAREN_ATOM_SRC = String.raw`\(${LTR_ATOM_SRC}(?: +${LTR_ATOM_SRC})*\)|\[${LTR_ATOM_SRC}(?: +${LTR_ATOM_SRC})*\]`;
const LTR_NOT_GLUED_SRC = String.raw`(?![\u0600-\u06FF]|[0-9A-Za-z%]|[+\-.,/:_@]+[0-9A-Za-z])`;
const LTR_STANDALONE_SRC = String.raw`(?:${LTR_PAREN_ATOM_SRC}|${LTR_ATOM_SRC})${LTR_NOT_GLUED_SRC}`;
const LTR_LATIN_STANDALONE_SRC = String.raw`(?=[^ ()[\]]*[A-Za-z])${LTR_STANDALONE_SRC}`;
const LTR_INTL_PHONE_SRC = String.raw`(?<![0-9A-Za-z\u0600-\u06FF])\+[0-9][0-9\-]*${LTR_NOT_GLUED_SRC}(?: +[0-9][0-9\-]*${LTR_NOT_GLUED_SRC})+`;
const LTR_RUN = new RegExp(
  [
    String.raw`${LTR_LATIN_STANDALONE_SRC}(?:(?: +|: +)${LTR_STANDALONE_SRC})*`,
    String.raw`${LTR_STANDALONE_SRC}(?: +${LTR_LATIN_STANDALONE_SRC})(?:(?: +|: +)${LTR_STANDALONE_SRC})*`,
    LTR_INTL_PHONE_SRC,
    LTR_STANDALONE_SRC,
    LTR_ATOM_SRC,
  ].join("|"),
  "g",
);

export function layoutRtlBidiSegments(text: string): Array<{ text: string; isLtr: boolean }> {
  const out: Array<{ text: string; isLtr: boolean }> = [];
  let last = 0;
  for (const m of Array.from(text.matchAll(LTR_RUN))) {
    const idx = m.index ?? 0;
    if (idx > last) {
      out.push({ text: formatRtlBidiSegment(text.slice(last, idx)), isLtr: false });
    }
    out.push({ text: m[0], isLtr: true });
    last = idx + m[0].length;
  }
  if (last < text.length) {
    out.push({ text: formatRtlBidiSegment(text.slice(last)), isLtr: false });
  }
  return out;
}

let cachedCairoBytes: Uint8Array | null = null;

async function getCairoBytes(): Promise<Uint8Array> {
  if (cachedCairoBytes) return cachedCairoBytes;
  const filename = "Cairo-Variable.ttf";
  const candidates = [
    path.resolve(process.cwd(), "server", "assets", "fonts", filename),
    path.resolve(process.cwd(), "dist", "public", "fonts", filename),
    path.resolve(process.cwd(), "client", "public", "fonts", filename),
  ];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const bytes = new Uint8Array(await readFile(candidate));
      cachedCairoBytes = bytes;
      return bytes;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`تعذّر تحميل خط Cairo: ${filename}`);
}

export { buildBarcodePdfFilename, buildBatchBarcodePdfFilename };

interface DrawContext {
  cairo: PDFFont;
  helv: PDFFont;
  helvBold: PDFFont;
}

/**
 * رسم نص عربي RTL في موضع محدد مع صون تسلسل المقاطع اللاتينية والأرقام LTR.
 */
function drawAr(
  pg: PDFPage,
  font: PDFFont,
  text: string,
  xRight: number,
  yy: number,
  size: number,
  color = BLACK,
  bold = false,
) {
  const put = (t: string, x: number) => {
    pg.drawText(t, { x, y: yy, font, size, color });
    if (bold) pg.drawText(t, { x: x + 0.28, y: yy, font, size, color });
  };
  let cursor = xRight;
  for (const part of layoutRtlBidiSegments(text)) {
    if (!part.text) continue;
    const w = font.widthOfTextAtSize(part.text, size);
    put(part.text, cursor - w);
    cursor -= w;
  }
}

function measureRtlWidth(font: PDFFont, text: string, size: number): number {
  return layoutRtlBidiSegments(text).reduce(
    (sum, p) => sum + (p.text ? font.widthOfTextAtSize(p.text, size) : 0),
    0,
  );
}

function ellipsizeRtl(font: PDFFont, text: string, size: number, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  let s = text.trim();
  if (measureRtlWidth(font, s, size) <= maxWidth) return s;
  while (s.length > 1 && measureRtlWidth(font, `${s}…`, size) > maxWidth) {
    s = s.slice(0, -1).trimEnd();
  }
  return `${s}…`;
}

function drawArCentered(
  pg: PDFPage,
  font: PDFFont,
  text: string,
  centerX: number,
  yy: number,
  size: number,
  color = BLACK,
  bold = false,
) {
  const width = measureRtlWidth(font, text, size);
  drawAr(pg, font, text, centerX + width / 2, yy, size, color, bold);
}

/** الملصق الصغير للقضبان وحدها؛ نفس الهوامش وعرض الوحدة في المتصفح والمسار الحراري. */
function renderCompactLabel(
  pg: PDFPage,
  input: GenerateBarcodePdfInput,
  ox: number,
  oy: number,
  w: number,
  h: number,
) {
  const barcodeData = calculateBarcodeBars(input.barcode);
  const widthMm = w / MM_TO_PT;
  const heightMm = h / MM_TO_PT;
  const barcodeWidthMm = snappedBarcodeWidthMm(
    barcodeData.totalWidth,
    widthMm,
    heightMm,
  ) || widthMm - 2 * labelHorizontalPaddingMm(heightMm);
  const actualWidth = barcodeWidthMm * MM_TO_PT;
  const moduleWidth = actualWidth / barcodeData.totalWidth;
  const barcodeStartX = ox + (w - actualWidth) / 2;
  const padY = BARCODE_ONLY_PAD_Y_MM * MM_TO_PT;
  for (const bar of barcodeData.bars) {
    pg.drawRectangle({
      x: barcodeStartX + bar.x * moduleWidth,
      y: oy + padY,
      width: bar.width * moduleWidth,
      height: h - 2 * padY,
      color: BLACK,
    });
  }
}

/**
 * رسم ملصق باركود صناعي كامل داخل مستطيل محدد (originX, originY, widthPt, heightPt).
 */
function renderSingleLabel(
  pg: PDFPage,
  ctx: DrawContext,
  input: GenerateBarcodePdfInput,
  ox: number,
  oy: number,
  w: number,
  h: number,
  showBorder = false,
) {
  // خلفية بيضاء نقية
  pg.drawRectangle({
    x: ox,
    y: oy,
    width: w,
    height: h,
    color: WHITE,
    borderColor: showBorder ? BORDER_LIGHT : undefined,
    borderWidth: showBorder ? 0.5 : 0,
  });

  if (h < BARCODE_ONLY_HEIGHT_THRESHOLD_MM * MM_TO_PT) {
    renderCompactLabel(pg, input, ox, oy, w, h);
    return;
  }

  const barcodeData = calculateBarcodeBars(input.barcode);
  const centerX = ox + w / 2;

  // 1. أعلى الملصق: اسم المنتج (ديناميكي الحجم مع اقتطاع بنقاط لمنع تجاوز الحدود)
  const allowName = input.showName !== false;
  const allowPrice = input.showPrice !== false;
  const rawName = allowName ? (input.productName || "").trim() : "";
  const maxTitleWidth = Math.max(20, w - 12); // هوامش جانبية 6pt

  let titleFontSize = h >= 100 ? 10 : h >= 80 ? 8.5 : 7.5;
  let titleY = oy + h - titleFontSize - (h >= 100 ? 7 : 5);
  let name = rawName;
  if (name) {
    while (
      titleFontSize > 6 &&
      measureRtlWidth(ctx.cairo, name, titleFontSize) > maxTitleWidth
    ) {
      titleFontSize -= 0.5;
    }
    name = ellipsizeRtl(ctx.cairo, name, titleFontSize, maxTitleWidth);
    titleY = oy + h - titleFontSize - (h >= 100 ? 7 : 5);
    drawArCentered(
      pg,
      ctx.cairo,
      name,
      centerX,
      titleY,
      titleFontSize,
      BLACK,
      true,
    );
  }

  // سطر إضافي للمواصفة/الوحدة/الموديل/SKU إن اتسعت المساحة
  const unit = allowName ? (input.unitName || "").trim() : "";
  const brand = allowName ? (input.brand || "").trim() : "";
  const modelName = allowName ? (input.modelName || "").trim() : "";
  const sku = allowName ? (input.sku || "").trim() : "";
  const rawExtraLine = [
    unit && unit !== "قطعة" ? `الوحدة: ${unit}` : null,
    brand ? `الماركة: ${brand}` : null,
    modelName ? `الموديل: ${modelName}` : null,
    sku ? `SKU: ${sku}` : null,
  ]
    .filter(Boolean)
    .join("  ·  ");

  const subY = oy + h - titleFontSize - (h >= 100 ? 19 : 14);
  const showExtraLine = Boolean(rawExtraLine && h >= 80);
  if (showExtraLine) {
    let subFontSize = 6;
    while (subFontSize > 4.5 && measureRtlWidth(ctx.cairo, rawExtraLine, subFontSize) > maxTitleWidth) {
      subFontSize -= 0.5;
    }
    const extraLine = ellipsizeRtl(ctx.cairo, rawExtraLine, subFontSize, maxTitleWidth);
    drawArCentered(
      pg,
      ctx.cairo,
      extraLine,
      centerX,
      subY,
      subFontSize,
      GRAY_MUTED,
      false,
    );
  }

  // 2. تجهيز قياسات التذييل وأرقام HRI قبل حساب موضع القضبان لمنع أي تداخل عمودي
  const footerY = oy + 4;
  const priceVal = allowPrice && input.retailPrice ? String(input.retailPrice).trim() : "";
  let priceText = "";
  let priceFontSize = 0;
  let priceWidth = 0;
  if (priceVal && priceVal !== "0") {
    const numPrice = Number(priceVal.replace(/[^0-9.]/g, ""));
    const formattedPrice =
      !isNaN(numPrice) && numPrice > 0
        ? `${numPrice.toLocaleString("en-US")} د.ع`
        : `${priceVal} د.ع`;
    priceText = `السعر: ${formattedPrice}`;
    priceFontSize = 6.5;
    while (priceFontSize > 5 && measureRtlWidth(ctx.cairo, priceText, priceFontSize) > maxTitleWidth) {
      priceFontSize -= 0.5;
    }
    priceWidth = measureRtlWidth(ctx.cairo, priceText, priceFontSize);
  }

  const fullCompanyLabel = CO.sub || "الرؤية العربية";
  const shortCompanyLabel = CO.short || "مكتبة العربية";
  const companyFontSize = 5.8;
  const minGap = priceWidth > 0 ? 16 : 12;
  let companyLabel: string | null = fullCompanyLabel;
  if (priceWidth > 0 && w < 100) {
    companyLabel = null;
  } else if (measureRtlWidth(ctx.cairo, fullCompanyLabel, companyFontSize) + priceWidth + minGap > w) {
    if (measureRtlWidth(ctx.cairo, shortCompanyLabel, companyFontSize) + priceWidth + minGap <= w) {
      companyLabel = shortCompanyLabel;
    } else if (priceWidth > 0) {
      companyLabel = null;
    } else {
      companyLabel = shortCompanyLabel;
    }
  }

  // 3. أرقام الباركود المقروءة بشرياً (HRI) — تحجيم تلقائي لعرض الملصق (w - 8)
  const hriText = barcodeData.hriFormatted;
  let hriFontSize = h >= 100 ? 8 : 7.2;
  const maxHriWidth = Math.max(20, w - 8);
  while (hriFontSize > 4.5 && ctx.helvBold.widthOfTextAtSize(hriText, hriFontSize) > maxHriWidth) {
    hriFontSize -= 0.4;
  }

  // 4. وسط الملصق: الباركود المتجهي بموضع barY ديناميكي يمنع التصادم مع التذييل أو العنوان
  const targetBarWidth = w * 0.82;
  const moduleWidth = targetBarWidth / barcodeData.totalWidth;
  const actualBarcodeWidth = barcodeData.totalWidth * moduleWidth;
  const barcodeStartX = ox + (w - actualBarcodeWidth) / 2;

  const footerFontMax = Math.max(priceFontSize, companyLabel ? companyFontSize : 0);
  const barY = Math.max(oy + (h >= 80 ? 22 : 18), footerY + footerFontMax + hriFontSize + 5);
  const maxBarTop = showExtraLine ? subY - 3 : name ? titleY - 3 : oy + h - 4;
  const barHeight = Math.max(10, Math.min(Math.max(16, h * 0.35), maxBarTop - barY));

  for (const bar of barcodeData.bars) {
    pg.drawRectangle({
      x: barcodeStartX + bar.x * moduleWidth,
      y: barY,
      width: bar.width * moduleWidth,
      height: barHeight,
      color: BLACK,
    });
  }

  const hriY = barY - hriFontSize - 1.5;
  const hriWidth = ctx.helvBold.widthOfTextAtSize(hriText, hriFontSize);
  pg.drawText(hriText, {
    x: centerX - hriWidth / 2,
    y: hriY,
    font: ctx.helvBold,
    size: hriFontSize,
    color: BLACK,
  });

  // 5. أسفل الملصق: السعر وهوية الشركة
  if (priceText) {
    drawAr(pg, ctx.cairo, priceText, ox + w - 6, footerY, priceFontSize, GRAY_DARK, true);
  }
  if (companyLabel) {
    drawAr(
      pg,
      ctx.cairo,
      companyLabel,
      ox + measureRtlWidth(ctx.cairo, companyLabel, companyFontSize) + 6,
      footerY,
      companyFontSize,
      GRAY_MUTED,
      false,
    );
  }
}

/**
 * رسم صفحة باركود متّجه صافٍ (Artwork Mode) لمصممي العلب والمطابع.
 */
function renderArtwork(
  pg: PDFPage,
  ctx: DrawContext,
  input: GenerateBarcodePdfInput,
  pageW: number,
  pageH: number,
) {
  const barcodeData = calculateBarcodeBars(input.barcode);
  const moduleWidth = 1.15; // عرض معياري ممتاز للطباعة المتجهية
  const actualBarcodeWidth = barcodeData.totalWidth * moduleWidth;
  const barcodeStartX = (pageW - actualBarcodeWidth) / 2;
  const barHeight = 40;
  const barY = 22;

  // رسم القضبان
  for (const bar of barcodeData.bars) {
    pg.drawRectangle({
      x: barcodeStartX + bar.x * moduleWidth,
      y: barY,
      width: Math.max(0.7, bar.width * moduleWidth),
      height: barHeight,
      color: BLACK,
    });
  }

  // رسم الأرقام HRI
  const hriFontSize = 9.5;
  const hriY = barY - hriFontSize - 2.5;
  const hriText = barcodeData.hriFormatted;
  const hriWidth = ctx.helvBold.widthOfTextAtSize(hriText, hriFontSize);
  pg.drawText(hriText, {
    x: (pageW - hriWidth) / 2,
    y: hriY,
    font: ctx.helvBold,
    size: hriFontSize,
    color: BLACK,
  });

  // اسم المنتج أعلى الباركود إن وُجد
  const name = input.showName !== false ? (input.productName || "").trim() : "";
  if (name) {
    drawArCentered(
      pg,
      ctx.cairo,
      name,
      pageW / 2,
      barY + barHeight + 8,
      9,
      BLACK,
      true,
    );
  }
}

/**
 * رسم ورقة A4 كاملة تحتوي على شبكة 24 ملصقاً (3 أعمدة × 8 صفوف) من مقاس 50×30 مم.
 */
function renderA4Sheet(
  pg: PDFPage,
  ctx: DrawContext,
  input: GenerateBarcodePdfInput,
) {
  // A4: 210mm × 297mm = 595.28 pt × 841.89 pt
  const cols = 3;
  const rows = 8;
  const labelWPt = 50 * MM_TO_PT; // ~141.73 pt
  const labelHPt = 30 * MM_TO_PT; // ~85.04 pt

  // حساب الهوامش لتوسيط الشبكة
  const totalGridW = cols * labelWPt;
  const totalGridH = rows * labelHPt;
  const marginX = (595.28 - totalGridW) / 2; // ~85 pt
  const marginY = (841.89 - totalGridH) / 2; // ~80 pt

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const ox = marginX + c * labelWPt;
      // ترتيب من الأعلى إلى الأسفل
      const oy = 841.89 - marginY - (r + 1) * labelHPt;
      renderSingleLabel(pg, ctx, input, ox, oy, labelWPt, labelHPt, true);
    }
  }
}

/**
 * التوليد الخادمي الرئيسي لوثيقة PDF عالية الدقة.
 */
export async function generateBarcodePdf(
  input: GenerateBarcodePdfInput,
): Promise<GenerateBarcodePdfResult> {
  const code = (input.barcode || "").trim();
  if (!code) throw new Error("لا يوجد باركود لتوليد ملف PDF");

  const preset = input.preset ?? "50x30";
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);

  const cairoBytes = await getCairoBytes();
  const cairo = await pdf.embedFont(cairoBytes, { subset: true });
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const helvBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const ctx: DrawContext = { cairo, helv, helvBold };

  let pageW = 50 * MM_TO_PT;
  let pageH = 30 * MM_TO_PT;

  if (input.widthMm && input.heightMm && !input.preset) {
    pageW = Math.max(10, input.widthMm) * MM_TO_PT;
    pageH = Math.max(10, input.heightMm) * MM_TO_PT;
    const page = pdf.addPage([pageW, pageH]);
    renderSingleLabel(page, ctx, input, 0, 0, pageW, pageH, false);
  } else if (preset === "50x25") {
    pageW = 50 * MM_TO_PT;
    pageH = 25 * MM_TO_PT;
    const page = pdf.addPage([pageW, pageH]);
    renderSingleLabel(page, ctx, input, 0, 0, pageW, pageH, false);
  } else if (preset === "60x40") {
    pageW = 60 * MM_TO_PT;
    pageH = 40 * MM_TO_PT;
    const page = pdf.addPage([pageW, pageH]);
    renderSingleLabel(page, ctx, input, 0, 0, pageW, pageH, false);
  } else if (preset === "artwork") {
    const barcodeData = calculateBarcodeBars(code);
    pageW = Math.max(160, barcodeData.totalWidth * 1.15 + 30);
    pageH = 80;
    const page = pdf.addPage([pageW, pageH]);
    renderArtwork(page, ctx, input, pageW, pageH);
  } else if (preset === "a4") {
    pageW = 210 * MM_TO_PT;
    pageH = 297 * MM_TO_PT;
    const page = pdf.addPage([pageW, pageH]);
    renderA4Sheet(page, ctx, input);
  } else {
    // 50x30 (الافتراضي القياسي)
    pageW = 50 * MM_TO_PT;
    pageH = 30 * MM_TO_PT;
    const page = pdf.addPage([pageW, pageH]);
    renderSingleLabel(page, ctx, input, 0, 0, pageW, pageH, false);
  }

  const pdfBytes = await pdf.save();
  const base64 = Buffer.from(pdfBytes).toString("base64");
  const filename = buildBarcodePdfFilename({
    productName: input.productName,
    unitName: input.unitName,
    barcode: code,
  });

  return { pdfBytes, base64, filename };
}

/**
 * توليد PDF متّجهي عالي الدقة لدفعة ملصقات (Batch Export).
 * مخصص لشاشة طباعة الملصقات لطباعة القائمة دفعة واحدة:
 * 1. نمط individual_pages: صفحة لكل ملصق بحجم الملصق المختار (لرول طابعات الباركود الحرارية).
 * 2. نمط a4_grid: شبكة ملصقات منظمة في صفحات A4 (24 ملصق لكل ورقة في شبكة 3×8).
 */
export async function generateBarcodeBatchPdf(
  input: GenerateBarcodeBatchPdfInput,
): Promise<GenerateBarcodeBatchPdfResult> {
  const validItems = (input.items || []).filter(
    (item) => item && (item.barcode || "").trim().length > 0 && item.count > 0,
  );
  if (!validItems.length) {
    throw new Error("لا توجد عناصر بباركود صالح لتوليد دفعة الملصقات");
  }

  // توسيع العناصر بحسب عدد النسخ متوافقا مع سقف الواجهة والراوتر (500 للسطر و2500 للدفعة)
  const expanded: BarcodeBatchItemInput[] = [];
  for (const item of validItems) {
    const qty = Math.min(Math.max(1, item.count), 500);
    const mergedItem: BarcodeBatchItemInput = {
      ...item,
      showName: item.showName ?? input.showName,
      showPrice: item.showPrice ?? input.showPrice,
    };
    for (let i = 0; i < qty; i++) {
      expanded.push(mergedItem);
      if (expanded.length >= 2500) break;
    }
    if (expanded.length >= 2500) break;
  }

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);

  const cairoBytes = await getCairoBytes();
  const cairo = await pdf.embedFont(cairoBytes, { subset: true });
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const helvBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const ctx: DrawContext = { cairo, helv, helvBold };

  const layout = input.layout ?? "individual_pages";

  if (layout === "a4_grid") {
    // شبكة A4 ديناميكية تحترم widthMm/heightMm مع هامش أمان 20مم (50×30 ⇒ 3×8 = 24 ملصقاً لكل ورقة)
    const a4W = 210 * MM_TO_PT;
    const a4H = 297 * MM_TO_PT;
    const labelWPt = Math.min(
      a4W - 16 * MM_TO_PT,
      (input.widthMm && input.widthMm >= 10 ? input.widthMm : 50) * MM_TO_PT,
    );
    const labelHPt = Math.min(
      a4H - 16 * MM_TO_PT,
      (input.heightMm && input.heightMm >= 10 ? input.heightMm : 30) * MM_TO_PT,
    );
    const minMarginPt = 20 * MM_TO_PT;
    const cols = Math.max(1, Math.floor((a4W - 2 * minMarginPt) / labelWPt));
    const rows = Math.max(1, Math.floor((a4H - 2 * minMarginPt) / labelHPt));
    const perPage = cols * rows;
    const totalGridW = cols * labelWPt;
    const totalGridH = rows * labelHPt;
    const marginX = (a4W - totalGridW) / 2;
    const marginY = (a4H - totalGridH) / 2;

    let currentPage: PDFPage | null = null;

    for (let i = 0; i < expanded.length; i++) {
      const idxOnPage = i % perPage;
      if (idxOnPage === 0) {
        currentPage = pdf.addPage([a4W, a4H]);
      }
      const r = Math.floor(idxOnPage / cols);
      const c = idxOnPage % cols;
      const ox = marginX + c * labelWPt;
      const oy = a4H - marginY - (r + 1) * labelHPt;

      renderSingleLabel(
        currentPage!,
        ctx,
        expanded[i],
        ox,
        oy,
        labelWPt,
        labelHPt,
        true,
      );
    }
  } else {
    // رول ملصقات: صفحة منفصلة لكل ملصق
    const pageW =
      (input.widthMm && input.widthMm >= 10 ? input.widthMm : 50) * MM_TO_PT;
    const pageH =
      (input.heightMm && input.heightMm >= 10 ? input.heightMm : 30) * MM_TO_PT;

    for (const item of expanded) {
      const page = pdf.addPage([pageW, pageH]);
      renderSingleLabel(page, ctx, item, 0, 0, pageW, pageH, false);
    }
  }

  const pdfBytes = await pdf.save();
  const base64 = Buffer.from(pdfBytes).toString("base64");
  const filename = buildBatchBarcodePdfFilename({
    totalCount: expanded.length,
    itemCount: validItems.length,
  });

  return { pdfBytes, base64, filename, totalLabels: expanded.length };
}
