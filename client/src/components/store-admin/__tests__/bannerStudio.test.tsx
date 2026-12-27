// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateBannerArtDirectionAudit,
  validateBannerMarketingCopy,
  type BannerCopySourceFacts,
} from "@shared/imageStudio/bannerStudioContract";
import { BannerCarousel } from "../BannerCarousel";
import {
  BannerSubjectPicker,
  inferSubjectStateFromBanner,
  type BannerSubjectState,
} from "../BannerSubjectPicker";
import { BannerStudioComposer } from "../BannerStudioComposer";
import {
  autoRemediateBannerAuditIssues,
  buildClientFallbackFacts,
  orchestrateBannerStudioDualAgents,
  triggerRenderedBannerDownload,
} from "../bannerStudioAgentsHelper";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  categoriesListQuery: vi.fn(),
  promotionsListQuery: vi.fn(),
  bannerProductsQuery: vi.fn(),
  aiConfigQuery: vi.fn(),
  generateCopyMutateAsync: vi.fn(),
  generateImageMutateAsync: vi.fn(),
  trackBannerMutate: vi.fn(),
  composeStudioBannerPair: vi.fn(),
  renderHighResBannerExport: vi.fn(),
  notifyOk: vi.fn(),
  notifyErr: vi.fn(),
}));

vi.mock("@/lib/notify", () => ({
  notify: {
    ok: mocks.notifyOk,
    err: mocks.notifyErr,
  },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    imageStudio: {
      aiConfig: {
        useQuery: mocks.aiConfigQuery,
      },
    },
    storefront: {
      trackBanner: {
        useMutation: () => ({ mutate: mocks.trackBannerMutate }),
      },
    },
    storeAdmin: {
      categories: {
        list: {
          useQuery: mocks.categoriesListQuery,
        },
      },
      promotions: {
        list: {
          useQuery: mocks.promotionsListQuery,
        },
      },
      banners: {
        products: {
          useQuery: mocks.bannerProductsQuery,
        },
        generateCopy: {
          useMutation: () => ({
            isPending: false,
            mutateAsync: mocks.generateCopyMutateAsync,
          }),
        },
        generateImage: {
          useMutation: () => ({
            isPending: false,
            mutateAsync: mocks.generateImageMutateAsync,
          }),
        },
      },
    },
  },
}));

vi.mock("@/lib/imageStudio/bannerCanvasCompositor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imageStudio/bannerCanvasCompositor")>();
  return {
    ...actual,
    composeStudioBannerPair: mocks.composeStudioBannerPair,
    renderHighResBannerExport: mocks.renderHighResBannerExport,
  };
});

