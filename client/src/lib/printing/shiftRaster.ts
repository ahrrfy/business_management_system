import { paymentMethodTerm } from "@shared/terms";
// الراسم الحراري المُعلَّم لإيصالَي الوردية (فتح + إغلاق/Z) — يرسم التصميم المعتمد
// (شعار + شارات معكوسة + كتل بارزة + تسوية صندوق + توقيعات) على Canvas 576px ثم يحوّله
// نقطية ESC/POS. هذا هو نظير receiptRaster.ts/workOrderRaster.ts لإيصالات الوردية، كي
// يُطبع التصميم المُعلَّم نفسه على المسار الصامت (جسر الخادم / WebUSB) لا التخطيط المبسّط.
//
// قيد: كل العناصر بأسود صافٍ (#000) والكتل المعكوسة خلفية سوداء + نصّ أبيض، بعتبة لمعان
// مرفوعة (THRESHOLD) لتسمين الخطوط فيظهر الإيصال غامقاً واضحاً لا باهتاً.
import { imageDataToRaster, type Raster } from "./escpos";
import { fmtBaghdadDate, fmtBaghdadDateTime, fmtBaghdadTime } from "../date";
import { moneyInput, round2 } from "../money";
import { CO, RECEIPT_PHONES, fmt, logoUrl } from "./brand";
import type { ShiftOpenData, ShiftCloseData } from "./printTemplates";
import { CARD_BRAND_LOGO_URL, isCardPaymentMethod } from "./cardBrandLogos";
import {
  evaluatePrintCondition,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { RICH_FLOW_BLOCK_KINDS } from "./customPrintBlocksHtml";
import { getActivePrintDesign } from "./printDesignStore";
import { resolveReceiptDotsWidth } from "./receiptLayout";
import { loadFloatingElementImages, loadImage } from "./receiptLayoutAssets";
import { drawFloatingElementsOnCanvas } from "./receiptLayoutFooter";
import { formatArabicMoneyWords } from "./tafqit";

const PAD = 16;
const THRESHOLD = 160;

export interface ShiftReportWaterfallLike {
  cashReconciliationBreakdown?: {
    cashSales?: string | number | null;
    priorInvoiceCollections?: string | number | null;
    otherCashIn?: string | number | null;
    cashRefunds?: string | number | null;
    otherCashOut?: string | number | null;
    expenses?: string | number | null;
    cashDrops?: string | number | null;
  } | null;
  cashReconciliation?: {
    cashSales?: string | number | null;
    priorInvoiceCollections?: string | number | null;
    otherCashIn?: string | number | null;
    cashRefunds?: string | number | null;
    otherCashOut?: string | number | null;
    expenses?: string | number | null;
    cashDrops?: string | number | null;
  } | null;
  deliveryInTotal?: string | number | null;
  shopPaidDeliverySummary?: ShiftCloseData["shopPaidDeliverySummary"];
  shift?: { varianceReason?: string | null } | null;
}

/** استخراج شلال النقد الكامل (مبيعات نقدية + تحصيلات سابقة + تسليمات مناديب − مرتجعات − مصروفات − تسليمات خزينة) لإيصال إغلاق الوردية. */
export function buildShiftCloseBreakdownProps(rep: ShiftReportWaterfallLike | null | undefined) {
  const br = rep?.cashReconciliationBreakdown ?? rep?.cashReconciliation;
  if (!br) return {};
  const otherIn = moneyInput(br.otherCashIn ?? 0);
  const rawRemitIn = moneyInput(rep?.deliveryInTotal ?? 0);
  const remitIn = rawRemitIn.gt(0) ? (rawRemitIn.lt(otherIn) ? rawRemitIn : otherIn) : moneyInput(0);
  const priorAndOtherIn = moneyInput(br.priorInvoiceCollections ?? 0).plus(otherIn).minus(remitIn);
  const refundsAndOtherOut = moneyInput(br.cashRefunds ?? 0).plus(moneyInput(br.otherCashOut ?? 0));
  const varianceReason = rep?.shift?.varianceReason ?? null;
  return {
    cashSalesTotal: round2(moneyInput(br.cashSales ?? 0)).toFixed(2),
    priorCollectionsTotal: round2(priorAndOtherIn).toFixed(2),
    remittancesInTotal: round2(remitIn).toFixed(2),
    cashRefundsTotal: round2(refundsAndOtherOut).toFixed(2),
    expensesTotal: round2(moneyInput(br.expenses ?? 0)).toFixed(2),
    cashDropsTotal: round2(moneyInput(br.cashDrops ?? 0)).toFixed(2),
    shopPaidDeliverySummary: rep?.shopPaidDeliverySummary ?? null,
    varianceReason,
  };
}



async function ensureFonts(): Promise<void> {
  try {
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (!fonts) return;
    const sample = "مكتبة العربية الوردية الرصيد الافتتاحي 0123 IQD";
    await Promise.all(
      ["600 24px Cairo", "700 26px Cairo", "800 28px Cairo", "900 30px Cairo", "900 38px Cairo", "900 48px Cairo"].map(
        (f) => fonts.load(f, sample).catch(() => undefined),
      ),
    );
  } catch { /* تدهور سلس */ }
}

function calcDuration(openedAt: Date | string | null, closedAt: Date): string {
  if (!openedAt) return "—";
  const ms = closedAt.getTime() - new Date(openedAt).getTime();
  if (ms < 0) return "—";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h === 0) return `${m} دقيقة`;
  return m > 0 ? `${h} ساعة ${m} دقيقة` : `${h} ساعة`;
}

function solidLine(ctx: CanvasRenderingContext2D, y: number, W: number, lw = 3): void {
  ctx.save(); ctx.fillStyle = "#000"; ctx.fillRect(PAD, y, W - PAD * 2, lw); ctx.restore();
}

function dashedLine(ctx: CanvasRenderingContext2D, y: number, W: number): void {
  ctx.save(); ctx.strokeStyle = "#000"; ctx.lineWidth = 1.5; ctx.setLineDash([7, 5]);
  ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(W - PAD, y); ctx.stroke(); ctx.restore();
}

/** يضبط حجم النص داخل عمود ثابت من دون قص مبلغ مالي أو السماح له بدخول العمود المجاور. */
function fitFont(
  ctx: CanvasRenderingContext2D,
  weight: number,
  preferredPx: number,
  minPx: number,
  text: string,
  maxWidth: number,
  fontStack = '"Cairo", sans-serif',
): void {
  let px = preferredPx;
  do {
    ctx.font = `${weight} ${px}px ${fontStack}`;
    if (ctx.measureText(text).width <= maxWidth || px === minPx) return;
    px -= 1;
  } while (px >= minPx);
}

