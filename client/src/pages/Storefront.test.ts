import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/trpc", () => ({
  trpc: {
    storefront: {
      catalog: { useInfiniteQuery: () => ({}), useQuery: () => ({}) },
      product: { useQuery: () => ({}) },
      searchSuggestions: { useQuery: () => ({}) },
      labelSummary: { useQuery: () => ({}) },
      related: { useQuery: () => ({}) },
      cartRecommendations: { useQuery: () => ({}) },
      quoteOrder: { useQuery: () => ({}) },
      categories: { useQuery: () => ({}) },
      offers: { useQuery: () => ({}) },
      banners: { useQuery: () => ({}) },
      settings: { useQuery: () => ({}) },
      trackRecommendationClick: { useMutation: () => ({}) },
      trackBanner: { useMutation: () => ({ mutate: vi.fn() }) },
      createCartShare: { useMutation: () => ({}) },
      trackOrderByToken: { useMutation: () => ({}) },
      shelfLookup: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
    },
  },
}));

import { loadGuestTrackingOrders, rememberGuestTrackingOrder } from '@/lib/storefrontGuestTracking';
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import {
  BundleMedia,
  addStorefrontCartLine,
  addStorefrontCartLines,
  collectStorefrontFailures,
  findStorefrontVariantIdForUnit,
  formatStorefrontReservationDeadline,
  getStorefrontCustomizationConfig,
  loadCart,
  loadCheckoutAttempt,
  recordStorefrontCartChange,
  reconcileStorefrontCartQuote,
  reconcileStorefrontCartPricing,
  resolveStorefrontDetailVariant,
  saveCheckoutAttempt,
  saveStorefrontSnapshot,
  setStorefrontCartQuantity,
  summarizeStorefrontProductCartQuantities,
  applyStorefrontProductQuantityDelta,
  summarizeStorefrontCustomization,
  storefrontCheckoutFingerprint,
  storefrontCategoryCount,
  storefrontMediaUrls,
  storefrontVariantMedia,
  clampStorefrontZoomPoint,
  computeStorefrontZoomLensGeometry,
  getStorefrontSearchSuggestions,
  recommendationActionLabel,
  shouldAutoLoadStorefrontNextPage,
  storefrontTurnstileSubmissionReady,
  storefrontProductCanBeOrdered,
  validateStorefrontCheckout,
  type CartLine,
  type CheckoutForm,
} from "./Storefront";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { StorefrontCategories } from "@/components/storefront/StorefrontCategories";
import { StorefrontFallbackBanner } from "@/components/storefront/StorefrontInlineStrip";
import { ProductImage, STOREFRONT_PRODUCT_PLACEHOLDER_SRC } from "@/components/storefront/StorefrontMedia";
import { StorefrontOffersBar } from "@/components/storefront/StorefrontOffersBar";
import { StorefrontProductCard } from "@/components/storefront/StorefrontProductCard";
import { StorefrontProductGrid } from "@/components/storefront/StorefrontProductGrid";
import ShelfPriceLookup from "./ShelfPriceLookup";
import {
  STOREFRONT_FIVE_COL_MEDIA_QUERY,
  isRawWarehouseCode,
  polishStorefrontArabicCopy,
  resolveCustomerFacingBrandOrCategory,
  storefrontCatalogPageLimit,
  storefrontInlineBannerGroupSize,
} from "@/components/storefront/storefrontCatalogModel";
import { DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH, storefrontVisibleCustomizationFieldKeys } from "./store/storefrontCustomization";

describe("storefront related product actions", () => {
  it("يفصل الإضافة المباشرة عن المنتجات التي تحتاج اختياراً", () => {
    const base = { productId: 1, productName: "دفتر", imageUrl: null, price: "5000", productUnitId: 11, unitName: "قطعة", inStock: true };
    expect(recommendationActionLabel(base)).toBe("أضف إلى السلة");
    expect(recommendationActionLabel({ ...base, isCustomizable: true })).toBe("اختر تفاصيل التخصيص");
    expect(storefrontProductCanBeOrdered({ ...base, isCustomizable: true })).toBe(true);
    expect(recommendationActionLabel({ ...base, variants: [{ label: "لون", units: [{ productUnitId: 11, price: "5000", salePrice: null, unitName: "قطعة", inStock: true }] }, { label: "قياس", units: [{ productUnitId: 12, price: "5000", salePrice: null, unitName: "قطعة", inStock: true }] }] })).toBe("اختر الخيارات");
    expect(recommendationActionLabel({ ...base, variants: [{ label: "قياس", units: [{ productUnitId: 11, price: "5000", salePrice: null, unitName: "قطعة", inStock: true }, { productUnitId: 12, price: "9000", salePrice: null, unitName: "علبة", inStock: true }] }] })).toBe("اختر الخيارات");
    expect(recommendationActionLabel({ ...base, inStock: false })).toBe("غير متوفر");
  });
});

describe("storefront Turnstile submission gate", () => {
  it("fails closed until ordering, public site key and a fresh token are all present", () => {
    expect(storefrontTurnstileSubmissionReady(false, "site-key", "token")).toBe(false);
    expect(storefrontTurnstileSubmissionReady(true, null, "token")).toBe(false);
    expect(storefrontTurnstileSubmissionReady(true, "site-key", null)).toBe(false);
    expect(storefrontTurnstileSubmissionReady(true, "site-key", "token")).toBe(true);
  });
});

