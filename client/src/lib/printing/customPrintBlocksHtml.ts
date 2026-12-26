import {
  resolvePrintTemplateVars,
  type PrintCanvasBlock,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { esc } from "./brand";

const FW_MAP = { normal: 400, medium: 600, bold: 700, extrabold: 900 } as const;

export const RICH_FLOW_BLOCK_KINDS = new Set<string>([
  "custom_promo",
  "custom_note",
  "custom_social",
  "custom_divider",
  "payment_methods_box",
  "terms_box",
  "coupon_box",
  "kv_grid",
  "branch_hours_box",
  "customer_balance_box",
  "delivery_instructions_box",
  "signature_strip",
]);

/** تصيير أي مكوّن إضافي أو متخصّص إلى HTML طباعي موحّد للحراري وA4 (صفر تكرار). */
export function renderRichFlowBlockHtml(
  blk: PrintCanvasBlock,
  design: PrintSurfaceDesign,
  ctx: PrintTemplateContext,
  surface: "thermal80" | "a4",
): string {
  const isA4 = surface === "a4";
  const accent = isA4 ? design.accentHex || "#0A6B53" : "#000000";
  const fw = blk.fontWeight ? FW_MAP[blk.fontWeight] : 700;
  const fs = blk.fontSize ?? (isA4 ? 11 : 10.5);
  const rad = blk.borderRadius ?? (isA4 ? 6 : 3);
  const bg = isA4
    ? blk.bgTint === "accent"
      ? `${accent}14`
      : blk.bgTint === "subtle"
        ? "#F8FAFC"
        : "#FFFFFF"
    : "#FFFFFF";
  const title = blk.title?.trim() ? resolvePrintTemplateVars(blk.title.trim(), ctx) : "";
  const rawTxt =
    blk.kind === "custom_social"
      ? blk.text?.trim() || design.socialHandle
      : blk.text?.trim() || "";
  const txt = resolvePrintTemplateVars(rawTxt, ctx);

  switch (blk.kind) {
    case "custom_divider":
      return `<hr style="border:0;border-top:${isA4 ? "1.5px" : "0.35mm"} ${
        design.borderStyle === "none" ? "dashed" : design.borderStyle
      } ${accent};margin:${isA4 ? "8px 0" : "1mm 0"}" />`;

    case "custom_promo":
    case "custom_note":
    case "custom_social": {
      if (!txt) return "";
      const bStyle = blk.kind === "custom_promo" ? "dashed" : "solid";
      return `<div style="border:${isA4 ? "1.2px" : "0.3mm"} ${bStyle} ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.8mm"};font-size:${fs}px;font-weight:${fw};text-align:${blk.align};white-space:pre-wrap">${esc(txt)}</div>`;
    }

    case "payment_methods_box": {
      const heading = title || "طرق الدفع والتحويل الإلكتروني";
      const body = txt || "زين كاش / كي كارد / ماستركارد — يرجى إرسال إشعار التحويل على واتساب 07838666999";
      return `<div style="border:1.5px solid ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "7px 10px" : "1.4mm 1.8mm"};text-align:${blk.align}">
        <div style="font-size:${fs}px;font-weight:900;color:${accent};margin-bottom:2px">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 1)}px;font-weight:${fw};white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "terms_box": {
      const heading = title || "الشروط والأحكام وسياسة الضمان";
      const lines = (txt || "1. يرجى فحص الأصناف والتأكد من الكميات عند الاستلام.\n2. الاستبدال خلال 3 أيام مع الفاتورة الأصلية وسلامة الغلاف.")
        .split("\n")
        .filter((l) => l.trim());
      return `<div style="border:1px solid ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "7px 10px" : "1.4mm 1.8mm"};text-align:right">
        <div style="font-size:${fs}px;font-weight:900;border-bottom:1px dashed ${accent};padding-bottom:2px;margin-bottom:3px">${esc(heading)}</div>
        ${lines.map((l) => `<div style="font-size:${Math.max(8.5, fs - 1)}px;font-weight:600;line-height:1.45">${esc(l)}</div>`).join("")}
      </div>`;
    }

    case "coupon_box": {
      const heading = title || "قسيمة خصم لزيارتك القادمة";
      const body = txt || "خصم 10% على القرطاسية — كود: ARABIYA10 (سارية لمدة 14 يوماً)";
      return `<div style="border:1.8px dashed ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "8px 12px" : "1.8mm 2mm"};text-align:center">
        <div style="font-size:${fs + 0.5}px;font-weight:900;color:${accent}">${esc(heading)}</div>
        <div style="font-size:${fs}px;font-weight:800;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "kv_grid": {
      const rows = (blk.rows && blk.rows.length > 0
        ? blk.rows
        : [
            { label: "الفرع", value: "الفرع الرئيسي — بغداد" },
            { label: "المرجع", value: "{{invoiceNumber}}" },
          ]
      ).filter((r) => r.label.trim() || r.value.trim());
      if (rows.length === 0) return "";
      const headHtml = title
        ? `<div style="font-size:${fs}px;font-weight:900;color:${accent};margin-bottom:3px">${esc(title)}</div>`
        : "";
      return `${headHtml}<table style="width:100%;border-collapse:collapse;font-size:${fs}px;border:1px solid ${accent}">
        <tbody>${rows
          .map(
            (r) =>
              `<tr><td style="width:38%;font-weight:800;border:1px solid ${accent};padding:${isA4 ? "4px 8px" : "0.8mm 1.2mm"};background:${isA4 ? "#F8FAFC" : "#F5F5F5"}">${esc(resolvePrintTemplateVars(r.label, ctx))}</td><td style="font-weight:700;border:1px solid ${accent};padding:${isA4 ? "4px 8px" : "0.8mm 1.2mm"}">${esc(resolvePrintTemplateVars(r.value, ctx))}</td></tr>`,
          )
          .join("")}</tbody>
      </table>`;
    }

    case "branch_hours_box": {
      const heading = title || "أوقات الدوام الرسمي";
      const body = txt || "السبت – الخميس: 8:30 صباحاً – 9:00 مساءً · الجمعة: 2:00 ظهراً – 9:00 مساءً";
      return `<div style="border-top:1px dashed ${accent};border-bottom:1px dashed ${accent};padding:${isA4 ? "5px 8px" : "1mm 1.2mm"};text-align:${blk.align};font-size:${Math.max(8.5, fs - 0.5)}px">
        <b>${esc(heading)}:</b> <span>${esc(body)}</span>
      </div>`;
    }

    case "customer_balance_box": {
      const heading = title || "ملخص حساب العميل";
      const body = txt || "العميل: {{customerName}} · إجمالي الفاتورة الحالية: {{total}}";
      return `<div style="border:1.2px solid ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.6mm"};text-align:${blk.align}">
        <div style="font-size:${fs}px;font-weight:900;color:${accent}">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 0.5)}px;font-weight:700;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "delivery_instructions_box": {
      const heading = title || "تعليمات التوصيل والمندوب";
      const body = txt || "يرجى الاتصال بالعميل قبل الوصول بـ 15 دقيقة · هاتف العميل: {{customerPhone}}";
      return `<div style="border:1.2px dashed ${accent};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.6mm"};text-align:right">
        <div style="font-size:${fs}px;font-weight:900">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 0.5)}px;font-weight:700;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "signature_strip": {
      const cols = (txt || "توقيع المستلم | توقيع المسلّم")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      const list = cols.length > 0 ? cols : ["توقيع المستلم", "توقيع المسلّم"];
      return `<div style="display:flex;justify-content:space-around;gap:14px;padding-top:${isA4 ? "22px" : "6mm"};text-align:center;font-size:${fs}px;font-weight:800">
        ${list.map((c) => `<div style="flex:1;border-top:1px solid #000;padding-top:3px">${esc(resolvePrintTemplateVars(c, ctx))}</div>`).join("")}
      </div>`;
    }

    default:
      return "";
  }
}
