// الراسم الحراري لطلب الخدمة — يرسم تذكرة 80مم على Canvas ثم يحوّلها نقطية ESC/POS.
// البنية مماثلة لـreceiptRaster.ts (نفس W=576، نفس الخطوط، نفس أسلوب الرسم).
// التصميم: رأس شركة → باركود رقم الأمر → معلومات العمل → الإجمالي → ملاحظة → تذييل.
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { docBarcode } from "@shared/documentNumber";
import { imageDataToRaster, type Raster } from "./escpos";
import { code128Svg } from "./barcode";
import { moneyInput, round2 } from "@/lib/money";
import { CO, RECEIPT_PHONES, fmt, logoUrl } from "./brand";
import { fmtQty } from "@shared/quantityFormat";
import {
  evaluatePrintCondition,
  resolvePrintTemplateVars,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { RICH_FLOW_BLOCK_KINDS } from "./customPrintBlocksHtml";
import { getActivePrintDesign } from "./printDesignStore";
import { resolveReceiptDotsWidth } from "./receiptLayout";
import { loadFloatingElementImages } from "./receiptLayoutAssets";
import { drawFloatingElementsOnCanvas } from "./receiptLayoutFooter";

const PAD = 12;
// ٥/٨ — عتبة تسمين الخطّ: كانت غائبةً هنا فتُستعمل ١٢٨ الافتراضية بينما إيصال الكاشير يمرّر
// ١٦٠ ⇒ تذكرة أمر الشغل تخرج **رفيعةً باهتة** والإيصال غامقاً. توحيدها مع receiptRaster
// (مع رفع الأوزان من 400 إلى 600) يجعل الوثيقتين بسماكةٍ واحدة على الطابعة نفسها.
const WORKORDER_THRESHOLD = 160;

export interface WorkOrderReceiptData {
  orderNumber: string;
  orderDate?: string | null;
  dueDate?: string | null;
  status?: string | null;
  employeeName?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  jobTitle?: string | null;
  quantity?: string | number | null;
  specs?: string | null;
  total: string | number;
  /** ش٤ (§١٠): «مدفوعٌ مقدماً» — بدونها يخرج الزبون بورقةٍ لا تُثبت عربونه (أكثر ما يُتنازَع عليه). */
  paidUpfront?: string | number | null;
  /** «المتبقّي عند الاستلام» = total − paidUpfront (يُمرَّر محسوباً لا يُشتقّ هنا). */
  balanceDue?: string | number | null;
  hasDelivery?: boolean | null;
  deliveryFee?: string | number | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryPartyName?: string | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  notes?: string | null;
  /** بطاقة تشغيل ورشة المطبعة — تخفي جميع الأسعار والعربون والأجور المالية وتُبرز الكمية والموعد والمواصفات كاملةً. */
  hideFinancials?: boolean;
}


function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function svgToDataUrl(svg: string): string {
  try {
    return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
  } catch {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }
}

async function ensureFonts(): Promise<void> {
  try {
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (!fonts) return;
    const sample = "مكتبة العربية للطباعة 0123 IQD طلب خدمة";
    await Promise.all(
      ["600 21px Cairo", "600 19px Cairo", "700 21px Cairo", "800 25px Cairo", "900 29px Cairo", "900 38px Cairo"].map(
        (f) => fonts.load(f, sample).catch(() => undefined),
      ),
    );
  } catch { /* تدهور سلس */ }
}

/** لفّ نص على أسطر بعرض أقصى */
function wrapLines(
  ctx: { measureText(s: string): { width: number } },
  s: string,
  maxW: number,
  maxLines = 3,
): string[] {
  const words = String(s).split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  let lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (!cur || ctx.measureText(cand).width <= maxW) cur = cand;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  const over = lines.length > maxLines;
  lines = lines.slice(0, maxLines);
  if (over) {
    let last = lines[lines.length - 1] + "…";
    while (last.length > 2 && ctx.measureText(last).width > maxW) last = last.slice(0, -2) + "…";
    lines[lines.length - 1] = last;
  }
  return lines;
}

function solidLine(ctx: CanvasRenderingContext2D, y: number, W: number, lw = 2): void {
  ctx.save(); ctx.fillStyle = "#000"; ctx.fillRect(PAD, y, W - PAD * 2, lw); ctx.restore();
}

function dashedLine(ctx: CanvasRenderingContext2D, y: number, W: number): void {
  ctx.save(); ctx.strokeStyle = "#000"; ctx.lineWidth = 2; ctx.setLineDash([8, 6]);
  ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(W - PAD, y); ctx.stroke(); ctx.restore();
}

/** رسم طلب الخدمة على Canvas. يعيد {canvas, height} أو null خارج المتصفح. */
export async function workOrderToCanvas(
  d: WorkOrderReceiptData,
): Promise<{ canvas: HTMLCanvasElement; height: number } | null> {
  if (typeof document === "undefined") return null;
  await ensureFonts();
  const woDesign = getActivePrintDesign().workOrder80;
  const W = resolveReceiptDotsWidth(woDesign.paperWidthMm);
  const hideFin = Boolean(d.hideFinancials);
  const woCtx: PrintTemplateContext = {
    invoiceNumber: d.orderNumber,
    date: d.orderDate ?? "",
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    cashierName: d.employeeName,
    total: hideFin ? "—" : fmt(d.total),
    itemCount: 1,
    hasDiscount: false,
    hasDelivery: Boolean(d.hasDelivery),
    isCredit: hideFin ? false : moneyInput(d.balanceDue ?? 0).gt(0),
    numericTotal: hideFin ? 0 : Number(moneyInput(d.total ?? 0).toFixed(0)),
    hideFinancials: hideFin,
  };

  const bcBlk = woDesign.blocks.find((b) => b.kind === "doc_barcode");
  const showBarcode =
    woDesign.showBarcode &&
    (!bcBlk || (bcBlk.visible && evaluatePrintCondition(bcBlk.condition, woCtx)));
  const metaBlk = woDesign.blocks.find((b) => b.kind === "meta_grid");
  const showMeta =
    !metaBlk || (metaBlk.visible && evaluatePrintCondition(metaBlk.condition, woCtx));
  const sigBlk = woDesign.blocks.find((b) => b.kind === "signatures");
  const showSignatures =
    !sigBlk || (sigBlk.visible && evaluatePrintCondition(sigBlk.condition, woCtx));

  const [logo, floatingImages] = await Promise.all([
    woDesign.showLogo ? loadImage(logoUrl()) : Promise.resolve(null),
    loadFloatingElementImages(woDesign.floatingElements, woCtx),
  ]);
  let machineBarcode = "";
  let bcMeta: { widthPx: number; heightPx: number; img: HTMLImageElement } | null = null;
  if (showBarcode) {
    try {
      machineBarcode = docBarcode("WO", d.orderNumber);
      const bc = code128Svg(machineBarcode, { moduleWidth: 2, height: 70, showText: false });
      const img = await loadImage(svgToDataUrl(bc.svg));
      if (img) bcMeta = { widthPx: bc.widthPx, heightPx: bc.heightPx, img };
    } catch { /* بلا باركود */ }
  }

  const titleText = resolvePrintTemplateVars(
    woDesign.primaryTitle?.trim() || CO.short || CO.sub || "مكتبة العربية",
    woCtx,
  );
  const legalName = String(CO.name || "").trim();
  const showLegal =
    woDesign.showLegalCompany && Boolean(legalName) && legalName !== titleText;
  const subtitleText = woDesign.showSubtitle
    ? resolvePrintTemplateVars(
        woDesign.subtitleText?.trim() || CO.subtitle || "للطباعة والقرطاسية",
        woCtx,
      )
    : "";
  const footerText = resolvePrintTemplateVars(
    woDesign.footerNote?.trim() || CO.footer || "شكراً لتعاملكم معنا",
    woCtx,
  );
  const addressText = woDesign.showAddress
    ? resolvePrintTemplateVars(
        woDesign.customAddressText?.trim() || CO.address,
        woCtx,
      )
    : "";
  const customPhonesText =
    woDesign.showPhones && woDesign.customPhonesText?.trim()
      ? resolvePrintTemplateVars(woDesign.customPhonesText.trim(), woCtx)
      : "";
  const socialText =
    woDesign.showSocialHandle && woDesign.socialHandle?.trim()
      ? resolvePrintTemplateVars(woDesign.socialHandle.trim(), woCtx)
      : "";

  const renderPass = (target: HTMLCanvasElement, h: number): number | null => {
    target.width = W;
    target.height = h;
    const ctx = target.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, h);
    ctx.fillStyle = "#000";
    (ctx as unknown as { direction: string }).direction = "rtl";
    ctx.textBaseline = "alphabetic";
    const fullW = W - PAD * 2;

    const drawCenteredWrapped = (text: string, font: string, lineH: number) => {
      if (!text) return;
      ctx.font = font;
      ctx.textAlign = "center";
      for (const ln of wrapLines(ctx, text, fullW, 4)) {
        y += lineH;
        ctx.fillText(ln, W / 2, y);
      }
    };

    let y = PAD;
    if (logo) {
      const logoPx = Math.min(
        Math.max(Math.round((woDesign.logoSize || 48) * 1.4), 40),
        W <= 384 ? 84 : 108,
      );
      ctx.drawImage(logo, Math.round((W - logoPx) / 2), y, logoPx, logoPx);
      y += logoPx;
    }
    const titlePx = Math.min(
      Math.max(Math.round((woDesign.primaryTitleSize || 20) * 1.5), 22),
      38,
    );
    drawCenteredWrapped(titleText, `900 ${titlePx}px Cairo, sans-serif`, titlePx + 6);
    if (showLegal) {
      drawCenteredWrapped(legalName, "700 18px Cairo, sans-serif", 23);
    }
    if (subtitleText) {
      drawCenteredWrapped(subtitleText, "800 20px Cairo, sans-serif", 26);
    }
    y += 12; solidLine(ctx, y, W, 4); y += 4;

    if (bcMeta) {
      y += 14;
      const bw = Math.min(bcMeta.widthPx, W - PAD * 2);
      ctx.drawImage(bcMeta.img, (W - bw) / 2, y, bw, bcMeta.heightPx);
      y += bcMeta.heightPx + 24;
      ctx.font = "600 17px Cairo, monospace"; ctx.textAlign = "center";
      ctx.fillText(machineBarcode, W / 2, y);
    }

    y += 20; solidLine(ctx, y, W, 2); y += 4;
    ctx.font = W <= 384 ? "900 24px Cairo, sans-serif" : "900 32px Cairo, sans-serif"; ctx.textAlign = "center"; y += 40;
    ctx.fillText(d.hideFinancials ? "بطاقة تشغيل ورشة — بلا أسعار" : "أمر شغل — المطبعة", W / 2, y);
    y += 16; solidLine(ctx, y, W, 2); y += 28;

    const infoRow = (label: string, value: string) => {
      ctx.font = "700 20px Cairo, sans-serif";
      const lw = ctx.measureText(label).width;
      ctx.font = "600 20px Cairo, sans-serif";
      const vw = ctx.measureText(value).width;
      if (lw + vw + 12 <= W - PAD * 2) {
        ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
        ctx.fillText(label, W - PAD, y);
        ctx.font = "600 20px Cairo, sans-serif"; ctx.textAlign = "left";
        ctx.fillText(value, PAD, y);
        y += 30;
      } else {
        ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
        ctx.fillText(label, W - PAD, y);
        y += 26;
        ctx.font = "600 19px Cairo, sans-serif"; ctx.textAlign = "left";
        for (const vl of wrapLines(ctx, value, W - PAD * 2, 2)) {
          ctx.fillText(vl, PAD, y);
          y += 26;
        }
      }
    };

    if (showMeta) {
      infoRow("رقم الأمر:", d.orderNumber);
      if (d.orderDate) infoRow("تاريخ الاستلام:", d.orderDate);
      if (d.dueDate)   infoRow("موعد التسليم:", d.dueDate);
      if (d.customerName) infoRow("العميل:", d.customerName);
      if (d.customerPhone) infoRow("الهاتف:", d.customerPhone);
      if (d.employeeName) infoRow("الموظف:", d.employeeName);
      if (d.status) infoRow("الحالة:", workOrderStatusLabel(d.status));
      if (d.hasDelivery != null) {
        infoRow("طريقة الاستلام:", d.hasDelivery ? "توصيل" : "استلام من الفرع");
        if (d.hasDelivery) {
          if (d.deliveryPartyName?.trim()) {
            infoRow("جهة التوصيل:", d.deliveryPartyName.trim());
          }
          const recName = d.recipientName?.trim();
          if (recName && (!d.customerName?.trim() || recName !== d.customerName.trim())) {
            infoRow("المستلم:", recName);
          }
          const recPhone = d.recipientPhone?.trim();
          if (recPhone && (!d.customerPhone?.trim() || recPhone !== d.customerPhone.trim())) {
            infoRow("هاتف المستلم:", recPhone);
          }
          if (d.deliveryAddress?.trim()) {
            ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
            ctx.fillText("العنوان:", W - PAD, y);
            y += 28;
            ctx.font = "600 19px Cairo, sans-serif";
            const addrLines = wrapLines(ctx, d.deliveryAddress.trim(), W - PAD * 2, 2);
            for (const l of addrLines) { ctx.fillText(l, W - PAD, y); y += 26; }
          }
          if (!d.hideFinancials) {
            const feeVal = d.deliveryFee != null ? moneyInput(d.deliveryFee) : null;
            if (d.deliveryFeeCollection === "SHOP") {
              infoRow("أجرة التوصيل:", "مجاناً (على المكتبة)");
            } else if (feeVal && feeVal.gt(0)) {
              const feeNote =
                d.deliveryFeeCollection === "COUNTER"
                  ? `${fmt(d.deliveryFee)} د.ع (مقبوضة بالفرع)`
                  : `${fmt(d.deliveryFee)} د.ع (عند التوصيل)`;
              infoRow("أجرة التوصيل:", feeNote);
            }
          }
        }
      }
    }

    y += 4; dashedLine(ctx, y, W); y += 28;

    const jobLabel = `${woDesign.tableColLabels?.name?.trim() || "نوع العمل"}:`;
    const qtyLabel = `${woDesign.tableColLabels?.qty?.trim() || "الكمية"}:`;
    if (d.jobTitle) {
      ctx.font = "700 22px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(jobLabel, W - PAD, y);
      y += 30;
      ctx.font = "600 20px Cairo, sans-serif";
      const titleLines = wrapLines(ctx, d.jobTitle, W - PAD * 2, 2);
      for (const l of titleLines) { ctx.fillText(l, W - PAD, y); y += 28; }
    }

    if (d.quantity != null && String(d.quantity).trim()) {
      ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(qtyLabel, W - PAD, y);
      ctx.font = "600 20px Cairo, sans-serif"; ctx.textAlign = "left";
      ctx.fillText(fmtQty(d.quantity), PAD, y);
      y += 30;
    }

    if (d.specs) {
      y += 4;
      ctx.font = "700 20px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText("المواصفات:", W - PAD, y); y += 28;
      ctx.font = "600 19px Cairo, sans-serif";
      const specLines = wrapLines(ctx, d.specs, W - PAD * 2, d.hideFinancials ? 32 : 16);
      for (const l of specLines) { ctx.fillText(l, W - PAD, y); y += 26; }
    }

    if (!d.hideFinancials) {
      y += 8; solidLine(ctx, y, W, 2); y += 42;
      ctx.font = "900 30px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText("الإجمالي:", W - PAD, y);
      ctx.textAlign = "left";
      ctx.fillText(`${fmt(d.total)} د.ع`, PAD, y);
      const hasPaymentFinancials = d.balanceDue != null || d.paidUpfront != null;
      const paidDec = round2(moneyInput(d.paidUpfront ?? 0));
      const totalDec = round2(moneyInput(d.total ?? 0));
      const dueDec =
        d.balanceDue != null
          ? round2(moneyInput(d.balanceDue).clamp(0, Infinity))
          : round2(totalDec.minus(paidDec).clamp(0, Infinity));
      if (paidDec.gt(0)) {
        y += 36;
        ctx.font = "700 24px Cairo, sans-serif"; ctx.textAlign = "right";
        ctx.fillText("مدفوع مقدماً:", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(`${fmt(d.paidUpfront!)} د.ع`, PAD, y);
      }
      if (hasPaymentFinancials && dueDec.lte(0) && totalDec.gt(0)) {
        y += 34;
        ctx.font = "900 26px Cairo, sans-serif"; ctx.textAlign = "center";
        ctx.fillText("مسدّد بالكامل مسبقاً", W / 2, y);
      } else if (hasPaymentFinancials && totalDec.gt(0)) {
        y += 34;
        ctx.font = "900 28px Cairo, sans-serif"; ctx.textAlign = "right";
        ctx.fillText("المتبقّي عند الاستلام:", W - PAD, y);
        ctx.textAlign = "left";
        ctx.fillText(`${fmt(dueDec.toFixed(2))} د.ع`, PAD, y);
      }
      y += 14; solidLine(ctx, y, W, 2); y += 28;
    } else {
      y += 10; solidLine(ctx, y, W, 2); y += 24;
    }

    if (d.notes) {
      ctx.font = "700 19px Cairo, sans-serif"; ctx.textAlign = "right";
      ctx.fillText("ملاحظات:", W - PAD, y); y += 26;
      ctx.font = "600 18px Cairo, sans-serif";
      const noteLines = wrapLines(ctx, d.notes, W - PAD * 2, 12);
      for (const l of noteLines) { ctx.fillText(l, W - PAD, y); y += 24; }
      y += 8;
    }

    // كتل المحتوى المخصصة من استوديو المطبوعات (عروض، شروط، كوبونات، ملاحظات، جداول)
    const richBlocks = woDesign.blocks.filter(
      (b) =>
        b.visible &&
        RICH_FLOW_BLOCK_KINDS.has(b.kind) &&
        evaluatePrintCondition(b.condition, woCtx),
    );
    for (const blk of richBlocks) {
      if (blk.kind === "custom_divider") {
        if (blk.dividerTop === "dashed") dashedLine(ctx, y + 4, W);
        else solidLine(ctx, y + 4, W, 2);
        y += 18;
        continue;
      }
      const blkTitle = blk.title ? resolvePrintTemplateVars(blk.title, woCtx).trim() : "";
      const blkBody = blk.text ? resolvePrintTemplateVars(blk.text, woCtx).trim() : "";
      const kvLines = (blk.rows ?? [])
        .filter((r) => r.label.trim() || r.value.trim())
        .map(
          (r) =>
            `${resolvePrintTemplateVars(r.label, woCtx)}: ${resolvePrintTemplateVars(r.value, woCtx)}`,
        );
      if (!blkTitle && !blkBody && kvLines.length === 0) continue;

      const boxTop = y + 4;
      let innerY = boxTop + 22;
      const innerW = fullW - 20;
      ctx.textAlign = "center";
      if (blkTitle) {
        ctx.font = "900 18px Cairo, sans-serif";
        for (const ln of wrapLines(ctx, blkTitle, innerW, 3)) {
          ctx.fillText(ln, W / 2, innerY);
          innerY += 22;
        }
      }
      if (blkBody) {
        ctx.font = "700 16px Cairo, sans-serif";
        for (const ln of wrapLines(ctx, blkBody, innerW, 6)) {
          ctx.fillText(ln, W / 2, innerY);
          innerY += 20;
        }
      }
      for (const kv of kvLines) {
        ctx.font = "800 16px Cairo, sans-serif";
        for (const ln of wrapLines(ctx, kv, innerW, 2)) {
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
      y = boxBottom + 14;
    }

    if (showSignatures) {
      const sigLabels =
        woDesign.signatureLabels.length >= 1
          ? woDesign.signatureLabels.slice(0, 3)
          : ["توقيع المسؤول", "توقيع العميل"];
      y += 10; dashedLine(ctx, y, W); y += 38;
      ctx.font = "600 18px Cairo, sans-serif"; ctx.textAlign = "center";
      const count = sigLabels.length;
      const colW = fullW / count;
      sigLabels.forEach((lbl, idx) => {
        const colLeft = PAD + idx * colW;
        const center = colLeft + colW / 2;
        ctx.fillText(lbl, center, y, colW - 8);
      });
      y += 18;
      sigLabels.forEach((_, idx) => {
        const colLeft = PAD + idx * colW;
        ctx.fillRect(colLeft + 10, y, Math.max(24, colW - 20), 2);
      });
      y += 26;
    }

    dashedLine(ctx, y, W); y += 10;
    drawCenteredWrapped(footerText, "700 20px Cairo, sans-serif", 26);
    y += 8;
    if (woDesign.showPhones) {
      if (customPhonesText) {
        drawCenteredWrapped(customPhonesText, "700 18px Cairo, sans-serif", 24);
        y += 6;
      } else {
        for (const p of RECEIPT_PHONES.slice(0, 2)) {
          infoRow(p.l, p.n);
        }
      }
    }
    if (addressText) {
      drawCenteredWrapped(addressText, "600 17px Cairo, sans-serif", 22);
      y += 8;
    }
    if (socialText) {
      drawCenteredWrapped(socialText, "700 17px Cairo, sans-serif", 22);
      y += 8;
    }
    y += 12;

    y = drawFloatingElementsOnCanvas(
      ctx,
      woDesign.floatingElements,
      floatingImages,
      woCtx,
      W,
      woDesign.paperWidthMm,
      y,
    );

    if (woDesign.showPageFrame && h > 4) {
      ctx.save();
      ctx.strokeStyle = "#000";
      ctx.lineWidth = Math.max(1, woDesign.borderWidthPx ?? 2);
      ctx.strokeRect(4, 4, W - 8, h - 8);
      ctx.restore();
    }
    return y;
  };

  const measureCanvas = document.createElement("canvas");
  const measuredY = renderPass(measureCanvas, 1);
  if (measuredY == null) return null;
  const finalH = Math.ceil(measuredY) + 8;
  const canvas = document.createElement("canvas");
  const drawnY = renderPass(canvas, finalH);
  if (drawnY == null) return null;

  return { canvas, height: finalH };
}

/** طلب الخدمة نقطيةً ESC/POS (مقصوصاً للارتفاع المستعمل). null خارج المتصفح. */
export async function workOrderToRaster(d: WorkOrderReceiptData): Promise<Raster | null> {
  const drawn = await workOrderToCanvas(d);
  if (!drawn) return null;
  const ctx = drawn.canvas.getContext("2d");
  if (!ctx) return null;
  const width = drawn.canvas.width;
  const img = ctx.getImageData(0, 0, width, drawn.height);
  return imageDataToRaster({ width, height: drawn.height, data: img.data }, WORKORDER_THRESHOLD);
}