describe("storefront customization", () => {
  it("keeps customizable products sellable while requiring their structured details", () => {
    expect(getStorefrontCustomizationConfig(false, "PRINT")).toBeNull();
    expect(getStorefrontCustomizationConfig(true, null)).toBeNull();
    expect(getStorefrontCustomizationConfig(true, "PRINT")).toBeNull();
    const template = {
      id: 10,
      kind: "PRINT" as const,
      title: "خصّص طلبك",
      description: "أكمل البيانات",
      fields: [{
        id: 1,
        fieldKey: "service",
        label: "نوع التنفيذ",
        fieldType: "SELECT" as const,
        isRequired: true,
        sortOrder: 10,
        maxLength: null,
        options: [{ value: "text", label: "اسم أو عبارة", priceDelta: "0" }],
        dependency: null,
        priceDelta: "0",
      }],
    };
    const config = getStorefrontCustomizationConfig(true, "PRINT", template);
    expect(config?.kind).toBe("PRINT");
    expect(config?.fields[0]?.fieldKey).toBe("service");
    expect(config?.fields[0]?.isRequired).toBe(true);
    const base = new Map<string, CartLine>();
    const configured = addStorefrontCartLine(base, { productUnitId: 21, productId: 9, productName: "دعوة", imageUrl: null, unitName: "قطعة", isCustomizable: true, customization: { templateId: 10, kind: "PRINT", values: { service: "text", message: "سارة" }, selections: [{ fieldKey: "service", label: "نوع التنفيذ", value: "text", displayValue: "اسم أو عبارة" }, { fieldKey: "message", label: "التفاصيل", value: "سارة", displayValue: "سارة" }] } }, "2500");
    expect(configured.size).toBe(1);
    expect(summarizeStorefrontCustomization(Array.from(configured.values())[0]?.customization)).toBe("نوع التنفيذ: اسم أو عبارة • التفاصيل: سارة");
    const refreshed = addStorefrontCartLine(configured, { productUnitId: 21, productId: 9, productName: "دعوة", imageUrl: null, unitName: "قطعة", isCustomizable: true, customization: { templateId: 10, kind: "PRINT", values: { message: "سارة", service: "text" }, selections: [{ fieldKey: "message", label: "النص", value: "سارة", displayValue: "سارة" }], priceDelta: "250.00" } }, "2750");
    expect(refreshed.size).toBe(1);
    expect(Array.from(refreshed.values())[0]).toMatchObject({ qty: 2, price: "2750" });
    const restored = loadCart({ getItem: () => JSON.stringify([
      { ...Array.from(configured.values())[0], cartKey: "legacy-old" },
      { ...Array.from(refreshed.values())[0], cartKey: "legacy-new", qty: 1 },
    ]) });
    expect(restored.size).toBe(1);
    expect(Array.from(restored.values())[0]?.qty).toBe(2);
    expect(addStorefrontCartLine(base, { productUnitId: 21, productId: 9, productName: "دعوة", imageUrl: null, unitName: "قطعة", isCustomizable: true }, "2500").size).toBe(0);
    const source = readFileSync(new URL("./Storefront.tsx", import.meta.url), "utf8");
    const catalog = readFileSync(new URL("../components/storefront/StorefrontCatalogSurface.tsx", import.meta.url), "utf8");
    const grid = readFileSync(new URL("../components/storefront/StorefrontProductGrid.tsx", import.meta.url), "utf8");
    const dialog = readFileSync(new URL("../components/storefront/StorefrontProductDialog.tsx", import.meta.url), "utf8");
    for (const view of [source, catalog, grid, dialog]) {
      expect(view).not.toContain("detailQ.data.isCustomizable ? (");
      expect(view).not.toContain("disabled={detailQ.data.isCustomizable ||");
      expect(view).not.toContain("!detailQ.data.isCustomizable && (detailQ.data.variants?.length ?? 0)");
      expect(view).not.toContain("cartHasUnsupportedCustomization");
    }
    expect(source).toContain("<StorefrontCatalogSurface");
    expect(catalog).toContain("<StorefrontProductGrid");
    expect(grid).toContain("<StorefrontProductCard");
    expect(grid).toContain("canBeOrdered={storefrontProductCanBeOrdered}");
    const renderOrderButton = (inStock: boolean) => {
      const markup = renderToStaticMarkup(createElement(StorefrontProductCard, {
        product: { productId: 9, productName: "دعوة", price: "2500", isCustomizable: true, inStock },
        isWishlisted: false,
        onOpen: () => {}, onAdd: () => false, onToggleWishlist: () => {}, onShare: () => {},
        canBeOrdered: storefrontProductCanBeOrdered,
        actionLabel: "اختر تفاصيل التخصيص",
      }));
      const button = markup.match(/<button\b[^>]*class="animated-cart-btn[^>]*>/)?.[0];
      expect(button).toBeDefined();
      return button!;
    };
    expect(renderOrderButton(true)).not.toContain('disabled=""');
    expect(renderOrderButton(false)).toContain('disabled=""');
    expect(DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH).toBe(2_000);
    expect(source).toContain("field.maxLength ?? DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH");
  });

  it("hides dependent customization fields transitively", () => {
    const fields = [
      { fieldKey: "mode", dependency: null },
      { fieldKey: "message", dependency: { fieldKey: "mode", operator: "equals" as const, value: "text" } },
      { fieldKey: "signature", dependency: { fieldKey: "message", operator: "notEquals" as const, value: "blocked" } },
    ];
    expect(Array.from(storefrontVisibleCustomizationFieldKeys(fields, { mode: "file", message: "stale", signature: "hidden" }))).toEqual(["mode"]);
  });
});

describe("storefront reservation deadline", () => {
  it("يعرض لقطة المهلة بتوقيت بغداد بوضوح وبالأرقام اللاتينية", () => {
    const formatted = formatStorefrontReservationDeadline("2026-08-18T12:30:00.000Z");
    expect(formatted).toContain("2026");
    expect(formatted).toContain("3:30");
  });
});

describe("storefront media sources", () => {
  it("يحافظ على ترتيب الصور الحقيقية ويزيل التكرار ويحدّ العدد", () => {
    expect(storefrontMediaUrls(["/one.webp", "/two.webp", "/one.webp"], "/three.webp", 3)).toEqual([
      "/one.webp",
      "/two.webp",
      "/three.webp",
    ]);
  });

  it("يربط معرض التفاصيل بالبديل المختار ويرجع للمعرض العام عند غيابه", () => {
    const product = {
      imageUrl: "/product.webp",
      imageUrls: ["/product.webp", "/shared.webp"],
      variants: [
        {
          variantId: 11,
          imageUrl: "/red.webp",
          imageUrls: ["/red.webp", "/shared.webp"],
        },
        {
          variantId: 12,
          imageUrl: "/blue.webp",
          imageUrls: ["/blue.webp", "/shared.webp"],
        },
      ],
    };

    expect(storefrontVariantMedia(product, 12)).toEqual({
      urls: ["/blue.webp", "/shared.webp"],
      fallbackUrl: "/blue.webp",
    });
    expect(storefrontVariantMedia(product, 999)).toEqual({
      urls: ["/product.webp", "/shared.webp"],
      fallbackUrl: "/product.webp",
    });
  });
});

describe("storefront zoom lens", () => {
  it("keeps the single zoom lens inside the image frame at every edge", () => {
    const squareTopLeft = clampStorefrontZoomPoint({ x: 0, y: 0 }, 600, 600);
    expect(squareTopLeft.x).toBeCloseTo(21.3333, 4);
    expect(squareTopLeft.y).toBeCloseTo(21.3333, 4);
    const squareBottomRight = clampStorefrontZoomPoint({ x: 100, y: 100 }, 600, 600);
    expect(squareBottomRight.x).toBeCloseTo(78.6667, 4);
    expect(squareBottomRight.y).toBeCloseTo(78.6667, 4);
    expect(clampStorefrontZoomPoint({ x: 50, y: 50 }, 600, 600)).toEqual({ x: 50, y: 50 });
    const wide = clampStorefrontZoomPoint({ x: 0, y: 100 }, 1200, 720);
    expect(wide.x).toBeCloseTo(10.6667, 4);
    expect(wide.y).toBeCloseTo(82.2222, 4);
    const narrow = clampStorefrontZoomPoint({ x: 100, y: 0 }, 320, 480);
    expect(narrow.x).toBeCloseTo(60, 4);
    expect(narrow.y).toBeCloseTo(26.6667, 4);
  });

  it("reaches all 4 edges and corners of portrait object-contain images without circular clipping", () => {
    // غلاف ملزمة طولي (3:4) داخل مربع 400×400: العرض الفعلي 300px مع هامش 50px يميناً ويساراً
    const topRightCorner = computeStorefrontZoomLensGeometry({
      cursorPx: { x: 350, y: 0 },
      container: { width: 400, height: 400 },
      natural: { width: 900, height: 1200 },
    });
    expect(topRightCorner.u).toBe(1);
    expect(topRightCorner.v).toBe(0);
    // تحافظ الصورة المكبّرة على نسبة 3:4 الحقيقية بلا مطّ مربّع
    expect(topRightCorner.zoomedWidthPx / topRightCorner.zoomedHeightPx).toBeCloseTo(0.75, 4);
    // تبقى حلقة العدسة داخل الإطار بهامش أمان كامل دون قصّ من overflow-hidden
    const radius = topRightCorner.lensSizePx / 2;
    expect(topRightCorner.lensTopPx - radius).toBeGreaterThanOrEqual(6);
    expect(400 - (topRightCorner.lensLeftPx + radius)).toBeGreaterThanOrEqual(6);
    // تقع الزاوية العليا اليمنى للغلاف داخل نصف قطر الدائرة فعلياً (لا تُقتطع بقوس rounded-full)
    const cornerInLensX = topRightCorner.imageOffsetXPx + topRightCorner.zoomedWidthPx;
    const cornerInLensY = topRightCorner.imageOffsetYPx;
    const distFromCenter = Math.hypot(cornerInLensX - radius, cornerInLensY - radius);
    expect(distFromCenter).toBeLessThan(radius - 20);

    const bottomLeftCorner = computeStorefrontZoomLensGeometry({
      cursorPx: { x: 50, y: 400 },
      container: { width: 400, height: 400 },
      natural: { width: 900, height: 1200 },
    });
    expect(bottomLeftCorner.u).toBe(0);
    expect(bottomLeftCorner.v).toBe(1);
    const blCornerX = bottomLeftCorner.imageOffsetXPx;
    const blCornerY = bottomLeftCorner.imageOffsetYPx + bottomLeftCorner.zoomedHeightPx;
    expect(Math.hypot(blCornerX - radius, blCornerY - radius)).toBeLessThan(radius - 20);
  });
});

describe("storefront bundle media", () => {
  it("يعرض صورة واحدة في كل لحظة مع عداد السلايد دون تكرار النص البديل", () => {
    const html = renderToStaticMarkup(createElement(BundleMedia, {
      urls: ["/a.webp", "/b.webp", "/c.webp", "/d.webp", "/ignored.webp"],
      fallbackUrl: "/a.webp",
      alt: "بكج العودة إلى المدرسة",
    }));

    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="بكج العودة إلى المدرسة — صورة 1 من 4"');
    expect(html).toContain("/a.webp");
    expect(html).not.toContain("/ignored.webp");
  });

  it("يعرض الصورة التسويقية الخاصة منفردة عند عدم إرجاع صور المكوّنات", () => {
    const html = renderToStaticMarkup(createElement(BundleMedia, {
      urls: undefined,
      fallbackUrl: "/bundle.webp",
      alt: "بكج خاص",
    }));

    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html).toContain('/bundle.webp');
    expect(html).not.toContain("صور مكوّنات البكج");
  });
});

