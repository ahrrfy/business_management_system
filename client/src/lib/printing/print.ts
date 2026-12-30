import { D } from "@/lib/money";
import { EscPos, type Raster } from "./escpos";
import { releaseReservedPrintWindow, type PrintWindowOptions } from "./brand";
import { docToHtml, docToRaster, printHtml, type PrintDoc } from "./render";
import { isPaired, sendBytes, tryReconnectPrinter, isWebUsbSupported } from "./thermal";
import { isServerBridgeEnabled, sendRawToServer } from "./serverBridge";
import { receiptToRaster } from "./receiptRaster";
import { workOrderToRaster, type WorkOrderReceiptData } from "./workOrderRaster";
import { shiftOpenToRaster, shiftCloseToRaster } from "./shiftRaster";
import { buildLabelBytes, type LabelRenderItem, type LabelRenderOpts } from "./labelRaster";
import { getLabelSize, type LabelSize } from "./labelSize";
import {
  printBrowserReceipt, printBarcodeSheet, printBrowserWorkOrderReceipt,
  printShiftOpenBrowser, printShiftCloseBrowser,
  type ReceiptBrowserData, type ShiftOpenData, type ShiftCloseData,
} from "./printTemplates";

export type { PrintDoc, ReceiptBrowserData, WorkOrderReceiptData, LabelRenderItem, LabelRenderOpts, LabelSize };
export type { PrintWindowOptions } from "./brand";
export { preopenDocumentWindow } from "./brand";
export { isPaired, isWebUsbSupported, pairPrinter, tryReconnectPrinter } from "./thermal";
export type { PrinterRole } from "./thermal";
export {
  getLabelSize, setLabelSize, LABEL_PRESETS, DEFAULT_LABEL_SIZE, presetIdFor, clampLabelSize,
} from "./labelSize";
export {
  isServerBridgeEnabled, getServerBridgeStatus, serverPrintTest, sendRawToServer,
} from "./serverBridge";

export type PrintResult =
  | { via: "server" | "thermal" | "browser"; ok: true }
  | { via: "browser"; ok: false; reason: "popup-blocked" };

function closeUnusedPrintWindow(options?: PrintWindowOptions): void {
  try {
    if (options && "into" in options) {
      if (options.into && !options.into.closed) options.into.close();
    } else {
      releaseReservedPrintWindow();
    }
  } catch { /* Hardware success must survive a window already closed by the user. */ }
}

async function ensureReceiptPrinterReady(): Promise<void> {
  if (!isPaired() && isWebUsbSupported()) {
    try {
      await tryReconnectPrinter();
    } catch {
      // safe fallback
    }
  }
}

const NON_CASH_TENDER_RE =
  /CARD|بطاقة|TRANSFER|تحويل|WALLET|محفظة|CHECK|صك|TELECOM|رصيد|EXCHANGE|صيرفة/i;
const NON_CASH_ONLY_RE =
  /CARD|بطاقة|TRANSFER|تحويل|WALLET|محفظة|CHECK|صك|TELECOM|رصيد|EXCHANGE|صيرفة|COD|عند الاستلام|CREDIT|آجل/i;

export function receiptHasCashTender(d: ReceiptBrowserData): boolean {
  const method = String(d.paymentMethod ?? "").trim();
  const hasCashKeyword = /CASH|نقد/i.test(method);
  const hasCashHeldFee =
    D(d.heldDeliveryFee ?? 0).gt(0) &&
    (d.heldDeliveryFeeMethod != null
      ? /CASH|نقد/i.test(d.heldDeliveryFeeMethod)
      : hasCashKeyword || !NON_CASH_TENDER_RE.test(method));
  if (d.paymentLegs && d.paymentLegs.length > 0) {
    return (
      hasCashHeldFee ||
      d.paymentLegs.some(
        (leg) => /CASH|نقد/i.test(leg.method ?? "") && D(leg.amount ?? 0).gt(0),
      )
    );
  }
  const isNonCashOnly =
    Boolean(method) && !hasCashKeyword && NON_CASH_ONLY_RE.test(method);
  if (isNonCashOnly) return hasCashHeldFee;
  return D(d.paid ?? 0).gt(0) || D(d.change ?? 0).gt(0) || hasCashHeldFee;
}

