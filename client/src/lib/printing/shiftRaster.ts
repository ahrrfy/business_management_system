import { paymentMethodTerm } from "@shared/terms";
// الراسم الحراري المُعلَّم لإيصالَي الوردية (فتح + إغلاق/Z) — يرسم التصميم المعتمد
// (شعار + شارات معكوسة + كتل بارزة + تسوية صندوق + توقيعات) على Canvas 576px ثم يحوّله
// نقطية ESC/POS. هذا هو نظير receiptRaster.ts/workOrderRaster.ts لإيصالات الوردية، كي
// يُطبع التصميم المُعلَّم نفسه على المسار الصامت (جسر الخادم / WebUSB) لا التخطيط المبسّط.
//
// قيد: كل العناصر بأسود صافٍ (#000) والكتل المعكوسة خلفية سوداء + نصّ أبيض، بعتبة لمعان
// مرفوعة (THRESHOLD) لتسمين الخطوط فيظهر الإيصال غامقاً واضحاً لا باهتاً.
import { imageDataToRaster, type Raster } from "./escpos";
import { fmtDate, fmtDateTime } from "../date";
import { moneyInput, round2 } from "../money";
import { CO, RECEIPT_PHONES, fmt, logoUrl } from "./brand";
import type { ShiftOpenData, ShiftCloseData } from "./printTemplates";
import { CARD_BRAND_LOGO_URL, isCardPaymentMethod } from "./cardBrandLogos";

const W = 576; // 80مم @ 203dpi
const PAD = 16;
const THRESHOLD = 160;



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

/** رأس الشركة المشترك. يعيد y بعد الرسم. */
async function drawHeader(ctx: CanvasRenderingContext2D, y: number): Promise<number> {
  const logo = await loadImage(logoUrl());
  if (logo) { ctx.drawImage(logo, (W - 140) / 2, y, 140, 140); y += 140; }
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  ctx.font = "900 38px Cairo, sans-serif"; y += 44; ctx.fillText(CO.short || CO.sub || "مكتبة العربية", W / 2, y);
  ctx.font = "800 26px Cairo, sans-serif"; y += 34; ctx.fillText(CO.subtitle || "للطباعة والقرطاسية", W / 2, y);
  ctx.font = "600 17px Cairo, sans-serif"; y += 24; ctx.fillText(CO.name, W / 2, y);
  y += 22; ctx.fillText(CO.address, W / 2, y);
  y += 14; solidLine(ctx, y, 4); y += 8;
  return y;
}

/** شارة عنوان معكوسة: سطر كبير + سطر فرعي. يعيد y بعد الرسم. */
function drawBadge(ctx: CanvasRenderingContext2D, y: number, title: string, subtitle: string): number {
  const h = 84;
  invertedBlock(ctx, y, h);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.font = "900 30px Cairo, sans-serif";
  ctx.fillText(title, W / 2, y + 38);
  ctx.font = "600 20px Cairo, sans-serif";
  ctx.fillText(subtitle, W / 2, y + 68);
  ctx.fillStyle = "#000";
  return y + h + 14;
}

/** صف بيانات (تسمية يمين/قيمة يسار) + خط dashed أسفله. يعيد y بعد الرسم. */
function metaRow(
  ctx: CanvasRenderingContext2D,
  y: number,
  label: string,
  value: string,
  advance = 44,
): number {
  ctx.fillStyle = "#000";
  ctx.font = "600 25px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText(label, W - PAD, y);
  ctx.font = "800 26px Cairo, sans-serif"; ctx.textAlign = "left";
  fillTextDirection(ctx, value, PAD, y, valueDirection(value));
  dashedLine(ctx, y + 12);
  return y + advance;
}

/** رأس قسم معكوس (شريط أسود صغير). يعيد y بعد الرسم. */
function sectionHdr(ctx: CanvasRenderingContext2D, y: number, title: string): number {
  const h = 50;
  invertedBlock(ctx, y, h);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.font = "900 26px Cairo, sans-serif";
  ctx.fillText(title, W / 2, y + 33);
  ctx.fillStyle = "#000";
  return y + h + 14;
}