describe("storefront source failures", () => {
  it("keeps every failed public source explicit instead of treating it as empty data", () => {
    expect(
      collectStorefrontFailures({
        settings: true,
        categories: true,
        offers: true,
        catalog: true,
      }),
    ).toEqual(["settings", "categories", "offers", "catalog"]);
  });

  it("does not report successful sources as failures", () => {
    expect(
      collectStorefrontFailures({
        settings: false,
        categories: true,
        offers: false,
        catalog: false,
      }),
    ).toEqual(["categories"]);
  });

});

describe("storefront automatic product loading", () => {
  it("loads the next page only when the sentinel is visible and no request/error is active", () => {
    expect(shouldAutoLoadStorefrontNextPage({ isIntersecting: true, hasNextPage: true, isFetchingNextPage: false, isError: false })).toBe(true);
    expect(shouldAutoLoadStorefrontNextPage({ isIntersecting: false, hasNextPage: true, isFetchingNextPage: false, isError: false })).toBe(false);
    expect(shouldAutoLoadStorefrontNextPage({ isIntersecting: true, hasNextPage: false, isFetchingNextPage: false, isError: false })).toBe(false);
    expect(shouldAutoLoadStorefrontNextPage({ isIntersecting: true, hasNextPage: true, isFetchingNextPage: true, isError: false })).toBe(false);
    expect(shouldAutoLoadStorefrontNextPage({ isIntersecting: true, hasNextPage: true, isFetchingNextPage: false, isError: true })).toBe(false);
  });
});

describe("storefront checkout phone direction", () => {
  it("renders the country code control and national number in an LTR wrapper", () => {
    const html = renderToStaticMarkup(createElement(IntlPhoneInput, { value: "+9647701234567", onChange: vi.fn() }));
    expect(html).toContain('dir="ltr"');
    expect(html.indexOf("مفتاح الدولة")).toBeLessThan(html.indexOf("<input"));
    expect(html).toContain('value="7701234567"');
  });
});

describe("storefront availability contract", () => {
  const category = { productCount: 12, availableCount: 8 };

  it("shows available category counts for the default in-stock view", () => {
    expect(storefrontCategoryCount(category, "IN_STOCK")).toBe(8);
  });

  it("shows total category counts when the visitor asks for all products", () => {
    expect(storefrontCategoryCount(category, "ALL")).toBe(12);
  });

});