function rasterToEscPosBytes(raster: Raster, openDrawer = false): Uint8Array {
  const command = new EscPos().init().raster(raster).feed(2).cut();
  if (openDrawer) command.openDrawer();
  return command.bytes();
}

/** بناء بايتات ESC/POS من المستند (نقطية Canvas + قطع). يعيد null إن تعذّر الرسم (بلا DOM). */
async function buildReceiptBytes(doc: PrintDoc): Promise<Uint8Array | null> {
  const raster = await docToRaster(doc); // async: توليد QR وCode128 على Canvas
  return raster ? rasterToEscPosBytes(raster) : null;
}

/**
 * طباعة مستند بترتيب أولوية متدرّج:
 *  ١) **جسر الخادم** — طباعة صامتة لأي طابعة شبكية/مشتركة (إن ضُبط PRINT_TARGET على الخادم).
 *  ٢) **WebUSB** — طابعة USB حرارية مربوطة في المتصفّح (صامت، Chrome/Edge).
 *  ٣) **حوار المتصفّح** — بديل أخير بعرض 80مم.
 * أي فشل في مستوى أعلى يتدهّور بسلاسة للمستوى التالي ⇒ لا تُسقَط الطباعة أبداً.
 */
export async function printDoc(doc: PrintDoc, options?: PrintWindowOptions): Promise<PrintResult> {
  await ensureReceiptPrinterReady();

  // ١) جسر الخادم (الأولوية حين يكون مفعّلاً ومضبوطاً).
  if (await isServerBridgeEnabled()) {
    const bytes = await buildReceiptBytes(doc);
    if (bytes) {
      try {
        await sendRawToServer(bytes);
        closeUnusedPrintWindow(options);
        return { via: "server", ok: true };
      } catch (e) {
        // فشل الجسر ⇒ تدهور سلس للبديل الحراري المباشر (لا نُسقط الطباعة).
        console.warn("[print] فشل جسر الخادم، نتراجع للبديل:", e);
      }
    }
  }

  // ٢) WebUSB (طابعة USB حرارية مربوطة عبر Zadig WinUSB أو WebUSB مباشر).
  await ensureReceiptPrinterReady();

  if (isPaired()) {
    const bytes = await buildReceiptBytes(doc);
    if (bytes) {
      try {
        await sendBytes(bytes);
        closeUnusedPrintWindow(options);
        return { via: "thermal", ok: true };
      } catch (e) {
        console.warn("[print] فشل WebUSB، نتراجع لنافذة المتصفّح:", e);
      }
    }
  }

  // ٣) حوار طباعة المتصفّح (بديل أخير).
  const html = await docToHtml(doc); // async: توليد QR SVG
  return (options ? printHtml(html, options) : printHtml(html))
    ? { via: "browser", ok: true }
    : { via: "browser", ok: false, reason: "popup-blocked" };
}

/**
 * طباعة إيصال نقطة البيع **بالتصميم المُعلَّم** (شعار + باركود + جدول المنتجات +
 * أرقام التواصل + سياسة الاستبدال) بنفس ترتيب الأولوية المتدرّج لـprintDoc:
 *  ١) جسر الخادم  ٢) WebUSB  ٣) نافذة المتصفّح (قالب الإيصال المُعلَّم نفسه).
 * التصميم واحد في المسارات الثلاثة ⇒ لا يتفاوت شكل الإيصال بتفاوت الناقل.
 */
