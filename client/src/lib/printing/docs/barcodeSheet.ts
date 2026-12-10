import { openPrintWindow } from "../brand";
import { labelDocHtml } from "../labelDesign";
import type { LabelRenderItem, LabelRenderOpts } from "../labelRaster";
import { getLabelSize, type LabelSize } from "../labelSize";

/** توافق خلفي: نوع عنصر الملصق هو نفسه LabelRenderItem. */
export type BarcodeLabelItem = LabelRenderItem;

/**
 * طباعة ملصقات الباركود عبر نافذة المتصفّح **بمقاس الملصق الفعلي** — ملصق واحد لكل صفحة
 * `@page` بمقاس الوسائط (HTML+SVG، مصدر مشترك مع المعاينة الحيّة في `labelDesign.ts`).
 */
export function printBarcodeSheet(
  items: LabelRenderItem[],
  size: LabelSize = getLabelSize(),
  opts: LabelRenderOpts = {},
): boolean {
  const html = labelDocHtml(items, size, opts, true);
  return openPrintWindow(
    html,
    `width=${Math.max(320, Math.round(size.widthMm * 5))},height=${Math.max(360, Math.round(size.heightMm * 7))}`,
  );
}