describe("storefront persistence safety", () => {
  const form: CheckoutForm = {
    name: "زبون",
    phone: "+964 7700000000",
    governorate: "baghdad",
    address: "بغداد",
    notes: "",
  };
  const line: CartLine = {
    cartKey: "11:",
    productUnitId: 11,
    productId: 7,
    name: "دفتر",
    price: "500",
    imageUrl: null,
    unitName: "قطعة",
    qty: 1,
  };

  it("reports success only after both cart and checkout form are persisted", () => {
    const storage = {
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    expect(saveStorefrontSnapshot(new Map([[line.cartKey, line]]), form, storage)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it("reports quota/storage failure and still attempts both halves of the order", () => {
    const storage = {
      setItem: vi
        .fn()
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }),
      removeItem: vi.fn(),
    };

    expect(saveStorefrontSnapshot(new Map([[line.cartKey, line]]), form, storage)).toBe(false);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it("marks add, quantity change, and removal as unsaved cart interactions", () => {
    const markChanged = vi.fn();
    const added = addStorefrontCartLine(
      new Map(),
      {
        productUnitId: line.productUnitId,
        productId: line.productId,
        productName: line.name,
        imageUrl: line.imageUrl,
        unitName: line.unitName,
      },
      line.price,
    );
    recordStorefrontCartChange(markChanged);
    const increased = setStorefrontCartQuantity(added, line.cartKey, 3);
    recordStorefrontCartChange(markChanged);
    const removed = setStorefrontCartQuantity(increased, line.cartKey, 0);
    recordStorefrontCartChange(markChanged);

    expect(added.get(line.cartKey)?.qty).toBe(1);
    expect(increased.get(line.cartKey)?.qty).toBe(3);
    expect(removed.has(line.cartKey)).toBe(false);
    expect(markChanged).toHaveBeenCalledTimes(3);
  });

  it("never lets a known low-stock cart line exceed the available quantity", () => {
    const limited = { ...line, stockLimit: 2 };
    const cart = new Map([[limited.cartKey, limited]]);

    expect(setStorefrontCartQuantity(cart, limited.cartKey, 99).get(limited.cartKey)?.qty).toBe(2);
    expect(addStorefrontCartLine(cart, {
      productUnitId: limited.productUnitId,
      productId: limited.productId,
      productName: limited.name,
      imageUrl: limited.imageUrl,
      unitName: limited.unitName,
      stockLimit: 2,
    }, limited.price).get(limited.cartKey)?.qty).toBe(2);
  });

  it("adds several colours in one operation while preserving each variant as its own order line", () => {
    const existing: CartLine = { ...line, cartKey: "11:", qty: 2 };
    const result = addStorefrontCartLines(new Map([[existing.cartKey, existing]]), [
      {
        productUnitId: existing.productUnitId,
        productId: existing.productId,
        productName: "قلم",
        imageUrl: null,
        unitName: "قطعة",
        variantLabel: "أزرق",
        effectivePrice: "500",
        quantity: 3,
      },
      {
        productUnitId: 12,
        productId: existing.productId,
        productName: "قلم",
        imageUrl: null,
        unitName: "قطعة",
        variantLabel: "أحمر",
        effectivePrice: "500",
        quantity: 2,
      },
    ]);

    expect(result.get("11:")).toMatchObject({ qty: 5, name: "قلم — أزرق" });
    expect(result.get("12:")).toMatchObject({ qty: 2, name: "قلم — أحمر" });
    expect(result.size).toBe(2);
  });

  it("ignores zero or invalid multi-variant quantities", () => {
    const result = addStorefrontCartLines(new Map(), [{
      productUnitId: 12,
      productId: 7,
      productName: "قلم",
      imageUrl: null,
      unitName: "قطعة",
      effectivePrice: "500",
      quantity: 0,
    }, {
      productUnitId: 13,
      productId: 7,
      productName: "قلم",
      imageUrl: null,
      unitName: "قطعة",
      effectivePrice: "500",
      quantity: 1.5,
    }]);
    expect(result.size).toBe(0);
  });

  it("persists the checkout request key across reload and keeps the fingerprint deterministic", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
      removeItem: vi.fn((key: string) => { values.delete(key); }),
    };
    const cart = new Map([[line.cartKey, line]]);
    const fingerprint = storefrontCheckoutFingerprint(cart, form);
    const attempt = { clientRequestId: "sf-stable", fingerprint, expectedGrandTotal: "500.00", createdAt: 123 };
    expect(saveCheckoutAttempt(attempt, storage)).toBe(true);
    expect(loadCheckoutAttempt(storage)).toEqual(attempt);
    expect(storefrontCheckoutFingerprint(new Map(Array.from(cart).reverse()), { ...form })).toBe(fingerprint);
  });

  it("changes the retry fingerprint when the monetary/cart intent changes", () => {
    const cart = new Map([[line.cartKey, line]]);
    const changed = new Map([[line.cartKey, { ...line, price: "750", qty: 2 }]]);
    expect(storefrontCheckoutFingerprint(changed, form)).not.toBe(storefrontCheckoutFingerprint(cart, form));
  });

  it("refreshes a conflicted cart price so the next confirmation carries a new accepted fingerprint", () => {
    const original = new Map([[line.cartKey, line]]);
    const originalFingerprint = storefrontCheckoutFingerprint(original, form);
    const refreshed = reconcileStorefrontCartPricing(original, new Map([
      [line.productId, {
        productId: line.productId,
        storeUnits: [{ productUnitId: line.productUnitId, price: "750.00", salePrice: null }],
      }],
    ]));

    expect(refreshed).toMatchObject({ priceChanged: 1, unavailable: 0, unresolved: 0 });
    expect(refreshed.cart.get(line.cartKey)?.price).toBe("750.00");
    expect(storefrontCheckoutFingerprint(refreshed.cart, form)).not.toBe(originalFingerprint);
  });

  it("applies a quantity-threshold quote instead of repeating the qty=1 catalog price", () => {
    const twoItems = new Map([[line.cartKey, { ...line, price: "100.00", qty: 2 }]]);
    const refreshed = reconcileStorefrontCartQuote(twoItems, [{
      productUnitId: line.productUnitId,
      quantity: 2,
      unitPrice: "90.00",
    }]);

    expect(refreshed).toMatchObject({ priceChanged: 1, unresolved: 0 });
    expect(refreshed.cart.get(line.cartKey)).toMatchObject({ qty: 2, price: "90.00" });
  });
});

describe("getStorefrontSearchSuggestions", () => {
  const p = (productId: number, productName: string, brand: string | null = null) => ({ productId, productName, brand });

  it("returns nothing until the term is at least two characters", () => {
    const items = [p(1, "دفتر A5"), p(2, "قلم أزرق")];
    expect(getStorefrontSearchSuggestions(items, "")).toEqual([]);
    expect(getStorefrontSearchSuggestions(items, " ")).toEqual([]);
    expect(getStorefrontSearchSuggestions(items, "د")).toEqual([]);
    expect(getStorefrontSearchSuggestions(items, "دف")).toHaveLength(1);
  });

  it("matches inside product name and brand together", () => {
    const items = [p(1, "دفتر", "Stabilo"), p(2, "قلم أحمر", "Faber"), p(3, "علبة أقلام", "Stabilo")];
    // نصّ الماركة يجب أن يُطابق كنصّ المنتج
    expect(getStorefrontSearchSuggestions(items, "stab").map((it) => it.productId)).toEqual([1, 3]);
  });

  it("normalizes alef variants (أ/إ/آ → ا) and taa marbuta (ة → ه)", () => {
    // العقد: normalizeStorefrontArabic يوحّد الألفات والتاء المربوطة فقط — بلا تشكيل.
    // مقاسٌ على السلوك الفعليّ لا الطموح، فلا يشيخ الاختبار أمام تحسّنٍ لاحقٍ في التطبيع.
    const items = [p(1, "أوراق ملوّنة"), p(2, "مسطرة"), p(3, "علبة"), p(4, "دفتر")];
    expect(getStorefrontSearchSuggestions(items, "اوراق").map((it) => it.productId)).toEqual([1]);
    expect(getStorefrontSearchSuggestions(items, "علبه").map((it) => it.productId)).toEqual([3]);
  });

  it("caps at six suggestions to keep the dropdown scannable", () => {
    const items = Array.from({ length: 12 }, (_, i) => p(i + 1, `دفتر رقم ${i + 1}`));
    expect(getStorefrontSearchSuggestions(items, "دفتر")).toHaveLength(6);
  });

  it("preserves the input list order (caller pre-filters/sorts)", () => {
    // العقد: نُقلّص فقط، لا نُعيد الترتيب — الفلترة/الفرز مسؤولية المستدعي (filteredItems)
    const items = [p(3, "دفتر C"), p(1, "دفتر A"), p(2, "دفتر B")];
    expect(getStorefrontSearchSuggestions(items, "دفتر").map((it) => it.productId)).toEqual([3, 1, 2]);
  });

  it("handles null/undefined brand safely", () => {
    const items = [p(1, "دفتر"), { productId: 2, productName: "قلم" }];
    // undefined brand يجب ألّا يرمي؛ يُعامَل كأنّه سلسلة فارغة
    expect(() => getStorefrontSearchSuggestions(items as never, "قلم")).not.toThrow();
    expect(getStorefrontSearchSuggestions(items as never, "قلم")).toHaveLength(1);
  });

  it("matches multiple tokens across the product name in any order (R1)", () => {
    const items = [
      p(1, "كتاب احياء اول متوسط متميزين"),
      p(2, "كتاب كيمياء اول متوسط متميزين"),
      p(3, "دفتر احياء مدرسي"),
    ];

    expect(getStorefrontSearchSuggestions(items, "احياء متميزين").map((it) => it.productId)).toEqual([1]);
    expect(getStorefrontSearchSuggestions(items, "متميزين احياء").map((it) => it.productId)).toEqual([1]);
    expect(getStorefrontSearchSuggestions(items, "متميزين اول").map((it) => it.productId)).toEqual([1, 2]);
  });

  it("normalizes Eastern Arabic and Western digits symmetrically (R1)", () => {
    const items = [
      p(1, "دفتر 100 ورقة"),
      p(2, "دفتر ٢٠٠ ورقة"),
    ];

    // بحث بأرقام مشرقية يطابق منتجاً بأرقام غربية
    expect(getStorefrontSearchSuggestions(items, "دفتر ١٠٠").map((it) => it.productId)).toEqual([1]);
    // بحث بأرقام غربية يطابق منتجاً بأرقام مشرقية
    expect(getStorefrontSearchSuggestions(items, "دفتر 200").map((it) => it.productId)).toEqual([2]);
    // بحث بالرقم وحده
    expect(getStorefrontSearchSuggestions(items, "100").map((it) => it.productId)).toEqual([1]);
    expect(getStorefrontSearchSuggestions(items, "٢٠٠").map((it) => it.productId)).toEqual([2]);
  });

  it("normalizes alif maqsura (ى) and yaa (ي) in suggestions (R1)", () => {
    const items = [
      p(1, "مستشفى الأمل"),
      p(2, "مكتبة الشرق"),
    ];

    expect(getStorefrontSearchSuggestions(items, "مستشفي").map((it) => it.productId)).toEqual([1]);
  });

  it("ranks exact matches higher than prefix/infix matches (R3)", () => {
    const items = [
      p(1, "دفتر سلك 100 ورقة"),
      p(2, "دفتر"),
      p(3, "قلم جاف مع دفتر"),
    ];

    const result = getStorefrontSearchSuggestions(items, "دفتر").map((it) => it.productId);
    expect(result).toEqual([2, 1, 3]);
  });

  it("prioritizes in-stock products over out-of-stock products (R3)", () => {
    const items = [
      { productId: 1, productName: "دفتر كشكول فاخر", inStock: false },
      { productId: 2, productName: "دفتر كشكول عادي", inStock: true },
    ];

    const result = getStorefrontSearchSuggestions(items, "دفتر كشكول").map((it) => it.productId);
    expect(result).toEqual([2, 1]);
  });
});

describe("storefront remote search and cart wiring", () => {
  it("uses full-catalog suggestions and immediate success-aware cart actions", () => {
    const source = ["./Storefront.tsx", "../components/storefront/StorefrontHeader.tsx", "../components/storefront/StorefrontCatalogSurface.tsx"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    expect(source).toMatch(/<StorefrontSearch\s+value=\{rawSearch\}/);
    expect(source).toMatch(/<StorefrontSearchAlternatives\s+query=\{search\}/);
    expect(source).not.toContain("getStorefrontSearchSuggestions(filteredItems");
    expect(source).not.toContain("triggerCartFlight");
    expect(source).not.toContain("setCartFlight");
    expect(source).toContain("return commitCartSelections([selection])");
    expect(source).toContain("cartRef.current = next");
  });
});

describe("storefront checkout validation", () => {
  it("returns Arabic field errors in focus order", () => {
    expect(validateStorefrontCheckout({
      name: " ",
      phone: "+964",
      governorate: "",
      address: "بغ",
      notes: "",
    })).toEqual({
      name: "اكتب الاسم الكامل لاستلام الطلب.",
      phone: "اكتب رقم هاتف صالحاً للتواصل معك.",
      governorate: "اختر المحافظة.",
      address: "اكتب عنواناً واضحاً من 3 أحرف على الأقل.",
    });
  });

  it("accepts complete Iraqi checkout details", () => {
    expect(validateStorefrontCheckout({
      name: "سارة أحمد",
      phone: "+9647701234567",
      governorate: "baghdad",
      address: "بغداد، المنصور",
      notes: "",
    })).toEqual({});
  });
});

describe("storefront action contrast", () => {
  it("keeps emerald primary actions >= 4.5:1 on white and royal-gold accent badges >= 4.5:1 on dark ink", () => {
    const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");
    const getToken = (token: string) => {
      const match = css.match(new RegExp(`--${token}:\\s*(#[0-9a-f]{6})`, "i"));
      expect(match, `missing --${token}`).not.toBeNull();
      return match![1];
    };
    const luminance = (hex: string) => {
      const channels = hex
        .slice(1)
        .match(/../g)!
        .map((part) => Number.parseInt(part, 16) / 255)
        .map((channel) =>
          channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4,
        );
      return (
        0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
      );
    };
    const contrast = (fg: string, bg: string) => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const token of ["store-brand", "store-brand-strong"]) {
      expect(contrast("#ffffff", getToken(token))).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast("#1d1d1f", getToken("store-accent"))).toBeGreaterThanOrEqual(
      4.5,
    );
  });
});

describe("storefront guest tracking ownership", () => {
  it("stores at most five opaque order tokens without phone or customer PII", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
      removeItem: vi.fn((key: string) => { values.delete(key); }),
    };
    for (let index = 1; index <= 6; index += 1) {
      rememberGuestTrackingOrder({
        orderNumber: `ORD-${index}`,
        trackingToken: `${String(index).repeat(60)}.opaque`,
        expiresAt: "2099-01-01T00:00:00.000Z",
        phone: "+9647700000000",
      } as never, storage, 1_700_000_000_000 + index);
    }
    const stored = loadGuestTrackingOrders(storage, 1_700_000_100_000);
    expect(stored).toHaveLength(5);
    expect(stored[0].orderNumber).toBe("ORD-6");
    expect(values.values().next().value).not.toContain("phone");
    expect(values.values().next().value).not.toContain("9647700000000");
  });

  it("does not call the deprecated order-number plus phone endpoint", () => {
    const source = readFileSync(new URL("./Storefront.tsx", import.meta.url), "utf8");
    expect(source).toContain("trackOrderByToken.useMutation");
    expect(source).not.toContain("trackOrder.fetch");
    expect(source).toContain("quoteOrderPrivate.useMutation");
    expect(source).toContain("storefrontQuoteLines.some((line) => line.customization != null)");
  });
});

