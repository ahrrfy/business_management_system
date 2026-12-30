import { D, moneyInput } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { resolvePrintedExtraChargesTotals } from "@shared/checkoutCharges";
import {
  resolvePrintTemplateVars,
  sanitizeImageSrc,
  type PrintFloatingElement,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { code128Svg } from "./barcode";
import { fmt, logoUrl } from "./brand";
import { CARD_BRAND_LOGO_URL, isCardPaymentMethod } from "./cardBrandLogos";
import { getActivePrintDesign } from "./printDesignStore";
import type { ReceiptBrowserData } from "./printTemplates";
import { qrCodeSvgSync } from "./qr";
import { invoicePrintAmounts } from "./receiptLayoutInvoiceAmounts";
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
  const facts = invoicePrintAmounts({
    total: data.total,
    paidAmount: data.paid,
    returnedTotal: data.returnedTotal,
    currentTotal: data.currentTotal,
    remainingAmount: data.remainingAmount ?? data.credit,
    status: data.status,
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    extraCharges: data.extraCharges,
  });
  const extra = resolvePrintedExtraChargesTotals({
    goodsTotal: data.total,
    goodsCurrentTotal: facts.currentTotal,
    goodsPaid: data.paid,
    goodsRemaining: facts.remainingAmount,
    courierGoodsDue: facts.courierGoodsDue,
    paymentMode: data.paymentMode,
    collectCreditOnDelivery: data.collectCreditOnDelivery,
    isDead: facts.dead,
    paymentMethod: data.paymentMethod,
    paymentLegs: data.paymentLegs,
    extraCharges: data.extraCharges,
    formatMethod: paymentMethodLabel,
  });
  return {
    invoiceNumber: data.receiptNumber,
    date: data.date,
    time: data.time,
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    cashierName: data.cashierName,
    shiftId: data.shiftId,
    total: `${fmt(extra.combinedTotal ?? data.total ?? "0")} د.ع`,
    itemCount: data.items.length,
    hasDiscount: moneyInput(data.discount).gt(0),
    hasDelivery: Boolean(data.delivery),
    isCredit: D(extra.combinedRemaining).gt(0),
    numericTotal: D(extra.combinedTotal).toDecimalPlaces(0).toNumber(),
  };
}

export async function loadImage(src: string, timeoutMs = 3_000): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const isHttp = /^https?:\/\//i.test(src);
    if (isHttp) image.crossOrigin = "anonymous";
    const timer = setTimeout(() => finish(null), timeoutMs);
    image.onload = () => {
      try {
        if (isHttp && typeof document !== "undefined") {
          const probe = document.createElement("canvas");
          probe.width = 1;
          probe.height = 1;
          const probeCtx = probe.getContext("2d");
          if (probeCtx && typeof probeCtx.getImageData === "function") {
            probeCtx.drawImage(image, 0, 0, 1, 1);
            probeCtx.getImageData(0, 0, 1, 1);
          }
        }
        finish(image);
      } catch {
        finish(null);
      }
    };
    image.onerror = () => finish(null);
    image.src = src;
  });
}

async function loadSvgImage(svg: string): Promise<HTMLImageElement | null> {
  return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
}

async function barcodeImage(number: string, heightPx = 48): Promise<ReceiptAssets["barcode"]> {
  try {
    const barcode = code128Svg(number, {
      moduleWidth: 2,
      height: Math.max(48, Math.min(heightPx, 72)),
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
      const raw = (el.imageDataUrl ?? "").trim();
      const safeSrc =
        raw === "/logo.png" ? logoUrl() : (sanitizeImageSrc(el.imageDataUrl ?? "") || "");
      if (!safeSrc) return null;
      return await loadImage(safeSrc);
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
    barcodeImage(data.receiptNumber, Math.max(48, Math.round((design.barcodeHeightPx || 36) * 1.6))),
    receiptStorefrontPng()
      .then((src) => loadImage(src))
      .catch(() => null),
    needsCard ? loadImage(CARD_BRAND_LOGO_URL) : null,
    loadFloatingElementImages(design.floatingElements, tplCtx),
  ]);
  return { logo, barcode, storefront, card, floatingImages };
}