export async function printReceipt(
  d: ReceiptBrowserData,
  options: PrintWindowOptions & { openDrawer?: boolean } = {},
): Promise<PrintResult> {
  // ش٢ (§١٠) — حارسٌ بنيويّ: قالب الإيصال لمستندٍ محاسبيّ حقيقيّ حصراً. حمولةٌ بلا رقمٍ، أو
  // برقم مسوّدة (DRF-)، تُنتج ورقةً لا يميّزها الزبون عن إيصال دفعٍ فعليّ — تُطبَع المسوّدة
  // بقالبها المنفصل (printDraftTicket) الذي يعلن «غير محاسَبة» ويُمنع فيه سطرا مدفوع/الفكّة.
  const num = d.receiptNumber?.trim() ?? "";
  if (!num || num.startsWith("DRF-")) {
    throw new Error("قالب الإيصال يرفض حمولةً بلا رقم مستندٍ حقيقيّ — مسوّدة الطلب تُطبَع بقالب المسوّدة");
  }

  await ensureReceiptPrinterReady();

  const bridgeEnabled = await isServerBridgeEnabled();

  // النقطية تُبنى مرة واحدة لمساري الطباعة الصامتة (الجسر/WebUSB).
  if (bridgeEnabled || isPaired()) {
    const raster = await receiptToRaster(d);
    if (raster) {
      const shouldOpenDrawer =
        options.openDrawer !== false &&
        (options.openDrawer === true || receiptHasCashTender(d));
      const bytes = rasterToEscPosBytes(raster, shouldOpenDrawer);
      if (bridgeEnabled) {
        try {
          await sendRawToServer(bytes);
          closeUnusedPrintWindow(options);
          return { via: "server", ok: true };
        } catch (e) {
          console.warn("[print] فشل جسر الخادم، نتراجع للبديل:", e);
        }
      }
      await ensureReceiptPrinterReady();
      if (isPaired()) {
        try {
          await sendBytes(bytes);
          closeUnusedPrintWindow(options);
          return { via: "thermal", ok: true };
        } catch (e) {
          // طابعة مفصولة/خطأ نقل ⇒ تدهور سلس لنافذة المتصفّح (لا تُسقَط الطباعة).
          console.warn("[print] فشل WebUSB، نتراجع لنافذة المتصفّح:", e);
        }
      }
    }
  }
  return ("into" in options ? printBrowserReceipt(d, options) : printBrowserReceipt(d))
    ? { via: "browser", ok: true }
    : { via: "browser", ok: false, reason: "popup-blocked" };
}

/**
 * فتح درج النقود يدوياً عبر إرسال نبضة ESC/POS لطابعة الإيصالات الحرارية.
 */
export async function openCashDrawer(): Promise<{ ok: boolean; via?: "thermal" | "server" }> {
  await ensureReceiptPrinterReady();
  const bytes = new EscPos().init().openDrawer().bytes();
  if (await isServerBridgeEnabled()) {
    try {
      await sendRawToServer(bytes);
      return { ok: true, via: "server" };
    } catch (e) {
      console.warn("[drawer] فشل فتح الدرج عبر جسر الخادم:", e);
    }
  }
  await ensureReceiptPrinterReady();
  if (isPaired()) {
    try {
      await sendBytes(bytes);
      return { ok: true, via: "thermal" };
    } catch (e) {
      console.warn("[drawer] فشل فتح الدرج عبر WebUSB:", e);
    }
  }
  return { ok: false };
}

/**
 * طباعة ملصقات الباركود **بنفس تقنية إيصال الكاشير**: نقطية ESC/POS عبر WebUSB لطابعة
 * الملصقات (HPRT LPQ58، صامت)، وإلا نافذة المتصفّح (طباعة عبر تعريف Windows للطابعة نفسها).
 *
 * ملاحظة: **لا يمرّ بجسر الخادم** — وجهة الجسر (PRINT_TARGET) هي طابعة الإيصالات لا الملصقات،
 * والجسر أصلاً لا يصل لطابعة المتجر بعد النشر السحابي. لذا الملصقات: WebUSB(label) ← المتصفّح.
 * يستعمل المقاس المحفوظ (getLabelSize) ما لم يُمرَّر مقاسٌ صراحةً.
 */