describe("storefront wholesale guidance", () => {
  it("shows a cart action and explains that colours and units are accumulated", () => {
    const source = ["./Storefront.tsx", "../components/storefront/StorefrontCheckoutBenefits.tsx"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n").replace(/\s+/g, " ");
    expect(source).toContain("quoteData?.wholesaleProgress");
    expect(source).toContain("تُحسب الألوان والوحدات لهذا المنتج معاً");
    expect(source).toContain('setPanel("cart")');
  });
});

describe("storefront categories single-rail navigation", () => {
  it("renders StorefrontCategories section with id store-categories and clean category pills", () => {
    const cats = [
      { id: 1, name: "قرطاسية عامة", productCount: 25, availableCount: 20 },
      { id: 2, name: "أدوات هندسية", productCount: 10, availableCount: 8 },
    ];
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      createElement(StorefrontCategories, {
        id: "store-categories",
        categories: cats,
        selectedId: null,
        onSelectCategory: onSelect,
        categoryCountFn: (c: any) => c.availableCount ?? c.productCount,
      }),
    );

    expect(html).toContain('id="store-categories"');
    expect(html).toContain('aria-label="أقسام المتجر"');
    expect(html).toContain("كل الأقسام");
    expect(html).toContain("قرطاسية عامة");
    expect(html).toContain("أدوات هندسية");
    expect(html).toContain('aria-label="مرر الأقسام إلى اليمين"');
    expect(html).toContain('aria-label="مرر الأقسام إلى اليسار"');
  });

  it("shows clear filter button when a category is selected in StorefrontCategories", () => {
    const cats = [{ id: 1, name: "قرطاسية عامة", productCount: 5 }];
    const html = renderToStaticMarkup(
      createElement(StorefrontCategories, {
        id: "store-categories",
        categories: cats,
        selectedId: 1,
        onSelectCategory: vi.fn(),
        categoryCountFn: () => 5,
      }),
    );

    expect(html).toContain("عرض كل الأقسام");
  });

  it("verifies navbar contains anchor link to #store-categories without duplicate header strip", () => {
    const source = ["../components/storefront/StorefrontHeader.tsx", "../components/storefront/StorefrontCatalogSurface.tsx"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    expect(source).toContain('href="#store-categories"');
    expect(source).toContain('id="store-categories"');
    expect(source).toContain("<StorefrontCategories");
    expect(source).not.toContain("<CategoryChipStrip");
  });
});

describe("storefront product cart quantity stepper (single vs multi-variant)", () => {
  function makeVariantCartLine(overrides: Partial<CartLine> & Pick<CartLine, "cartKey" | "productUnitId" | "productId" | "qty">): CartLine {
    return {
      name: "قلم حبر جاف",
      price: "1500.00",
      imageUrl: null,
      unitName: "قطعة",
      stockLimit: 20,
      ...overrides,
    };
  }

  it("يضبط كمية السطر الوحيد بدقة عند +1 و -1 دون مساس الأصناف الأخرى", () => {
    let cart = new Map<string, CartLine>([
      ["101:", makeVariantCartLine({ cartKey: "101:", productUnitId: 101, productId: 50, qty: 2, variantLabel: "أزرق" })],
    ]);
    const openProduct = vi.fn();
    const openCart = vi.fn();
    const setQty = (cartKey: string, qty: number) => {
      cart = setStorefrontCartQuantity(cart, cartKey, qty);
    };

    let summaries = summarizeStorefrontProductCartQuantities(cart);
    expect(summaries.get(50)?.totalQty).toBe(2);

    applyStorefrontProductQuantityDelta(cart, summaries, 50, 1, { setQty, openProduct, openCart });
    expect(cart.get("101:")?.qty).toBe(3);
    expect(openProduct).not.toHaveBeenCalled();
    expect(openCart).not.toHaveBeenCalled();

    summaries = summarizeStorefrontProductCartQuantities(cart);
    applyStorefrontProductQuantityDelta(cart, summaries, 50, -1, { setQty, openProduct, openCart });
    expect(cart.get("101:")?.qty).toBe(2);

    // نزول إلى الصفر يحذف السطر تماماً
    summaries = summarizeStorefrontProductCartQuantities(cart);
    applyStorefrontProductQuantityDelta(cart, summaries, 50, -2, { setQty, openProduct, openCart });
    expect(cart.has("101:")).toBe(false);
  });

  it("يمنع تلويث كميات المتغيرات عند وجود أكثر من لون/وحدة لنفس المنتج في السلة (+1 و -1)", () => {
    let cart = new Map<string, CartLine>([
      ["201:", makeVariantCartLine({ cartKey: "201:", productUnitId: 201, productId: 77, qty: 2, name: "دفتر سلك — أزرق", variantLabel: "أزرق" })],
      ["202:", makeVariantCartLine({ cartKey: "202:", productUnitId: 202, productId: 77, qty: 1, name: "دفتر سلك — أحمر", variantLabel: "أحمر" })],
    ]);
    const setQty = vi.fn((cartKey: string, qty: number) => {
      cart = setStorefrontCartQuantity(cart, cartKey, qty);
    });
    const openProduct = vi.fn();
    const openCart = vi.fn();

    const summaries = summarizeStorefrontProductCartQuantities(cart);
    expect(summaries.get(77)?.totalQty).toBe(3);
    expect(summaries.get(77)?.lineCount).toBe(2);
    expect(summaries.get(77)?.singleLine).toBeNull();

    // ضغط -1 لا يجوز أن يكتب (3 - 1 = 2) فوق المتغير الأخير 202:!
    const decAction = applyStorefrontProductQuantityDelta(cart, summaries, 77, -1, {
      setQty,
      openProduct,
      openCart,
    });
    expect(decAction).toEqual({ kind: "open-cart", productId: 77 });
    expect(setQty).not.toHaveBeenCalled();
    expect(openCart).toHaveBeenCalledWith(77);
    expect(cart.get("201:")?.qty).toBe(2);
    expect(cart.get("202:")?.qty).toBe(1);

    // ضغط +1 يفتح منتقي المنتج لاختيار اللون المراد زيادته دون تلويث أي سطر قائم
    const incAction = applyStorefrontProductQuantityDelta(cart, summaries, 77, 1, {
      setQty,
      openProduct,
      openCart,
    });
    expect(incAction).toEqual({ kind: "open-product", productId: 77 });
    expect(setQty).not.toHaveBeenCalled();
    expect(openProduct).toHaveBeenCalledWith(77);
    expect(cart.get("201:")?.qty).toBe(2);
    expect(cart.get("202:")?.qty).toBe(1);
  });

  it("يحافظ على كل ضغطة سريعة متزامنة (+1/+1 و -1/-1) حتى لو بقيت خريطة summaries من تصيير سابق", () => {
    let cart = new Map<string, CartLine>([
      ["101:", makeVariantCartLine({ cartKey: "101:", productUnitId: 101, productId: 50, qty: 2, variantLabel: "أزرق" })],
    ]);
    // لقطة قديمة مجمّدة قبل إعادة تصيير React
    const staleSummaries = summarizeStorefrontProductCartQuantities(cart);
    const setQty = (cartKey: string, qty: number) => {
      cart = setStorefrontCartQuantity(cart, cartKey, qty);
    };
    const openProduct = vi.fn();
    const openCart = vi.fn();

    // نقرتان سريعتان +1 قبل تحديث useMemo
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, 1, { setQty, openProduct, openCart });
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, 1, { setQty, openProduct, openCart });
    expect(cart.get("101:")?.qty).toBe(4);

    // أربع نقرات سريعة -1 تحذف السطر عند وصوله إلى الصفر دون ضياع أي نقرة
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, -1, { setQty, openProduct, openCart });
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, -1, { setQty, openProduct, openCart });
    expect(cart.get("101:")?.qty).toBe(2);
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, -1, { setQty, openProduct, openCart });
    applyStorefrontProductQuantityDelta(cart, staleSummaries, 50, -1, { setQty, openProduct, openCart });
    expect(cart.has("101:")).toBe(false);
  });

  it("يعزل الأسطر المخصّصة عن عدّاد البطاقة ولا يمسّها عند تعديل السطر العادي لنفس المنتج", () => {
    let cart = new Map<string, CartLine>([
      [
        "301:custom",
        makeVariantCartLine({
          cartKey: "301:custom",
          productUnitId: 301,
          productId: 88,
          qty: 5,
          isCustomizable: true,
        }),
      ],
      [
        "301:",
        makeVariantCartLine({
          cartKey: "301:",
          productUnitId: 301,
          productId: 88,
          qty: 1,
        }),
      ],
    ]);
    const summaries = summarizeStorefrontProductCartQuantities(cart);
    expect(summaries.get(88)?.totalQty).toBe(1);
    expect(summaries.get(88)?.lineCount).toBe(1);

    applyStorefrontProductQuantityDelta(cart, null, 88, 1, {
      setQty: (cartKey, qty) => {
        cart = setStorefrontCartQuantity(cart, cartKey, qty);
      },
      openProduct: vi.fn(),
      openCart: vi.fn(),
    });
    expect(cart.get("301:")?.qty).toBe(2);
    expect(cart.get("301:custom")?.qty).toBe(5);
  });

  it("لا يعطّل زر + في StorefrontProductCard للمنتج متعدد المتغيرات بسبب stockLeft للمتغير الأول فقط", () => {
    const multiVariantProduct = {
      productId: 91,
      productUnitId: 901,
      productName: "قلم تظليل",
      brand: null,
      price: "1000",
      salePrice: null,
      stockLeft: 1,
      unitName: "قطعة",
      soldCount: 0,
      inStock: true,
      variants: [
        {
          variantId: 1,
          label: "أصفر",
          inStock: true,
          units: [{ productUnitId: 901, unitName: "قطعة", price: "1000", salePrice: null, inStock: true, stockLeft: 1 }],
        },
        {
          variantId: 2,
          label: "أخضر",
          inStock: true,
          units: [{ productUnitId: 902, unitName: "قطعة", price: "1000", salePrice: null, inStock: true, stockLeft: 10 }],
        },
      ],
    };

    const multiHtml = renderToStaticMarkup(
      createElement(StorefrontProductCard, {
        product: multiVariantProduct,
        isWishlisted: false,
        onOpen: vi.fn(),
        onAdd: () => true,
        onToggleWishlist: vi.fn(),
        onShare: vi.fn(),
        canBeOrdered: () => true,
        actionLabel: "اختر الخيار",
        cartQuantity: 2,
        onUpdateQuantity: vi.fn(),
      }),
    );
    expect(multiHtml).not.toMatch(/disabled=""[^>]*aria-label="زيادة كمية قلم تظليل"/);

    const singleOptionAtStockCap = {
      ...multiVariantProduct,
      productId: 92,
      productName: "ممحاة مدرسية",
      stockLeft: 2,
      variants: [],
      storeUnits: [],
    };
    const singleHtml = renderToStaticMarkup(
      createElement(StorefrontProductCard, {
        product: singleOptionAtStockCap,
        isWishlisted: false,
        onOpen: vi.fn(),
        onAdd: () => true,
        onToggleWishlist: vi.fn(),
        onShare: vi.fn(),
        canBeOrdered: () => true,
        actionLabel: "أضف إلى السلة",
        cartQuantity: 2,
        onUpdateQuantity: vi.fn(),
      }),
    );
    expect(singleHtml).toMatch(/disabled=""[^>]*aria-label="زيادة كمية ممحاة مدرسية"/);
  });
});