/** يلفّ النص وفق القياس الفعلي للخط، ويقسّم الكلمة الطويلة كي لا تُقصّ خارج الورق. */
function wrapMeasuredText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  let current = "";
  const tokens = text.trim().split(/\s+/);
  for (const token of tokens) {
    const candidate = current ? `${current} ${token}` : token;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    current = "";
    let fragment = "";
    for (const char of Array.from(token)) {
      const next = fragment + char;
      if (fragment && ctx.measureText(next).width > maxWidth) {
        lines.push(fragment);
        fragment = char;
      } else {
        fragment = next;
      }
    }
    current = fragment;
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function fillTextDirection(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  direction: CanvasDirection,
): void {
  const previous = ctx.direction;
  ctx.direction = direction;
  ctx.fillText(text, x, y);
  ctx.direction = previous;
}

function valueDirection(text: string): CanvasDirection {
  if (/[\u0600-\u06FF]/.test(text)) return "rtl";
  return /^[#(+−\-\d]/.test(text.trim()) ? "ltr" : "rtl";
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** كتلة معكوسة (خلفية سوداء) بزوايا خفيفة — تُرسم من y بارتفاع h. */
function invertedBlock(ctx: CanvasRenderingContext2D, y: number, h: number, W: number): void {
  ctx.save(); ctx.fillStyle = "#000"; roundRectPath(ctx, PAD, y, W - PAD * 2, h, 5); ctx.fill(); ctx.restore();
}

/** إطار (بلا تعبئة) — لصناديق التحقق/النقد البارزة. */
function strokeBox(ctx: CanvasRenderingContext2D, y: number, h: number, W: number, lw = 2): void {
  ctx.save(); ctx.strokeStyle = "#000"; ctx.lineWidth = lw;
  roundRectPath(ctx, PAD + lw / 2, y, W - PAD * 2 - lw, h, 4); ctx.stroke(); ctx.restore();
}

/** رأس الشركة المدمج للتذاكر الداخلية للوردية وفق تصميم استوديو المطبوعات. يعيد y بعد الرسم. */
async function drawHeader(
  ctx: CanvasRenderingContext2D,
  y: number,
  W: number,
  design: PrintSurfaceDesign,
  tplCtx: PrintTemplateContext,
  logo: HTMLImageElement | null,
  fontStack = '"Cairo", sans-serif',
): Promise<number> {
  const fullW = W - PAD * 2;
  if (design.showLogo && logo) {
    const logoPx = Math.min(
      Math.max(Math.round((design.logoSize || 38) * 1.45), 36),
      W <= 384 ? 72 : 92,
    );
    const natW = logo.naturalWidth || logoPx;
    const natH = logo.naturalHeight || logoPx;
    const scale = Math.min(logoPx / natW, logoPx / natH);
    const drawW = Math.round(natW * scale);
    const drawH = Math.round(natH * scale);
    ctx.drawImage(logo, Math.round((W - drawW) / 2), y, drawW, drawH);
    y += drawH + 2;
  }
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  const titleText = resolvePrintTemplateVars(
    design.primaryTitle?.trim() || CO.short || CO.sub || "مكتبة العربية",
    tplCtx,
  );
  const titlePx = Math.min(
    Math.max(Math.round((design.primaryTitleSize || 16) * 1.6), 20),
    34,
  );
  ctx.font = `900 ${titlePx}px ${fontStack}`;
  for (const ln of wrapMeasuredText(ctx, titleText, fullW)) {
    y += titlePx + 2;
    ctx.fillText(ln, W / 2, y);
  }
  const legalName = String(CO.name || "").trim();
  if (design.showLegalCompany && legalName && legalName !== titleText) {
    ctx.font = `700 16px ${fontStack}`;
    for (const ln of wrapMeasuredText(ctx, legalName, fullW)) {
      y += 20;
      ctx.fillText(ln, W / 2, y);
    }
  }
  if (design.showSubtitle) {
    const subText = resolvePrintTemplateVars(
      design.subtitleText?.trim() || CO.subtitle || "للطباعة والقرطاسية",
      tplCtx,
    );
    if (subText) {
      ctx.font = `700 18px ${fontStack}`;
      for (const ln of wrapMeasuredText(ctx, subText, fullW)) {
        y += 22;
        ctx.fillText(ln, W / 2, y);
      }
    }
  }
  y += 10; solidLine(ctx, y, W, 3); y += 6;
  return y;
}

/** شارة عنوان معكوسة مدمجة: سطر رئيسي + سطر فرعي. يعيد y بعد الرسم. */
function drawBadge(
  ctx: CanvasRenderingContext2D,
  y: number,
  W: number,
  title: string,
  subtitle: string,
  fontStack = '"Cairo", sans-serif',
): number {
  const h = 58;
  invertedBlock(ctx, y, h, W);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  fitFont(ctx, 900, 24, 17, title, W - PAD * 2 - 16, fontStack);
  ctx.fillText(title, W / 2, y + 27);
  fitFont(ctx, 600, 17, 13, subtitle, W - PAD * 2 - 16, fontStack);
  ctx.fillText(subtitle, W / 2, y + 49);
  ctx.fillStyle = "#000";
  return y + h + 10;
}

/** صف بيانات (تسمية يمين/قيمة يسار) + خط dashed أسفله. يعيد y بعد الرسم. */
function metaRow(
  ctx: CanvasRenderingContext2D,
  y: number,
  W: number,
  label: string,
  value: string,
  advance = 34,
  fontStack = '"Cairo", sans-serif',
): number {
  const innerW = W - PAD * 2;
  ctx.fillStyle = "#000";
  ctx.font = `600 21px ${fontStack}`;
  const lw = ctx.measureText(label).width;
  ctx.font = `800 22px ${fontStack}`;
  const vw = ctx.measureText(value).width;
  if (lw + vw + 14 <= innerW) {
    ctx.font = `600 21px ${fontStack}`; ctx.textAlign = "right"; ctx.fillText(label, W - PAD, y);
    ctx.font = `800 22px ${fontStack}`; ctx.textAlign = "left";
    fillTextDirection(ctx, value, PAD, y, valueDirection(value));
    dashedLine(ctx, y + 9, W);
    return y + advance;
  }
  const availVal = Math.max(110, innerW - lw - 12);
  fitFont(ctx, 800, 22, 15, value, availVal, fontStack);
  if (lw + ctx.measureText(value).width + 10 <= innerW) {
    const vf = ctx.font;
    ctx.font = `600 20px ${fontStack}`; ctx.textAlign = "right"; ctx.fillText(label, W - PAD, y);
    ctx.font = vf; ctx.textAlign = "left";
    fillTextDirection(ctx, value, PAD, y, valueDirection(value));
    dashedLine(ctx, y + 9, W);
    return y + advance;
  }
  ctx.font = `600 20px ${fontStack}`; ctx.textAlign = "right"; ctx.fillText(label, W - PAD, y);
  fitFont(ctx, 800, 21, 15, value, innerW, fontStack);
  ctx.textAlign = "left";
  fillTextDirection(ctx, value, PAD, y + 24, valueDirection(value));
  dashedLine(ctx, y + 33, W);
  return y + advance + 24;
}

/** رأس قسم معكوس (شريط أسود رشيق). يعيد y بعد الرسم. */
function sectionHdr(
  ctx: CanvasRenderingContext2D,
  y: number,
  W: number,
  title: string,
  fontStack = '"Cairo", sans-serif',
): number {
  const h = 36;
  invertedBlock(ctx, y, h, W);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center";
  fitFont(ctx, 900, 21, 16, title, W - PAD * 2 - 16, fontStack);
  ctx.fillText(title, W / 2, y + 25);
  ctx.fillStyle = "#000";
  return y + h + 10;
}

/** شبكة توقيعين (مشرف يساراً / كاشير يميناً). يعيد y بعد الرسم. */
function drawSignatures(
  ctx: CanvasRenderingContext2D,
  y: number,
  W: number,
  leftLabel: string,
  rightLabel: string,
  fontStack = '"Cairo", sans-serif',
): number {
  y += 22;
  ctx.fillStyle = "#000";
  const lineW = Math.max(40, W / 2 - PAD - 24);
  ctx.fillRect(PAD + 8, y, lineW, 2);
  ctx.fillRect(W / 2 + 16, y, lineW, 2);
  y += 22;
  ctx.font = `700 18px ${fontStack}`; ctx.textAlign = "center";
  const maxColW = W / 2 - PAD - 8;
  ctx.fillText(leftLabel, W * 0.27, y, maxColW);
  ctx.fillText(rightLabel, W * 0.73, y, maxColW);
  return y + 10;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ١) فتح الوردية
// ═══════════════════════════════════════════════════════════════════════════════

export async function shiftOpenToCanvas(
  d: ShiftOpenData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();
  const shDesign = getActivePrintDesign().shiftClose80;
  const shFont = resolvePrintFontStack(shDesign.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(shDesign.paperWidthMm);

  const date    = fmtBaghdadDate(d.openedAt);
  const time    = fmtBaghdadTime(d.openedAt);
  const printed = fmtBaghdadDateTime(d.openedAt);
  const openCtx: PrintTemplateContext = {
    invoiceNumber: String(d.shiftId),
    date,
    time,
    cashierName: d.cashierName,
    shiftId: d.shiftId,
    total: fmt(d.openingBalance),
    numericTotal: Number(moneyInput(d.openingBalance ?? 0).toFixed(0)),
  };
  const [logo, floatingImages] = await Promise.all([
    shDesign.showLogo ? loadImage(logoUrl()) : Promise.resolve(null),
    loadFloatingElementImages(shDesign.floatingElements, openCtx),
  ]);

  const estH = 1500;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = estH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const drawPass = async (targetH: number): Promise<number> => {
    canvas.width = W;
    canvas.height = targetH;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, targetH);
    ctx.fillStyle = "#000";
    (ctx as unknown as { direction: string }).direction = "rtl";
    ctx.textBaseline = "alphabetic";
    const fullW = W - PAD * 2;

    let y = 10;
    y = await drawHeader(ctx, y, W, shDesign, openCtx, logo, shFont);
    y = drawBadge(ctx, y, W, "فتح الوردية", "بيان الرصيد الافتتاحي", shFont);

    const metaBlk = shDesign.blocks.find((b) => b.kind === "meta_grid");
    const showMeta = !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, openCtx));
    if (showMeta) {
      y += 10;
      if (shDesign.showShift !== false) {
        y = metaRow(ctx, y, W, shDesign.metaLabels?.invoiceNo?.trim() || "رقم الوردية", `#${d.shiftId}`, 34, shFont);
      }
      if (d.departmentName) y = metaRow(ctx, y, W, "القسم", d.departmentName, 34, shFont);
      y = metaRow(ctx, y, W, shDesign.metaLabels?.date?.trim() || "التاريخ / الفتح", `${date} · ${time}`, 34, shFont);
      if (shDesign.showCashier !== false) {
        y = metaRow(ctx, y, W, shDesign.metaLabels?.cashier?.trim() || "الكاشير", d.cashierName, 34, shFont);
      }
      y = metaRow(ctx, y, W, "الفرع", d.branchName, 34, shFont);
      y = metaRow(ctx, y, W, "طُبعت في", printed, 34, shFont);
    }

    y += 6;
    const balH = shDesign.showTafqeet !== false ? 128 : 104;
    invertedBlock(ctx, y, balH, W);
    ctx.fillStyle = "#fff"; ctx.textAlign = "center";
    ctx.font = `700 19px ${shFont}`; ctx.fillText("الرصيد الافتتاحي للصندوق", W / 2, y + 26);
    fitFont(ctx, 900, 38, 22, fmt(d.openingBalance), W - PAD * 2 - 20, shFont);
    ctx.fillText(fmt(d.openingBalance), W / 2, y + 64);
    ctx.font = `800 19px ${shFont}`; ctx.fillText("دينار عراقي", W / 2, y + 88);
    if (shDesign.showTafqeet !== false) {
      const openWords = formatArabicMoneyWords(d.openingBalance);
      fitFont(ctx, 700, 15, 11, openWords, W - PAD * 2 - 24, shFont);
      ctx.fillText(openWords, W / 2, y + 114);
    }
    ctx.fillStyle = "#000";
    y += balH + 10;

    const vbH = 68;
    strokeBox(ctx, y, vbH, W, 2);
    ctx.fillStyle = "#000"; ctx.textAlign = "center";
    fitFont(ctx, 800, 19, 14, "تحقق الكاشير من الرصيد المستلم", W - PAD * 2 - 16, shFont);
    ctx.fillText("تحقق الكاشير من الرصيد المستلم", W / 2, y + 24);
    ctx.font = `700 20px ${shFont}`; ctx.textAlign = "right";
    ctx.fillText("مستلم نقداً:", W - PAD - 12, y + 54);
    fitFont(ctx, 900, 22, 15, `${fmt(d.openingBalance)} د.ع`, W - PAD * 2 - 140, shFont);
    ctx.textAlign = "left";
    ctx.fillText(`${fmt(d.openingBalance)} د.ع`, PAD + 12, y + 54);
    y += vbH + 10;

    const richBlocks = shDesign.blocks.filter(
      (b) => b.visible && RICH_FLOW_BLOCK_KINDS.has(b.kind) && evaluatePrintCondition(b.condition, openCtx),
    );
    for (const blk of richBlocks) {
      if (blk.kind === "custom_divider") {
        if (blk.dividerTop === "dashed") dashedLine(ctx, y + 4, W);
        else solidLine(ctx, y + 4, W, 2);
        y += 16;
        continue;
      }
      const blkTitle = blk.title ? resolvePrintTemplateVars(blk.title, openCtx).trim() : "";
      const blkBody = blk.text ? resolvePrintTemplateVars(blk.text, openCtx).trim() : "";
      const kvLines = (blk.rows ?? [])
        .filter((r) => r.label.trim() || r.value.trim())
        .map((r) => `${resolvePrintTemplateVars(r.label, openCtx)}: ${resolvePrintTemplateVars(r.value, openCtx)}`);
      if (!blkTitle && !blkBody && kvLines.length === 0) continue;
      const boxTop = y + 4;
      let innerY = boxTop + 22;
      const innerW = fullW - 20;
      ctx.textAlign = "center";
      if (blkTitle) {
        ctx.font = `900 18px ${shFont}`;
        for (const ln of wrapMeasuredText(ctx, blkTitle, innerW)) {
          ctx.fillText(ln, W / 2, innerY);
          innerY += 22;
        }
      }
      if (blkBody) {
        ctx.font = `700 16px ${shFont}`;
        for (const ln of wrapMeasuredText(ctx, blkBody, innerW)) {
          ctx.fillText(ln, W / 2, innerY);
          innerY += 20;
        }
      }
      for (const kv of kvLines) {
        ctx.font = `800 16px ${shFont}`;
        for (const ln of wrapMeasuredText(ctx, kv, innerW)) {
          ctx.fillText(ln, W / 2, innerY);
          innerY += 20;
        }
      }
      const boxBottom = innerY - 4;
      strokeBox(ctx, boxTop, Math.max(26, boxBottom - boxTop), W, blk.kind === "coupon_box" ? 2 : 1.5);
      y = boxBottom + 12;
    }

    const sigBlk = shDesign.blocks.find((b) => b.kind === "signatures");
    const showSignatures = !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, openCtx));
    if (showSignatures) {
      dashedLine(ctx, y, W); y += 10;
      const rightSig = shDesign.signatureLabels[0] ?? "توقيع الكاشير";
      const leftSig = shDesign.signatureLabels[1] ?? "توقيع المشرف";
      y = drawSignatures(ctx, y, W, leftSig, rightSig, shFont);
      ctx.font = `700 16px ${shFont}`;
      ctx.textAlign = "center";
      ctx.fillText(d.cashierName, W * 0.73, y + 14, W / 2 - PAD - 8);
      y += 24;
    }

    const footerBlkOpen = shDesign.blocks.find((b) => b.kind === "footer_contacts");
    const showFooterContacts =
      !footerBlkOpen || (footerBlkOpen.visible && evaluatePrintCondition(footerBlkOpen.condition, openCtx));
    if (showFooterContacts) {
      const openFooterNote = resolvePrintTemplateVars(
        shDesign.footerNote?.trim() || CO.footer || "",
        openCtx,
      );
      const phoneLines: string[] = [];
      if (shDesign.showPhones) {
        if (shDesign.customPhonesText?.trim()) {
          phoneLines.push(`\u2066${resolvePrintTemplateVars(shDesign.customPhonesText.trim(), openCtx)}\u2069`);
        } else {
          for (const p of RECEIPT_PHONES.slice(0, 2)) {
            phoneLines.push(`${p.l}: \u2066${p.n}\u2069`);
          }
        }
      }
      const openAddr = shDesign.showAddress
        ? resolvePrintTemplateVars(shDesign.customAddressText?.trim() || CO.address || "", openCtx)
        : "";
      const openSocial =
        shDesign.showSocialHandle && shDesign.socialHandle?.trim()
          ? resolvePrintTemplateVars(shDesign.socialHandle.trim(), openCtx)
          : "";
      if (openFooterNote || phoneLines.length > 0 || openAddr || openSocial) {
        dashedLine(ctx, y, W); y += 16;
        ctx.textAlign = "center";
        if (openFooterNote) {
          ctx.font = `700 17px ${shFont}`;
          for (const ln of wrapMeasuredText(ctx, openFooterNote, fullW)) {
            ctx.fillText(ln, W / 2, y);
            y += 21;
          }
        }
        for (const ph of phoneLines) {
          ctx.font = `700 17px ${shFont}`;
          for (const ln of wrapMeasuredText(ctx, ph, fullW)) {
            ctx.fillText(ln, W / 2, y);
            y += 21;
          }
        }
        if (openAddr) {
          ctx.font = `600 16px ${shFont}`;
          for (const ln of wrapMeasuredText(ctx, openAddr, fullW)) {
            ctx.fillText(ln, W / 2, y);
            y += 20;
          }
        }
        if (openSocial) {
          ctx.font = `700 16px ${shFont}`;
          for (const ln of wrapMeasuredText(ctx, openSocial, fullW)) {
            ctx.fillText(ln, W / 2, y);
            y += 20;
          }
        }
      }
    }

    y = drawFloatingElementsOnCanvas(
      ctx,
      shDesign.floatingElements,
      floatingImages,
      openCtx,
      W,
      shDesign.paperWidthMm,
      y,
      shDesign.fontFamily,
    );

    const finalH = Math.ceil(y) + 8;
    if (shDesign.showPageFrame && finalH > 8) {
      ctx.save();
      ctx.strokeStyle = "#000";
      ctx.lineWidth = Math.max(1, shDesign.borderWidthPx ?? 2);
      if (typeof ctx.strokeRect === "function") {
        ctx.strokeRect(4, 4, W - 8, finalH - 8);
      } else {
        roundRectPath(ctx, 4, 4, W - 8, finalH - 8, 0);
        ctx.stroke();
      }
      ctx.restore();
    }

    return finalH;
  };

  let height = await drawPass(estH);
  if (height > estH) {
    height = await drawPass(height);
  }
  return { canvas, height };
}