export async function printLabel(
  items: LabelRenderItem[],
  opts: LabelRenderOpts = {},
  size: LabelSize = getLabelSize(),
): Promise<{ via: "thermal" | "browser"; ok: boolean }> {
  if (!items.length) return { via: "browser", ok: false };

  // إعادة ربط صامتة لطابعة الملصقات إن لم تكن مربوطة في الذاكرة بعد (مثلاً الطباعة من شاشة
  // المنتجات بعد إعادة تحميل دون فتح شاشة الملصقات) ⇒ يُستعمل WebUSB بدل السقوط للمتصفّح بلا داعٍ.
  if (!isPaired("label") && isWebUsbSupported()) {
    try { await tryReconnectPrinter("label"); } catch { /* تجاهل — نتراجع للمتصفّح */ }
  }

  // ١) WebUSB لطابعة الملصقات (الدور "label" — منفصل عن طابعة الإيصالات).
  if (isPaired("label")) {
    const bytes = await buildLabelBytes(items, size, opts);
    if (bytes) {
      try {
        await sendBytes(bytes, "label");
        return { via: "thermal", ok: true };
      } catch (e) {
        // طابعة مفصولة/خطأ نقل ⇒ تدهور سلس لنافذة المتصفّح (لا تُسقَط الطباعة).
        console.warn("[print] فشل WebUSB لطابعة الملصقات، نتراجع لنافذة المتصفّح:", e);
      }
    }
  }

  // ٢) نافذة المتصفّح (بمقاس الملصق — تُطبع عبر تعريف Windows للطابعة). ok=false إن حُجبت النافذة.
  const ok = printBarcodeSheet(items, size, opts);
  return { via: "browser", ok };
}

/**
 * طباعة إيصال طلب الخدمة الحراري (80مم) بترتيب الأولوية المتدرّج نفسه:
 *  ١) جسر الخادم  ٢) WebUSB  ٣) نافذة متصفّح 80مم (بديل أخير).
 * التصميم واحد في المسارات الثلاثة (workOrderRaster = نفس القالب على Canvas).
 */
export async function printWorkOrderReceipt(
  d: WorkOrderReceiptData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  await ensureReceiptPrinterReady();

  const bridgeEnabled = await isServerBridgeEnabled();
  if (bridgeEnabled || isPaired()) {
    const raster = await workOrderToRaster(d);
    if (raster) {
      const bytes = rasterToEscPosBytes(raster);
      if (bridgeEnabled) {
        try {
          await sendRawToServer(bytes);
          closeUnusedPrintWindow(options);
          return { via: "server", ok: true };
        } catch (e) {
          console.warn("[print] فشل جسر الخادم (WO)، نتراجع للبديل:", e);
        }
      }
      if (isPaired()) {
        try {
          await sendBytes(bytes);
          closeUnusedPrintWindow(options);
          return { via: "thermal", ok: true };
        } catch (e) {
          console.warn("[print] فشل WebUSB (WO)، نتراجع لنافذة المتصفّح:", e);
        }
      }
    }
  }
  return printBrowserWorkOrderReceipt(d, options)
    ? { via: "browser", ok: true }
    : { via: "browser", ok: false, reason: "popup-blocked" };
}

export type { ShiftOpenData, ShiftCloseData };

async function printShiftRaster(
  buildRaster: () => Promise<Raster | null>,
  browserFallback: () => boolean,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  await ensureReceiptPrinterReady();

  const bridgeEnabled = await isServerBridgeEnabled();
  if (bridgeEnabled || isPaired()) {
    const raster = await buildRaster();
    if (raster) {
      const bytes = rasterToEscPosBytes(raster);
      if (bridgeEnabled) {
        try {
          await sendRawToServer(bytes);
          closeUnusedPrintWindow(options);
          return { via: "server", ok: true };
        } catch (e) { console.warn("[print] فشل جسر الخادم (وردية)، نتراجع للبديل:", e); }
      }
      if (isPaired()) {
        try {
          await sendBytes(bytes);
          closeUnusedPrintWindow(options);
          return { via: "thermal", ok: true };
        } catch (e) { console.warn("[print] فشل WebUSB (وردية)، نتراجع لنافذة المتصفّح:", e); }
      }
    }
  }
  return browserFallback()
    ? { via: "browser", ok: true }
    : { via: "browser", ok: false, reason: "popup-blocked" };
}

export function printShiftOpen(
  d: ShiftOpenData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printShiftRaster(() => shiftOpenToRaster(d), () => printShiftOpenBrowser(d, options), options);
}

export function printShiftClose(
  d: ShiftCloseData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printShiftRaster(() => shiftCloseToRaster(d), () => printShiftCloseBrowser(d, options), options);
}