describe("storefront responsive inline banner grouping and batch size", () => {
  it("aligns inline banner group size and catalog batch limit to 5-column (10/20) vs 2/3/4-column (12/24) grids", () => {
    expect(STOREFRONT_FIVE_COL_MEDIA_QUERY).toBe("(min-width: 1280px)");
    expect(storefrontInlineBannerGroupSize(true)).toBe(10);
    expect(storefrontInlineBannerGroupSize(false)).toBe(12);
    expect(storefrontCatalogPageLimit(true)).toBe(20);
    expect(storefrontCatalogPageLimit(true) % 5).toBe(0);
    expect(storefrontCatalogPageLimit(true) % 10).toBe(0);
    expect(storefrontCatalogPageLimit(false)).toBe(24);
    expect(storefrontCatalogPageLimit(false) % 12).toBe(0);
  });

  it("places inline banners after every 10 cards on 5-column grids and every 12 cards on narrower grids", () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      productId: i + 1,
      productUnitId: 1000 + i + 1,
      productName: `منتج_شبكة_${String(i + 1).padStart(2, "0")}`,
      brand: null,
      price: "1000",
      salePrice: null,
      stockLeft: 10,
      unitName: "قطعة",
      soldCount: 0,
      inStock: true,
    })) as unknown as React.ComponentProps<typeof StorefrontProductGrid>["filteredItems"];
    const feedStrips = [
      { id: 1, title: "شريط_ترويجي_أول", imageUrl: "/banner-1.webp" },
      { id: 2, title: "شريط_ترويجي_ثان", imageUrl: "/banner-2.webp" },
    ];
    const baseGridProps = {
      filteredItems: items,
      wishlistIds: new Set<number>(),
      recentlyAddedProductId: null,
      heartPulseTarget: null,
      heartPulseNonce: 0,
      sharePulseTarget: null,
      sharePulseNonce: 0,
      openProduct: vi.fn(),
      addCatalogProduct: () => true,
      toggleWishlist: vi.fn(),
      shareProduct: vi.fn(),
      getProductCartQty: () => 0,
      handleProductQuantityDelta: vi.fn(),
      search: "",
      feedStrips,
      inlineBanners: feedStrips,
    };

    vi.stubGlobal("React", React);
    try {
      const fiveColHtml = renderToStaticMarkup(
        createElement(StorefrontProductGrid, { ...baseGridProps, inlineGroupSize: 10 }),
      );
      expect(fiveColHtml.match(/col-span-full/g)).toHaveLength(2);
      expect(fiveColHtml.indexOf("منتج_شبكة_10")).toBeLessThan(fiveColHtml.indexOf("شريط_ترويجي_أول"));
      expect(fiveColHtml.indexOf("شريط_ترويجي_أول")).toBeLessThan(fiveColHtml.indexOf("منتج_شبكة_11"));
      expect(fiveColHtml.indexOf("منتج_شبكة_20")).toBeLessThan(fiveColHtml.indexOf("شريط_ترويجي_ثان"));
      expect(fiveColHtml.indexOf("شريط_ترويجي_ثان")).toBeLessThan(fiveColHtml.indexOf("منتج_شبكة_21"));

      const fourColHtml = renderToStaticMarkup(
        createElement(StorefrontProductGrid, { ...baseGridProps, inlineGroupSize: 12 }),
      );
      expect(fourColHtml.match(/col-span-full/g)).toHaveLength(2);
      expect(fourColHtml.indexOf("منتج_شبكة_12")).toBeLessThan(fourColHtml.indexOf("شريط_ترويجي_أول"));
      expect(fourColHtml.indexOf("شريط_ترويجي_أول")).toBeLessThan(fourColHtml.indexOf("منتج_شبكة_13"));
      expect(fourColHtml.indexOf("منتج_شبكة_24")).toBeLessThan(fourColHtml.indexOf("شريط_ترويجي_ثان"));
      expect(fourColHtml.indexOf("شريط_ترويجي_ثان")).toBeLessThan(fourColHtml.indexOf("منتج_شبكة_25"));

      const searchHtml = renderToStaticMarkup(
        createElement(StorefrontProductGrid, { ...baseGridProps, search: "منتج", inlineGroupSize: 10 }),
      );
      expect(searchHtml).not.toContain("col-span-full");
    } finally {
      vi.unstubAllGlobals();
    }

    const storefrontSource = readFileSync(new URL("./Storefront.tsx", import.meta.url), "utf8");
    expect(storefrontSource).toContain("storefrontCatalogPageLimit(");
    expect(storefrontSource).toContain("limit: catalogPageLimit");
  });

  it("restores the edited cart line's non-default variant selection so detailVariant and detailMedia match the edited unit", () => {
    const variants = [
      {
        variantId: 10,
        label: "أحمر",
        imageUrl: "https://cdn.example.com/mug-red.png",
        inStock: true,
        units: [{ productUnitId: 1001 }],
      },
      {
        variantId: 20,
        label: "كحلي",
        imageUrl: "https://cdn.example.com/mug-navy.png",
        inStock: true,
        units: [{ productUnitId: 2002 }],
      },
    ];

    expect(findStorefrontVariantIdForUnit(variants, 2002)).toBe(20);
    expect(findStorefrontVariantIdForUnit(variants, 9999)).toBeNull();

    // Cached product detail: selectedVariantId restored to 20 -> picks navy variant (not first in-stock red)
    expect(resolveStorefrontDetailVariant(variants, 20, 2002)?.variantId).toBe(20);
    expect(resolveStorefrontDetailVariant(variants, 20, 2002)?.imageUrl).toBe(
      "https://cdn.example.com/mug-navy.png",
    );

    // Async product detail arrival before selectedVariantId sync effect fires: selectedStoreUnitId (2002) still picks navy variant immediately
    expect(resolveStorefrontDetailVariant(variants, null, 2002)?.variantId).toBe(20);

    // Normal product open (no cart edit): falls back to first in-stock variant (10)
    expect(resolveStorefrontDetailVariant(variants, null, null)?.variantId).toBe(10);
  });
});

