// @vitest-environment jsdom
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uploadMutateAsyncMock = vi.fn();

vi.mock("@/lib/trpc", () => ({
  trpc: {
    storefront: {
      uploadCustomizationAsset: {
        useMutation: () => ({
          mutateAsync: uploadMutateAsyncMock,
          isPending: false,
        }),
      },
    },
  },
}));

import { serializeStorefrontCustomizationIdentity } from "@/pages/store/storefrontCustomization";
import {
  buildStorefrontCustomizationPayload,
  createStorefrontCatalogSeedBucket,
  customizationCartKey,
  type StorefrontCustomization,
  type StorefrontCustomizationConfig,
} from "@/components/storefront/storefrontCustomizationModel";
import {
  loadCart,
  saveCart,
  storefrontCheckoutFingerprint,
  DEFAULT_FORM,
} from "@/components/storefront/storefrontPersistence";
import { addStorefrontCartLine, type CartLine } from "@/components/storefront/storefrontCartMath";
import {
  MAX_CUSTOMIZATION_ASSET_BYTES,
  __clearCustomizationLogoCacheForTests,
  formatCustomizationUploadError,
  isCustomizationUploadBlockingAddToCart,
  rememberCustomizationLogoDataUrl,
  stripDataUrlBase64,
  validateCustomizationAssetFile,
  type CustomizationStudioUploadState,
} from "@/components/storefront/storefrontCustomizationUpload";
import { StorefrontCustomizerStudio } from "@/components/storefront/StorefrontCustomizerStudio";
import { StorefrontProductInformation } from "@/components/storefront/StorefrontProductInformation";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const ONE_PIXEL_PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`;

describe("Slice 3 — customizer asset upload, cart identity, studio gating, and catalogSeed", () => {
  let container: HTMLDivElement;
  let root: Root;
  const OriginalImage = globalThis.Image;
  const OriginalFileReader = globalThis.FileReader;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    __clearCustomizationLogoCacheForTests();
    uploadMutateAsyncMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      ONE_PIXEL_PNG_DATA_URL,
    );

    class MockImage {
      width = 100;
      height = 100;
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    class MockFileReader {
      result: string | null = null;
      onload: ((ev: { target: { result: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(file: Blob) {
        const mime = file.type || "image/png";
        const dataUrl = `data:${mime};base64,${ONE_PIXEL_PNG_BASE64}`;
        this.result = dataUrl;
        queueMicrotask(() => this.onload?.({ target: { result: dataUrl } }));
      }
    }
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    globalThis.Image = OriginalImage;
    globalThis.FileReader = OriginalFileReader;
    vi.restoreAllMocks();
  });

  it("strips data URL prefixes to pure base64 and validates MIME and <= 2 MiB limits", () => {
    expect(stripDataUrlBase64(ONE_PIXEL_PNG_DATA_URL)).toBe(ONE_PIXEL_PNG_BASE64);
    expect(stripDataUrlBase64(`  ${ONE_PIXEL_PNG_BASE64} \n`)).toBe(
      ONE_PIXEL_PNG_BASE64,
    );
    expect(stripDataUrlBase64(ONE_PIXEL_PNG_DATA_URL)).not.toContain("data:");

    expect(
      validateCustomizationAssetFile({
        type: "image/png",
        size: 1024,
        name: "logo.png",
      }),
    ).toEqual({ ok: true, mimeType: "image/png" });
    expect(
      validateCustomizationAssetFile({
        type: "image/jpeg",
        size: MAX_CUSTOMIZATION_ASSET_BYTES,
        name: "logo.jpg",
      }),
    ).toEqual({ ok: true, mimeType: "image/jpeg" });
    expect(
      validateCustomizationAssetFile({
        type: "image/webp",
        size: 2048,
        name: "logo.webp",
      }),
    ).toEqual({ ok: true, mimeType: "image/webp" });

    const svgRes = validateCustomizationAssetFile({
      type: "image/svg+xml",
      size: 512,
      name: "vector.svg",
    });
    expect(svgRes.ok).toBe(false);
    if (!svgRes.ok) {
      expect(svgRes.error).toContain("SVG");
    }

    const tooLargeRes = validateCustomizationAssetFile({
      type: "image/png",
      size: MAX_CUSTOMIZATION_ASSET_BYTES + 1,
      name: "huge.png",
    });
    expect(tooLargeRes.ok).toBe(false);
    if (!tooLargeRes.ok) {
      expect(tooLargeRes.error).toContain("2");
    }

    const unavailableMsg = formatCustomizationUploadError({
      data: { code: "SERVICE_UNAVAILABLE", httpStatus: 503 },
      message: "Service Unavailable",
    });
    expect(unavailableMsg).toContain("غير متاحة");
  });

  it("distinguishes different uploaded logos/previews in cart keys, checkout fingerprints, persistence, and undefined-safe payload", () => {
    const plain: StorefrontCustomization = {
      templateId: 10,
      kind: "PRINT",
      values: { text: "شركة الرؤية" },
    };
    // Backward-compatible exact identity when asset keys are absent
    expect(serializeStorefrontCustomizationIdentity(plain)).toBe(
      JSON.stringify({ templateId: 10, values: { text: "شركة الرؤية" } }),
    );

    const withLogoA: StorefrontCustomization = {
      ...plain,
      logoAssetKey: "customizer/t1/logo/aaaa11112222.png",
      previewAssetKey: "customizer/t1/preview/pppp11112222.png",
    };
    const withLogoB: StorefrontCustomization = {
      ...plain,
      logoAssetKey: "customizer/t1/logo/bbbb33334444.png",
      previewAssetKey: "customizer/t1/preview/pppp33334444.png",
    };

    expect(customizationCartKey(55, withLogoA)).not.toBe(
      customizationCartKey(55, withLogoB),
    );

    let cart = new Map<string, CartLine>();
    cart = addStorefrontCartLine(
      cart,
      {
        productUnitId: 55,
        productId: 7,
        productName: "درع تكريم",
        imageUrl: null,
        unitName: "قطعة",
        isCustomizable: true,
        customization: withLogoA,
      },
      "15000",
    );
    cart = addStorefrontCartLine(
      cart,
      {
        productUnitId: 55,
        productId: 7,
        productName: "درع تكريم",
        imageUrl: null,
        unitName: "قطعة",
        isCustomizable: true,
        customization: withLogoB,
      },
      "15000",
    );
    expect(cart.size).toBe(2);

    const fpA = storefrontCheckoutFingerprint(
      new Map([[Array.from(cart.keys())[0]!, Array.from(cart.values())[0]!]]),
      DEFAULT_FORM,
    );
    const fpB = storefrontCheckoutFingerprint(
      new Map([[Array.from(cart.keys())[1]!, Array.from(cart.values())[1]!]]),
      DEFAULT_FORM,
    );
    expect(fpA).not.toBe(fpB);

    // Save & reload cart preserves logoAssetKey and previewAssetKey
    let stored = "";
    saveCart(cart, {
      setItem: (_k, v) => {
        stored = v;
      },
      removeItem: () => {
        stored = "";
      },
    });
    const reloaded = loadCart({ getItem: () => stored });
    expect(reloaded.size).toBe(2);
    const reloadedCustomizations = Array.from(reloaded.values()).map(
      (line) => line.customization,
    );
    expect(reloadedCustomizations[0]?.logoAssetKey).toBe(withLogoA.logoAssetKey);
    expect(reloadedCustomizations[0]?.previewAssetKey).toBe(
      withLogoA.previewAssetKey,
    );
    expect(reloadedCustomizations[1]?.logoAssetKey).toBe(withLogoB.logoAssetKey);

    // Order payload MUST emit undefined (never null) when asset keys are absent
    const plainPayload = buildStorefrontCustomizationPayload(plain);
    expect(plainPayload).toEqual({
      templateId: 10,
      values: { text: "شركة الرؤية" },
      logoAssetKey: undefined,
      previewAssetKey: undefined,
    });
    expect(plainPayload?.logoAssetKey).not.toBeNull();
    expect(plainPayload?.previewAssetKey).not.toBeNull();

    const assetPayload = buildStorefrontCustomizationPayload(withLogoA);
    expect(assetPayload).toEqual({
      templateId: 10,
      values: { text: "شركة الرؤية" },
      logoAssetKey: "customizer/t1/logo/aaaa11112222.png",
      previewAssetKey: "customizer/t1/preview/pppp11112222.png",
    });
  });

  it("gates StorefrontCustomizerStudio on Boolean(customizationConfig) in StorefrontProductInformation", () => {
    const baseProduct = {
      productId: 99,
      productName: "كوب مطبوع",
      brand: null,
      description: "وصف",
      category: "المطبوعات",
      categoryId: 3,
      unitName: "قطعة",
      productUnitId: 901,
      price: "5000",
      salePrice: null,
      promotionName: null,
      inStock: true,
      stockLeft: 10,
      soldCount: 0,
      imageUrl: null,
      imageUrls: [],
      isCustomizable: true,
      customizationKind: "PRINT" as const,
      customizationTemplate: null,
      isBundle: false,
      bundleItems: [],
      variants: [],
      storeUnits: [],
      ratingAverage: "5.0",
      reviewsCount: 0,
    };

    const validConfig: StorefrontCustomizationConfig = {
      id: 12,
      kind: "PRINT",
      title: "خيارات الطباعة",
      description: null,
      fields: [],
    };

    act(() => {
      root.render(
        <StorefrontProductInformation
          product={baseProduct as never}
          setProductReviewOpenRequest={vi.fn()}
          setSelectedId={vi.fn()}
          selectCategory={vi.fn()}
          detailUnit={null}
          variantQuantities={new Map()}
          setSelectedVariantId={vi.fn()}
          setSelectedStoreUnitId={vi.fn()}
          setVariantQuantity={vi.fn()}
          detailVariant={null}
          customizationConfig={null}
          visibleCustomizationFields={[]}
          customizationValues={{}}
          customizationValidation={null}
          updateCustomizationField={vi.fn()}
          detailMedia={{ urls: undefined, fallbackUrl: null }}
        />,
      );
    });
    expect(container.textContent).toContain("إعداد حقول التخصيص غير مكتمل");
    expect(container.textContent).not.toContain(
      "استوديو المعاينة الحية للطباعة والتخصيص",
    );

    act(() => {
      root.render(
        <StorefrontProductInformation
          product={baseProduct as never}
          setProductReviewOpenRequest={vi.fn()}
          setSelectedId={vi.fn()}
          selectCategory={vi.fn()}
          detailUnit={null}
          variantQuantities={new Map()}
          setSelectedVariantId={vi.fn()}
          setSelectedStoreUnitId={vi.fn()}
          setVariantQuantity={vi.fn()}
          detailVariant={null}
          customizationConfig={validConfig}
          visibleCustomizationFields={[]}
          customizationValues={{}}
          customizationValidation={null}
          updateCustomizationField={vi.fn()}
          detailMedia={{ urls: undefined, fallbackUrl: null }}
        />,
      );
    });
    expect(container.textContent).toContain(
      "استوديو المعاينة الحية للطباعة والتخصيص",
    );
  });

  it("uploads LOGO and PREVIEW with pure base64, removes W1-B local-only warning, and handles 503 retry + add-to-cart blocking", async () => {
    const states: CustomizationStudioUploadState[] = [];
    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};

    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="دفتر جلدي فاخر"
          onUploadStateChange={(state) => states.push(state)}
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
        />,
      );
    });

    // Legacy W1-B local-only warning must be gone
    expect(container.textContent).not.toMatch(/الشعار والصورة لا ترسل مع الطلب/);

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    expect(fileInput.getAttribute("accept")).not.toContain("svg");

    // 1. Simulate 503 failure on initial LOGO upload
    uploadMutateAsyncMock.mockRejectedValueOnce({
      data: { code: "SERVICE_UNAVAILABLE", httpStatus: 503 },
      message: "خدمة رفع المرفقات غير متاحة مؤقتاً",
    });

    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "company-logo.png", {
      type: "image/png",
    });

    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        value: [pngFile],
        configurable: true,
      });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(1);
    expect(uploadMutateAsyncMock).toHaveBeenNthCalledWith(1, {
      kind: "LOGO",
      mimeType: "image/png",
      dataBase64: ONE_PIXEL_PNG_BASE64,
    });
    expect(states.at(-1)).toBe("error");
    expect(isCustomizationUploadBlockingAddToCart(states.at(-1)!)).toBe(true);
    expect(container.textContent).toContain("غير متاحة");

    // 2. Click Retry -> succeeds LOGO upload
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/logo/company123456.png",
      sha256: "abc",
      mimeType: "image/png",
      byteLength: 68,
    });

    const retryButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("إعادة المحاولة"),
    );
    expect(retryButton).toBeDefined();

    await act(async () => {
      retryButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toBe("uploaded");
    expect(isCustomizationUploadBlockingAddToCart(states.at(-1)!)).toBe(false);
    expect(latestAssets.logoAssetKey).toBe(
      "customizer/t1/logo/company123456.png",
    );

    // 3. Click Apply -> exports canvas PNG and uploads PREVIEW
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/preview/preview987654.png",
      sha256: "def",
      mimeType: "image/png",
      byteLength: 68,
    });

    const applyButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("اعتماد"),
    );
    expect(applyButton).toBeDefined();

    await act(async () => {
      applyButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(3);
    expect(uploadMutateAsyncMock).toHaveBeenNthCalledWith(3, {
      kind: "PREVIEW",
      mimeType: "image/png",
      dataBase64: ONE_PIXEL_PNG_BASE64,
    });
    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/company123456.png",
      previewAssetKey: "customizer/t1/preview/preview987654.png",
    });
    expect(states.at(-1)).toBe("uploaded");
  });

  it("buckets catalogSeed into deterministic 15-minute windows and wires Storefront.tsx cleanly", () => {
    const windowStart = 15 * 60 * 1000 * 2000;
    expect(createStorefrontCatalogSeedBucket(windowStart)).toBe("sf-2000");
    expect(createStorefrontCatalogSeedBucket(windowStart + 14 * 60 * 1000)).toBe(
      "sf-2000",
    );
    expect(createStorefrontCatalogSeedBucket(windowStart + 15 * 60 * 1000)).toBe(
      "sf-2001",
    );

    const storefrontSource = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Storefront.tsx"),
      "utf8",
    );
    expect(storefrontSource).toContain(
      "Math.floor(Date.now() / (15 * 60 * 1000))",
    );
    expect(storefrontSource).toContain("buildStorefrontCustomizationPayload");
    expect(storefrontSource).toContain("addressText: address");
    expect(storefrontSource).toContain("notes: form.notes.trim() || undefined");
    expect(storefrontSource).not.toContain("\\nملاحظة:");
  });

  it("awaits async baseImageUrl before painting and exporting PREVIEW (never blank canvas) and falls back cleanly on CORS-tainted canvas", async () => {
    const drawEvents: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return {
        clearRect: () => {
          drawEvents.push("clearRect");
        },
        fillRect: () => {
          drawEvents.push("fillRect");
        },
        strokeRect: () => {
          drawEvents.push("strokeRect");
        },
        fillText: (text: string) => {
          drawEvents.push(`fillText:${text}`);
        },
        drawImage: () => {
          drawEvents.push("drawImage");
          (this as HTMLCanvasElement & { __tainted?: boolean }).__tainted = true;
        },
        save: vi.fn(),
        restore: vi.fn(),
        createLinearGradient: () => ({ addColorStop: vi.fn() }),
      } as unknown as CanvasRenderingContext2D;
    } as never);

    let taintNextBgDraw = false;
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      drawEvents.push("toDataURL");
      if (taintNextBgDraw && (this as HTMLCanvasElement & { __tainted?: boolean }).__tainted) {
        throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
      }
      return ONE_PIXEL_PNG_DATA_URL;
    });

    uploadMutateAsyncMock.mockResolvedValue({
      assetKey: "customizer/t1/preview/nonblank123.png",
      sha256: "abc",
      mimeType: "image/png",
      byteLength: 68,
    });

    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};
    await act(async () => {
      root.render(
        <StorefrontCustomizerStudio
          productName="كوب خزفي مطبوع"
          baseImageUrl="https://cdn.example.com/mug.png"
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
        />,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    drawEvents.length = 0;
    const applyButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("اعتماد"),
    )!;

    await act(async () => {
      applyButton.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    const exportIdx = drawEvents.indexOf("toDataURL");
    expect(exportIdx).toBeGreaterThan(0);
    const eventsBeforeExport = drawEvents.slice(0, exportIdx);
    const lastClearIdx = eventsBeforeExport.lastIndexOf("clearRect");
    const paintedAfterLastClear = eventsBeforeExport.slice(lastClearIdx + 1);
    expect(paintedAfterLastClear).toContain("drawImage");
    expect(paintedAfterLastClear.some((ev) => ev.startsWith("fillText:"))).toBe(true);
    expect(latestAssets.previewAssetKey).toBe("customizer/t1/preview/nonblank123.png");

    // Simulate cross-origin baseImageUrl tainting the main canvas -> studio must fallback to clean offscreen canvas
    taintNextBgDraw = true;
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/preview/untainted_fallback.png",
      sha256: "def",
      mimeType: "image/png",
      byteLength: 68,
    });

    await act(async () => {
      applyButton.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(latestAssets.previewAssetKey).toBe("customizer/t1/preview/untainted_fallback.png");
  });

  it("rejects >4096px logo dimensions client-side, invalidates stale previewAssetKey on text edit or logo removal, clears auto-filled FILE field, and resets studio across products", async () => {
    // 1. Oversized image (> 4096px) rejected before network call
    class HugeMockImage {
      width = 5000;
      height = 5000;
      naturalWidth = 5000;
      naturalHeight = 5000;
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = HugeMockImage as unknown as typeof Image;

    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};
    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع تكريم"
          onAssetsChange={(a) => {
            latestAssets = a;
          }}
        />,
      );
    });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const hugePng = new File([new Uint8Array([137, 80, 78, 71])], "huge-5000px.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [hugePng], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(uploadMutateAsyncMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("4096");

    // Restore normal 200x200 image
    class NormalMockImage {
      width = 200;
      height = 200;
      naturalWidth = 200;
      naturalHeight = 200;
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = NormalMockImage as unknown as typeof Image;

    // 2. Render inside StorefrontProductInformation to verify FILE field & cross-product reset
    const fileFieldDef = {
      id: 1,
      fieldKey: "logo_ref",
      label: "ملف الشعار",
      fieldType: "FILE" as const,
      isRequired: true,
      sortOrder: 0,
      maxLength: null,
      options: [],
      dependency: null,
      priceDelta: "0",
    };
    const validConfig: StorefrontCustomizationConfig = {
      id: 12,
      kind: "PRINT",
      title: "خيارات الطباعة",
      description: null,
      fields: [fileFieldDef],
    };

    const makeProduct = (productId: number, productName: string) => ({
      productId,
      productName,
      brand: null,
      description: "وصف",
      category: "المطبوعات",
      categoryId: 3,
      unitName: "قطعة",
      productUnitId: 900 + productId,
      price: "5000",
      salePrice: null,
      promotionName: null,
      inStock: true,
      stockLeft: 10,
      soldCount: 0,
      imageUrl: null,
      imageUrls: [],
      isCustomizable: true,
      customizationKind: "PRINT" as const,
      customizationTemplate: null,
      isBundle: false,
      bundleItems: [],
      variants: [],
      storeUnits: [],
      ratingAverage: "5.0",
      reviewsCount: 0,
    });

    let fieldValues: Record<string, string> = {};
    const renderInfo = (productId: number, productName: string) => {
      root.render(
        <StorefrontProductInformation
          product={makeProduct(productId, productName) as never}
          setProductReviewOpenRequest={vi.fn()}
          setSelectedId={vi.fn()}
          selectCategory={vi.fn()}
          detailUnit={null}
          variantQuantities={new Map()}
          setSelectedVariantId={vi.fn()}
          setSelectedStoreUnitId={vi.fn()}
          setVariantQuantity={vi.fn()}
          detailVariant={null}
          customizationConfig={validConfig}
          visibleCustomizationFields={[fileFieldDef]}
          customizationValues={fieldValues}
          customizationValidation={null}
          updateCustomizationField={(field, val) => {
            fieldValues = { ...fieldValues, [field.fieldKey]: val };
            renderInfo(productId, productName);
          }}
          setCustomizationAssets={(assets) => {
            latestAssets = assets;
          }}
          detailMedia={{ urls: undefined, fallbackUrl: null }}
        />,
      );
    };

    act(() => {
      renderInfo(101, "درع كريستال");
    });

    uploadMutateAsyncMock
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/logo/logo_v1.png",
        sha256: "1",
        mimeType: "image/png",
        byteLength: 68,
      })
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/preview/preview_v1.png",
        sha256: "2",
        mimeType: "image/png",
        byteLength: 68,
      });

    const studioFileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const validLogo = new File([new Uint8Array([137, 80, 78, 71])], "brand.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(studioFileInput, "files", { value: [validLogo], configurable: true });
      studioFileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(fieldValues.logo_ref).toBe("شعار مرفوع مع الطلب");
    expect(latestAssets.logoAssetKey).toBe("customizer/t1/logo/logo_v1.png");

    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد"),
    )!;
    await act(async () => {
      applyBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/logo_v1.png",
      previewAssetKey: "customizer/t1/preview/preview_v1.png",
    });

    // Editing studio customText must invalidate stale previewAssetKey while keeping logoAssetKey
    const textInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        textInput,
        "نص جديد مختلف",
      );
      textInput.dispatchEvent(new Event("input", { bubbles: true }));
      textInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/logo_v1.png",
      previewAssetKey: undefined,
    });

    // Removing logo must clear BOTH logoAssetKey & previewAssetKey AND clear auto-filled FILE placeholder
    const removeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إزالة الشعار"),
    )!;
    act(() => {
      removeBtn.click();
    });
    expect(latestAssets).toEqual({
      logoAssetKey: undefined,
      previewAssetKey: undefined,
    });
    expect(fieldValues.logo_ref).toBe("");

    // Switching productId resets studio text input cleanly (no state bleed across products)
    act(() => {
      renderInfo(202, "قلم معدني محفور");
    });
    const nextTextInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    expect(nextTextInput.value).toBe("");
  });

  it("aborts in-flight APPLY preview upload when studio text changes before upload resolves", async () => {
    let resolvePreviewUpload!: (val: {
      assetKey: string;
      sha256: string;
      mimeType: "image/png";
      byteLength: number;
    }) => void;
    uploadMutateAsyncMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePreviewUpload = resolve;
        }),
    );

    const onApplyCustomization = vi.fn();
    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};

    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع تكريم"
          onApplyCustomization={onApplyCustomization}
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
        />,
      );
    });

    const textInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        textInput,
        "النص الأول",
      );
      textInput.dispatchEvent(new Event("input", { bubbles: true }));
      textInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد"),
    )!;
    await act(async () => {
      applyBtn.click();
      await Promise.resolve();
    });
    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(1);

    // User edits studio text while PREVIEW upload is still in flight
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        textInput,
        "النص المعدّل أثناء الرفع",
      );
      textInput.dispatchEvent(new Event("input", { bubbles: true }));
      textInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Stale PREVIEW upload resolves afterwards — must be discarded
    await act(async () => {
      resolvePreviewUpload({
        assetKey: "customizer/t1/preview/stale_preview.png",
        sha256: "stale",
        mimeType: "image/png",
        byteLength: 68,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(onApplyCustomization).not.toHaveBeenCalled();
    expect(latestAssets.previewAssetKey).toBeUndefined();
  });

  it("clears previous logoAssetKey when replacement logo upload fails and re-uploads the new logo on APPLY", async () => {
    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};

    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="كوب سيراميك"
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
        />,
      );
    });

    // 1. Upload Logo A -> succeeds
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/logo/logo_A.png",
      sha256: "a",
      mimeType: "image/png",
      byteLength: 68,
    });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const logoA = new File([new Uint8Array([137, 80, 78, 71])], "logoA.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [logoA], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestAssets.logoAssetKey).toBe("customizer/t1/logo/logo_A.png");

    // 2. Replace with Logo B whose initial LOGO upload fails -> must NOT retain logo_A.png
    uploadMutateAsyncMock.mockRejectedValueOnce(new Error("Network error"));
    const logoB = new File([new Uint8Array([137, 80, 78, 71, 1])], "logoB.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [logoB], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestAssets.logoAssetKey).toBeUndefined();

    // 3. Clicking APPLY must upload Logo B first and then PREVIEW (never reusing logo_A.png)
    uploadMutateAsyncMock
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/logo/logo_B.png",
        sha256: "b",
        mimeType: "image/png",
        byteLength: 68,
      })
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/preview/preview_B.png",
        sha256: "pb",
        mimeType: "image/png",
        byteLength: 68,
      });

    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد"),
    )!;
    await act(async () => {
      applyBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/logo_B.png",
      previewAssetKey: "customizer/t1/preview/preview_B.png",
    });
  });

  it("blocks Add to Cart synchronously on Apply before slow baseImageUrl finishes loading and restores idle on cancel", async () => {
    let resolveBgLoad!: () => void;
    class SlowBgImage {
      width = 400;
      height = 400;
      naturalWidth = 400;
      naturalHeight = 400;
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        resolveBgLoad = () => this.onload?.();
      }
    }
    globalThis.Image = SlowBgImage as unknown as typeof Image;

    const uploadStates: CustomizationStudioUploadState[] = [];
    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع فاخر"
          baseImageUrl="https://cdn.example.com/slow-product.png"
          onUploadStateChange={(state) => uploadStates.push(state)}
        />,
      );
    });

    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد"),
    )!;
    act(() => {
      applyBtn.click();
    });

    // Must immediately block Add to Cart BEFORE slow background image resolves
    expect(uploadStates[uploadStates.length - 1]).toBe("uploading");
    expect(isCustomizationUploadBlockingAddToCart(uploadStates[uploadStates.length - 1]!)).toBe(
      true,
    );

    // Editing studio text while waiting for background image cancels APPLY and restores idle
    const textInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        textInput,
        "تعديل أثناء التحميل",
      );
      textInput.dispatchEvent(new Event("input", { bubbles: true }));
      textInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(uploadStates[uploadStates.length - 1]).toBe("idle");

    await act(async () => {
      resolveBgLoad?.();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(uploadMutateAsyncMock).not.toHaveBeenCalled();
  });

  it("invalidates saved previewAssetKey and syncs studio text when customer edits template TEXT field above studio", async () => {
    const textFieldDef = {
      id: 11,
      fieldKey: "engraving_text",
      label: "النص المطلوب",
      fieldType: "TEXT" as const,
      isRequired: true,
      sortOrder: 0,
      maxLength: 100,
      options: [],
      dependency: null,
      priceDelta: "0",
    };
    const validConfig: StorefrontCustomizationConfig = {
      id: 15,
      kind: "PRINT",
      title: "خيارات الحفر",
      description: null,
      fields: [textFieldDef],
    };
    const mockProduct = {
      productId: 303,
      productName: "درع تكريم ملكي",
      brand: null,
      description: "وصف",
      category: "الدروع",
      categoryId: 3,
      unitName: "قطعة",
      productUnitId: 1303,
      price: "15000",
      salePrice: null,
      promotionName: null,
      inStock: true,
      stockLeft: 10,
      soldCount: 0,
      imageUrl: null,
      imageUrls: [],
      isCustomizable: true,
      customizationKind: "PRINT" as const,
      customizationTemplate: null,
      isBundle: false,
      bundleItems: [],
      variants: [],
      storeUnits: [],
      ratingAverage: "5.0",
      reviewsCount: 0,
    };

    let fieldValues: Record<string, string> = {};
    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};

    const renderInfo = () => {
      root.render(
        <StorefrontProductInformation
          product={mockProduct as never}
          setProductReviewOpenRequest={vi.fn()}
          setSelectedId={vi.fn()}
          selectCategory={vi.fn()}
          detailUnit={null}
          variantQuantities={new Map()}
          setSelectedVariantId={vi.fn()}
          setSelectedStoreUnitId={vi.fn()}
          setVariantQuantity={vi.fn()}
          detailVariant={null}
          customizationConfig={validConfig}
          visibleCustomizationFields={[textFieldDef]}
          customizationValues={fieldValues}
          customizationValidation={null}
          updateCustomizationField={(field, val) => {
            fieldValues = { ...fieldValues, [field.fieldKey]: val };
            renderInfo();
          }}
          setCustomizationAssets={(assets) => {
            latestAssets = assets;
          }}
          detailMedia={{ urls: undefined, fallbackUrl: null }}
        />,
      );
    };

    act(() => {
      renderInfo();
    });

    // Apply studio text A -> saves preview_A and populates engraving_text = "النص أ"
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/preview/preview_A.png",
      sha256: "pa",
      mimeType: "image/png",
      byteLength: 68,
    });

    const studioInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        studioInput,
        "النص أ",
      );
      studioInput.dispatchEvent(new Event("input", { bubbles: true }));
      studioInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد"),
    )!;
    await act(async () => {
      applyBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(fieldValues.engraving_text).toBe("النص أ");
    expect(latestAssets.previewAssetKey).toBe("customizer/t1/preview/preview_A.png");

    // Customer now edits template TEXT field above studio to "النص ب"
    const templateInput = container.querySelector(
      "#storefront-customization-11",
    ) as HTMLInputElement;
    expect(templateInput).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        templateInput,
        "النص ب",
      );
      templateInput.dispatchEvent(new Event("input", { bubbles: true }));
      templateInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(fieldValues.engraving_text).toBe("النص ب");
    expect(latestAssets.previewAssetKey).toBeUndefined();
    expect((container.querySelector("#custom-text-input") as HTMLInputElement).value).toBe(
      "النص ب",
    );
  });

  it("marks logo preparation as uploading and clears stale assets synchronously before slow FileReader finishes", async () => {
    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};
    const uploadStates: CustomizationStudioUploadState[] = [];

    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع تكريم"
          onAssetsChange={(a) => {
            latestAssets = a;
          }}
          onUploadStateChange={(s) => uploadStates.push(s)}
        />,
      );
    });

    // 1. Upload initial Logo A cleanly
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/logo/logo_initial.png",
      sha256: "init",
      mimeType: "image/png",
      byteLength: 68,
    });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const logoInitial = new File([new Uint8Array([137, 80, 78, 71])], "initial.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [logoInitial], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestAssets.logoAssetKey).toBe("customizer/t1/logo/logo_initial.png");

    // 2. Make FileReader slow and select replacement Logo B
    let resolveSlowReader!: () => void;
    class SlowFileReader {
      result: string | null = null;
      onload: ((ev: { target: { result: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(file: Blob) {
        const mime = file.type || "image/png";
        const dataUrl = `data:${mime};base64,${ONE_PIXEL_PNG_BASE64}`;
        this.result = dataUrl;
        resolveSlowReader = () => this.onload?.({ target: { result: dataUrl } });
      }
    }
    globalThis.FileReader = SlowFileReader as unknown as typeof FileReader;

    const logoReplacement = new File([new Uint8Array([137, 80, 78, 71, 2])], "replace.png", {
      type: "image/png",
    });
    act(() => {
      Object.defineProperty(fileInput, "files", {
        value: [logoReplacement],
        configurable: true,
      });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Synchronously before FileReader resolves: state is "uploading" and old logoAssetKey is cleared
    expect(uploadStates[uploadStates.length - 1]).toBe("uploading");
    expect(latestAssets).toEqual({ logoAssetKey: undefined, previewAssetKey: undefined });

    // Customer cancels during slow FileReader via إزالة الشعار
    const removeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إزالة الشعار"),
    )!;
    act(() => {
      removeBtn.click();
    });
    expect(uploadStates[uploadStates.length - 1]).toBe("idle");

    // When slow FileReader finally resolves, superseded epoch must NOT upload or publish assets
    await act(async () => {
      resolveSlowReader?.();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(1);
    expect(latestAssets).toEqual({ logoAssetKey: undefined, previewAssetKey: undefined });
  });

  it("disables refresh/download buttons while applying and exports a freshly painted dedicated canvas even when baseImageUrl resolves slowly", async () => {
    const pendingBgLoads: Array<() => void> = [];
    class SlowBgImage {
      width = 400;
      height = 400;
      naturalWidth = 400;
      naturalHeight = 400;
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        pendingBgLoads.push(() => this.onload?.());
      }
    }
    globalThis.Image = SlowBgImage as unknown as typeof Image;

    const canvasPaintLog = new WeakMap<HTMLCanvasElement, string[]>();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      if (!canvasPaintLog.has(this)) canvasPaintLog.set(this, []);
      const log = canvasPaintLog.get(this)!;
      return {
        clearRect: () => log.push("clearRect"),
        fillRect: () => log.push("fillRect"),
        strokeRect: () => log.push("strokeRect"),
        fillText: (text: string) => log.push(`fillText:${text}`),
        drawImage: () => log.push("drawImage"),
        save: vi.fn(),
        restore: vi.fn(),
        createLinearGradient: () => ({ addColorStop: vi.fn() }),
      } as unknown as CanvasRenderingContext2D;
    } as never);

    let exportedCanvasLog: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      exportedCanvasLog = [...(canvasPaintLog.get(this) ?? [])];
      return ONE_PIXEL_PNG_DATA_URL;
    });

    uploadMutateAsyncMock.mockResolvedValue({
      assetKey: "customizer/t1/preview/dedicated_canvas_ok.png",
      sha256: "abc123",
      mimeType: "image/png",
      byteLength: 68,
    });

    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};
    act(() => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع فاخر"
          baseImageUrl="https://cdn.example.com/slow-shield.png"
          onAssetsChange={(a) => {
            latestAssets = a;
          }}
        />,
      );
    });

    const textInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        textInput,
        "شركة الرؤية العربية",
      );
      textInput.dispatchEvent(new Event("input", { bubbles: true }));
      textInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const applyButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("اعتماد"),
    )!;
    const downloadButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("تنزيل بروفة"),
    )!;
    const refreshButton = container.querySelector(
      'button[title="إعادة تحديث المعاينة"]',
    ) as HTMLButtonElement;

    act(() => {
      applyButton.click();
    });

    // While Apply is awaiting slow baseImageUrl, competing render buttons are disabled
    expect(downloadButton.disabled).toBe(true);
    expect(refreshButton.disabled).toBe(true);

    // Even if refresh/download click events are dispatched manually while Apply image load is pending:
    act(() => {
      refreshButton.click();
      downloadButton.click();
    });

    await act(async () => {
      while (pendingBgLoads.length > 0) {
        pendingBgLoads.shift()?.();
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(exportedCanvasLog).toContain("drawImage");
    expect(exportedCanvasLog).toContain("fillText:شركة الرؤية العربية");
    expect(latestAssets.previewAssetKey).toBe("customizer/t1/preview/dedicated_canvas_ok.png");
  });

  it("invalidates stale previewAssetKey and aborts in-flight APPLY preview upload when switching variant baseImageUrl on the same mounted product", async () => {
    uploadMutateAsyncMock
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/logo/shared_logo.png",
        sha256: "logo1",
        mimeType: "image/png",
        byteLength: 68,
      })
      .mockResolvedValueOnce({
        assetKey: "customizer/t1/preview/variant_red_preview.png",
        sha256: "prev1",
        mimeType: "image/png",
        byteLength: 68,
      });

    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } = {};
    const renderStudioVariant = (baseImageUrl: string) => {
      root.render(
        <StorefrontCustomizerStudio
          productName="قميص بولو مطرز"
          baseImageUrl={baseImageUrl}
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
        />,
      );
    };

    act(() => {
      renderStudioVariant("https://cdn.example.com/polo-red.png");
    });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const validLogo = new File([new Uint8Array([137, 80, 78, 71])], "logo.png", {
      type: "image/png",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [validLogo], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    const applyButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("اعتماد"),
    )!;
    await act(async () => {
      applyButton.click();
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/shared_logo.png",
      previewAssetKey: "customizer/t1/preview/variant_red_preview.png",
    });

    // Switch variant image on the same mounted product -> red preview must be invalidated, logo preserved
    act(() => {
      renderStudioVariant("https://cdn.example.com/polo-navy.png");
    });

    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/shared_logo.png",
      previewAssetKey: undefined,
    });

    // Also verify in-flight APPLY upload is aborted if user switches variant mid-upload
    let resolveInFlightPreview!: (val: {
      assetKey: string;
      sha256: string;
      mimeType: "image/png";
      byteLength: number;
    }) => void;
    uploadMutateAsyncMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightPreview = resolve;
        }),
    );

    await act(async () => {
      applyButton.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // Switch variant while APPLY upload is still pending
    act(() => {
      renderStudioVariant("https://cdn.example.com/polo-black.png");
    });

    await act(async () => {
      resolveInFlightPreview({
        assetKey: "customizer/t1/preview/stale_navy_preview.png",
        sha256: "stale",
        mimeType: "image/png",
        byteLength: 68,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/shared_logo.png",
      previewAssetKey: undefined,
    });
  });

  it("reloads hydrated saved logo into canvas before generating an edited preview, and blocks logo-less preview approval if saved artwork cannot load", async () => {
    rememberCustomizationLogoDataUrl(
      "customizer/t1/logo/saved_seal.png",
      ONE_PIXEL_PNG_DATA_URL,
    );
    uploadMutateAsyncMock.mockResolvedValueOnce({
      assetKey: "customizer/t1/preview/updated_text_preview.png",
      sha256: "p2",
      mimeType: "image/png",
      byteLength: 68,
    });

    let latestAssets: { logoAssetKey?: string; previewAssetKey?: string } | null = null;
    let appliedData: Record<string, unknown> | null = null;

    await act(async () => {
      root.render(
        <StorefrontCustomizerStudio
          productName="درع تكريم"
          baseImageUrl={null}
          initialState={{
            customText: "شركة الرؤية",
            secondaryText: "المدير التنفيذي",
            fontFamily: "amiri",
            textColor: "#1E3A8A",
            logoAssetKey: "customizer/t1/logo/saved_seal.png",
            previewAssetKey: "customizer/t1/preview/initial_proof.png",
            logoFileName: "seal.png",
            applied: true,
          }}
          onAssetsChange={(assets) => {
            latestAssets = assets;
          }}
          onApplyCustomization={(data) => {
            appliedData = data;
          }}
        />,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const primaryInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    const secondaryInput = container.querySelector("#secondary-text-input") as HTMLInputElement;
    expect(primaryInput.value).toBe("شركة الرؤية");
    expect(secondaryInput.value).toBe("المدير التنفيذي");
    expect(container.textContent).toContain("شعار محفوظ مع الطلب");

    // Change only customText -> old preview invalidated while saved logoAssetKey remains intact
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(primaryInput, "شركة الرؤية الحديثة");
      primaryInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/saved_seal.png",
      previewAssetKey: undefined,
    });

    const ctxMock = HTMLCanvasElement.prototype.getContext("2d") as unknown as {
      drawImage: ReturnType<typeof vi.fn>;
    };
    ctxMock.drawImage.mockClear();

    const applyButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("اعتماد"),
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);

    await act(async () => {
      applyButton.click();
      await new Promise((r) => setTimeout(r, 25));
    });

    // Hydrated logo MUST be drawn onto the replacement preview canvas before export!
    expect(ctxMock.drawImage).toHaveBeenCalled();
    expect(uploadMutateAsyncMock).toHaveBeenCalledTimes(1);
    expect(uploadMutateAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "PREVIEW" }),
    );
    expect(latestAssets).toEqual({
      logoAssetKey: "customizer/t1/logo/saved_seal.png",
      previewAssetKey: "customizer/t1/preview/updated_text_preview.png",
    });
    expect(appliedData).toMatchObject({
      customText: "شركة الرؤية الحديثة",
      secondaryText: "المدير التنفيذي",
      fontFamily: "amiri",
      textColor: "#1E3A8A",
      hasLogo: true,
      logoFileName: "seal.png",
      logoAssetKey: "customizer/t1/logo/saved_seal.png",
      previewAssetKey: "customizer/t1/preview/updated_text_preview.png",
    });

    // Now simulate an uncached saved logoAssetKey where the image bytes cannot be loaded:
    // editing text must disable replacement preview approval until logo is re-selected or removed.
    __clearCustomizationLogoCacheForTests();
    uploadMutateAsyncMock.mockClear();

    await act(async () => {
      root.render(
        <StorefrontCustomizerStudio
          key="missing-logo-bytes"
          productName="درع تكريم"
          baseImageUrl={null}
          initialState={{
            customText: "نص أول",
            secondaryText: "",
            fontFamily: "cairo",
            textColor: "#D4AF37",
            logoAssetKey: "customizer/t1/logo/uncached_only_key.png",
            previewAssetKey: "customizer/t1/preview/old_proof.png",
            applied: true,
          }}
        />,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const missingInput = container.querySelector("#custom-text-input") as HTMLInputElement;
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(missingInput, "نص معدل بدون صورة شعار");
      missingInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const blockedApplyButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("اعتماد"),
    ) as HTMLButtonElement;
    expect(blockedApplyButton.disabled).toBe(true);
    expect(uploadMutateAsyncMock).not.toHaveBeenCalled();
  });
});
