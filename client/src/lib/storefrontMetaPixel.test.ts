import { afterEach, describe, expect, it, vi } from "vitest";
import {
  trackStorefrontMetaAddToCart,
  trackStorefrontMetaPurchase,
} from "./storefrontMetaPixel";

describe("storefrontMetaPixel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards AddToCart with IQD value, content_ids, and zero PII", () => {
    const track = vi.fn();
    vi.stubGlobal("window", { zaraz: { track } });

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
    vi.stubGlobal("window", { zaraz: { track } });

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

  it("omits non-positive or invalid amounts cleanly", () => {
    const track = vi.fn();
    vi.stubGlobal("window", { zaraz: { track } });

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
});