/** شبكة توقيعين (كاشير/مشرف). يعيد y بعد الرسم. */
function drawSignatures(ctx: CanvasRenderingContext2D, y: number, leftLabel: string, rightLabel: string): number {
  y += 34;
  ctx.fillStyle = "#000";
  // خطّا التوقيع
  ctx.fillRect(PAD + 10, y, W / 2 - PAD - 30, 2);
  ctx.fillRect(W / 2 + 20, y, W / 2 - PAD - 30, 2);
  y += 28;
  ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "center";
  ctx.fillText(leftLabel, W * 0.27, y);
  ctx.fillText(rightLabel, W * 0.73, y);
  return y + 16;
}

/** تذييل: سطر بارز + أول رقمي تواصل. يعيد y بعد الرسم. */
function drawFooter(ctx: CanvasRenderingContext2D, y: number, headline: string): number {
  solidLine(ctx, y, 3); y += 36;
  ctx.fillStyle = "#000"; ctx.textAlign = "center";
  ctx.font = "900 24px Cairo, sans-serif"; ctx.fillText(headline, W / 2, y); y += 32;
  ctx.font = "600 20px Cairo, sans-serif";
  for (const p of RECEIPT_PHONES.slice(0, 2)) {
    ctx.textAlign = "right"; ctx.font = "600 20px Cairo, sans-serif"; ctx.fillText(p.l, W - PAD, y);
    ctx.textAlign = "left"; ctx.font = "700 21px Cairo, sans-serif"; ctx.fillText(p.n, PAD, y);
    y += 28;
  }
  return y + 6;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ١) فتح الوردية
// ═══════════════════════════════════════════════════════════════════════════════