describe("branch-15 customer-first product cards, placeholders, banners, and safe-zones", () => {
  it("filters raw warehouse and numeric SKU codes while keeping real brands and categories", () => {
    for (const raw of ["1-16", "2-192", "C-198", "SKU-441", "PR-09", "A4", "١-١٦", "  ", null]) {
      expect(isRawWarehouseCode(raw)).toBe(true);
    }
    for (const real of ["Faber-Castell", "Casio", "3M", "روترنغ", "قرطاسية مدرسية"]) {
      expect(isRawWarehouseCode(real)).toBe(false);
    }
    expect(resolveCustomerFacingBrandOrCategory("1-16", "دفاتر سلك")).toBe("دفاتر سلك");
    expect(resolveCustomerFacingBrandOrCategory("C-198", "2-192")).toBeNull();
    expect(resolveCustomerFacingBrandOrCategory("Casio", "حاسبات علمية")).toBe("Casio");
  });

  it("hides raw warehouse codes on StorefrontProductCard, places non-underlined unit badge beside price, and keeps multi-unit switcher", () => {
    const rawCodeCardHtml = renderToStaticMarkup(
      createElement(StorefrontProductCard, {
        product: {
          productId: 501,
          productUnitId: 5001,
          productName: "دفتر جامعي 100 ورقة",
          brand: "1-16",
          category: null,
          price: "2500",
          salePrice: null,
          stockLeft: 20,
          unitName: "قطعة",
          soldCount: 0,
          inStock: true,
        },
        isWishlisted: false,
        onOpen: vi.fn(),
        onAdd: () => true,
        onToggleWishlist: vi.fn(),
        onShare: vi.fn(),
        canBeOrdered: () => true,
        actionLabel: "أضف إلى السلة",
      }),
    );

    expect(rawCodeCardHtml).not.toContain("1-16");
    expect(rawCodeCardHtml).toContain("/ قطعة");
    expect(rawCodeCardHtml).toContain("no-underline");

    const multiUnitCardHtml = renderToStaticMarkup(
      createElement(StorefrontProductCard, {
        product: {
          productId: 502,
          productUnitId: 5002,
          productName: "قلم جاف أزرق",
          brand: "C-198",
          category: "أقلام جاف",
          price: "500",
          salePrice: null,
          stockLeft: 30,
          unitName: "قطعة",
          soldCount: 0,
          inStock: true,
          storeUnits: [
            { productUnitId: 5002, unitName: "قطعة", price: "500", salePrice: null, inStock: true, stockLeft: 30 },
            { productUnitId: 5003, unitName: "درزن", price: "5000", salePrice: null, inStock: true, stockLeft: 10 },
          ],
        },
        isWishlisted: false,
        onOpen: vi.fn(),
        onAdd: () => true,
        onToggleWishlist: vi.fn(),
        onShare: vi.fn(),
        canBeOrdered: () => true,
        actionLabel: "اختر الخيارات",
      }),
    );

    expect(multiUnitCardHtml).not.toContain("C-198");
    expect(multiUnitCardHtml).toContain("أقلام جاف");
    expect(multiUnitCardHtml).toContain("قطعة");
    expect(multiUnitCardHtml).toContain("درزن");
  });

  it("renders /visuals/product-placeholder.webp for unphotographed items and configures /visuals/empty-cart.webp for empty cart", () => {
    const placeholderHtml = renderToStaticMarkup(
      createElement(ProductImage, {
        url: null,
        alt: "مسطرة هندسية",
        showFallbackLabel: true,
      }),
    );
    expect(placeholderHtml).toContain(STOREFRONT_PRODUCT_PLACEHOLDER_SRC);
    expect(placeholderHtml).toContain("object-cover");

    const cartPanelSource = readFileSync(
      new URL("../components/storefront/StorefrontCartPanel.tsx", import.meta.url),
      "utf8",
    );
    expect(cartPanelSource).toContain('src="/visuals/empty-cart.webp"');
    expect(cartPanelSource).toContain("w-24 h-24 mx-auto object-contain");
    expect(cartPanelSource).toContain("onError={() => setEmptyVisualFailed(true)}");
  });

  it("polishes Arabic hamzas in fallback banners and offers and keeps emerald/gold palette and mobile pb-24 safe-zone", () => {
    expect(
      polishStorefrontArabicCopy("اقوى عروض السادس الاعدادي — اطلب الان"),
    ).toBe("أقوى عروض السادس الإعدادي — اطلب الآن");

    const fallbackBannerHtml = renderToStaticMarkup(
      createElement(StorefrontFallbackBanner, {
        banner: {
          id: -1,
          title: "اقوى ملازم السادس الاعدادي",
          subtitle: "متوفرة الان في المتجر",
          ctaLabel: "اطلب الان",
          ctaUrl: "/store?promo=1",
        },
        slot: "HERO",
      }),
    );
    expect(fallbackBannerHtml).toContain("أقوى ملازم السادس الإعدادي");
    expect(fallbackBannerHtml).toContain("متوفرة الآن في المتجر");
    expect(fallbackBannerHtml).toContain("اطلب الآن");
    expect(fallbackBannerHtml).toContain("#0A6B53");
    expect(fallbackBannerHtml).toContain("#C8940A");

    const offersHtml = renderToStaticMarkup(
      createElement(StorefrontOffersBar, {
        offers: [
          {
            id: 7,
            name: "اقوى عروض الاعدادي",
            summary: "اطلب الان",
            type: "PERCENT",
            discountPercent: "15",
            discountAmount: "0",
          } as any,
        ],
        activeOfferId: 7,
        onSelectOffer: vi.fn(),
        onClearOffer: vi.fn(),
      }),
    );
    expect(offersHtml).toContain("أقوى عروض الإعدادي");
    expect(offersHtml).toContain("اطلب الآن");
    expect(offersHtml).toContain("bg-[#0A6B53]");

    const gridSource = readFileSync(
      new URL("../components/storefront/StorefrontProductGrid.tsx", import.meta.url),
      "utf8",
    );
    const storefrontSource = readFileSync(
      new URL("./Storefront.tsx", import.meta.url),
      "utf8",
    );
    expect(gridSource).toContain("pb-24");
    expect(storefrontSource).toContain("bg-[#0A6B53]/95");
    expect(storefrontSource).toContain("cartCount === 0");
  });

  it("renders ShelfPriceLookup with opt-in camera (closed initially), Al-Arabiya logo & 3D priceChecker icon, inline barcode input, and emerald/gold scan corners", () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("location", { pathname: "/shelf-lookup", search: "", hash: "" });
    try {
      const html = renderToStaticMarkup(createElement(ShelfPriceLookup));
      expect(html).not.toContain("إغلاق الماسح");
      expect(html).not.toContain("وجّه الباركود داخل الإطار");
      expect(html).toContain('src="/logo.png"');
      expect(html).toContain('src="/icons/home/priceChecker.webp"');
      expect(html).toContain("مكتبة ومطبعة العربية");
      expect(html).toContain("مسح الباركود بالكاميرا");
      expect(html).toContain('id="shelf-welcome-barcode-input"');
      expect(html).toContain("bg-[#0A6B53]");
      expect(html).toContain(".shelf-lookup-camera");
      expect(html).toContain("#C8940A");
    } finally {
      vi.unstubAllGlobals();
    }

    const shelfSource = readFileSync(
      new URL("./ShelfPriceLookup.tsx", import.meta.url),
      "utf8",
    );
    expect(shelfSource).toContain("useState<boolean>(false)");
    expect(shelfSource).not.toContain("useState<boolean>(!initialBarcode)");
  });

  it("scopes cart quantity stepper and delta updates to the selected selling unit (productUnitId)", () => {
    const cart = new Map<string, CartLine>([
      [
        "10",
        {
          cartKey: "10",
          productId: 500,
          productUnitId: 10,
          name: "قلم جاف",
          price: "500",
          imageUrl: null,
          unitName: "قطعة",
          qty: 3,
        },
      ],
    ]);
    const setQty = vi.fn();
    const openProduct = vi.fn();
    const openCart = vi.fn();

    // Selecting unit 20 (درزن, not yet in cart) returns noop instead of mutating unit 10 (قطعة)
    const missingUnitAct = applyStorefrontProductQuantityDelta(
      cart,
      null,
      500,
      1,
      { setQty, openProduct, openCart },
      20,
    );
    expect(missingUnitAct).toEqual({ kind: "noop" });
    expect(setQty).not.toHaveBeenCalled();

    // Adding unit 20 to cart alongside unit 10 lets unit-scoped delta update unit 20 directly without opening ambiguity modal
    cart.set("20", {
      cartKey: "20",
      productId: 500,
      productUnitId: 20,
      name: "قلم جاف",
      price: "5500",
      imageUrl: null,
      unitName: "درزن",
      qty: 1,
    });
    const dozenAct = applyStorefrontProductQuantityDelta(
      cart,
      null,
      500,
      1,
      { setQty, openProduct, openCart },
      20,
    );
    expect(dozenAct).toEqual({ kind: "set-line-qty", cartKey: "20", nextQty: 2 });
    expect(setQty).toHaveBeenCalledWith("20", 2);
    expect(openCart).not.toHaveBeenCalled();
  });
});