export async function shiftOpenToRaster(d: ShiftOpenData): Promise<Raster | null> {
  const drawn = await shiftOpenToCanvas(d);
  if (!drawn) return null;
  const ctx = drawn.canvas.getContext("2d");
  if (!ctx) return null;
  const width = drawn.canvas.width;
  const img = ctx.getImageData(0, 0, width, drawn.height);
  return imageDataToRaster({ width, height: drawn.height, data: img.data }, THRESHOLD);
}

// ═══════════════════════════════════════════════════════════════════════════════
// ٢) إغلاق الوردية / Z-Report
// ═══════════════════════════════════════════════════════════════════════════════

function resolveShiftPaymentColumns(W: number) {
  if (W <= 384) {
    return {
      payAmountX: PAD,
      payAmountMaxW: 112,
      payCountX: 156,
      payCountMaxW: 44,
      payMethodMaxW: 182,
      payMethodR: W - PAD,
    };
  }
  return {
    payAmountX: PAD,
    payAmountMaxW: 176,
    payCountX: 236,
    payCountMaxW: 64,
    payMethodMaxW: 280,
    payMethodR: W - PAD,
  };
}

export async function shiftCloseToCanvas(
  d: ShiftCloseData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();
  const shDesign = getActivePrintDesign().shiftClose80;
  const shFont = resolvePrintFontStack(shDesign.fontFamily) || '"Cairo", sans-serif';
  const W = resolveReceiptDotsWidth(shDesign.paperWidthMm);
  const {
    payAmountX: PAY_AMOUNT_X,
    payAmountMaxW: PAY_AMOUNT_MAX_W,
    payCountX: PAY_COUNT_X,
    payCountMaxW: PAY_COUNT_MAX_W,
    payMethodMaxW: PAY_METHOD_MAX_W,
    payMethodR: PAY_METHOD_R,
  } = resolveShiftPaymentColumns(W);

  const payList = d.payments.filter((p) => !moneyInput(p.total).isZero());
  const hasCardRow = payList.some((p) => isCardPaymentMethod(p.method));

  const openedStr = d.openedAt
    ? fmtBaghdadDateTime(d.openedAt)
    : "—";
  const closedStr = fmtBaghdadDateTime(d.closedAt);
  const duration  = calcDuration(d.openedAt, d.closedAt);

  const discounts = round2(moneyInput(d.discountsTotal));
  const returns   = round2(moneyInput(d.returnsTotal));
  // salesTotal (invoices.total) مخصوم منه الخصم سلفاً؛ نطرح المرتجعات فقط دون خصم مزدوج.
  const netSales  = round2(moneyInput(d.salesTotal).minus(returns));
  const shCtx: PrintTemplateContext = {
    invoiceNumber: String(d.shiftId),
    date: closedStr,
    cashierName: d.cashierName,
    shiftId: d.shiftId,
    total: fmt(netSales.toFixed(2)),
    itemCount: d.invoiceCount,
    hasDiscount: discounts.gt(0),
    hasDelivery: false,
    isCredit: false,
    numericTotal: Number(netSales.toFixed(0)),
  };

  const [logo, cardImg, floatingImages] = await Promise.all([
    shDesign.showLogo ? loadImage(logoUrl()) : Promise.resolve(null),
    hasCardRow ? loadImage(CARD_BRAND_LOGO_URL) : Promise.resolve(null),
    loadFloatingElementImages(shDesign.floatingElements, shCtx),
  ]);
  let cardInTotal  = round2(moneyInput(0));
  let cardOutTotal = round2(moneyInput(0));
  let cardTxCount  = 0;
  for (const p of payList) {
    if (!isCardPaymentMethod(p.method)) continue;
    cardTxCount += p.count;
    if (p.direction === "IN") cardInTotal = round2(cardInTotal.plus(moneyInput(p.total)));
    else cardOutTotal = round2(cardOutTotal.plus(moneyInput(p.total)));
  }
  const cardNetTotal = round2(cardInTotal.minus(cardOutTotal));

  const varDec    = round2(moneyInput(d.variance));
  const varIsZero = varDec.isZero();
  const varLabel  = varIsZero ? "مطابق تماماً" : varDec.gt(0) ? "الفرق — زيادة" : "الفرق — عجز";
  const varVal    = varIsZero ? "صفر" : `\u2066${varDec.gt(0) ? "+" : "−"} ${fmt(varDec.abs().toFixed(2))} د.ع\u2069`;

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const handoverMaxWidth = W - (PAD + 12) * 2;
  const lineHeight = 30;
  let referenceLines: string[] = [];
  let statusLines: string[] = [];
  let handoverH = 0;
  if (d.treasuryReturn) {
    ctx.font = `800 22px ${shFont}`;
    referenceLines = wrapMeasuredText(ctx, `رقم سند الترحيل: ${d.treasuryReturn.referenceNumber}`, handoverMaxWidth);
    statusLines = wrapMeasuredText(ctx, "تم الترحيل إلى الخزينة تلقائياً عند إغلاق الوردية", handoverMaxWidth);
    handoverH = 34 + lineHeight * (1 + referenceLines.length + statusLines.length) + 38;
  }

  const metaBlk = shDesign.blocks.find((b) => b.kind === "meta_grid");
  const showMeta = !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, shCtx));
  const sigBlk = shDesign.blocks.find((b) => b.kind === "signatures");
  const showSignatures = !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, shCtx));
  const footerBlk = shDesign.blocks.find((b) => b.kind === "footer_contacts");
  const showFooterContacts = !footerBlk || (footerBlk.visible && evaluatePrintCondition(footerBlk.condition, shCtx));

  const estH = 3100 + payList.length * 48 + (handoverH > 0 ? 80 + handoverH : 0);
  const drawClosePass = async (targetH: number): Promise<number> => {
    canvas.width = W;
    canvas.height = targetH;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, targetH);
    ctx.fillStyle = "#000";
    (ctx as unknown as { direction: string }).direction = "rtl";
    ctx.textBaseline = "alphabetic";
    const fullW = W - PAD * 2;

    let y = 10;
    y = await drawHeader(ctx, y, W, shDesign, shCtx, logo, shFont);
    y = drawBadge(ctx, y, W, "تقرير إغلاق الوردية", "ملخص تسوية الصندوق والمبيعات", shFont);

    if (showMeta) {
      y += 10;
      if (shDesign.showShift !== false) {
        y = metaRow(ctx, y, W, shDesign.metaLabels?.invoiceNo?.trim() || "رقم الوردية", `#${d.shiftId}`, 34, shFont);
      }
      if (d.departmentName) y = metaRow(ctx, y, W, "القسم", d.departmentName, 34, shFont);
      y = metaRow(ctx, y, W, "فُتحت", openedStr, 34, shFont);
      y = metaRow(ctx, y, W, "أُغلقت", closedStr, 34, shFont);
      y = metaRow(ctx, y, W, "مدة الوردية", duration, 34, shFont);
      if (shDesign.showCashier !== false) {
        y = metaRow(ctx, y, W, shDesign.metaLabels?.cashier?.trim() || "الكاشير", d.cashierName, 34, shFont);
      }
      y = metaRow(ctx, y, W, "الفرع", d.branchName, 34, shFont);
    }

  y += 4;
  y = sectionHdr(ctx, y, W, "ملخّص المبيعات", shFont);
  const bigRow = (label: string, value: string) => {
    const innerAvail = W - 40;
    ctx.fillStyle = "#000";
    ctx.font = `600 22px ${shFont}`;
    const rawLabelW = ctx.measureText(label).width;
    ctx.font = `900 25px ${shFont}`;
    const rawValW = ctx.measureText(value).width;

    if (rawLabelW + rawValW <= innerAvail) {
      ctx.font = `600 22px ${shFont}`; ctx.textAlign = "right";
      ctx.fillText(label, W - PAD, y);
      ctx.font = `900 25px ${shFont}`; ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, y, valueDirection(value));
      dashedLine(ctx, y + 9, W); y += 36;
      return;
    }

    fitFont(ctx, 900, 25, W <= 384 ? 16 : 19, value, Math.max(W <= 384 ? 150 : 210, innerAvail - Math.min(rawLabelW, innerAvail * 0.54)), shFont);
    const valFont = ctx.font;
    const fittedValW = ctx.measureText(value).width;

    if (fittedValW + (W <= 384 ? 120 : 160) > innerAvail) {
      fitFont(ctx, 600, 22, 17, label, W - PAD * 2, shFont);
      const labelFont = ctx.font;
      const labelLines = ctx.measureText(label).width <= W - PAD * 2 ? [label] : wrapMeasuredText(ctx, label, W - PAD * 2);
      ctx.textAlign = "right";
      ctx.font = labelFont;
      labelLines.forEach((line, idx) => {
        ctx.fillText(line, W - PAD, y + idx * 24);
      });
      const valY = y + labelLines.length * 24 + 4;
      fitFont(ctx, 900, 25, W <= 384 ? 16 : 19, value, W - PAD * 2, shFont);
      ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, valY, valueDirection(value));
      dashedLine(ctx, valY + 9, W);
      y = valY + 36;
      return;
    }

    const maxLabelW = Math.max(W <= 384 ? 120 : 160, innerAvail - fittedValW);
    fitFont(ctx, 600, 22, 17, label, maxLabelW, shFont);
    const labelFont = ctx.font;
    const labelLines = ctx.measureText(label).width <= maxLabelW ? [label] : wrapMeasuredText(ctx, label, maxLabelW);

    ctx.textAlign = "right";
    ctx.font = labelFont;
    labelLines.forEach((line, idx) => {
      ctx.fillText(line, W - PAD, y + idx * 24);
    });

    ctx.font = valFont;
    ctx.textAlign = "left";
    fillTextDirection(ctx, value, PAD, y, valueDirection(value));
    const extraH = (labelLines.length - 1) * 24;
    dashedLine(ctx, y + extraH + 9, W);
    y += 36 + extraH;
  };
  bigRow("عدد الفواتير", `${d.invoiceCount} فاتورة`);
  bigRow("إجمالي المبيعات", `${fmt(d.salesTotal)} د.ع`);
  if (discounts.gt(0)) bigRow("خصومات ممنوحة (ضمن الإجمالي)", `${fmt(discounts.toFixed(2))} د.ع`);
  if (returns.gt(0)) bigRow("المرتجعات", `${fmt(returns.toFixed(2))} د.ع`);
  if (moneyInput(d.heldDepositsCount).gt(0)) {
    bigRow(`عرابين طلبات لم تُثبَّت (${d.heldDepositsCount})`, `${fmt(d.heldDepositsTotal ?? 0)} د.ع`);
  }
  if (d.shopPaidDeliverySummary && d.shopPaidDeliverySummary.totalCount > 0) {
    bigRow(
      `توصيل على المكتبة بعرض (${d.shopPaidDeliverySummary.promoCount})`,
      `${fmt(d.shopPaidDeliverySummary.promoAmount)} د.ع`,
    );
    if (d.shopPaidDeliverySummary.manualWaiverCount > 0) {
      bigRow(
        `توصيل على المكتبة باعفاء يدوي (${d.shopPaidDeliverySummary.manualWaiverCount})`,
        `${fmt(d.shopPaidDeliverySummary.manualWaiverAmount)} د.ع`,
      );
    }
  }

  const netH = 44;
  invertedBlock(ctx, y, netH, W);
  ctx.fillStyle = "#fff";
  ctx.font = `900 22px ${shFont}`; ctx.textAlign = "right"; ctx.fillText("صافي المبيعات", W - PAD - 12, y + 30);
  fitFont(ctx, 900, 24, 15, `${fmt(netSales.toFixed(2))} د.ع`, W - PAD * 2 - 155, shFont);
  ctx.textAlign = "left"; ctx.fillText(`${fmt(netSales.toFixed(2))} د.ع`, PAD + 12, y + 30);
  ctx.fillStyle = "#000";
  y += netH + 10;
  if (shDesign.showTafqeet !== false && netSales.gt(0)) {
    const netWords = formatArabicMoneyWords(netSales.toFixed(2));
    ctx.textAlign = "center";
    fitFont(ctx, 700, 16, 12, netWords, fullW, shFont);
    for (const ln of wrapMeasuredText(ctx, netWords, fullW)) {
      y += 18;
      ctx.fillText(ln, W / 2, y);
    }
    y += 10;
  }

  y = sectionHdr(ctx, y, W, "تفصيل طرق الدفع", shFont);
  ctx.fillStyle = "#000"; ctx.font = `800 20px ${shFont}`;
  ctx.textAlign = "right"; ctx.fillText("الطريقة", PAY_METHOD_R, y);
  ctx.textAlign = "center"; ctx.fillText("عدد", PAY_COUNT_X, y);
  ctx.textAlign = "left"; ctx.fillText("المبلغ", PAY_AMOUNT_X, y);
  y += 6; solidLine(ctx, y, W, 2); y += 26;
  if (payList.length === 0) {
    ctx.font = `600 20px ${shFont}`; ctx.textAlign = "center"; ctx.fillText("لا حركات", W / 2, y); y += 24;
  } else {
    for (const p of payList) {
      const label = `${paymentMethodTerm(p.method)?.compact ?? p.method} ${p.direction === "IN" ? "وارد" : "صادر"}`;
      const amt = p.direction === "OUT" ? `( ${fmt(p.total)} )` : fmt(p.total);
      const isCard = isCardPaymentMethod(p.method);
      const logoW = W <= 384 ? 42 : 54;
      const logoH = W <= 384 ? 14 : 18;
      if (isCard && cardImg) {
        ctx.drawImage(cardImg, PAY_METHOD_R - logoW, y - logoH + 2, logoW, logoH);
        const textMaxW = Math.max(80, PAY_METHOD_MAX_W - logoW - 6);
        fitFont(ctx, 700, 21, 14, label, textMaxW, shFont);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R - logoW - 6, y, "rtl");
      } else {
        fitFont(ctx, 700, 21, 15, label, PAY_METHOD_MAX_W, shFont);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R, y, "rtl");
      }
      const count = String(p.count);
      fitFont(ctx, 600, 20, 14, count, PAY_COUNT_MAX_W, shFont);
      ctx.textAlign = "center"; fillTextDirection(ctx, count, PAY_COUNT_X, y, "ltr");
      fitFont(ctx, 800, 21, 13, amt, PAY_AMOUNT_MAX_W, shFont);
      ctx.textAlign = "left"; fillTextDirection(ctx, amt, PAY_AMOUNT_X, y, "ltr");
      dashedLine(ctx, y + 9, W); y += 36;
    }
    if (hasCardRow) {
      y = metaRow(ctx, y, W, "صافي مقبوضات البطاقة", `${fmt(cardNetTotal.toFixed(2))} د.ع`, 34, shFont);
    }
  }

  if (hasCardRow) {
    y += 2;
    y = sectionHdr(ctx, y, W, "مطابقة جهاز البطاقة (الماستر)", shFont);
    const cbH = 74;
    strokeBox(ctx, y, cbH, W, 2);
    ctx.fillStyle = "#000";
    ctx.font = `700 20px ${shFont}`; ctx.textAlign = "right";
    ctx.fillText("عدد حركات البطاقة", W - PAD - 12, y + 28);
    ctx.font = `800 21px ${shFont}`; ctx.textAlign = "left";
    fillTextDirection(ctx, `${cardTxCount} حركة`, PAD + 12, y + 28, "rtl");
    ctx.font = `900 21px ${shFont}`; ctx.textAlign = "right";
    ctx.fillText("صافي شريط البطاقة", W - PAD - 12, y + 58);
    fitFont(ctx, 900, 23, 15, `${fmt(cardNetTotal.toFixed(2))} د.ع`, W - PAD * 2 - 165, shFont);
    ctx.textAlign = "left";
    fillTextDirection(ctx, `${fmt(cardNetTotal.toFixed(2))} د.ع`, PAD + 12, y + 58, "rtl");
    y += cbH + 10;
  }

  y += 2;
  y = sectionHdr(ctx, y, W, "تسوية الصندوق النقدي", shFont);
  y = metaRow(ctx, y, W, "الرصيد الافتتاحي", `${fmt(d.openingBalance)} د.ع`, 34, shFont);
  if (d.cashSalesTotal != null) {
    y = metaRow(ctx, y, W, "+ مبيعات نقدية", `\u2066+ ${fmt(d.cashSalesTotal)} د.ع\u2069`, 34, shFont);
  }
  if (d.priorCollectionsTotal != null) {
    y = metaRow(ctx, y, W, "+ تحصيلات ذمم وعرابين نقدية", `\u2066+ ${fmt(d.priorCollectionsTotal)} د.ع\u2069`, 34, shFont);
  }
  if (d.remittancesInTotal != null) {
    y = metaRow(ctx, y, W, "+ توريد مناديب نقدي", `\u2066+ ${fmt(d.remittancesInTotal)} د.ع\u2069`, 34, shFont);
  }
  if (d.cashRefundsTotal != null) {
    y = metaRow(ctx, y, W, "− مرتجعات واستردادات نقدية", `\u2066− ${fmt(d.cashRefundsTotal)} د.ع\u2069`, 34, shFont);
  }
  if (d.expensesTotal != null) {
    y = metaRow(ctx, y, W, "− مصاريف من الدرج", `\u2066− ${fmt(d.expensesTotal)} د.ع\u2069`, 34, shFont);
  }
  if (d.cashDropsTotal != null) {
    y = metaRow(ctx, y, W, "− إسقاطات نقدية للخزينة", `\u2066− ${fmt(d.cashDropsTotal)} د.ع\u2069`, 34, shFont);
  }

  const ecH = 48;
  strokeBox(ctx, y, ecH, W, 2);
  ctx.fillStyle = "#000";
  ctx.font = `900 21px ${shFont}`; ctx.textAlign = "right"; ctx.fillText("النقد المتوقع", W - PAD - 12, y + 32);
  fitFont(ctx, 900, 23, 15, `${fmt(d.expectedCash)} د.ع`, W - PAD * 2 - 150, shFont);
  ctx.textAlign = "left"; ctx.fillText(`${fmt(d.expectedCash)} د.ع`, PAD + 12, y + 32);
  y += ecH + 8;

  const ccH = 48;
  strokeBox(ctx, y, ccH, W, 3);
  ctx.fillStyle = "#000";
  ctx.font = `900 21px ${shFont}`; ctx.textAlign = "right"; ctx.fillText("النقد المعدود", W - PAD - 12, y + 32);
  fitFont(ctx, 900, 23, 15, `${fmt(d.countedCash)} د.ع`, W - PAD * 2 - 150, shFont);
  ctx.textAlign = "left"; ctx.fillText(`${fmt(d.countedCash)} د.ع`, PAD + 12, y + 32);
  y += ccH + 10;

  const vH = !varIsZero ? 72 : 52;
  invertedBlock(ctx, y, vH, W);
  ctx.fillStyle = "#fff"; ctx.textAlign = "right";
  ctx.font = `900 22px ${shFont}`; ctx.fillText(varLabel, W - PAD - 12, y + (!varIsZero ? 30 : 34));
  if (!varIsZero) { ctx.font = `600 16px ${shFont}`; ctx.fillText("يتطلّب مراجعة المشرف", W - PAD - 12, y + 54); }
  fitFont(ctx, 900, 28, 16, varVal, W - PAD * 2 - 165, shFont);
  ctx.textAlign = "left"; ctx.fillText(varVal, PAD + 12, y + (!varIsZero ? 44 : 36));
  ctx.fillStyle = "#000";
  y += vH + 10;

  if (d.varianceReason?.trim()) {
    ctx.font = `700 19px ${shFont}`;
    const reasonLines = wrapMeasuredText(ctx, `سبب الفرق: ${d.varianceReason.trim()}`, W - PAD * 2);
    ctx.textAlign = "right";
    for (const rLine of reasonLines) {
      y += 18;
      ctx.fillText(rLine, W - PAD, y);
      y += 8;
    }
    dashedLine(ctx, y + 4, W);
    y += 16;
  }
  if (d.approvedByName?.trim()) {
    y = metaRow(ctx, y, W, "اعتماد المشرف", d.approvedByName.trim(), 34, shFont);
  }

  if (d.treasuryReturn) {
    y = sectionHdr(ctx, y, W, "ترحيل النقد إلى الخزينة", shFont);
    strokeBox(ctx, y, handoverH, W, 2);
    ctx.fillStyle = "#000";
    ctx.textAlign = "right";
    ctx.font = `800 22px ${shFont}`;
    let handoverY = y + 34;
    ctx.fillText(`المبلغ: ${fmt(d.treasuryReturn.amount)} د.ع`, W - PAD - 12, handoverY);
    for (const line of referenceLines) {
      handoverY += lineHeight;
      ctx.fillText(line, W - PAD - 12, handoverY);
    }
    for (const line of statusLines) {
      handoverY += lineHeight;
      ctx.fillText(line, W - PAD - 12, handoverY);
    }
    y += handoverH + 10;
  }

  const handoverCashAmount = d.treasuryReturn?.amount ?? d.countedCash;
  const totH = 104;
  invertedBlock(ctx, y, totH, W);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center";
  fitFont(ctx, 700, 19, 14, d.treasuryReturn ? "المبلغ النقدي المرحّل للخزينة" : "صافي النقد المعدود بالصندوق", W - PAD * 2 - 16, shFont);
  ctx.fillText(d.treasuryReturn ? "المبلغ النقدي المرحّل للخزينة" : "صافي النقد المعدود بالصندوق", W / 2, y + 26);
  fitFont(ctx, 900, 38, 22, fmt(handoverCashAmount), W - PAD * 2 - 20, shFont);
  ctx.fillText(fmt(handoverCashAmount), W / 2, y + 64);
  ctx.font = `800 19px ${shFont}`; ctx.fillText("دينار عراقي", W / 2, y + 88);
  ctx.fillStyle = "#000";
  y += totH + 10;

  // كتل المحتوى المخصصة من استوديو المطبوعات
  const richBlocks = shDesign.blocks.filter(
    (b) =>
      b.visible &&
      RICH_FLOW_BLOCK_KINDS.has(b.kind) &&
      evaluatePrintCondition(b.condition, shCtx),
  );
  for (const blk of richBlocks) {
    if (blk.kind === "custom_divider") {
      if (blk.dividerTop === "dashed") dashedLine(ctx, y + 4, W);
      else solidLine(ctx, y + 4, W, 2);
      y += 16;
      continue;
    }
    const blkTitle = blk.title ? resolvePrintTemplateVars(blk.title, shCtx).trim() : "";
    const blkBody = blk.text ? resolvePrintTemplateVars(blk.text, shCtx).trim() : "";
    const kvLines = (blk.rows ?? [])
      .filter((r) => r.label.trim() || r.value.trim())
      .map(
        (r) =>
          `${resolvePrintTemplateVars(r.label, shCtx)}: ${resolvePrintTemplateVars(r.value, shCtx)}`,
      );
    if (!blkTitle && !blkBody && kvLines.length === 0) continue;

    const boxTop = y + 4;
    let innerY = boxTop + 22;
    const innerW = fullW - 20;
    ctx.textAlign = "center";
    if (blkTitle) {
      ctx.font = `900 18px ${shFont}`;
      for (const ln of wrapMeasuredText(ctx, blkTitle, innerW)) {
        ctx.fillText(ln, W / 2, innerY);
        innerY += 22;
      }
    }
    if (blkBody) {
      ctx.font = `700 16px ${shFont}`;
      for (const ln of wrapMeasuredText(ctx, blkBody, innerW)) {
        ctx.fillText(ln, W / 2, innerY);
        innerY += 20;
      }
    }
    for (const kv of kvLines) {
      ctx.font = `800 16px ${shFont}`;
      for (const ln of wrapMeasuredText(ctx, kv, innerW)) {
        ctx.fillText(ln, W / 2, innerY);
        innerY += 20;
      }
    }
    const boxBottom = innerY - 4;
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = blk.kind === "coupon_box" ? 2 : 1.5;
    if (blk.kind === "coupon_box") ctx.setLineDash([6, 4]);
    ctx.strokeRect(PAD + 2, boxTop, fullW - 4, Math.max(26, boxBottom - boxTop));
    ctx.restore();
    y = boxBottom + 12;
  }

  if (showSignatures) {
    dashedLine(ctx, y, W); y += 10;
    const rightSig = shDesign.signatureLabels[0] ?? "توقيع الكاشير";
    const leftSig = shDesign.signatureLabels[1] ?? "توقيع المشرف";
    y = drawSignatures(ctx, y, W, leftSig, rightSig, shFont);
    ctx.font = `700 16px ${shFont}`;
    ctx.textAlign = "center";
    ctx.fillText(d.cashierName, W * 0.73, y + 14, W / 2 - PAD - 8);
    y += 22;
  }

    y += 10; dashedLine(ctx, y, W); y += 22;
    ctx.fillStyle = "#000"; ctx.font = `600 17px ${shFont}`; ctx.textAlign = "center";
    ctx.fillText(`طُبع: ${closedStr} · نسخة أصلية — إغلاق وردية`, W / 2, y); y += 10;

    if (showFooterContacts) {
      const customFooter = resolvePrintTemplateVars(
        shDesign.footerNote?.trim() || "نهاية الوردية — شكراً لجهودكم",
        shCtx,
      );
      if (customFooter) {
        ctx.font = `700 18px ${shFont}`;
        ctx.textAlign = "center";
        for (const ln of wrapMeasuredText(ctx, customFooter, fullW)) {
          y += 22;
          ctx.fillText(ln, W / 2, y);
        }
      }
      if (shDesign.showPhones) {
        if (shDesign.customPhonesText?.trim()) {
          const ph = `\u2066${resolvePrintTemplateVars(shDesign.customPhonesText.trim(), shCtx)}\u2069`;
          ctx.font = `700 17px ${shFont}`;
          ctx.textAlign = "center";
          for (const ln of wrapMeasuredText(ctx, ph, fullW)) {
            y += 21;
            ctx.fillText(ln, W / 2, y);
          }
        } else {
          for (const p of RECEIPT_PHONES.slice(0, 2)) {
            y += 14;
            y = metaRow(ctx, y, W, p.l, `\u2066${p.n}\u2069`, 26, shFont);
          }
        }
      }
      if (shDesign.showAddress) {
        const addr = resolvePrintTemplateVars(
          shDesign.customAddressText?.trim() || CO.address,
          shCtx,
        );
        if (addr) {
          ctx.font = `600 16px ${shFont}`;
          ctx.textAlign = "center";
          for (const ln of wrapMeasuredText(ctx, addr, fullW)) {
            y += 20;
            ctx.fillText(ln, W / 2, y);
          }
        }
      }
      if (shDesign.showSocialHandle && shDesign.socialHandle?.trim()) {
        const soc = resolvePrintTemplateVars(shDesign.socialHandle.trim(), shCtx);
        ctx.font = `700 16px ${shFont}`;
        ctx.textAlign = "center";
        for (const ln of wrapMeasuredText(ctx, soc, fullW)) {
          y += 20;
          ctx.fillText(ln, W / 2, y);
        }
      }
    }

    y = drawFloatingElementsOnCanvas(
      ctx,
      shDesign.floatingElements,
      floatingImages,
      shCtx,
      W,
      shDesign.paperWidthMm,
      y,
      shDesign.fontFamily,
    );

    const finalH = Math.ceil(y) + 8;
    if (shDesign.showPageFrame && finalH > 8) {
      ctx.save();
      ctx.strokeStyle = "#000";
      ctx.lineWidth = Math.max(1, shDesign.borderWidthPx ?? 2);
      ctx.strokeRect(4, 4, W - 8, finalH - 8);
      ctx.restore();
    }

    return finalH;
  };

  let height = await drawClosePass(estH);
  if (height > estH) {
    height = await drawClosePass(height);
  }
  return { canvas, height };
}

export async function shiftCloseToRaster(d: ShiftCloseData): Promise<Raster | null> {
  const drawn = await shiftCloseToCanvas(d);
  if (!drawn) return null;
  const ctx = drawn.canvas.getContext("2d");
  if (!ctx) return null;
  const width = drawn.canvas.width;
  const img = ctx.getImageData(0, 0, width, drawn.height);
  return imageDataToRaster({ width, height: drawn.height, data: img.data }, THRESHOLD);
}
