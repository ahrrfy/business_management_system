import { describe, expect, it } from "vitest";
import { hasOverfilledPublicSensitiveBatch } from "../publicSensitiveBatch";

describe("storefront public sensitive batch guard", () => {
  it.each([
    "kiosk.lookup",
    "kiosk.promotions",
    "barcode.verify",
    "count.auth",
    "storefront.quoteOrderPrivate",
    "storefront.trackOrderByToken",
    "storefront.trackQuoteRequestByToken",
    "storefront.acceptQuoteRequestByToken",
    "storefront.cancelOrderByToken",
    // نقاط كتابة/قراءة عامة تُضخَّم ×20 بالدفعة: كل نداء قد يكتب صفاً أو يكشف سعراً ومخزوناً.
    "storefront.shelfLookup",
    "storefront.submitPublicProductReview",
    "storefront.createCartShare",
  ])("counts repeated %s operations against the per-request limit", (procedure) => {
    expect(hasOverfilledPublicSensitiveBatch(`/${procedure},${procedure}`)).toBe(true);
    expect(hasOverfilledPublicSensitiveBatch(`/${procedure}`)).toBe(false);
  });

  it("blocks a mixed batch of quote, tracking, and cancellation surfaces", () => {
    expect(
      hasOverfilledPublicSensitiveBatch(
        "/storefront.quoteOrderPrivate,storefront.trackOrderByToken,storefront.trackQuoteRequestByToken,storefront.cancelOrderByToken",
      ),
    ).toBe(true);
  });
});
