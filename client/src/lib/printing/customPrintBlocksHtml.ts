import {
  resolvePrintTemplateVars,
  sanitizeColor,
  type PrintBlockKind,
  type PrintCanvasBlock,
  type PrintDividerStyle,
  type PrintKeyValueRow,
  type PrintSurfaceDesign,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { esc } from "./brand";

const FW_MAP = { normal: 400, medium: 600, bold: 700, extrabold: 900 } as const;

export interface PresetFlowBlockDef {
  kind: PrintBlockKind;
  label: string;
  defaultTitle?: string;
  defaultText: string;
  defaultRows?: PrintKeyValueRow[];
}

export const PRINT_FLOW_BLOCK_PRESETS: PresetFlowBlockDef[] = [
  { kind: "custom_promo", label: "شريط عرض وإعلان", defaultText: "عرض خاص: خصم 10% على القرطاسية المدرسية والملفات" },
  { kind: "payment_methods_box", label: "بطاقة الدفع والتحويل", defaultTitle: "طرق الدفع والتحويل الإلكتروني", defaultText: "زين كاش / كي كارد / ماستركارد — واتساب التحويل: 07838666999" },
  { kind: "kv_grid", label: "جدول حقول مخصّص", defaultTitle: "تفاصيل إضافية", defaultText: "", defaultRows: [{ label: "الفرع", value: "الفرع الرئيسي — بغداد" }, { label: "المرجع", value: "{{invoiceNumber}}" }] },
  { kind: "terms_box", label: "الشروط والأحكام / الضمان", defaultTitle: "الشروط والأحكام", defaultText: "1. يرجى فحص الأصناف عند الاستلام.\n2. الاستبدال خلال 3 أيام مع الفاتورة الأصلية." },
  { kind: "coupon_box", label: "قسيمة خصم للزيارة القادمة", defaultTitle: "قسيمة خصم لزيارتك القادمة", defaultText: "خصم 10% على القرطاسية — كود: ARABIYA10" },
  { kind: "customer_balance_box", label: "بطاقة كشف الرصيد", defaultTitle: "ملخص حساب العميل", defaultText: "العميل: {{customerName}} · إجمالي الفاتورة: {{total}}" },
  { kind: "delivery_instructions_box", label: "تعليمات التوصيل والمندوب", defaultTitle: "تعليمات التوصيل", defaultText: "الاتصال بالعميل قبل الوصول بـ 15 دقيقة · {{customerPhone}}" },
  { kind: "branch_hours_box", label: "أوقات الدوام والفروع", defaultTitle: "أوقات الدوام الرسمي", defaultText: "السبت – الخميس: 8:30 ص – 9:00 م" },
  { kind: "signature_strip", label: "شريط توقيع إضافي", defaultText: "توقيع المستلم | توقيع المحاسب | اعتماد الإدارة" },
  { kind: "custom_note", label: "مربع ملاحظة مخصصة", defaultText: "ملاحظة: يرجى مراجعة الأصناف عند الاستلام." },
  { kind: "custom_social", label: "حسابات التواصل والمتجر", defaultText: "@alarabiya_st · alarabiya.online/store" },
  { kind: "custom_divider", label: "خط فاصل طباعي", defaultText: "" },
];

const PRESET_BLOCK_MAP = new Map<PrintBlockKind, PresetFlowBlockDef>(
  PRINT_FLOW_BLOCK_PRESETS.map((p) => [p.kind, p]),
);

/** مرجع موحّد للقيم الافتراضية لكل نوع مكوّن مخصّص قابل للإضافة أو العرض. */
export function resolvePresetBlockDefaults(kind: PrintBlockKind): PresetFlowBlockDef | undefined {
  return PRESET_BLOCK_MAP.get(kind);
}

export const RICH_FLOW_BLOCK_KINDS = new Set<string>([
  ...PRINT_FLOW_BLOCK_PRESETS.map((p) => p.kind),
]);

function dividerCss(style: PrintDividerStyle | undefined, color: string, isA4: boolean): string {
  if (!style || style === "none") return "";
  const width = style === "double" ? "3px" : isA4 ? "1px" : "0.35mm";
  return `${width} ${style} ${color}`;
}

/** تصيير أي مكوّن إضافي أو متخصّص إلى HTML طباعي موحّد للحراري وأمر الشغل والوردية وA4 (صفر تكرار). */
export function renderRichFlowBlockHtml(
  blk: PrintCanvasBlock,
  design: PrintSurfaceDesign,
  ctx: PrintTemplateContext,
  surface: "thermal80" | "a4" | "workOrder80" | "shiftClose80",
): string {
  const isA4 = surface === "a4";
  const accent = isA4 ? design.accentHex || "#0A6B53" : "#000000";
  const headingColor = sanitizeColor(blk.textColor) ?? accent;
  const textColor = sanitizeColor(blk.textColor);
  const borderColor = sanitizeColor(blk.borderColor) ?? accent;
  const fw = blk.fontWeight ? FW_MAP[blk.fontWeight] : 700;
  const fs = blk.fontSize ?? (isA4 ? 11 : 10.5);
  const rad = blk.borderRadius ?? (isA4 ? 6 : 3);
  const bg = isA4
    ? sanitizeColor(blk.bgColor) ??
      (blk.bgTint === "accent"
        ? `${accent}14`
        : blk.bgTint === "subtle"
          ? "#F8FAFC"
          : "#FFFFFF")
    : "#FFFFFF";
  const padT = blk.paddingTop != null ? `${blk.paddingTop}px` : undefined;
  const padB = blk.paddingBottom != null ? `${blk.paddingBottom}px` : undefined;
  const padX = blk.paddingX != null ? `${blk.paddingX}px` : undefined;
  const divTop = dividerCss(blk.dividerTop, borderColor, isA4);
  const divBottom = dividerCss(blk.dividerBottom, borderColor, isA4);
  const typoStyle = [
    textColor ? `color:${textColor}` : "",
    blk.italic ? "font-style:italic" : "",
    blk.underline ? "text-decoration:underline" : "",
  ]
    .filter(Boolean)
    .join(";");
  const extraPaddingStyle = [
    padT != null ? `padding-top:${padT}` : "",
    padB != null ? `padding-bottom:${padB}` : "",
    padX != null ? `padding-inline:${padX}` : "",
  ]
    .filter(Boolean)
    .join(";");
  const extraDividerStyle = [
    divTop ? `border-top:${divTop}` : "",
    divBottom ? `border-bottom:${divBottom}` : "",
  ]
    .filter(Boolean)
    .join(";");
  const sharedTail = [extraPaddingStyle, extraDividerStyle, typoStyle].filter(Boolean).join(";");
  const resolveBorder = (fallbackWidth: string, style: string) => {
    if (blk.borderWidth != null) {
      return blk.borderWidth <= 0 ? "border:0" : `border:${blk.borderWidth}px ${style} ${borderColor}`;
    }
    return `border:${fallbackWidth} ${style} ${borderColor}`;
  };

  const preset = resolvePresetBlockDefaults(blk.kind);
  const title = blk.title?.trim() ? resolvePrintTemplateVars(blk.title.trim(), ctx) : "";
  const rawTxt =
    blk.kind === "custom_social"
      ? blk.text?.trim() || design.socialHandle
      : blk.text?.trim() || "";
  const txt = resolvePrintTemplateVars(rawTxt, ctx);

  switch (blk.kind) {
    case "custom_divider":
      return `<hr style="border:0;border-top:${blk.borderWidth != null ? `${Math.max(1, blk.borderWidth)}px` : isA4 ? "1.5px" : "0.35mm"} ${
        design.borderStyle === "none" ? "dashed" : design.borderStyle
      } ${borderColor};margin:${blk.paddingTop != null || blk.paddingBottom != null ? `${blk.paddingTop ?? 0}px 0 ${blk.paddingBottom ?? 0}px` : isA4 ? "8px 0" : "1mm 0"};${divTop ? `border-top:${divTop};` : ""}${divBottom ? `border-bottom:${divBottom};` : ""}" />`;

    case "custom_promo":
    case "custom_note":
    case "custom_social": {
      if (!txt) return "";
      const bStyle = blk.kind === "custom_promo" ? "dashed" : "solid";
      return `<div style="${resolveBorder(isA4 ? "1.2px" : "0.3mm", bStyle)};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.8mm"};font-size:${fs}px;font-weight:${fw};text-align:${blk.align};white-space:pre-wrap;${sharedTail}">${esc(txt)}</div>`;
    }

    case "payment_methods_box": {
      const heading = title || preset?.defaultTitle || "طرق الدفع والتحويل الإلكتروني";
      const body = txt || "زين كاش / كي كارد / ماستركارد — يرجى إرسال إشعار التحويل على واتساب 07838666999";
      return `<div style="${resolveBorder("1.5px", "solid")};border-radius:${rad}px;background:${bg};padding:${isA4 ? "7px 10px" : "1.4mm 1.8mm"};text-align:${blk.align};${sharedTail}">
        <div style="font-size:${fs}px;font-weight:900;color:${headingColor};margin-bottom:2px">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 1)}px;font-weight:${fw};white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "terms_box": {
      const heading = title || preset?.defaultTitle || "الشروط والأحكام وسياسة الضمان";
      const lines = (txt || "1. يرجى فحص الأصناف والتأكد من الكميات عند الاستلام.\n2. الاستبدال خلال 3 أيام مع الفاتورة الأصلية وسلامة الغلاف.")
        .split("\n")
        .filter((l) => l.trim());
      return `<div style="${resolveBorder("1px", "solid")};border-radius:${rad}px;background:${bg};padding:${isA4 ? "7px 10px" : "1.4mm 1.8mm"};text-align:${blk.align || "right"};${sharedTail}">
        <div style="font-size:${fs}px;font-weight:900;color:${headingColor};border-bottom:1px dashed ${borderColor};padding-bottom:2px;margin-bottom:3px">${esc(heading)}</div>
        ${lines.map((l) => `<div style="font-size:${Math.max(8.5, fs - 1)}px;font-weight:600;line-height:1.45">${esc(l)}</div>`).join("")}
      </div>`;
    }

    case "coupon_box": {
      const heading = title || preset?.defaultTitle || "قسيمة خصم لزيارتك القادمة";
      const body = txt || "خصم 10% على القرطاسية — كود: ARABIYA10 (سارية لمدة 14 يوماً)";
      return `<div style="${resolveBorder("1.8px", "dashed")};border-radius:${rad}px;background:${bg};padding:${isA4 ? "8px 12px" : "1.8mm 2mm"};text-align:${blk.align || "center"};${sharedTail}">
        <div style="font-size:${fs + 0.5}px;font-weight:900;color:${headingColor}">${esc(heading)}</div>
        <div style="font-size:${fs}px;font-weight:800;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "kv_grid": {
      const rows = (blk.rows && blk.rows.length > 0
        ? blk.rows
        : preset?.defaultRows ?? [
            { label: "الفرع", value: "الفرع الرئيسي — بغداد" },
            { label: "المرجع", value: "{{invoiceNumber}}" },
          ]
      ).filter((r) => r.label.trim() || r.value.trim());
      if (rows.length === 0) return "";
      const cellBorder = blk.borderWidth != null ? `${Math.max(0, blk.borderWidth)}px solid ${borderColor}` : `1px solid ${borderColor}`;
      const headHtml = title
        ? `<div style="font-size:${fs}px;font-weight:900;color:${headingColor};margin-bottom:3px">${esc(title)}</div>`
        : "";
      return `<div style="${sharedTail}">${headHtml}<table style="width:100%;border-collapse:collapse;font-size:${fs}px;border:${cellBorder}">
        <tbody>${rows
          .map(
            (r) =>
              `<tr><td style="width:38%;font-weight:800;border:${cellBorder};padding:${isA4 ? "4px 8px" : "0.8mm 1.2mm"};background:${isA4 ? "#F8FAFC" : "#F5F5F5"}">${esc(resolvePrintTemplateVars(r.label, ctx))}</td><td style="font-weight:700;border:${cellBorder};padding:${isA4 ? "4px 8px" : "0.8mm 1.2mm"}">${esc(resolvePrintTemplateVars(r.value, ctx))}</td></tr>`,
          )
          .join("")}</tbody>
      </table></div>`;
    }

    case "branch_hours_box": {
      const heading = title || preset?.defaultTitle || "أوقات الدوام الرسمي";
      const body = txt || "السبت – الخميس: 8:30 صباحاً – 9:00 مساءً · الجمعة: 2:00 ظهراً – 9:00 مساءً";
      const borderRule = blk.borderWidth != null
        ? `${resolveBorder(`${blk.borderWidth}px`, "dashed")};`
        : `border-top:1px dashed ${borderColor};border-bottom:1px dashed ${borderColor};`;
      return `<div style="${borderRule}padding:${isA4 ? "5px 8px" : "1mm 1.2mm"};text-align:${blk.align};font-size:${Math.max(8.5, fs - 0.5)}px;${sharedTail}">
        <b style="color:${headingColor}">${esc(heading)}:</b> <span>${esc(body)}</span>
      </div>`;
    }

    case "customer_balance_box": {
      const heading = title || preset?.defaultTitle || "ملخص حساب العميل";
      const body = txt || "العميل: {{customerName}} · إجمالي الفاتورة الحالية: {{total}}";
      return `<div style="${resolveBorder("1.2px", "solid")};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.6mm"};text-align:${blk.align};${sharedTail}">
        <div style="font-size:${fs}px;font-weight:900;color:${headingColor}">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 0.5)}px;font-weight:700;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "delivery_instructions_box": {
      const heading = title || preset?.defaultTitle || "تعليمات التوصيل والمندوب";
      const body = txt || "يرجى الاتصال بالعميل قبل الوصول بـ 15 دقيقة · هاتف العميل: {{customerPhone}}";
      return `<div style="${resolveBorder("1.2px", "dashed")};border-radius:${rad}px;background:${bg};padding:${isA4 ? "6px 10px" : "1.2mm 1.6mm"};text-align:${blk.align || "right"};${sharedTail}">
        <div style="font-size:${fs}px;font-weight:900;color:${headingColor}">${esc(heading)}</div>
        <div style="font-size:${Math.max(9, fs - 0.5)}px;font-weight:700;margin-top:2px;white-space:pre-wrap">${esc(body)}</div>
      </div>`;
    }

    case "signatures":
    case "signature_strip": {
      const cols = (txt || "توقيع المستلم | توقيع المسلّم")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      const list = cols.length > 0 ? cols : ["توقيع المستلم", "توقيع المسلّم"];
      const extraBox = blk.borderWidth != null && blk.borderWidth > 0 ? `border:${blk.borderWidth}px solid ${borderColor};border-radius:${rad}px;` : "";
      return `<div style="display:flex;justify-content:space-around;gap:14px;padding-top:${isA4 ? "22px" : "6mm"};text-align:center;font-size:${fs}px;font-weight:800;${extraBox}${sharedTail}">
        ${list.map((c) => `<div style="flex:1;border-top:1px solid ${borderColor};padding-top:3px">${esc(resolvePrintTemplateVars(c, ctx))}</div>`).join("")}
      </div>`;
    }

    default:
      return "";
  }
}
