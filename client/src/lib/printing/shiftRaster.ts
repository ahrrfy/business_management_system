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
import { CO, fmt, logoUrl } from "./brand";
import type { ShiftOpenData, ShiftCloseData } from "./printTemplates";
import { CARD_BRAND_LOGO_URL, isCardPaymentMethod } from "./cardBrandLogos";

const W = 576; // 80مم @ 203dpi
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



function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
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

function solidLine(ctx: CanvasRenderingContext2D, y: number, lw = 3): void {
  ctx.save(); ctx.fillStyle = "#000"; ctx.fillRect(PAD, y, W - PAD * 2, lw); ctx.restore();
}

function dashedLine(ctx: CanvasRenderingContext2D, y: number): void {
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
): void {
  let px = preferredPx;
  do {
    ctx.font = `${weight} ${px}px Cairo, sans-serif`;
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
function invertedBlock(ctx: CanvasRenderingContext2D, y: number, h: number): void {
  ctx.save(); ctx.fillStyle = "#000"; roundRectPath(ctx, PAD, y, W - PAD * 2, h, 5); ctx.fill(); ctx.restore();
}

/** إطار (بلا تعبئة) — لصناديق التحقق/النقد البارزة. */
function strokeBox(ctx: CanvasRenderingContext2D, y: number, h: number, lw = 2): void {
  ctx.save(); ctx.strokeStyle = "#000"; ctx.lineWidth = lw;
  roundRectPath(ctx, PAD + lw / 2, y, W - PAD * 2 - lw, h, 4); ctx.stroke(); ctx.restore();
}

/** رأس الشركة المدمج للتذاكر الداخلية للوردية. يعيد y بعد الرسم. */
async function drawHeader(ctx: CanvasRenderingContext2D, y: number): Promise<number> {
  const logo = await loadImage(logoUrl());
  if (logo) { ctx.drawImage(logo, (W - 56) / 2, y, 56, 56); y += 58; }
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  ctx.font = "900 26px Cairo, sans-serif"; y += 28; ctx.fillText(CO.short || CO.sub || "مكتبة العربية", W / 2, y);
  ctx.font = "700 18px Cairo, sans-serif"; y += 22; ctx.fillText(CO.subtitle || "للطباعة والقرطاسية", W / 2, y);
  y += 10; solidLine(ctx, y, 3); y += 6;
  return y;
}

/** شارة عنوان معكوسة مدمجة: سطر رئيسي + سطر فرعي. يعيد y بعد الرسم. */
function drawBadge(ctx: CanvasRenderingContext2D, y: number, title: string, subtitle: string): number {
  const h = 58;
  invertedBlock(ctx, y, h);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.font = "900 24px Cairo, sans-serif";
  ctx.fillText(title, W / 2, y + 27);
  ctx.font = "600 17px Cairo, sans-serif";
  ctx.fillText(subtitle, W / 2, y + 49);
  ctx.fillStyle = "#000";
  return y + h + 10;
}

/** صف بيانات (تسمية يمين/قيمة يسار) + خط dashed أسفله. يعيد y بعد الرسم. */
function metaRow(
  ctx: CanvasRenderingContext2D,
  y: number,
  label: string,
  value: string,
  advance = 34,
): number {
  ctx.fillStyle = "#000";
  ctx.font = "600 21px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText(label, W - PAD, y);
  ctx.font = "800 22px Cairo, sans-serif"; ctx.textAlign = "left";
  fillTextDirection(ctx, value, PAD, y, valueDirection(value));
  dashedLine(ctx, y + 9);
  return y + advance;
}

/** رأس قسم معكوس (شريط أسود رشيق). يعيد y بعد الرسم. */
function sectionHdr(ctx: CanvasRenderingContext2D, y: number, title: string): number {
  const h = 36;
  invertedBlock(ctx, y, h);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.font = "900 21px Cairo, sans-serif";
  ctx.fillText(title, W / 2, y + 25);
  ctx.fillStyle = "#000";
  return y + h + 10;
}

/** شبكة توقيعين (كاشير/مشرف). يعيد y بعد الرسم. */
function drawSignatures(ctx: CanvasRenderingContext2D, y: number, leftLabel: string, rightLabel: string): number {
  y += 22;
  ctx.fillStyle = "#000";
  // خطّا التوقيع
  ctx.fillRect(PAD + 10, y, W / 2 - PAD - 30, 2);
  ctx.fillRect(W / 2 + 20, y, W / 2 - PAD - 30, 2);
  y += 22;
  ctx.font = "700 18px Cairo, sans-serif"; ctx.textAlign = "center";
  ctx.fillText(leftLabel, W * 0.27, y);
  ctx.fillText(rightLabel, W * 0.73, y);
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

  const date    = fmtBaghdadDate(d.openedAt);
  const time    = fmtBaghdadTime(d.openedAt);
  const printed = fmtBaghdadDateTime(d.openedAt);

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

    let y = 10;
    y = await drawHeader(ctx, y);
    y = drawBadge(ctx, y, "فتح الوردية", "بيان الرصيد الافتتاحي");

    y += 10;
    y = metaRow(ctx, y, "رقم الوردية", `#${d.shiftId}`);
    if (d.departmentName) y = metaRow(ctx, y, "القسم", d.departmentName);
    y = metaRow(ctx, y, "التاريخ / الفتح", `${date} · ${time}`);
    y = metaRow(ctx, y, "الكاشير", d.cashierName);
    y = metaRow(ctx, y, "الفرع", d.branchName);
    y = metaRow(ctx, y, "طُبعت في", printed);

    y += 6;
    const balH = 104;
    invertedBlock(ctx, y, balH);
    ctx.fillStyle = "#fff"; ctx.textAlign = "center";
    ctx.font = "700 19px Cairo, sans-serif"; ctx.fillText("الرصيد الافتتاحي للصندوق", W / 2, y + 26);
    ctx.font = "900 38px Cairo, sans-serif"; ctx.fillText(fmt(d.openingBalance), W / 2, y + 64);
    ctx.font = "800 19px Cairo, sans-serif"; ctx.fillText("دينار عراقي", W / 2, y + 88);
    ctx.fillStyle = "#000";
    y += balH + 10;

    const vbH = 68;
    strokeBox(ctx, y, vbH, 2);
    ctx.fillStyle = "#000"; ctx.textAlign = "center";
    ctx.font = "800 19px Cairo, sans-serif"; ctx.fillText("تحقق الكاشير من الرصيد المستلم", W / 2, y + 24);
    ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
    ctx.fillText("مستلم نقداً:", W - PAD - 12, y + 54);
    ctx.font = "900 22px Cairo, sans-serif"; ctx.textAlign = "left";
    ctx.fillText(`${fmt(d.openingBalance)} د.ع`, PAD + 12, y + 54);
    y += vbH + 10;

    dashedLine(ctx, y); y += 10;
    y = drawSignatures(ctx, y, "توقيع المشرف", "توقيع الكاشير");

    return Math.ceil(y) + 8;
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
  const img = ctx.getImageData(0, 0, W, drawn.height);
  return imageDataToRaster({ width: W, height: drawn.height, data: img.data }, THRESHOLD);
}

// ═══════════════════════════════════════════════════════════════════════════════
// ٢) إغلاق الوردية / Z-Report
// ═══════════════════════════════════════════════════════════════════════════════

// أعمدة جدول طرق الدفع (RTL): الطريقة يميناً ← عدد توسيط ← المبلغ يساراً
const PAY_AMOUNT_X = PAD;
const PAY_AMOUNT_MAX_W = 176;
const PAY_COUNT_X = 236;
const PAY_COUNT_MAX_W = 64;
const PAY_METHOD_MAX_W = 280;
const PAY_METHOD_R = W - PAD;

export async function shiftCloseToCanvas(
  d: ShiftCloseData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();

  const payList = d.payments.filter((p) => !moneyInput(p.total).isZero());
  const hasCardRow = payList.some((p) => isCardPaymentMethod(p.method));
  const cardImg = hasCardRow ? await loadImage(CARD_BRAND_LOGO_URL) : null;

  const openedStr = d.openedAt
    ? fmtBaghdadDateTime(d.openedAt)
    : "—";
  const closedStr = fmtBaghdadDateTime(d.closedAt);
  const duration  = calcDuration(d.openedAt, d.closedAt);

  const discounts = round2(moneyInput(d.discountsTotal));
  const returns   = round2(moneyInput(d.returnsTotal));
  // salesTotal (invoices.total) مخصوم منه الخصم سلفاً؛ نطرح المرتجعات فقط دون خصم مزدوج.
  const netSales  = round2(moneyInput(d.salesTotal).minus(returns));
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
  const varVal    = varIsZero ? "صفر" : `${varDec.gt(0) ? "+" : "−"} ${fmt(varDec.abs().toFixed(2))} د.ع`;

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const handoverMaxWidth = W - (PAD + 12) * 2;
  const lineHeight = 30;
  let referenceLines: string[] = [];
  let statusLines: string[] = [];
  let handoverH = 0;
  if (d.treasuryReturn) {
    ctx.font = "800 22px Cairo, sans-serif";
    referenceLines = wrapMeasuredText(ctx, `رقم سند الترحيل: ${d.treasuryReturn.referenceNumber}`, handoverMaxWidth);
    statusLines = wrapMeasuredText(ctx, "تم الترحيل إلى الخزينة تلقائياً عند إغلاق الوردية", handoverMaxWidth);
    handoverH = 34 + lineHeight * (1 + referenceLines.length + statusLines.length) + 38;
  }

  const estH = 3100 + payList.length * 48 + (handoverH > 0 ? 80 + handoverH : 0);
  const drawClosePass = async (targetH: number): Promise<number> => {
    canvas.width = W;
    canvas.height = targetH;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, targetH);
    ctx.fillStyle = "#000";
    (ctx as unknown as { direction: string }).direction = "rtl";
    ctx.textBaseline = "alphabetic";

    let y = 10;
    y = await drawHeader(ctx, y);
    y = drawBadge(ctx, y, "تقرير إغلاق الوردية", "ملخص تسوية الصندوق والمبيعات");

    y += 10;
    y = metaRow(ctx, y, "رقم الوردية", `#${d.shiftId}`, 34);
    if (d.departmentName) y = metaRow(ctx, y, "القسم", d.departmentName, 34);
    y = metaRow(ctx, y, "فُتحت", openedStr, 34);
    y = metaRow(ctx, y, "أُغلقت", closedStr, 34);
  y = metaRow(ctx, y, "مدة الوردية", duration, 34);
  y = metaRow(ctx, y, "الكاشير", d.cashierName, 34);
  y = metaRow(ctx, y, "الفرع", d.branchName, 34);

  y += 4;
  y = sectionHdr(ctx, y, "ملخّص المبيعات");
  const bigRow = (label: string, value: string) => {
    const innerAvail = W - 40;
    ctx.fillStyle = "#000";
    ctx.font = "600 22px Cairo, sans-serif";
    const rawLabelW = ctx.measureText(label).width;
    ctx.font = "900 25px Cairo, sans-serif";
    const rawValW = ctx.measureText(value).width;

    if (rawLabelW + rawValW <= innerAvail) {
      ctx.font = "600 22px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(label, W - PAD, y);
      ctx.font = "900 25px Cairo, sans-serif"; ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, y, valueDirection(value));
      dashedLine(ctx, y + 9); y += 36;
      return;
    }

    fitFont(ctx, 900, 25, 19, value, Math.max(210, innerAvail - Math.min(rawLabelW, innerAvail * 0.54)));
    const valFont = ctx.font;
    const fittedValW = ctx.measureText(value).width;

    if (fittedValW + 160 > innerAvail) {
      fitFont(ctx, 600, 22, 17, label, W - PAD * 2);
      const labelFont = ctx.font;
      const labelLines = ctx.measureText(label).width <= W - PAD * 2 ? [label] : wrapMeasuredText(ctx, label, W - PAD * 2);
      ctx.textAlign = "right";
      ctx.font = labelFont;
      labelLines.forEach((line, idx) => {
        ctx.fillText(line, W - PAD, y + idx * 24);
      });
      const valY = y + labelLines.length * 24 + 4;
      fitFont(ctx, 900, 25, 19, value, W - PAD * 2);
      ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, valY, valueDirection(value));
      dashedLine(ctx, valY + 9);
      y = valY + 36;
      return;
    }

    const maxLabelW = Math.max(160, innerAvail - fittedValW);
    fitFont(ctx, 600, 22, 17, label, maxLabelW);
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
    dashedLine(ctx, y + extraH + 9);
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
  invertedBlock(ctx, y, netH);
  ctx.fillStyle = "#fff";
  ctx.font = "900 22px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("صافي المبيعات", W - PAD - 12, y + 30);
  ctx.font = "900 24px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(netSales.toFixed(2))} د.ع`, PAD + 12, y + 30);
  ctx.fillStyle = "#000";
  y += netH + 10;

  y = sectionHdr(ctx, y, "تفصيل طرق الدفع");
  ctx.fillStyle = "#000"; ctx.font = "800 20px Cairo, sans-serif";
  ctx.textAlign = "right"; ctx.fillText("الطريقة", PAY_METHOD_R, y);
  ctx.textAlign = "center"; ctx.fillText("عدد", PAY_COUNT_X, y);
  ctx.textAlign = "left"; ctx.fillText("المبلغ", PAY_AMOUNT_X, y);
  y += 6; solidLine(ctx, y, 2); y += 26;
  if (payList.length === 0) {
    ctx.font = "600 20px Cairo, sans-serif"; ctx.textAlign = "center"; ctx.fillText("لا حركات", W / 2, y); y += 24;
  } else {
    for (const p of payList) {
      const label = `${paymentMethodTerm(p.method)?.compact ?? p.method} ${p.direction === "IN" ? "وارد" : "صادر"}`;
      const amt = p.direction === "OUT" ? `( ${fmt(p.total)} )` : fmt(p.total);
      const isCard = isCardPaymentMethod(p.method);
      const logoW = 54;
      const logoH = 18;
      if (isCard && cardImg) {
        ctx.drawImage(cardImg, PAY_METHOD_R - logoW, y - 16, logoW, logoH);
        const textMaxW = PAY_METHOD_MAX_W - logoW - 8;
        fitFont(ctx, 700, 21, 17, label, textMaxW);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R - logoW - 8, y, "rtl");
      } else {
        fitFont(ctx, 700, 21, 17, label, PAY_METHOD_MAX_W);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R, y, "rtl");
      }
      const count = String(p.count);
      fitFont(ctx, 600, 20, 15, count, PAY_COUNT_MAX_W);
      ctx.textAlign = "center"; fillTextDirection(ctx, count, PAY_COUNT_X, y, "ltr");
      fitFont(ctx, 800, 21, 15, amt, PAY_AMOUNT_MAX_W);
      ctx.textAlign = "left"; fillTextDirection(ctx, amt, PAY_AMOUNT_X, y, "ltr");
      dashedLine(ctx, y + 9); y += 36;
    }
    if (hasCardRow) {
      y = metaRow(ctx, y, "صافي مقبوضات البطاقة", `${fmt(cardNetTotal.toFixed(2))} د.ع`, 34);
    }
  }

  if (hasCardRow) {
    y += 2;
    y = sectionHdr(ctx, y, "مطابقة جهاز البطاقة (الماستر)");
    const cbH = 74;
    strokeBox(ctx, y, cbH, 2);
    ctx.fillStyle = "#000";
    ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
    ctx.fillText("عدد حركات البطاقة", W - PAD - 12, y + 28);
    ctx.font = "800 21px Cairo, sans-serif"; ctx.textAlign = "left";
    fillTextDirection(ctx, `${cardTxCount} حركة`, PAD + 12, y + 28, "rtl");
    ctx.font = "900 21px Cairo, sans-serif"; ctx.textAlign = "right";
    ctx.fillText("صافي شريط البطاقة", W - PAD - 12, y + 58);
    ctx.font = "900 23px Cairo, sans-serif"; ctx.textAlign = "left";
    fillTextDirection(ctx, `${fmt(cardNetTotal.toFixed(2))} د.ع`, PAD + 12, y + 58, "rtl");
    y += cbH + 10;
  }

  y += 2;
  y = sectionHdr(ctx, y, "تسوية الصندوق النقدي");
  y = metaRow(ctx, y, "الرصيد الافتتاحي", `${fmt(d.openingBalance)} د.ع`, 34);
  if (d.cashSalesTotal != null) {
    y = metaRow(ctx, y, "+ مبيعات نقدية", `+ ${fmt(d.cashSalesTotal)} د.ع`, 34);
  }
  if (d.priorCollectionsTotal != null) {
    y = metaRow(ctx, y, "+ تحصيلات ذمم وعرابين نقدية", `+ ${fmt(d.priorCollectionsTotal)} د.ع`, 34);
  }
  if (d.remittancesInTotal != null) {
    y = metaRow(ctx, y, "+ توريد مناديب نقدي", `+ ${fmt(d.remittancesInTotal)} د.ع`, 34);
  }
  if (d.cashRefundsTotal != null) {
    y = metaRow(ctx, y, "− مرتجعات واستردادات نقدية", `− ${fmt(d.cashRefundsTotal)} د.ع`, 34);
  }
  if (d.expensesTotal != null) {
    y = metaRow(ctx, y, "− مصاريف من الدرج", `− ${fmt(d.expensesTotal)} د.ع`, 34);
  }
  if (d.cashDropsTotal != null) {
    y = metaRow(ctx, y, "− إسقاطات نقدية للخزينة", `− ${fmt(d.cashDropsTotal)} د.ع`, 34);
  }

  const ecH = 48;
  strokeBox(ctx, y, ecH, 2);
  ctx.fillStyle = "#000";
  ctx.font = "900 21px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("النقد المتوقع", W - PAD - 12, y + 32);
  ctx.font = "900 23px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(d.expectedCash)} د.ع`, PAD + 12, y + 32);
  y += ecH + 8;

  const ccH = 48;
  strokeBox(ctx, y, ccH, 3);
  ctx.fillStyle = "#000";
  ctx.font = "900 21px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("النقد المعدود", W - PAD - 12, y + 32);
  ctx.font = "900 23px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(d.countedCash)} د.ع`, PAD + 12, y + 32);
  y += ccH + 10;

  const vH = !varIsZero ? 72 : 52;
  invertedBlock(ctx, y, vH);
  ctx.fillStyle = "#fff"; ctx.textAlign = "right";
  ctx.font = "900 22px Cairo, sans-serif"; ctx.fillText(varLabel, W - PAD - 12, y + (!varIsZero ? 30 : 34));
  if (!varIsZero) { ctx.font = "600 16px Cairo, sans-serif"; ctx.fillText("يتطلّب مراجعة المشرف", W - PAD - 12, y + 54); }
  ctx.textAlign = "left"; ctx.font = "900 28px Cairo, sans-serif"; ctx.fillText(varVal, PAD + 12, y + (!varIsZero ? 44 : 36));
  ctx.fillStyle = "#000";
  y += vH + 10;

  if (d.varianceReason?.trim()) {
    ctx.font = "700 19px Cairo, sans-serif";
    const reasonLines = wrapMeasuredText(ctx, `سبب الفرق: ${d.varianceReason.trim()}`, W - PAD * 2);
    ctx.textAlign = "right";
    for (const rLine of reasonLines) {
      y += 18;
      ctx.fillText(rLine, W - PAD, y);
      y += 8;
    }
    dashedLine(ctx, y + 4);
    y += 16;
  }
  if (d.approvedByName?.trim()) {
    y = metaRow(ctx, y, "اعتماد المشرف", d.approvedByName.trim(), 34);
  }

  if (d.treasuryReturn) {
    y = sectionHdr(ctx, y, "ترحيل النقد إلى الخزينة");
    strokeBox(ctx, y, handoverH, 2);
    ctx.fillStyle = "#000";
    ctx.textAlign = "right";
    ctx.font = "800 22px Cairo, sans-serif";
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
  invertedBlock(ctx, y, totH);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center";
  ctx.font = "700 19px Cairo, sans-serif";
  ctx.fillText(d.treasuryReturn ? "المبلغ النقدي المرحّل للخزينة" : "صافي النقد المعدود بالصندوق", W / 2, y + 26);
  ctx.font = "900 38px Cairo, sans-serif"; ctx.fillText(fmt(handoverCashAmount), W / 2, y + 64);
  ctx.font = "800 19px Cairo, sans-serif"; ctx.fillText("دينار عراقي", W / 2, y + 88);
  ctx.fillStyle = "#000";
  y += totH + 10;

  dashedLine(ctx, y); y += 10;
  y = drawSignatures(ctx, y, "توقيع المشرف", "توقيع الكاشير");

    y += 10; dashedLine(ctx, y); y += 22;
    ctx.fillStyle = "#000"; ctx.font = "600 17px Cairo, sans-serif"; ctx.textAlign = "center";
    ctx.fillText(`طُبع: ${closedStr} · نسخة أصلية`, W / 2, y); y += 10;

    return Math.ceil(y) + 8;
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
  const img = ctx.getImageData(0, 0, W, drawn.height);
  return imageDataToRaster({ width: W, height: drawn.height, data: img.data }, THRESHOLD);
}
