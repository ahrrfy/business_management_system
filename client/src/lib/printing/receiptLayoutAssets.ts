import {
  resolvePrintTemplateVars,
  type PrintFloatingElement,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { code128Svg } from "./barcode";
import { logoUrl } from "./brand";
import { CARD_BRAND_LOGO_URL, isCardPaymentMethod } from "./cardBrandLogos";
import { getActivePrintDesign } from "./printDesignStore";
import type { ReceiptBrowserData } from "./printTemplates";
import { qrCodeSvgSync } from "./qr";
import { receiptStorefrontPng } from "./receiptStorefront";

export interface ReceiptAssets {
  logo: HTMLImageElement | null;
  barcode: { image: HTMLImageElement; width: number; height: number } | null;
  storefront: HTMLImageElement | null;
  card: HTMLImageElement | null;
  floatingImages?: Record<string, HTMLImageElement>;
}

export function buildReceiptTemplateContext(
  data: ReceiptBrowserData,
): PrintTemplateContext {
  return {
    invoiceNumber: data.receiptNumber,
    date: data.date,
    time: data.time,
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    cashierName: data.cashierName,
    shiftId: data.shiftId,
    total: String(data.total ?? ""),
    itemCount: data.items.length,
    hasDiscount: Number(data.discount ?? 0) > 0,
    hasDelivery: Boolean(data.delivery),
    isCredit: Number(data.remainingAmount ?? data.credit ?? 0) > 0,
    numericTotal: Number(data.total ?? 0) || 0,
  };
}

async function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = src;
  });
}

async function loadSvgImage(svg: string): Promise<HTMLImageElement | null> {
  return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
}

async function barcodeImage(number: string): Promise<ReceiptAssets["barcode"]> {
  try {
    const barcode = code128Svg(number, {
      moduleWidth: 2,
      height: 42,
      showText: false,
    });
    const image = await loadSvgImage(barcode.svg);
    return image
      ? { image, width: barcode.widthPx, height: barcode.heightPx }
      : null;
  } catch {
    return null;
  }
}

async function loadFloatingElementImage(
  el: PrintFloatingElement,
  tplCtx: PrintTemplateContext,
): Promise<HTMLImageElement | null> {
  try {
    if (el.type === "image") {
      return await loadImage(el.imageDataUrl || logoUrl());
    }
    if (el.type === "qr") {
      const qrData = resolvePrintTemplateVars(
        el.qrValue?.trim() || el.text?.trim() || "https://alarabiya.online/store",
        tplCtx,
      );
      const svg = qrCodeSvgSync(qrData, {
        size: 128,
        margin: 1,
        errorCorrectionLevel: "M",
      });
      return await loadSvgImage(svg);
    }
    if (el.type === "barcode") {
      const rawCode =
        resolvePrintTemplateVars(el.text || el.label || "INV-2026", tplCtx).trim() ||
        "INV-2026";
      const bc = code128Svg(rawCode, {
        moduleWidth: 1.4,
        height: 42,
        showText: true,
      });
      return await loadSvgImage(bc.svg);
    }
    return null;
  } catch {
    return null;
  }
}

export async function loadFloatingElementImages(
  elements: PrintFloatingElement[] | undefined,
  tplCtx: PrintTemplateContext,
): Promise<Record<string, HTMLImageElement>> {
  const candidates = (elements ?? []).filter(
    (el) => el.type === "image" || el.type === "qr" || el.type === "barcode",
  );
  if (candidates.length === 0) return {};
  const pairs = await Promise.all(
    candidates.map(async (el) => {
      const img = await loadFloatingElementImage(el, tplCtx);
      return img ? ([el.id, img] as const) : null;
    }),
  );
  const out: Record<string, HTMLImageElement> = {};
  for (const pair of pairs) {
    if (pair) out[pair[0]] = pair[1];
  }
  return out;
}

export async function receiptAssets(
  data: ReceiptBrowserData,
): Promise<ReceiptAssets> {
  const needsCard =
    isCardPaymentMethod(data.paymentMethod) ||
    data.paymentLegs?.some((leg) => isCardPaymentMethod(leg.method)) ||
    data.extraCharges?.payments?.some((p) => isCardPaymentMethod(p.method));
  const design = getActivePrintDesign().thermal80;
  const tplCtx = buildReceiptTemplateContext(data);
  const [logo, barcode, storefront, card, floatingImages] = await Promise.all([
    loadImage(logoUrl()),
    barcodeImage(data.receiptNumber),
    receiptStorefrontPng()
      .then(loadImage)
      .catch(() => null),
    needsCard ? loadImage(CARD_BRAND_LOGO_URL) : null,
    loadFloatingElementImages(design.floatingElements, tplCtx),
  ]);
  return { logo, barcode, storefront, card, floatingImages };
}
