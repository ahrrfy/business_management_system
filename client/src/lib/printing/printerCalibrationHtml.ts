import type { PrintSurfaceDesign } from "@shared/printDesignConfig";
import { fmtBaghdadDateTime } from "@/lib/date";
import { esc, logoUrl } from "./brand";
import { wrapReceiptDoc } from "./docHtml";
import { qrCodeSvgSync } from "./qr";

/** توليد صفحة معايرة مليمترية فعلية لطابعة الكاشير الحرارية (80مم / 58مم) لفحص القص والتباين والحواف. */
export function buildThermalCalibrationHtml(design: PrintSurfaceDesign): string {
  const widthMm = design.paperWidthMm === 58 ? 58 : 80;
  const printableMm = widthMm === 58 ? 52 : 74;
  const ticks: string[] = [];
  for (let mm = 0; mm <= printableMm; mm += 10) {
    ticks.push(
      `<div style="position:absolute;left:${((mm / printableMm) * 100).toFixed(1)}%;bottom:0;transform:translateX(-50%);text-align:center"><div style="font-size:7px;font-weight:800">${mm}</div><div style="width:1px;height:3mm;background:#000;margin:0 auto"></div></div>`,
    );
  }
  const qrSvg = qrCodeSvgSync("https://alarabiya.online/store", { size: 72, margin: 4 });
  const stamp = fmtBaghdadDateTime(new Date());
  const body = `<div style="width:100%;max-width:${printableMm}mm;margin:0 auto;border:1px solid #000;padding:2mm;text-align:center">
    <style>@page{size:${widthMm}mm auto;margin:${design.marginTopMm}mm ${design.marginSideMm}mm ${design.marginBottomMm}mm}</style>
    <div style="font-size:15px;font-weight:900">مكتبة العربية — صفحة معايرة الطابعة</div>
    <div style="font-size:9.5px;font-weight:700">توقيت المعايرة (بغداد): <span dir="ltr" style="unicode-bidi:isolate">${esc(stamp)}</span></div>
    <div style="font-size:9.5px;font-weight:700;margin-bottom:2mm">ورق ${widthMm}مم · الهوامش: أعلى ${design.marginTopMm}مم · جانب ${design.marginSideMm}مم · أسفل ${design.marginBottomMm}مم</div>
    <div dir="ltr" style="position:relative;height:7mm;border:1px solid #000;margin:2mm 0">${ticks.join("")}</div>
    <div style="display:flex;align-items:center;justify-content:center;gap:3mm;border-top:1px dashed #000;border-bottom:1px dashed #000;padding:2mm 0;margin:2mm 0">
      <img src="${esc(logoUrl())}" alt="" style="width:${Math.min(72, design.logoSize)}px;height:${Math.min(72, design.logoSize)}px;object-fit:contain;filter:grayscale(100%) contrast(1.2)" />
      <div>${qrSvg}<div style="font-size:8px;font-weight:800">فحص مسح QR</div></div>
    </div>
    <div style="text-align:right;margin:2mm 0">
      <div style="font-size:9px;font-weight:700">حجم 9px — نص تذييل وسياسة الاستبدال</div>
      <div style="font-size:11px;font-weight:800">حجم 11px — سطر أصناف الفاتورة</div>
      <div style="font-size:16px;font-weight:900">حجم 16px — الإجمالي النهائي</div>
      <div style="font-size:22px;font-weight:900">حجم 22px — مكتبة العربية</div>
    </div>
    <div style="border-top:2px dashed #000;padding-top:1.5mm;margin-top:2mm;font-size:9px;font-weight:900">
      ▲ خط أمان سكين القطع (Auto-Cut Safe Line) ▲
    </div>
  </div>`;
  return wrapReceiptDoc(`معايرة طابعة ${widthMm}مم`, body, widthMm);
}
