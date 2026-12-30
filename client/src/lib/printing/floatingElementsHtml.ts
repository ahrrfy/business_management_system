import {
  resolvePrintTemplateVars,
  sanitizeColor,
  sanitizeImageSrc,
  type PrintFloatingElement,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { code128Svg } from "./barcode";
import { esc, logoUrl } from "./brand";
import { qrCodeSvgSync } from "./qr";

const WEIGHT_MAP = {
  normal: 400,
  medium: 600,
  bold: 700,
  extrabold: 900,
} as const;

/** تحويل طبقة العناصر الحرة 2D (أختام، صور، نصوص، باركود حقيقي، خطوط، شارات، صناديق، QR) إلى HTML طباعي فعلي 1:1. */
export function renderFloatingElementsHtml(
  elements: PrintFloatingElement[] | undefined,
  opts: { surface: "thermal80" | "a4"; ctx: PrintTemplateContext },
): string {
  if (!elements || elements.length === 0) return "";
  const isThermal = opts.surface === "thermal80";
  const scale = isThermal ? 0.78 : 1.15;

  return elements
    .map((el) => {
      const safeColor = sanitizeColor(el.color);
      const safeBorder = sanitizeColor(el.borderColor);
      const safeBg = sanitizeColor(el.bgColor);
      const ink = isThermal ? "#000000" : safeColor || "#0A6B53";
      const borderCol = isThermal ? "#000000" : safeBorder || ink;
      const w = Math.round(el.widthPx * scale);
      const h = Math.round(el.heightPx * scale);
      const y = Math.round(el.yPx * scale);
      const op = (el.opacity / 100).toFixed(2);
      const baseStyle = `position:absolute;left:${el.xPct}%;top:${y}px;width:${w}px;height:${h}px;z-index:${el.zIndex + 5};opacity:${op};transform:rotate(${el.rotation}deg);pointer-events:none;box-sizing:border-box;`;
      const txt = resolvePrintTemplateVars(el.text || el.label, opts.ctx);

      if (el.type === "image") {
        const sanitized = sanitizeImageSrc(el.imageDataUrl);
        const src = sanitized === "/logo.png" || !sanitized ? logoUrl() : sanitized;
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}"><img src="${esc(src)}" alt="" style="width:100%;height:100%;object-fit:contain;${isThermal ? "filter:grayscale(100%) contrast(1.2);" : ""}border-radius:${el.borderRadius ?? 0}px" /></div>`;
      }

      if (el.type === "stamp") {
        const bg = !isThermal && safeBg && safeBg !== "transparent" ? `background:${safeBg};` : "";
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;align-items:center;justify-content:center;text-align:center;border:2.5px double ${borderCol};border-radius:${el.borderRadius ?? 99}px;color:${ink};${bg}font-size:${Math.round((el.fontSize ?? 13) * scale)}px;font-weight:900;padding:2px 6px;line-height:1.2">${esc(txt)}</div>`;
      }

      if (el.type === "badge") {
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;align-items:center;justify-content:center;text-align:center;background:${ink};color:#fff;border-radius:${el.borderRadius ?? 99}px;font-size:${Math.round((el.fontSize ?? 12) * scale)}px;font-weight:900;padding:2px 8px;letter-spacing:0.02em">${esc(txt)}</div>`;
      }

      if (el.type === "line") {
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;align-items:center"><div style="width:100%;height:${Math.max(1, el.borderWidth ?? 2)}px;background:${borderCol}"></div></div>`;
      }

      if (el.type === "barcode") {
        let svg = "";
        try {
          svg = code128Svg(txt || "INV-2026", { moduleWidth: 0.7, height: Math.max(16, h - 14), showText: true }).svg;
        } catch {
          svg = `<span style="font-family:monospace;font-size:10px">${esc(txt)}</span>`;
        }
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;align-items:center;justify-content:center;overflow:hidden">${svg}</div>`;
      }

      if (el.type === "box") {
        const bg = !isThermal && safeBg && safeBg !== "transparent" ? `background:${safeBg};` : "";
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}border:${Math.max(1, el.borderWidth ?? 2)}px solid ${borderCol};border-radius:${el.borderRadius ?? 6}px;${bg}"></div>`;
      }

      if (el.type === "qr") {
        const qrData = resolvePrintTemplateVars(el.qrValue?.trim() || el.text?.trim() || "https://alarabiya.online/store", opts.ctx);
        const qrSize = Math.max(36, Math.min(w, h - (el.text ? 14 : 4)));
        const svg = qrCodeSvgSync(qrData, { size: qrSize, margin: 4, errorCorrectionLevel: "M" });
        return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;flex-direction:column;align-items:center;justify-content:center;border:1px solid #000;background:#fff;padding:2px">${svg}${el.text ? `<span style="font-size:8.5px;font-weight:700;margin-top:1px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(txt)}</span>` : ""}</div>`;
      }

      const bg = !isThermal && safeBg && safeBg !== "transparent" ? `background:${safeBg};` : "";
      const bd = el.borderWidth ? `border:${el.borderWidth}px solid ${borderCol};` : "";
      const fw = WEIGHT_MAP[el.fontWeight ?? "bold"];
      return `<div data-floating-el="${esc(el.id)}" style="${baseStyle}display:flex;align-items:center;justify-content:center;text-align:center;color:${ink};${bg}${bd}border-radius:${el.borderRadius ?? 6}px;font-size:${Math.round((el.fontSize ?? 13) * scale)}px;font-weight:${fw};padding:2px 6px;line-height:1.25">${esc(txt)}</div>`;
    })
    .join("");
}
