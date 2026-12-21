/**
 * Lightweight Meta Pixel event forwarding via Cloudflare Zaraz for the public storefront.
 * Sends strictly non-PII commerce identifiers (productId, currency, IQD value, orderNumber)
 * without mutating backend state or loosening Content-Security-Policy headers.
 */

import { hasStorefrontMarketingConsent } from "@/components/storefront/ConsentChoice";

export interface ZarazAnalyticsBridge {
  track?: (eventName: string, properties?: Record<string, unknown>) => void;
}

type WindowWithZaraz = {
  zaraz?: ZarazAnalyticsBridge;
};

function parsePositiveFiniteAmount(
  raw: number | string | null | undefined,
): number | undefined {
  if (raw == null) return undefined;
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.round(num * 100) / 100;
}

function normalizePositiveCount(raw: number | undefined): number | undefined {
  if (raw == null || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(1, Math.floor(raw));
}

function dispatchZarazEvent(
  eventName: string,
  properties: Record<string, unknown>,
): void {
  try {
    if (!hasStorefrontMarketingConsent()) return;
    const win =
      typeof window !== "undefined"
        ? (window as unknown as WindowWithZaraz)
        : undefined;
    win?.zaraz?.track?.(eventName, properties);
  } catch {
    // Analytics must never interrupt storefront cart or checkout flows.
  }
}

export function trackStorefrontMetaAddToCart(input: {
  productId: number;
  productName?: string | null;
  price?: number | string | null;
  quantity?: number;
}): void {
  if (!Number.isFinite(input.productId) || input.productId <= 0) return;
  const quantity = normalizePositiveCount(input.quantity) ?? 1;
  const unitPrice = parsePositiveFiniteAmount(input.price);
  const payload: Record<string, unknown> = {
    content_ids: [String(Math.floor(input.productId))],
    content_type: "product",
    currency: "IQD",
    num_items: quantity,
  };
  const trimmedName = input.productName?.trim();
  if (trimmedName) payload.content_name = trimmedName;
  if (unitPrice !== undefined) {
    payload.value = Math.round(unitPrice * quantity * 100) / 100;
  }
  dispatchZarazEvent("AddToCart", payload);
}

export function trackStorefrontMetaAddedCartDelta(
  previous: ReadonlyMap<string, { qty: number }>,
  next: ReadonlyMap<
    string,
    { productId: number; name: string; price: string | number; qty: number }
  >,
): void {
  next.forEach((line, key) => {
    const prevQty = previous.get(key)?.qty ?? 0;
    const addedQty = line.qty - prevQty;
    if (addedQty > 0) {
      trackStorefrontMetaAddToCart({
        productId: line.productId,
        productName: line.name,
        price: line.price,
        quantity: addedQty,
      });
    }
  });
}

export function sumStorefrontSubmittedQuantities(
  lines: ReadonlyArray<{ quantity: number }> | undefined,
): number {
  if (!lines?.length) return 0;
  let total = 0;
  for (const line of lines) {
    if (Number.isFinite(line.quantity) && line.quantity > 0) {
      total += Math.floor(line.quantity);
    }
  }
  return total;
}

export function trackStorefrontMetaInitiateCheckout(input: {
  lines: ReadonlyArray<{
    productId: number;
    qty: number;
    price?: number | string | null;
  }>;
  total?: number | string | null;
}): void {
  if (!input.lines?.length) return;
  const contentIds = Array.from(
    new Set(
      input.lines
        .filter((line) => Number.isFinite(line.productId) && line.productId > 0)
        .map((line) => String(Math.floor(line.productId))),
    ),
  );
  if (!contentIds.length) return;
  let numItems = 0;
  let computedSum = 0;
  for (const line of input.lines) {
    const qty = normalizePositiveCount(line.qty);
    if (!qty) continue;
    numItems += qty;
    const unitPrice = parsePositiveFiniteAmount(line.price);
    if (unitPrice !== undefined) computedSum += unitPrice * qty;
  }
  const payload: Record<string, unknown> = {
    content_ids: contentIds,
    content_type: "product",
    currency: "IQD",
  };
  if (numItems > 0) payload.num_items = numItems;
  const totalValue =
    parsePositiveFiniteAmount(input.total) ??
    parsePositiveFiniteAmount(computedSum);
  if (totalValue !== undefined) payload.value = totalValue;
  dispatchZarazEvent("InitiateCheckout", payload);
}

export function trackStorefrontMetaPurchase(input: {
  orderNumber: string;
  total?: number | string | null;
  itemCount?: number;
}): void {
  const orderId = input.orderNumber?.trim();
  if (!orderId) return;
  const payload: Record<string, unknown> = {
    order_id: orderId,
    content_type: "product",
    currency: "IQD",
  };
  const totalValue = parsePositiveFiniteAmount(input.total);
  if (totalValue !== undefined) payload.value = totalValue;
  const itemCount = normalizePositiveCount(input.itemCount);
  if (itemCount !== undefined) payload.num_items = itemCount;
  dispatchZarazEvent("Purchase", payload);
}