export async function shiftOpenToCanvas(
  d: ShiftOpenData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();

  const date    = fmtDate(d.openedAt);
  const time    = fmtDateTime(d.openedAt).split("، ")[1] ?? "—";
  const printed = fmtDateTime(d.openedAt);

  const estH = 1500;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = estH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, estH);
  ctx.fillStyle = "#000";
  (ctx as unknown as { direction: string }).direction = "rtl";
  ctx.textBaseline = "alphabetic";

  let y = PAD;
  y = await drawHeader(ctx, y);
  y = drawBadge(ctx, y, "فتح الوردية", "بيان الرصيد الافتتاحي");

  y += 16;
  y = metaRow(ctx, y, "رقم الوردية", `#${d.shiftId}`);
  if (d.departmentName) y = metaRow(ctx, y, "القسم", d.departmentName);
  y = metaRow(ctx, y, "التاريخ", date);
  y = metaRow(ctx, y, "وقت الفتح", time);
  y = metaRow(ctx, y, "الكاشير", d.cashierName);
  y = metaRow(ctx, y, "الفرع", d.branchName);
  y = metaRow(ctx, y, "طُبعت في", printed);

  y += 10;
  const balH = 130;
  invertedBlock(ctx, y, balH);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center";
  ctx.font = "700 22px Cairo, sans-serif"; ctx.fillText("الرصيد الافتتاحي للصندوق", W / 2, y + 34);
  ctx.font = "900 48px Cairo, sans-serif"; ctx.fillText(fmt(d.openingBalance), W / 2, y + 90);
  ctx.font = "800 24px Cairo, sans-serif"; ctx.fillText("دينار عراقي", W / 2, y + 120);
  ctx.fillStyle = "#000";
  y += balH + 16;

  const vbH = 92;
  strokeBox(ctx, y, vbH, 2);
  ctx.fillStyle = "#000"; ctx.textAlign = "center";
  ctx.font = "800 22px Cairo, sans-serif"; ctx.fillText("تحقق الكاشير من الرصيد المستلم", W / 2, y + 32);
  ctx.font = "700 24px Cairo, sans-serif"; ctx.textAlign = "right";
  ctx.fillText("مستلم نقداً:", W - PAD - 14, y + 70);
  ctx.font = "900 26px Cairo, sans-serif"; ctx.textAlign = "left";
  ctx.fillText(`${fmt(d.openingBalance)} د.ع`, PAD + 14, y + 70);
  y += vbH + 16;

  dashedLine(ctx, y); y += 18;
  y = drawSignatures(ctx, y, "توقيع المشرف", "توقيع الكاشير");
  y += 16;
  y = drawFooter(ctx, y, CO.footer);

  return { canvas, height: Math.ceil(y) + 10 };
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
    ? fmtDateTime(d.openedAt)
    : "—";
  const closedStr = fmtDateTime(d.closedAt);
  const duration  = calcDuration(d.openedAt, d.closedAt);

  const discounts = round2(moneyInput(d.discountsTotal));
  const returns   = round2(moneyInput(d.returnsTotal));
  // salesTotal (invoices.total) مخصوم منه الخصم سلفاً؛ نطرح المرتجعات فقط دون خصم مزدوج.
  const netSales  = round2(moneyInput(d.salesTotal).minus(returns));
  let cardInTotal  = round2(moneyInput(0));
  let cardOutTotal = round2(moneyInput(0));
  for (const p of payList) {
    if (!isCardPaymentMethod(p.method)) continue;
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

  const estH = 2400 + payList.length * 48 + (handoverH > 0 ? 80 + handoverH : 0);
  canvas.width = W;
  canvas.height = estH;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, estH);
  ctx.fillStyle = "#000";
  (ctx as unknown as { direction: string }).direction = "rtl";
  ctx.textBaseline = "alphabetic";

  let y = PAD;
  y = await drawHeader(ctx, y);
  y = drawBadge(ctx, y, "إغلاق الوردية", "تقرير نهاية اليوم — Z");

  y += 14;
  y = metaRow(ctx, y, "رقم الوردية", `#${d.shiftId}`, 48);
  if (d.departmentName) y = metaRow(ctx, y, "القسم", d.departmentName, 48);
  y = metaRow(ctx, y, "فُتحت", openedStr, 48);
  y = metaRow(ctx, y, "أُغلقت", closedStr, 48);
  y = metaRow(ctx, y, "مدة الوردية", duration, 48);
  y = metaRow(ctx, y, "الكاشير", d.cashierName, 48);
  y = metaRow(ctx, y, "الفرع", d.branchName, 48);

  y += 6;
  y = sectionHdr(ctx, y, "ملخّص المبيعات");
  const bigRow = (label: string, value: string) => {
    const innerAvail = W - 40;
    ctx.fillStyle = "#000";
    ctx.font = "600 24px Cairo, sans-serif";
    const rawLabelW = ctx.measureText(label).width;
    ctx.font = "900 28px Cairo, sans-serif";
    const rawValW = ctx.measureText(value).width;

    if (rawLabelW + rawValW <= innerAvail) {
      ctx.font = "600 24px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(label, W - PAD, y);
      ctx.font = "900 28px Cairo, sans-serif"; ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, y, valueDirection(value));
      dashedLine(ctx, y + 12); y += 48;
      return;
    }

    fitFont(ctx, 900, 28, 20, value, Math.max(210, innerAvail - Math.min(rawLabelW, innerAvail * 0.54)));
    const valFont = ctx.font;
    const fittedValW = ctx.measureText(value).width;

    if (fittedValW + 160 > innerAvail) {
      fitFont(ctx, 600, 24, 18, label, W - PAD * 2);
      const labelFont = ctx.font;
      const labelLines = ctx.measureText(label).width <= W - PAD * 2 ? [label] : wrapMeasuredText(ctx, label, W - PAD * 2);
      ctx.textAlign = "right";
      ctx.font = labelFont;
      labelLines.forEach((line, idx) => {
        ctx.fillText(line, W - PAD, y + idx * 28);
      });
      const valY = y + labelLines.length * 28 + 4;
      fitFont(ctx, 900, 28, 20, value, W - PAD * 2);
      ctx.textAlign = "left";
      fillTextDirection(ctx, value, PAD, valY, valueDirection(value));
      dashedLine(ctx, valY + 12);
      y = valY + 48;
      return;
    }

    const maxLabelW = Math.max(160, innerAvail - fittedValW);
    fitFont(ctx, 600, 24, 18, label, maxLabelW);
    const labelFont = ctx.font;
    const labelLines = ctx.measureText(label).width <= maxLabelW ? [label] : wrapMeasuredText(ctx, label, maxLabelW);

    ctx.textAlign = "right";
    ctx.font = labelFont;
    labelLines.forEach((line, idx) => {
      ctx.fillText(line, W - PAD, y + idx * 28);
    });

    ctx.font = valFont;
    ctx.textAlign = "left";
    fillTextDirection(ctx, value, PAD, y, valueDirection(value));
    const extraH = (labelLines.length - 1) * 28;
    dashedLine(ctx, y + extraH + 12);
    y += 48 + extraH;
  };
  bigRow("عدد الفواتير", `${d.invoiceCount} فاتورة`);
  bigRow("إجمالي المبيعات", `${fmt(d.salesTotal)} د.ع`);
  if (discounts.gt(0)) bigRow("خصومات ممنوحة (ضمن الإجمالي)", `${fmt(discounts.toFixed(2))} د.ع`);
  if (returns.gt(0)) bigRow("المرتجعات", `${fmt(returns.toFixed(2))} د.ع`);
  if (moneyInput(d.heldDepositsCount).gt(0)) {
    bigRow(`عرابين طلبات لم تُثبَّت (${d.heldDepositsCount})`, `${fmt(d.heldDepositsTotal ?? 0)} د.ع`);
  }

  const netH = 56;
  invertedBlock(ctx, y, netH);
  ctx.fillStyle = "#fff";
  ctx.font = "900 26px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("صافي المبيعات", W - PAD - 12, y + 37);
  ctx.font = "900 28px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(netSales.toFixed(2))} د.ع`, PAD + 12, y + 37);
  ctx.fillStyle = "#000";
  y += netH + 14;

  y = sectionHdr(ctx, y, "تفصيل طرق الدفع");
  ctx.fillStyle = "#000"; ctx.font = "800 22px Cairo, sans-serif";
  ctx.textAlign = "right"; ctx.fillText("الطريقة", PAY_METHOD_R, y);
  ctx.textAlign = "center"; ctx.fillText("عدد", PAY_COUNT_X, y);
  ctx.textAlign = "left"; ctx.fillText("المبلغ", PAY_AMOUNT_X, y);
  y += 8; solidLine(ctx, y, 2); y += 32;
  if (payList.length === 0) {
    ctx.font = "600 22px Cairo, sans-serif"; ctx.textAlign = "center"; ctx.fillText("لا حركات", W / 2, y); y += 30;
  } else {
    for (const p of payList) {
      const label = `${paymentMethodTerm(p.method)?.compact ?? p.method} ${p.direction === "IN" ? "وارد" : "صادر"}`;
      const amt = p.direction === "OUT" ? `( ${fmt(p.total)} )` : fmt(p.total);
      const isCard = isCardPaymentMethod(p.method);
      const logoW = 58;
      const logoH = 19;
      if (isCard && cardImg) {
        ctx.drawImage(cardImg, PAY_METHOD_R - logoW, y - 17, logoW, logoH);
        const textMaxW = PAY_METHOD_MAX_W - logoW - 8;
        fitFont(ctx, 700, 23, 18, label, textMaxW);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R - logoW - 8, y, "rtl");
      } else {
        fitFont(ctx, 700, 23, 18, label, PAY_METHOD_MAX_W);
        ctx.textAlign = "right"; fillTextDirection(ctx, label, PAY_METHOD_R, y, "rtl");
      }
      const count = String(p.count);
      fitFont(ctx, 600, 22, 16, count, PAY_COUNT_MAX_W);
      ctx.textAlign = "center"; fillTextDirection(ctx, count, PAY_COUNT_X, y, "ltr");
      fitFont(ctx, 800, 23, 16, amt, PAY_AMOUNT_MAX_W);
      ctx.textAlign = "left"; fillTextDirection(ctx, amt, PAY_AMOUNT_X, y, "ltr");
      dashedLine(ctx, y + 12); y += 48;
    }
    if (hasCardRow) {
      y = metaRow(ctx, y, "صافي مقبوضات البطاقة", `${fmt(cardNetTotal.toFixed(2))} د.ع`, 48);
    }
  }

  y += 4;
  y = sectionHdr(ctx, y, "تسوية الصندوق النقدي");
  y = metaRow(ctx, y, "الرصيد الافتتاحي", `${fmt(d.openingBalance)} د.ع`, 48);

  const ecH = 64;
  strokeBox(ctx, y, ecH, 2);
  ctx.fillStyle = "#000";
  ctx.font = "900 24px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("النقد المتوقع", W - PAD - 12, y + 42);
  ctx.font = "900 26px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(d.expectedCash)} د.ع`, PAD + 12, y + 42);
  y += ecH + 12;

  const ccH = 64;
  strokeBox(ctx, y, ccH, 3);
  ctx.fillStyle = "#000";
  ctx.font = "900 24px Cairo, sans-serif"; ctx.textAlign = "right"; ctx.fillText("النقد المعدود", W - PAD - 12, y + 42);
  ctx.font = "900 26px Cairo, sans-serif"; ctx.textAlign = "left"; ctx.fillText(`${fmt(d.countedCash)} د.ع`, PAD + 12, y + 42);
  y += ccH + 16;

  const vH = !varIsZero ? 96 : 72;
  invertedBlock(ctx, y, vH);
  ctx.fillStyle = "#fff"; ctx.textAlign = "right";
  ctx.font = "900 26px Cairo, sans-serif"; ctx.fillText(varLabel, W - PAD - 12, y + (!varIsZero ? 40 : 47));
  if (!varIsZero) { ctx.font = "600 18px Cairo, sans-serif"; ctx.fillText("يتطلّب مراجعة المشرف", W - PAD - 12, y + 70); }
  ctx.textAlign = "left"; ctx.font = "900 34px Cairo, sans-serif"; ctx.fillText(varVal, PAD + 12, y + (!varIsZero ? 58 : 49));
  ctx.fillStyle = "#000";
  y += vH + 16;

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
    y += handoverH + 16;
  }

  const handoverCashAmount = d.treasuryReturn?.amount ?? d.countedCash;
  const totH = 130;
  invertedBlock(ctx, y, totH);
  ctx.fillStyle = "#fff"; ctx.textAlign = "center";
  ctx.font = "700 22px Cairo, sans-serif";
  ctx.fillText(d.treasuryReturn ? "المبلغ النقدي المرحّل للخزينة" : "صافي النقد المعدود بالصندوق", W / 2, y + 34);
  ctx.font = "900 48px Cairo, sans-serif"; ctx.fillText(fmt(handoverCashAmount), W / 2, y + 90);
  ctx.font = "800 24px Cairo, sans-serif"; ctx.fillText("دينار عراقي", W / 2, y + 120);
  ctx.fillStyle = "#000";
  y += totH + 16;

  dashedLine(ctx, y); y += 18;
  y = drawSignatures(ctx, y, "توقيع المشرف", "توقيع الكاشير");

  y += 18; dashedLine(ctx, y); y += 28;
  ctx.fillStyle = "#000"; ctx.font = "600 19px Cairo, sans-serif"; ctx.textAlign = "center";
  ctx.fillText(`طُبع: ${closedStr} · نسخة أصلية`, W / 2, y); y += 24;

  y = drawFooter(ctx, y, "نهاية الوردية — شكراً");

  return { canvas, height: Math.ceil(y) + 10 };
}

export async function shiftCloseToRaster(d: ShiftCloseData): Promise<Raster | null> {
  const drawn = await shiftCloseToCanvas(d);
  if (!drawn) return null;
  const ctx = drawn.canvas.getContext("2d");
  if (!ctx) return null;
  const img = ctx.getImageData(0, 0, W, drawn.height);
  return imageDataToRaster({ width: W, height: drawn.height, data: img.data }, THRESHOLD);
}
