import { afterEach, describe, expect, it, vi } from "vitest";
import { STOREFRONT_CONSENT_KEY } from "@/components/storefront/ConsentChoice";
import {
  sumStorefrontSubmittedQuantities,
  trackStorefrontMetaAddToCart,
  trackStorefrontMetaAddedCartDelta,
  trackStorefrontMetaInitiateCheckout,
  trackStorefrontMetaPurchase,
} from "./storefrontMetaPixel";

function createMemoryStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("storefrontMetaPixel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards AddToCart with IQD value, content_ids, and zero PII when consent is unset or marketing is allowed", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage({
        [STOREFRONT_CONSENT_KEY]: JSON.stringify({
          necessary: true,
          analytics: false,
          marketing: true,
          updatedAt: "2026-12-17T16:00:00.000Z",
        }),
      }),
      zaraz: { track },
    });

    trackStorefrontMetaAddToCart({
      productId: 513,
      productName: "MIKRO MIN 0.7 Leads",
      price: "250.00",
      quantity: 3,
    });

    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith("AddToCart", {
      content_ids: ["513"],
      content_type: "product",
      content_name: "MIKRO MIN 0.7 Leads",
      currency: "IQD",
      num_items: 3,
      value: 750,
    });
  });

  it("forwards Purchase with order_id, numeric total, and zero PII fields", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage(),
      zaraz: { track },
    });

    trackStorefrontMetaPurchase({
      orderNumber: "ORD-2026-0091",
      total: "15500.00",
      itemCount: 4,
    });

    expect(track).toHaveBeenCalledTimes(1);
    const [eventName, payload] = track.mock.calls[0]!;
    expect(eventName).toBe("Purchase");
    expect(payload).toEqual({
      order_id: "ORD-2026-0091",
      content_type: "product",
      currency: "IQD",
      value: 15500,
      num_items: 4,
    });
    expect(payload).not.toHaveProperty("phone");
    expect(payload).not.toHaveProperty("email");
    expect(payload).not.toHaveProperty("address");
  });

  it("blocks AddToCart and Purchase forwarding when marketing consent is explicitly false", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage({
        [STOREFRONT_CONSENT_KEY]: JSON.stringify({
          necessary: true,
          analytics: false,
          marketing: false,
          updatedAt: "2026-12-17T16:00:00.000Z",
        }),
      }),
      zaraz: { track },
    });

    trackStorefrontMetaAddToCart({
      productId: 513,
      productName: "MIKRO MIN 0.7 Leads",
      price: "250.00",
      quantity: 2,
    });
    trackStorefrontMetaPurchase({
      orderNumber: "ORD-2026-0092",
      total: "5000.00",
      itemCount: 2,
    });

    expect(track).not.toHaveBeenCalled();
  });

  it("tracks only positive stock-clamped cart deltas and skips unchanged lines", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage(),
      zaraz: { track },
    });

    const previous = new Map<string, { qty: number }>([
      ["101", { qty: 4 }],
      ["102", { qty: 5 }],
    ]);
    const next = new Map([
      [
        "101",
        { productId: 11, name: "Notebook A", price: "2000.00", qty: 5 },
      ],
      [
        "102",
        { productId: 12, name: "Pen B", price: "500.00", qty: 5 },
      ],
      [
        "103",
        { productId: 13, name: "Eraser C", price: "250.00", qty: 2 },
      ],
    ]);

    trackStorefrontMetaAddedCartDelta(previous, next);

    expect(track).toHaveBeenCalledTimes(2);
    expect(track).toHaveBeenNthCalledWith(1, "AddToCart", {
      content_ids: ["11"],
      content_type: "product",
      content_name: "Notebook A",
      currency: "IQD",
      num_items: 1,
      value: 2000,
    });
    expect(track).toHaveBeenNthCalledWith(2, "AddToCart", {
      content_ids: ["13"],
      content_type: "product",
      content_name: "Eraser C",
      currency: "IQD",
      num_items: 2,
      value: 500,
    });
  });

  it("sums positive submitted order line quantities cleanly", () => {
    expect(
      sumStorefrontSubmittedQuantities([
        { quantity: 4 },
        { quantity: 2 },
        { quantity: 0 },
      ]),
    ).toBe(6);
    expect(sumStorefrontSubmittedQuantities(undefined)).toBe(0);
  });

  it("omits non-positive or invalid amounts cleanly", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage(),
      zaraz: { track },
    });

    trackStorefrontMetaAddToCart({
      productId: 42,
      price: "-5",
    });
    trackStorefrontMetaPurchase({
      orderNumber: "ORD-1",
      total: "not-a-number",
    });

    expect(track).toHaveBeenNthCalledWith(1, "AddToCart", {
      content_ids: ["42"],
      content_type: "product",
      currency: "IQD",
      num_items: 1,
    });
    expect(track).toHaveBeenNthCalledWith(2, "Purchase", {
      order_id: "ORD-1",
      content_type: "product",
      currency: "IQD",
    });
  });

  it("no-ops safely when window.zaraz is missing or throws", () => {
    vi.stubGlobal("window", {});
    expect(() =>
      trackStorefrontMetaAddToCart({ productId: 10, price: 1000 }),
    ).not.toThrow();

    vi.stubGlobal("window", {
      zaraz: {
        track: () => {
          throw new Error("zaraz unavailable");
        },
      },
    });
    expect(() =>
      trackStorefrontMetaPurchase({ orderNumber: "ORD-99", total: 5000 }),
    ).not.toThrow();
  });

  it("forwards InitiateCheckout with deduplicated content_ids, num_items, IQD value, and zero PII", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage(),
      zaraz: { track },
    });

    trackStorefrontMetaInitiateCheckout({
      lines: [
        { productId: 513, qty: 2, price: "250.00" },
        { productId: 513, qty: 1, price: "250.00" },
        { productId: 800, qty: 1, price: "65000.00" },
      ],
      total: 65750,
    });

    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith("InitiateCheckout", {
      content_ids: ["513", "800"],
      content_type: "product",
      currency: "IQD",
      num_items: 4,
      value: 65750,
    });
  });

  it("blocks InitiateCheckout when marketing consent is explicitly false", () => {
    const track = vi.fn();
    vi.stubGlobal("window", {
      localStorage: createMemoryStorage({
        [STOREFRONT_CONSENT_KEY]: JSON.stringify({
          necessary: true,
          analytics: false,
          marketing: false,
          updatedAt: "2026-12-21T08:00:00.000Z",
        }),
      }),
      zaraz: { track },
    });

    trackStorefrontMetaInitiateCheckout({
      lines: [{ productId: 800, qty: 1, price: "65000.00" }],
      total: 65000,
    });
    expect(track).not.toHaveBeenCalled();
  });
});