describe("Banner Studio Dual Specialist Agents & UI Suite", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    vi.clearAllMocks();

    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: vi.fn(),
      configurable: true,
    });

    mocks.categoriesListQuery.mockReturnValue({
      isLoading: false,
      data: [
        { id: 10, name: "ملازم السادس الإعدادي" },
        { id: 11, name: "دفاتر رسم وتلوين" },
      ],
    });

    mocks.promotionsListQuery.mockReturnValue({
      isLoading: false,
      data: [
        { id: 3, name: "عرض بداية العام", summary: "خصم 15% على القرطاسية", channel: "ALL" },
        { id: 4, name: "عرض كاشير فقط", summary: "خصم خاص", channel: "POS_ONLY" },
      ],
    });

    mocks.bannerProductsQuery.mockReturnValue({
      isLoading: false,
      data: [
        {
          productId: 101,
          name: "دفتر رسم سلك علوي فاخر",
          categoryName: "دفاتر رسم",
          priceText: "4,000 د.ع",
          imageUrl: "/img/p101.png",
        },
        {
          productId: 102,
          name: "ملزمة الفيزياء السادس 2026",
          categoryName: "ملازم دراسية",
          priceText: "6,000 د.ع",
          imageUrl: "/img/p102.png",
        },
        { productId: 103, name: "طقم أقلام تحبير", categoryName: "أقلام", priceText: "3,500 د.ع", imageUrl: null },
        { productId: 104, name: "حقيبة ظهر مدرسية", categoryName: "حقائب", priceText: "18,000 د.ع", imageUrl: null },
        { productId: 105, name: "ألوان خشبية فنية", categoryName: "فنون", priceText: "7,000 د.ع", imageUrl: null },
        { productId: 106, name: "منظم مكتب تنفيذي", categoryName: "مكتب", priceText: "12,000 د.ع", imageUrl: null },
      ],
    });

    mocks.aiConfigQuery.mockReturnValue({
      data: { aiAvailable: false },
    });

    mocks.composeStudioBannerPair.mockImplementation(async (input: { storeResolutionMode?: string }) => {
      const retina = input.storeResolutionMode === "RETINA_HD";
      return {
        desktopDataUrl: "data:image/webp;base64,REVTS1RPUA==",
        mobileDataUrl: "data:image/webp;base64,TU9CSUxF",
        quality: {
          contrastRatio: 9.4,
          passesContrast: true,
          pixelFidelityGuaranteed: true,
          mergedProductCount: 1,
          copyTruncated: false,
          desktopBytes: 42000,
          mobileBytes: 28000,
          desktopDimensions: retina ? { width: 2400, height: 960 } : { width: 1600, height: 640 },
          mobileDimensions: retina ? { width: 1600, height: 800 } : { width: 1200, height: 600 },
        },
      };
    });

    mocks.renderHighResBannerExport.mockImplementation(
      async (input: { formatId: string; presetId: string; mimeType?: string }) => ({
        formatId: input.formatId,
        width: input.formatId === "SOCIAL_SQUARE_POST" ? 2160 : 3200,
        height: input.formatId === "SOCIAL_SQUARE_POST" ? 2160 : 1280,
        filename: `${input.presetId.toLowerCase().replace(/_/g, "-")}-3200x1280.${
          input.mimeType === "image/webp" ? "webp" : "png"
        }`,
        dataUrl: "data:image/png;base64,RVhQT1JU",
        blob: new Blob(["png-bytes"], { type: input.mimeType ?? "image/png" }),
        copyTruncated: false,
      }),
    );
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
  });

  it("يشغل الوكيلين المختصين بدقة لمنتجات السلك العلوي وحملات الجملة ودفاتر التلوين", () => {
    const spiralSubject: BannerSubjectState = {
      mode: "PRODUCTS",
      products: [{ productId: 101, name: "دفتر رسم سلك علوي فاخر", priceText: "4,000 د.ع" }],
      categoryId: null,
      promotionId: null,
      specialTarget: "NONE",
      ctaUrl: "/store/product/101",
    };
    const activeProds = [
      {
        productId: 101,
        name: "دفتر رسم سلك علوي فاخر",
        categoryId: 11,
        categoryName: "دفاتر رسم",
        brand: null,
        priceText: "4,000 د.ع",
        imageUrl: "/img/p101.png",
      },
    ];

    const fallbackFacts = buildClientFallbackFacts(spiralSubject, activeProds);
    expect(fallbackFacts.verifiedNumbers).toContain("4000");

    const dual = orchestrateBannerStudioDualAgents({
      facts: fallbackFacts,
      subject: spiralSubject,
      activeProducts: activeProds,
      campaignGoalOverride: null,
      marketingDirective: "طباعة 400 DPI CMYK 8K الأرخص 99% تغليف متين",
      placement: "HERO",
      presetId: "AL_ARABIYA_SIGNATURE",
      compositionStyle: "TOP_DOWN_FLATLAY",
      effects: ["BRAND_LOGO", "CONTACT_STRIP"],
      copy: {
        eyebrow: "دفاتر رسم",
        headline: "اطلب دفتر رسم سلك علوي فاخر",
        subtitle: "سلك علوي عملي يفتح بمرونة تامة للكتابة والرسم المريح",
        ctaLabel: "اطلبه الآن",
        priceBadge: "4,000 د.ع",
      },
      copyValidationOk: true,
    });

    // الوكيل البصري يفرض Top-Down تلقائياً للسلك العلوي
    expect(dual.visualAgent.cameraAngleMode).toBe("TOP_DOWN");
    expect(dual.visualAgent.compositionStyle).toBe("TOP_DOWN_FLATLAY");
    expect(dual.visualAgent.recommendedEffects).not.toContain("PODIUM_3D");

    // الوكيل التسويقي يطهر التوجيه من 400 DPI وCMYK و8K والأرقام المختلقة ويولّد 5 عدسات تمرّ جميعها بالحارس
    expect(dual.marketingAgent.variants).toHaveLength(5);
    for (const variant of dual.marketingAgent.variants) {
      const check = validateBannerMarketingCopy(variant, fallbackFacts);
      expect(check.ok).toBe(true);
      expect(variant.subtitle).not.toMatch(/DPI|CMYK|8K|99/i);
    }

    // فحص الجودة السداسي يحقق 6/6 (100%)
    expect(dual.audit.passedCount).toBe(6);
    expect(dual.audit.score).toBe(100);
    expect(dual.audit.hasAutoFixableWarnings).toBe(false);

    // فحص دفاتر التلوين وحجب عدد الصفحات والفئة العمرية من الواجهة الأمامية
    const coloringFacts: BannerCopySourceFacts = {
      targetKind: "PRODUCTS",
      subjectTitle: "دفتر تلوين عالم الحيوانات 100 صفحة للأعمار 3-6 سنوات",
      categoryName: "دفاتر تلوين",
      priceBadgeText: "2,500 د.ع",
      verifiedNumbers: ["2500"],
      ctaUrl: "/store/product/202",
    };
    const coloringDual = orchestrateBannerStudioDualAgents({
      facts: coloringFacts,
      subject: { ...spiralSubject, ctaUrl: "/store/product/202" },
      activeProducts: [],
      campaignGoalOverride: null,
      marketingDirective: "100 صفحة للأعمار 3-6 سنوات",
      placement: "HERO",
      presetId: "EDITORIAL_COLLAGE",
      compositionStyle: "HERO_ENSEMBLE",
      effects: ["BRAND_LOGO", "CONTACT_STRIP"],
      copy: {
        eyebrow: "تلوين",
        headline: "دفتر تلوين عالم الحيوانات",
        subtitle: "رسومات واضحة وورق سميك يصل لباب البيت",
        ctaLabel: "اطلبه الآن",
        priceBadge: "2,500 د.ع",
      },
      copyValidationOk: true,
    });
    for (const v of coloringDual.marketingAgent.variants) {
      expect(`${v.headline} ${v.subtitle}`).not.toMatch(/100\s*صفحة|للأعمار|سنوات/);
      expect(validateBannerMarketingCopy(v, coloringFacts).ok).toBe(true);
    }
  });

  it("يعالج تلقائياً كل مخالفات الفحص السداسي (السلك العلوي، الكولاج الورقي، الجملة، والنص المخالف) ليصل إلى 6/6", () => {
    const facts: BannerCopySourceFacts = {
      targetKind: "QUOTE",
      subjectTitle: "دفتر سلك علوي للمدارس الأهلية",
      subjectSummary: "تجهيز جملة للمدارس",
      priceBadgeText: null,
      verifiedNumbers: [],
      ctaUrl: "/store?quote=1",
    };
    const brokenCopy = {
      eyebrow: "عرض خيالي",
      headline: "خصم 95% الأرخص في السوق 400 DPI",
      subtitle: "أفضل عرض",
      ctaLabel: "خ",
      priceBadge: null,
    };
    const dual = orchestrateBannerStudioDualAgents({
      facts,
      subject: {
        mode: "PROMOTION",
        products: [],
        categoryId: null,
        promotionId: null,
        specialTarget: "QUOTE",
        ctaUrl: "/store?quote=1",
      },
      activeProducts: [],
      campaignGoalOverride: "B2B_WHOLESALE",
      marketingDirective: "",
      placement: "HERO",
      presetId: "EDITORIAL_COLLAGE",
      compositionStyle: "PODIUM_SHOWCASE",
      effects: ["PODIUM_3D", "LIGHT_RAYS", "GLASS_CARD"],
      copy: brokenCopy,
      copyValidationOk: false,
      copyTruncated: true,
      fitWarningsCount: 2,
      pixelFidelityGuaranteed: false,
    });

    expect(dual.audit.passedCount).toBeLessThan(6);
    expect(dual.audit.hasAutoFixableWarnings).toBe(true);

    const remediated = autoRemediateBannerAuditIssues({
      presetId: "EDITORIAL_COLLAGE",
      visualMode: "AI_FULL_SCENE",
      lightingMode: "DRAMATIC_SPOTLIGHT",
      compositionStyle: "PODIUM_SHOWCASE",
      effects: ["PODIUM_3D", "LIGHT_RAYS", "GLASS_CARD"],
      copy: brokenCopy,
      placement: "HERO",
      viewport: "DESKTOP",
      effectiveFacts: dual.effectiveFacts,
      resolvedGoal: dual.resolvedGoal,
      marketingAgent: dual.marketingAgent,
      visualAgent: dual.visualAgent,
      subjectText: dual.subjectText,
      pixelFidelityGuaranteed: false,
      copyTruncated: true,
    });

    expect(remediated.visualMode).toBe("HYBRID_STAGE");
    expect(remediated.compositionStyle).toBe("TOP_DOWN_FLATLAY");
    expect(remediated.effects).not.toContain("PODIUM_3D");
    expect(remediated.effects).not.toContain("LIGHT_RAYS");
    expect(remediated.effects).not.toContain("GLASS_CARD");
    expect(remediated.effects).toContain("BRAND_LOGO");
    expect(remediated.effects).toContain("CONTACT_STRIP");
    expect(validateBannerMarketingCopy(remediated.copy, facts).ok).toBe(true);

    const reAudited = evaluateBannerArtDirectionAudit({
      presetId: remediated.presetId,
      placement: "HERO",
      compositionStyle: remediated.compositionStyle,
      effects: remediated.effects,
      copy: remediated.copy,
      copyValidationOk: true,
      copyTruncated: false,
      fitWarningsCount: 0,
      pixelFidelityGuaranteed: true,
      subjectText: dual.subjectText,
      campaignGoal: "B2B_WHOLESALE",
    });
    expect(reAudited.passedCount).toBe(6);
    expect(reAudited.score).toBe(100);
  });

  it("يطلق تنزيل ملف التصدير فائق الدقة وينظف ObjectURL بأمان", () => {
    vi.useFakeTimers();
    const createObjSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:banner-uhd");
    const revokeObjSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    triggerRenderedBannerDownload({
      filename: "al-arabiya-signature-3200x1280.png",
      dataUrl: "data:image/png;base64,AA==",
      blob: new Blob(["test"], { type: "image/png" }),
    });

    expect(createObjSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1600);
    expect(revokeObjSpy).toHaveBeenCalledWith("blob:banner-uhd");

    createObjSpy.mockRestore();
    revokeObjSpy.mockRestore();
    clickSpy.mockRestore();
  });

  it("يدعم التنقل الكامل بلوحة المفاتيح وإمكانية الوصول في BannerCarousel بلا ألوان محايدة صلبة", () => {
    act(() => {
      root.render(<BannerCarousel banners={[]} />);
    });
    expect(host.innerHTML).toBe("");

    const slides = [
      { id: 1, title: "بنر الملازم الدراسية", imageUrl: "/b1.webp", ctaUrl: "/store/category/10" },
      { id: 2, title: "بنر القرطاسية الهندسية", imageUrl: "/b2.webp", ctaUrl: "/store/category/11" },
      { id: 3, title: "بنر تجهيز المدارس", imageUrl: "/b3.webp", ctaUrl: "/store?quote=1" },
    ];

    act(() => {
      root.render(<BannerCarousel banners={slides} slot="HERO" />);
    });

    const region = host.querySelector('section[aria-roledescription="carousel"]') as HTMLElement;
    const dock = host.querySelector('[aria-label="اختيار البنر"]') as HTMLElement;
    expect(region).not.toBeNull();
    expect(dock).not.toBeNull();
    expect(dock.innerHTML).not.toMatch(/bg-white\b|bg-slate-/);
    expect(region.firstElementChild?.nextElementSibling?.className ?? "").not.toMatch(/slate-900/);
    expect(host.textContent).toContain("1 / 3");

    act(() => {
      region.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(host.textContent).toContain("2 / 3");

    act(() => {
      region.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(host.textContent).toContain("3 / 3");

    act(() => {
      region.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(host.textContent).toContain("1 / 3");

    const pauseBtn = host.querySelector('button[aria-pressed]') as HTMLButtonElement;
    expect(pauseBtn).not.toBeNull();
    expect(pauseBtn.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      pauseBtn.click();
    });
    expect(pauseBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("يحمي سقف الـ 5 منتجات في BannerSubjectPicker ويدعم خيار تجهيز المدارس والجملة ذهاباً وإياباً", () => {
    expect(inferSubjectStateFromBanner({ ctaUrl: "/store?quote=1" })).toEqual({
      mode: "PROMOTION",
      products: [],
      categoryId: null,
      promotionId: null,
      specialTarget: "QUOTE",
      ctaUrl: "/store?quote=1",
    });
    expect(
      inferSubjectStateFromBanner({ ctaUrl: "/store?products=1,2,3,4,5,6,7" }).products,
    ).toHaveLength(5);

    let latestState: BannerSubjectState = {
      mode: "PRODUCTS",
      products: [
        { productId: 101, name: "صنف 1" },
        { productId: 102, name: "صنف 2" },
        { productId: 103, name: "صنف 3" },
        { productId: 104, name: "صنف 4" },
        { productId: 105, name: "صنف 5" },
      ],
      categoryId: null,
      promotionId: null,
      specialTarget: "NONE",
      ctaUrl: "/store?products=101,102,103,104,105",
    };

    const handleChange = vi.fn((next: BannerSubjectState) => {
      latestState = next;
    });

    act(() => {
      root.render(<BannerSubjectPicker value={latestState} onChange={handleChange} />);
    });

    // البطاقة السادسة غير المحددة يجب أن تكون معطلة عند امتلاء 5/5 فلا تحذف الصنف الخامس
    const sixthBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("منظم مكتب تنفيذي"),
    ) as HTMLButtonElement;
    expect(sixthBtn).not.toBeNull();
    expect(sixthBtn.disabled).toBe(true);
    act(() => {
      sixthBtn.click();
    });
    expect(handleChange).not.toHaveBeenCalled();
    expect(latestState.products).toHaveLength(5);

    // التبديل إلى تبويب العروض والجملة واختيار تجهيز المدارس والشركات بالجملة
    const promoTabBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("عرض أو جملة"),
    ) as HTMLButtonElement;
    act(() => {
      promoTabBtn.click();
    });
    expect(latestState.mode).toBe("PROMOTION");

    act(() => {
      root.render(<BannerSubjectPicker value={latestState} onChange={handleChange} />);
    });
    const quoteBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تجهيز المدارس والشركات بالجملة"),
    ) as HTMLButtonElement;
    expect(quoteBtn).not.toBeNull();
    act(() => {
      quoteBtn.click();
    });
    expect(latestState.specialTarget).toBe("QUOTE");
    expect(latestState.ctaUrl).toBe("/store?quote=1");
  });

  it("يربط BannerStudioComposer بالوكيلين وحارس الأمانة والتصدير فائق الدقة وفحص إمكانية الوصول للحقول", async () => {
    vi.useFakeTimers();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const createObjSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:uhd-export");
    const revokeObjSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    await act(async () => {
      root.render(
        <BannerStudioComposer
          editingBanner={null}
          initialPromoId={null}
          saving={false}
          onCancel={onCancel}
          onSubmit={onSubmit}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    // التحقق من وجود الوكيلين وبطاقة الفحص السداسي ومركز التصدير
    expect(host.textContent).toContain("وكيل الاستراتيجية والصياغة التسويقية والترويجية");
    expect(host.textContent).toContain("وكيل الإخراج البصري واللوحات والإضاءة");
    expect(host.textContent).toContain("فحص الإخراج العالمي والهوية:");
    expect(host.textContent).toContain("تصدير إعلاني عالي الدقة للسوشيال والحملات");

    // فحص a11y: لا توجد حقول إدخال يتيمة بلا تسمية أو aria-label
    const allInputs = Array.from(host.querySelectorAll("input, select, textarea"));
    expect(allInputs.length).toBeGreaterThan(0);
    for (const el of allInputs) {
      const hasAriaLabel = Boolean(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby"));
      const wrappedInLabel = Boolean(el.closest("label"));
      const id = el.getAttribute("id");
      const hasForLabel = Boolean(id && host.querySelector(`label[for="${id}"]`));
      expect(hasAriaLabel || wrappedInLabel || hasForLabel).toBe(true);
    }

    // تفعيل دليل منطقة الأمان 80%
    const safeZoneBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("منطقة الأمان"),
    ) as HTMLButtonElement;
    expect(safeZoneBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      safeZoneBtn.click();
    });
    expect(safeZoneBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("منطقة الأمان المركزية 80%");

    // إدخال مصطلح طباعي داخلي ممنوع (400 DPI) ورقم مختلق (99%) يجب أن يعلق النشر والتصدير فوراً حتى بدون رد خادم
    const headlineInput = Array.from(host.querySelectorAll("input")).find((inp) =>
      inp.closest("label")?.textContent?.includes("العنوان الرئيسي على البنر"),
    ) as HTMLInputElement;
    expect(headlineInput).not.toBeUndefined();

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeInputValueSetter?.call(headlineInput, "خصم 99% بطباعة 400 DPI");
      headlineInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    const alertBox = host.querySelector('[role="alert"]');
    expect(alertBox).not.toBeNull();
    const publishBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("نشر البنر في المتجر الآن"),
    ) as HTMLButtonElement;
    const singleExportBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تنزيل المقاس"),
    ) as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(true);
    expect(singleExportBtn.disabled).toBe(true);

    // المعالجة التلقائية بضغطة واحدة عبر وكيل الإخراج البصري تستعيد الامتثال وتعيد تفعيل النشر والتصدير
    const autoFixBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("معالجة الملاحظات تلقائياً"),
    ) as HTMLButtonElement;
    expect(autoFixBtn).not.toBeUndefined();
    await act(async () => {
      autoFixBtn.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(singleExportBtn.disabled).toBe(false);

    // تصدير البنر الإعلاني فائق الدقة وتشغيل النشر الفعلي
    await act(async () => {
      singleExportBtn.click();
      await Promise.resolve();
    });
    expect(mocks.renderHighResBannerExport).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(publishBtn.disabled).toBe(false);
    act(() => {
      publishBtn.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      placement: "HERO",
      renderMode: "PRESERVE_FULL",
      imageUrl: "data:image/webp;base64,REVTS1RPUA==",
    });

    clickSpy.mockRestore();
    createObjSpy.mockRestore();
    revokeObjSpy.mockRestore();
  });

  it("يحافظ على نص البنر المحرر عند الفتح الأولي ويدير تجميع شرائح الكاروسيل وتصدير الحزمة الخماسية ومعالجة أخطاء التصدير", async () => {
    vi.useFakeTimers();
    const onSubmit = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const createObjSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pack-export");
    const revokeObjSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    let slideCounter = 0;
    mocks.composeStudioBannerPair.mockImplementation(async (input: { storeResolutionMode?: string; presetId: string }) => {
      slideCounter += 1;
      const retina = input.storeResolutionMode === "RETINA_HD";
      return {
        desktopDataUrl: `data:image/webp;base64,SLIDE_${input.presetId}_${slideCounter}`,
        mobileDataUrl: `data:image/webp;base64,MOB_${input.presetId}_${slideCounter}`,
        quality: {
          contrastRatio: 11.2,
          passesContrast: true,
          pixelFidelityGuaranteed: true,
          mergedProductCount: 2,
          copyTruncated: false,
          desktopBytes: 38000,
          mobileBytes: 24000,
          desktopDimensions: retina ? { width: 2400, height: 960 } : { width: 1600, height: 640 },
          mobileDimensions: retina ? { width: 1600, height: 800 } : { width: 1200, height: 600 },
        },
      };
    });

    mocks.generateCopyMutateAsync.mockResolvedValue({
      facts: {
        targetKind: "CATEGORY",
        subjectTitle: "ملازم السادس الإعدادي",
        subjectSummary: "طبعات حديثة",
        priceBadgeText: "6,000 د.ع",
        verifiedNumbers: ["6000"],
        ctaUrl: "/store/category/10",
        categoryName: "ملازم دراسية",
      },
      natureLabelAr: "ملازم ومناهج دراسية",
      recommendedPresetId: "AL_ARABIYA_SIGNATURE",
      variants: [
        {
          lensId: "EVIDENCE",
          angleLabelAr: "دليل وحقائق",
          eyebrow: "ملازم دراسية",
          headline: "ملازم السادس الإعدادي 6,000 د.ع",
          subtitle: "متوفرة الآن بالمخزون مع توصيل سريع لكل المحافظات",
          ctaLabel: "تسوق الآن",
          priceBadge: "6,000 د.ع",
        },
      ],
      marketingAgent: {
        campaignGoal: "SEASONAL_LAUNCH",
        targetAudienceAr: "طلبة المراحل الوزارية",
        coreValueHookAr: "طباعة واضحة وتغليف متين",
        recommendedChannelAr: "07838666999",
        recommendedCtaUrl: "/store/category/10",
        variants: [
          {
            lensId: "EVIDENCE",
            angleLabelAr: "دليل وحقائق",
            eyebrow: "ملازم دراسية",
            headline: "ملازم السادس الإعدادي 6,000 د.ع",
            subtitle: "متوفرة الآن بالمخزون مع توصيل سريع لكل المحافظات",
            ctaLabel: "تسوق الآن",
            priceBadge: "6,000 د.ع",
          },
        ],
      },
      visualAgent: {
        presetId: "AL_ARABIYA_SIGNATURE",
        lightingMode: "STUDIO_SOFTBOX",
        compositionStyle: "HERO_ENSEMBLE",
        productScale: 1.1,
        recommendedEffects: ["BRAND_LOGO", "CONTACT_STRIP"],
        cameraAngleMode: "HERO_ANGLE",
        cameraGrammarAr: "عدسة بانورامية 55mm بعمق ميدان ضحل",
        rationaleAr: "هوية المكتبة العربية الرسمية",
      },
      products: [
        {
          productId: 102,
          name: "ملزمة الفيزياء السادس 2026",
          categoryId: 10,
          categoryName: "ملازم دراسية",
          brand: null,
          priceText: "6,000 د.ع",
          imageUrl: "/img/p102.png",
        },
      ],
      aiUsed: false,
    });

    // 1) الفتح في وضع التعديل يحافظ على عنوان البنر المحرر ولا يستبدله برد الجلب الأولي
    await act(async () => {
      root.render(
        <BannerStudioComposer
          editingBanner={{
            id: 77,
            title: "ملازم السادس الإعدادي للموسم الجديد",
            subtitle: "توصيل سريع لباب البيت",
            imageUrl: null,
            mobileImageUrl: null,
            images: [],
            ctaLabel: "اطلب الآن",
            ctaUrl: "/store/category/10",
            sortOrder: 2,
            isActive: true,
            effectiveFrom: null,
            effectiveTo: null,
            placement: "HERO",
          }}
          initialPromoId={null}
          saving={false}
          onCancel={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    const headlineInput = Array.from(host.querySelectorAll("input")).find((inp) =>
      inp.closest("label")?.textContent?.includes("العنوان الرئيسي على البنر"),
    ) as HTMLInputElement;
    expect(headlineInput.value).toBe("ملازم السادس الإعدادي للموسم الجديد");
    expect(host.textContent).toContain("2400×960");

    // 2) تبديل دقة المتجر إلى القياسية يحدث أبعاد المعاينة إلى 1600×640
    const stdResBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "قياسي",
    ) as HTMLButtonElement;
    await act(async () => {
      stdResBtn.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.textContent).toContain("1600×640");

    // 3) تصدير حزمة الحملة الكاملة (5 مقاسات) + التعافي السليم عند حدوث خطأ في التصدير
    const packBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تصدير حزمة الحملة الكاملة"),
    ) as HTMLButtonElement;
    await act(async () => {
      packBtn.click();
      await Promise.resolve();
    });
    expect(mocks.renderHighResBannerExport).toHaveBeenCalledTimes(5);
    expect(packBtn.disabled).toBe(false);

    mocks.renderHighResBannerExport.mockRejectedValueOnce(new Error("فشل تجريبي في الذاكرة"));
    await act(async () => {
      packBtn.click();
      await Promise.resolve();
    });
    expect(mocks.notifyErr).toHaveBeenCalled();
    expect(packBtn.disabled).toBe(false);

    // 4) اختبار وضع إنشاء جديد وتجميع شريحتين مختلفتين في الكاروسيل
    await act(async () => {
      root.render(
        <BannerStudioComposer
          editingBanner={null}
          initialPromoId={null}
          saving={false}
          onCancel={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    const stageBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تثبيت كشريحة وإضافة أخرى"),
    ) as HTMLButtonElement;
    act(() => {
      stageBtn.click();
    });
    // قبل تغيير التصميم لا تضاعف الشريحة المثبتة نفسها
    expect(host.textContent).toContain("نشر البنر في المتجر الآن");

    // تفعيل وصفة الكولاج الورقي التحريري ينتج تصميماً ثانياً فيتحول النشر إلى كاروسيل (2 شرائح)
    const collageRecipeBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "كولاج ورقي تحريري",
    ) as HTMLButtonElement;
    await act(async () => {
      collageRecipeBtn.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(host.textContent).toContain("نشر الكاروسيل (2 شرائح)");

    const publishCarouselBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("نشر الكاروسيل (2 شرائح)"),
    ) as HTMLButtonElement;
    act(() => {
      publishCarouselBtn.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]?.images).toHaveLength(2);
    expect(onSubmit.mock.calls[0]?.[0]?.mobileImageUrl).toBeNull();

    clickSpy.mockRestore();
    createObjSpy.mockRestore();
    revokeObjSpy.mockRestore();
  });
});
