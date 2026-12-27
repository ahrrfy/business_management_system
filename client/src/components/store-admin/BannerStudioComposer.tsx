/**
 * BannerStudioComposer — مساحة العمل الاحترافية الموحدة لتصميم ونشر البنرات الإعلانية والحملات الذكية.
 *
 * المبادئ الحاكمة (بأسلوب الوكالات العالمية وmacOS Sequoia وتعليمات @[plugin:alarabiya-studio]):
 * 1. وكيل الاستراتيجية والصياغة التسويقية والترويجية:
 *    يحدد الجمهور المستهدف وجوهر المنفعة العملية والقناة الرسمية المعتمدة ويولد 5 زوايا إقناع إبداعية
 *    خالية من المبالغات والمصطلحات الطباعية الداخلية، مع حراسة دفاتر التلوين وأمانة الأرقام 100%.
 * 2. وكيل الإخراج البصري وفحص الجودة العالمية:
 *    يوائم اللوحة اللونية ومصدر الإضاءة الأحادي بعمق ميدان ضحل وزاوية الكاميرا (بما فيها Top-Down للسلك العلوي
 *    ونظام الكولاج الورقي التحريري الخالي من التدرجات)، ويفحص التصميم حياً وفق 6 معايير عالمية مع معالجة فورية.
 * 3. إنتاج وتصدير متعدد المنصات فائق الدقة:
 *    ينتج بنرات المتجر بدقة ريتنا، ويصدر حزم الإعلانات التسويقية (3200×1280 · 3000×1000 · 2160×2160 · 1080×1920 · 2560×1440).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Aperture,
  Camera,
  CheckCircle2,
  ChevronDown,
  Compass,
  Crown,
  Download,
  Eye,
  EyeOff,
  Grid3x3,
  Laptop,
  Layers,
  Loader2,
  Megaphone,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Target,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import {
  BANNER_CAMPAIGN_GOALS,
  BANNER_CREATIVE_LENSES,
  BANNER_EXPORT_FORMATS,
  BANNER_STUDIO_PRESETS,
  BANNER_STUDIO_PRESET_IDS,
  buildMarketingStrategistPlan,
  checkBannerCopyAndAspectFit,
  DEFAULT_BANNER_SCENE_MODEL,
  orchestrateVisualArtDirection,
  validateBannerMarketingCopy,
  type BannerCampaignGoal,
  type BannerCompositionStyle,
  type BannerCopySourceFacts,
  type BannerCopyVariant,
  type BannerCreativeEffect,
  type BannerExportFormatId,
  type BannerLightingMode,
  type BannerStudioPresetId,
  type BannerStudioProductPreview,
  type MarketingStrategistBrief,
  type StudioBannerPlacement,
  type VisualArtDirectorRecommendation,
} from "@shared/imageStudio/bannerStudioContract";
import {
  composeStudioBannerPair,
  renderHighResBannerExport,
  type ComposedBannerPair,
  type StoreBannerResolutionMode,
  type StudioVisualRenderMode,
} from "@/lib/imageStudio/bannerCanvasCompositor";
import {
  BannerSubjectPicker,
  inferSubjectStateFromBanner,
  type BannerSubjectState,
} from "@/components/store-admin/BannerSubjectPicker";
import {
  applyVisualDirectorRecipe,
  autoRemediateBannerAuditIssues,
  buildClientFallbackFacts,
  orchestrateBannerStudioDualAgents,
  resolveSubjectTargetKind,
  triggerRenderedBannerDownload,
} from "@/components/store-admin/bannerStudioAgentsHelper";

export type BannerPlacementOption = "HERO" | "INLINE" | "SIDE";

export interface StoredBannerSlide {
  url: string;
  mobileUrl?: string | null;
  title?: string | null;
  subtitle?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  isActive?: boolean;
  sortOrder?: number;
}

export interface EditableBannerRecord {
  id: number;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  mobileImageUrl: string | null;
  images: unknown;
  ctaLabel: string | null;
  ctaUrl: string | null;
  sortOrder: number | null;
  isActive: boolean | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  placement: string | null;
  renderMode?: string | null;
  focusX?: number | null;
  focusY?: number | null;
  linkedPromoInactive?: boolean;
}

export interface BannerSavePayload {
  id?: number;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  mobileImageUrl: string | null;
  images: StoredBannerSlide[];
  ctaLabel: string | null;
  ctaUrl: string | null;
  sortOrder: number;
  isActive: boolean;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  placement: BannerPlacementOption;
  renderMode: "SMART_CROP" | "PRESERVE_FULL" | "LAYERED";
  focusX: number;
  focusY: number;
}

export interface BannerStudioComposerProps {
  editingBanner: EditableBannerRecord | null;
  initialPromoId: number | null;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (payload: BannerSavePayload) => void;
}

const DEFAULT_COPY: BannerCopyVariant = {
  eyebrow: "متجر المكتبة العربية",
  headline: "اختر منتجاً أو قسماً لإخراج بنره الإعلاني فوراً",
  subtitle: "سحب فوري لصور الأصناف وأسعارها الفعلية مع حراسة تامة لملامح المنتج والنص",
  ctaLabel: "تسوق الآن",
  priceBadge: null,
};

const LIGHTING_OPTIONS: Array<{ id: BannerLightingMode; labelAr: string }> = [
  { id: "STUDIO_SOFTBOX", labelAr: "إضاءة مصدر واحد ناعمة" },
  { id: "DRAMATIC_SPOTLIGHT", labelAr: "تركيز مسرحي علوي" },
  { id: "GOLDEN_SUNBEAM", labelAr: "ضوء نهاري دافئ" },
  { id: "NEON_RIM_GLOW", labelAr: "فصل حواف استوديو" },
];

const COMPOSITION_OPTIONS: Array<{ id: BannerCompositionStyle; labelAr: string }> = [
  { id: "HERO_ENSEMBLE", labelAr: "تكتيل بانورامي (قوس 3D)" },
  { id: "PODIUM_SHOWCASE", labelAr: "منصة عرض بطل (85mm)" },
  { id: "TOP_DOWN_FLATLAY", labelAr: "تصوير علوي عمودي (سلك علوي)" },
  { id: "DYNAMIC_CASCADE", labelAr: "تدرج عائم متوازن" },
  { id: "CLEAN_GRID", labelAr: "شبكة Bento منظمة" },
];

const SCALE_OPTIONS: Array<{ value: number; labelAr: string }> = [
  { value: 1.0, labelAr: "متوازن" },
  { value: 1.1, labelAr: "بارز وواضح" },
  { value: 1.18, labelAr: "مكبر تسويقياً" },
];

const EFFECT_OPTIONS: Array<{ id: BannerCreativeEffect; labelAr: string }> = [
  { id: "BRAND_LOGO", labelAr: "شعار المكتبة الرسمي" },
  { id: "CONTACT_STRIP", labelAr: "شريط التواصل الرسمي" },
  { id: "PODIUM_3D", labelAr: "منصة عرض نحيفة" },
  { id: "LIGHT_RAYS", labelAr: "عمق ضوء نهاري" },
  { id: "PROMO_SEAL", labelAr: "كبسولة سعر موثقة" },
  { id: "GLASS_CARD", labelAr: "لوح نص زجاجي" },
  { id: "COLLAGE_BW", labelAr: "قصاصة أبيض وأسود (كولاج)" },
];

function parseStoredSlides(banner: EditableBannerRecord | null): StoredBannerSlide[] {
  if (!banner) return [];
  if (Array.isArray(banner.images)) {
    const valid = (banner.images as StoredBannerSlide[]).filter((s) => s && typeof s.url === "string" && s.url);
    if (valid.length > 0) return valid;
  }
  return banner.imageUrl
    ? [{ url: banner.imageUrl, mobileUrl: banner.mobileImageUrl, ctaUrl: banner.ctaUrl, isActive: true, sortOrder: 0 }]
    : [];
}

export function BannerStudioComposer({
  editingBanner,
  initialPromoId,
  saving,
  onCancel,
  onSubmit,
}: BannerStudioComposerProps) {
  const initialSlides = useMemo(() => parseStoredSlides(editingBanner), [editingBanner]);
  const hasStoredCreative = initialSlides.length > 0;

  const [subject, setSubject] = useState<BannerSubjectState>(() => {
    if (initialPromoId) {
      return {
        mode: "PROMOTION",
        products: [],
        categoryId: null,
        promotionId: initialPromoId,
        specialTarget: "NONE",
        ctaUrl: `/store?promo=${initialPromoId}`,
      };
    }
    if (editingBanner) {
      return inferSubjectStateFromBanner({
        ctaUrl: editingBanner.ctaUrl ?? (initialSlides.length === 1 ? (initialSlides[0]?.ctaUrl ?? null) : null),
        hasUploadedImages: hasStoredCreative,
      });
    }
    return { mode: "PRODUCTS", products: [], categoryId: null, promotionId: null, specialTarget: "NONE", ctaUrl: "/store" };
  });

  const [campaignSlides, setCampaignSlides] = useState<StoredBannerSlide[]>([]);
  const [placement, setPlacement] = useState<BannerPlacementOption>(
    (editingBanner?.placement as BannerPlacementOption) ?? "HERO",
  );
  const [presetId, setPresetId] = useState<BannerStudioPresetId>("CLEAN_MINIMAL_APPLE");
  const [presetLockedByUser, setPresetLockedByUser] = useState(false);

  const [campaignGoalOverride, setCampaignGoalOverride] = useState<BannerCampaignGoal | null>(null);
  const [marketingDirective, setMarketingDirective] = useState("");
  const [serverMarketingAgent, setServerMarketingAgent] = useState<MarketingStrategistBrief | null>(null);
  const [serverVisualAgent, setServerVisualAgent] = useState<VisualArtDirectorRecommendation | null>(null);

  const [visualMode, setVisualMode] = useState<StudioVisualRenderMode>("LOCAL_STUDIO");
  const [storeResolutionMode, setStoreResolutionMode] = useState<StoreBannerResolutionMode>("RETINA_HD");
  const [lightingMode, setLightingMode] = useState<BannerLightingMode>("STUDIO_SOFTBOX");
  const [compositionStyle, setCompositionStyle] = useState<BannerCompositionStyle>("HERO_ENSEMBLE");
  const [productScale, setProductScale] = useState<number>(1.1);
  const [effects, setEffects] = useState<BannerCreativeEffect[]>([]);

  const [sceneHint, setSceneHint] = useState("");
  const [previewViewport, setPreviewViewport] = useState<"DESKTOP" | "MOBILE">("DESKTOP");
  const [showSafeZoneGuide, setShowSafeZoneGuide] = useState(false);
  const [uploadedDims, setUploadedDims] = useState<{ width: number; height: number } | null>(null);

  const [exportFormatId, setExportFormatId] = useState<BannerExportFormatId>("STORE_HERO_UHD");
  const [exportMime, setExportMime] = useState<"image/png" | "image/webp">("image/png");
  const [exportingState, setExportingState] = useState<"IDLE" | "SINGLE" | "PACK">("IDLE");

  const [natureLabelAr, setNatureLabelAr] = useState<string | null>(null);
  const [facts, setFacts] = useState<BannerCopySourceFacts | null>(null);
  const [variants, setVariants] = useState<BannerCopyVariant[]>([]);
  const [pulledProducts, setPulledProducts] = useState<BannerStudioProductPreview[]>([]);
  const [extraMergedProducts, setExtraMergedProducts] = useState<BannerStudioProductPreview[]>([]);
  const [orderedProductIds, setOrderedProductIds] = useState<number[]>([]);
  const [excludedProductIds, setExcludedProductIds] = useState<number[]>([]);
  const [showAddProductPicker, setShowAddProductPicker] = useState(false);
  const [extraSearchQuery, setExtraSearchQuery] = useState("");

  const [copy, setCopy] = useState<BannerCopyVariant>(() =>
    editingBanner
      ? {
          eyebrow: "متجر المكتبة العربية",
          headline: editingBanner.title,
          subtitle: editingBanner.subtitle ?? "",
          ctaLabel: editingBanner.ctaLabel || "تسوق الآن",
          priceBadge: null,
        }
      : DEFAULT_COPY,
  );
  const [aiSceneDataUrl, setAiSceneDataUrl] = useState<string | null>(null);
  const [aiSceneMode, setAiSceneMode] = useState<"FULL_SCENE" | "STAGE_BACKDROP" | null>(null);
  const [aiSceneProductKey, setAiSceneProductKey] = useState<string>("");
  const [composed, setComposed] = useState<ComposedBannerPair | null>(null);
  const [composedSnapshotKey, setComposedSnapshotKey] = useState<string>("");
  const [composing, setComposing] = useState(false);

  const [uploadedDesktop, setUploadedDesktop] = useState<ImageItem[]>(() =>
    initialSlides.map((s, idx) => ({ id: `s-${idx}`, dataUrl: s.url, isPrimary: idx === 0 })),
  );
  const [uploadedMobile, setUploadedMobile] = useState<ImageItem[]>(() => {
    const initialMob =
      editingBanner?.mobileImageUrl ?? (initialSlides.length === 1 ? (initialSlides[0]?.mobileUrl ?? null) : null);
    return initialMob ? [{ id: "mob", dataUrl: initialMob, isPrimary: true }] : [];
  });
  const [sortOrder, setSortOrder] = useState(String(editingBanner?.sortOrder ?? 0));
  const [effectiveFrom, setEffectiveFrom] = useState(editingBanner?.effectiveFrom ?? "");
  const [effectiveTo, setEffectiveTo] = useState(editingBanner?.effectiveTo ?? "");
  const [isActive, setIsActive] = useState(editingBanner ? Boolean(editingBanner.isActive) : true);

  const aiConfigQ = trpc.imageStudio.aiConfig.useQuery();
  const extraProductsQ = trpc.storeAdmin.banners.products.useQuery(
    {
      q: extraSearchQuery.trim() || undefined,
      categoryId: subject.mode === "CATEGORY" && subject.categoryId ? subject.categoryId : undefined,
      limit: 10,
    },
    { enabled: showAddProductPicker && subject.mode !== "UPLOAD" },
  );

  const studioPlacement: StudioBannerPlacement = placement === "INLINE" ? "INLINE" : "HERO";

  const presetLockRef = useRef(presetLockedByUser);
  presetLockRef.current = presetLockedByUser;
  const campaignGoalRef = useRef(campaignGoalOverride);
  campaignGoalRef.current = campaignGoalOverride;
  const directiveRef = useRef(marketingDirective);
  directiveRef.current = marketingDirective;
  const studioPlacementRef = useRef(studioPlacement);
  studioPlacementRef.current = studioPlacement;

  const generateCopyM = trpc.storeAdmin.banners.generateCopy.useMutation({
    onError: (err) => notify.err(err),
  });

  const generateSceneM = trpc.storeAdmin.banners.generateImage.useMutation({
    onError: (err) => notify.err(err),
  });

  const subjectSignature = useMemo(() => {
    if (subject.mode === "UPLOAD") return "";
    if (subject.mode === "PRODUCTS") {
      const ids = subject.products.map((p) => p.productId).join(",");
      return ids ? `PRODUCTS:${ids}` : "";
    }
    if (subject.mode === "CATEGORY") return subject.categoryId ? `CATEGORY:${subject.categoryId}` : "";
    if (subject.specialTarget === "DEALS") return "DEALS:ALL";
    if (subject.specialTarget === "QUOTE") return "QUOTE:ALL";
    return subject.promotionId ? `PROMOTION:${subject.promotionId}` : "";
  }, [subject.mode, subject.products, subject.categoryId, subject.promotionId, subject.specialTarget]);

  const latestSubjectSigRef = useRef(subjectSignature);
  latestSubjectSigRef.current = subjectSignature;
  const copyReqSeqRef = useRef(0);
  const sceneReqSeqRef = useRef(0);
  const initialEditSigRef = useRef<string | null>(editingBanner ? subjectSignature : null);

  function applyVisualRecipeToState(rec: VisualArtDirectorRecommendation, lockByUser = false) {
    const applied = applyVisualDirectorRecipe(rec);
    setPresetId(applied.presetId);
    setLightingMode(applied.lightingMode);
    setCompositionStyle(applied.compositionStyle);
    setProductScale(applied.productScale);
    setEffects(applied.effects);
    if (lockByUser) setPresetLockedByUser(true);
  }

  function requestAgentCopyGeneration(options?: {
    isInitialEditFetch?: boolean;
    overrideGoal?: BannerCampaignGoal | null;
    overrideDirective?: string;
  }) {
    if (!subjectSignature) return;
    const reqId = ++copyReqSeqRef.current;
    const reqSig = subjectSignature;
    const targetKind = resolveSubjectTargetKind(subject);
    const goalToSend = options?.overrideGoal !== undefined ? options.overrideGoal : campaignGoalRef.current;
    const directiveToSend =
      (options?.overrideDirective !== undefined ? options.overrideDirective : directiveRef.current).trim() || null;

    void generateCopyM
      .mutateAsync({
        targetKind,
        promotionId: targetKind === "PROMOTION" ? subject.promotionId : null,
        categoryId: targetKind === "CATEGORY" ? subject.categoryId : null,
        productIds: targetKind === "PRODUCTS" ? subject.products.map((p) => p.productId) : undefined,
        campaignGoal: goalToSend,
        marketingDirective: directiveToSend,
        placement: studioPlacementRef.current,
      })
      .then((res) => {
        if (reqId !== copyReqSeqRef.current || reqSig !== latestSubjectSigRef.current) {
          return;
        }
        setFacts(res.facts);
        setNatureLabelAr(res.natureLabelAr);
        setVariants(res.variants);
        setServerMarketingAgent(res.marketingAgent ?? null);
        setServerVisualAgent(res.visualAgent ?? null);
        setPulledProducts(res.products);
        setOrderedProductIds((prev) => (prev.length > 0 ? prev : res.products.map((p) => p.productId)));
        setExcludedProductIds([]);

        if (!presetLockRef.current && res.visualAgent) {
          applyVisualRecipeToState(res.visualAgent, false);
        } else if (!presetLockRef.current) {
          setPresetId(res.recommendedPresetId);
          if (res.recommendedPresetId === "AL_ARABIYA_SIGNATURE") {
            setEffects((prev) => Array.from(new Set<BannerCreativeEffect>([...prev, "BRAND_LOGO", "CONTACT_STRIP"])));
          } else if (res.recommendedPresetId === "EDITORIAL_COLLAGE") {
            setEffects((prev) => Array.from(new Set<BannerCreativeEffect>([...prev, "BRAND_LOGO", "CONTACT_STRIP"])));
          }
        }

        if (!options?.isInitialEditFetch) {
          const nextVariants = res.marketingAgent?.variants ?? res.variants;
          if (nextVariants[0]) setCopy(nextVariants[0]);
          if (res.facts.ctaUrl) {
            setSubject((prev) =>
              prev.ctaUrl === res.facts.ctaUrl ? prev : { ...prev, ctaUrl: res.facts.ctaUrl },
            );
          }
        }
        if (res.facts.effectiveTo) {
          setEffectiveTo((prev) => prev || res.facts.effectiveTo || "");
        }
      })
      .catch(() => {
        /* onError handles toast */
      });
  }

  // منع بقاء أي مشهد قديم عند تغيير الفئة أو المنتجات أو العرض الترويجي، وتجاهل الردود المتأخرة، وحفظ نص البنر المحرر عند الفتح الأولي
  useEffect(() => {
    if (!subjectSignature) {
      copyReqSeqRef.current += 1;
      sceneReqSeqRef.current += 1;
      setFacts(null);
      setServerMarketingAgent(null);
      setServerVisualAgent(null);
      setPulledProducts([]);
      return;
    }
    const isInitialEditFetch =
      initialEditSigRef.current !== null && initialEditSigRef.current === subjectSignature;
    if (!isInitialEditFetch) {
      initialEditSigRef.current = null;
    }

    sceneReqSeqRef.current += 1;
    setAiSceneDataUrl(null);
    setAiSceneMode(null);
    setAiSceneProductKey("");
    setExtraMergedProducts([]);
    setOrderedProductIds([]);
    setExcludedProductIds([]);
    setServerMarketingAgent(null);
    setServerVisualAgent(null);
    if (visualMode === "AI_FULL_SCENE") {
      setVisualMode("HYBRID_STAGE");
    }

    const timer = window.setTimeout(() => {
      requestAgentCopyGeneration({ isInitialEditFetch });
    }, 180);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subjectSignature]);

  useEffect(() => {
    setExportFormatId((prev) => {
      if (placement === "INLINE" && prev === "STORE_HERO_UHD") return "STORE_INLINE_UHD";
      if (placement !== "INLINE" && prev === "STORE_INLINE_UHD") return "STORE_HERO_UHD";
      return prev;
    });
  }, [placement]);

  const combinedCandidateProducts = useMemo(() => {
    const base =
      pulledProducts.length > 0
        ? pulledProducts
        : subject.products.map((p) => ({
            productId: p.productId,
            name: p.name,
            categoryId: null,
            categoryName: p.categoryName ?? null,
            brand: null,
            priceText: p.priceText ?? null,
            imageUrl: p.imageUrl ?? null,
          }));
    const map = new Map<number, BannerStudioProductPreview>();
    for (const item of [...base, ...extraMergedProducts]) {
      if (!map.has(item.productId)) map.set(item.productId, item);
    }
    const ordered: BannerStudioProductPreview[] = [];
    for (const id of orderedProductIds) {
      const found = map.get(id);
      if (found) {
        ordered.push(found);
        map.delete(id);
      }
    }
    for (const rest of Array.from(map.values())) ordered.push(rest);
    return ordered.slice(0, 6);
  }, [pulledProducts, subject.products, extraMergedProducts, orderedProductIds]);

  const activeProductItems = useMemo(
    () => combinedCandidateProducts.filter((p) => !excludedProductIds.includes(p.productId)).slice(0, 5),
    [combinedCandidateProducts, excludedProductIds],
  );
  const activeProductItemsRef = useRef(activeProductItems);
  activeProductItemsRef.current = activeProductItems;

  const activeProductImageUrls = useMemo(
    () =>
      activeProductItems
        .map((p) => p.imageUrl)
        .filter((u): u is string => Boolean(u))
        .slice(0, 5),
    [activeProductItems],
  );

  function promoteProductToHero(productId: number) {
    setExcludedProductIds((prev) => prev.filter((id) => id !== productId));
    setOrderedProductIds(() => {
      const currentIds = combinedCandidateProducts.map((p) => p.productId);
      return [productId, ...currentIds.filter((id) => id !== productId)];
    });
  }

  function addExtraProductToEnsemble(prod: BannerStudioProductPreview) {
    setExcludedProductIds((prev) => prev.filter((id) => id !== prod.productId));
    setExtraMergedProducts((prev) =>
      prev.some((p) => p.productId === prod.productId) ? prev : [...prev, prod].slice(0, 5),
    );
    setOrderedProductIds((prev) => {
      const baseIds = prev.length > 0 ? prev : combinedCandidateProducts.map((p) => p.productId);
      return baseIds.includes(prod.productId) ? baseIds : [...baseIds, prod.productId];
    });
  }

  function toggleCreativeEffect(effect: BannerCreativeEffect) {
    setEffects((prev) => (prev.includes(effect) ? prev.filter((e) => e !== effect) : [...prev, effect]));
  }

  const activeProductKey = useMemo(
    () => activeProductItems.map((p) => p.productId).slice(0, 5).join(","),
    [activeProductItems],
  );

  useEffect(() => {
    if (aiSceneMode === "FULL_SCENE" && aiSceneProductKey !== activeProductKey) {
      sceneReqSeqRef.current += 1;
      setAiSceneDataUrl(null);
      setAiSceneMode(null);
      setAiSceneProductKey("");
    }
  }, [activeProductKey, aiSceneMode, aiSceneProductKey]);

  const expectedSceneMode =
    visualMode === "AI_FULL_SCENE"
      ? "FULL_SCENE"
      : visualMode === "HYBRID_STAGE"
        ? "STAGE_BACKDROP"
        : null;
  const effectiveVisualMode: StudioVisualRenderMode =
    expectedSceneMode &&
    aiSceneDataUrl &&
    aiSceneMode === expectedSceneMode &&
    (expectedSceneMode !== "FULL_SCENE" || aiSceneProductKey === activeProductKey)
      ? visualMode
      : "LOCAL_STUDIO";

  const compositionSnapshotKey = useMemo(
    () =>
      JSON.stringify([
        presetId,
        studioPlacement,
        storeResolutionMode,
        effectiveVisualMode,
        effectiveVisualMode !== "LOCAL_STUDIO" ? aiSceneDataUrl : null,
        activeProductImageUrls,
        lightingMode,
        compositionStyle,
        productScale,
        effects,
        copy,
      ]),
    [
      presetId,
      studioPlacement,
      storeResolutionMode,
      effectiveVisualMode,
      aiSceneDataUrl,
      activeProductImageUrls,
      lightingMode,
      compositionStyle,
      productScale,
      effects,
      copy,
    ],
  );

  const isCompositionFresh =
    Boolean(composed?.desktopDataUrl && composed?.mobileDataUrl) &&
    composedSnapshotKey === compositionSnapshotKey &&
    !composing &&
    !generateCopyM.isPending;

  useEffect(() => {
    if (subject.mode === "UPLOAD") return;
    let cancelled = false;
    setComposing(true);
    const targetSnapshotKey = compositionSnapshotKey;

    const timer = window.setTimeout(() => {
      void composeStudioBannerPair({
        presetId,
        placement: studioPlacement,
        storeResolutionMode,
        visualMode: effectiveVisualMode,
        sceneDataUrl: effectiveVisualMode !== "LOCAL_STUDIO" ? aiSceneDataUrl : null,
        productImageUrls: activeProductImageUrls,
        lightingMode,
        compositionStyle,
        productScale,
        effects,
        showContactStrip: effects.includes("CONTACT_STRIP"),
        showBrandLogo: effects.includes("BRAND_LOGO"),
        copy,
      })
        .then((pair) => {
          if (!cancelled) {
            setComposed(pair);
            setComposedSnapshotKey(targetSnapshotKey);
          }
        })
        .finally(() => {
          if (!cancelled) setComposing(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    subject.mode,
    compositionSnapshotKey,
    presetId,
    studioPlacement,
    storeResolutionMode,
    effectiveVisualMode,
    aiSceneDataUrl,
    activeProductImageUrls,
    lightingMode,
    compositionStyle,
    productScale,
    effects,
    copy,
  ]);

  const preFetchGuardFacts = useMemo<BannerCopySourceFacts>(() => {
    return buildClientFallbackFacts(subject, activeProductItems);
  }, [subject, activeProductItems]);

  const copyCheck = useMemo(() => {
    return validateBannerMarketingCopy(copy, facts ?? preFetchGuardFacts);
  }, [copy, facts, preFetchGuardFacts]);

  const activeUploadUrl =
    (previewViewport === "MOBILE" ? (uploadedMobile[0]?.dataUrl ?? uploadedMobile[0]?.url) : null) ??
    uploadedDesktop[0]?.dataUrl ??
    uploadedDesktop[0]?.url ??
    null;

  const fitWarnings = useMemo(() => {
    const base = checkBannerCopyAndAspectFit({
      placement: studioPlacement,
      viewport: previewViewport,
      copy,
      uploadedDimensions: subject.mode === "UPLOAD" && activeUploadUrl ? uploadedDims : null,
    });
    if (subject.mode !== "UPLOAD" && composed?.quality.copyTruncated && base.length === 0) {
      return ["طول النص الحالي أدى لاختصار جزء من الكلمات داخل مساحة البنر؛ اختصر العنوان أو الوصف لظهور كامل."];
    }
    return base;
  }, [studioPlacement, previewViewport, copy, subject.mode, activeUploadUrl, uploadedDims, composed?.quality.copyTruncated]);

  const dualAgents = useMemo(
    () =>
      orchestrateBannerStudioDualAgents({
        facts,
        subject,
        activeProducts: activeProductItems,
        campaignGoalOverride,
        marketingDirective,
        placement: studioPlacement,
        presetId,
        compositionStyle,
        effects,
        copy,
        copyValidationOk: copyCheck.ok,
        copyTruncated: Boolean(composed?.quality.copyTruncated),
        fitWarningsCount: fitWarnings.length,
        pixelFidelityGuaranteed: composed?.quality.pixelFidelityGuaranteed ?? effectiveVisualMode !== "AI_FULL_SCENE",
        serverMarketingAgent,
        serverVisualAgent,
      }),
    [
      facts,
      subject,
      activeProductItems,
      campaignGoalOverride,
      marketingDirective,
      studioPlacement,
      presetId,
      compositionStyle,
      effects,
      copy,
      copyCheck.ok,
      composed?.quality.copyTruncated,
      composed?.quality.pixelFidelityGuaranteed,
      fitWarnings.length,
      effectiveVisualMode,
      serverMarketingAgent,
      serverVisualAgent,
    ],
  );

  const displayVariants = useMemo(
    () => (dualAgents.marketingAgent.variants.length > 0 ? dualAgents.marketingAgent.variants : variants),
    [dualAgents.marketingAgent.variants, variants],
  );

  function handleSelectCampaignGoal(nextGoal: BannerCampaignGoal | null) {
    setCampaignGoalOverride(nextGoal);
    const effectiveFacts = facts ?? buildClientFallbackFacts(subject, activeProductItems);
    const immediatePlan = buildMarketingStrategistPlan(effectiveFacts, {
      campaignGoal: nextGoal,
      marketingDirective: marketingDirective.trim() || null,
    });
    const currentLensIdx = Math.max(
      0,
      immediatePlan.variants.findIndex((v) => v.lensId && v.lensId === copy.lensId),
    );
    const chosenVariant = immediatePlan.variants[currentLensIdx] ?? immediatePlan.variants[0];
    if (chosenVariant) {
      setCopy(chosenVariant);
    }
    if (!presetLockedByUser) {
      const immediateVisual = orchestrateVisualArtDirection({
        facts: effectiveFacts,
        productNames: activeProductItems.map((p) => p.name),
        productCount: activeProductItems.length || effectiveFacts.itemCount || 1,
        campaignGoal: immediatePlan.campaignGoal,
        placement: studioPlacement,
      });
      applyVisualRecipeToState(immediateVisual, false);
    }
    if (subjectSignature && aiConfigQ.data?.aiAvailable) {
      requestAgentCopyGeneration({ overrideGoal: nextGoal });
    }
  }

  function handleApplyDirectiveToCopy() {
    const chosenVariant =
      displayVariants.find((v) => v.lensId && v.lensId === copy.lensId) ?? displayVariants[0];
    if (chosenVariant) {
      setCopy(chosenVariant);
    }
    if (subjectSignature && aiConfigQ.data?.aiAvailable) {
      requestAgentCopyGeneration({ overrideDirective: marketingDirective });
    } else {
      notify.ok("طبق وكيل الصياغة التسويقية التوجيه على العدسات الإبداعية الخمس");
    }
  }

  function handleAutoRemediateAudit() {
    const fixed = autoRemediateBannerAuditIssues({
      presetId,
      visualMode,
      lightingMode,
      compositionStyle,
      effects,
      copy,
      placement: studioPlacement,
      viewport: previewViewport,
      effectiveFacts: dualAgents.effectiveFacts,
      resolvedGoal: dualAgents.resolvedGoal,
      marketingAgent: dualAgents.marketingAgent,
      visualAgent: dualAgents.visualAgent,
      subjectText: dualAgents.subjectText,
      pixelFidelityGuaranteed:
        composed?.quality.pixelFidelityGuaranteed ?? effectiveVisualMode !== "AI_FULL_SCENE",
      copyTruncated: Boolean(composed?.quality.copyTruncated),
    });
    setPresetId(fixed.presetId);
    setVisualMode(fixed.visualMode);
    setLightingMode(fixed.lightingMode);
    setCompositionStyle(fixed.compositionStyle);
    setEffects(fixed.effects);
    setCopy(fixed.copy);
    if (fixed.appliedFixesAr.length > 0) {
      notify.ok(`عالج الوكيل البصري ${fixed.appliedFixesAr.length} ملاحظات: ${fixed.appliedFixesAr[0]}`);
    }
  }

  async function handleExportSingleFormat() {
    if (!copyCheck.ok) {
      notify.err("عالج تنبيه حارس أمانة المنتج والنص أولاً قبل تصدير البنر الإعلاني.");
      return;
    }
    setExportingState("SINGLE");
    try {
      const safeCopy = copyCheck.sanitized;
      const exported = await renderHighResBannerExport({
        formatId: exportFormatId,
        mimeType: exportMime,
        presetId,
        placement: studioPlacement,
        visualMode: effectiveVisualMode,
        sceneDataUrl: effectiveVisualMode !== "LOCAL_STUDIO" ? aiSceneDataUrl : null,
        productImageUrls: activeProductImageUrls,
        lightingMode,
        compositionStyle,
        productScale,
        effects,
        showContactStrip: effects.includes("CONTACT_STRIP"),
        showBrandLogo: effects.includes("BRAND_LOGO"),
        copy: safeCopy,
      });
      triggerRenderedBannerDownload(exported);
      notify.ok(`تم تصدير البنر الإعلاني فائق الدقة (${exported.width}×${exported.height}) بنجاح`);
    } catch (err) {
      notify.err(err);
    } finally {
      setExportingState("IDLE");
    }
  }

  async function handleExportCampaignPack() {
    if (!copyCheck.ok) {
      notify.err("عالج تنبيه حارس أمانة المنتج والنص أولاً قبل تصدير حزمة الحملة.");
      return;
    }
    setExportingState("PACK");
    try {
      const safeCopy = copyCheck.sanitized;
      for (const fmt of BANNER_EXPORT_FORMATS) {
        const exported = await renderHighResBannerExport({
          formatId: fmt.id,
          mimeType: exportMime,
          presetId,
          placement: studioPlacement,
          visualMode: effectiveVisualMode,
          sceneDataUrl: effectiveVisualMode !== "LOCAL_STUDIO" ? aiSceneDataUrl : null,
          productImageUrls: activeProductImageUrls,
          lightingMode,
          compositionStyle,
          productScale,
          effects,
          showContactStrip: effects.includes("CONTACT_STRIP"),
          showBrandLogo: effects.includes("BRAND_LOGO"),
          copy: safeCopy,
        });
        triggerRenderedBannerDownload(exported);
      }
      notify.ok(`تم تصدير حزمة الحملة التسويقية الكاملة (${BANNER_EXPORT_FORMATS.length} مقاسات عالية الدقة)`);
    } catch (err) {
      notify.err(err);
    } finally {
      setExportingState("IDLE");
    }
  }

  function restoreVerifiedCopy() {
    if (displayVariants[0]) {
      setCopy(displayVariants[0]);
      notify.ok("تمت استعادة الصياغة الموثقة المطابقة للمنتج وقاعدة البيانات");
    } else if (facts) {
      setCopy(copyCheck.sanitized);
    }
  }

  function stageCurrentSlideIntoTray() {
    if (!isCompositionFresh || !composed?.desktopDataUrl || !composed.mobileDataUrl) {
      notify.err("انتظر لحظة حتى تكتمل المعاينة الحالية للبنر قبل تثبيت الشريحة.");
      return;
    }
    if (!copyCheck.ok) {
      notify.err("حارس أمانة المنتج والنص منع تثبيت الشريحة: عالج تنبيه النص أولاً أو اضغط «استعادة الصياغة الموثقة».");
      return;
    }
    if (campaignSlides.length >= 12) {
      notify.err("الحد الأقصى لشرائح الحملة الواحدة في الاستوديو هو 12 شريحة.");
      return;
    }
    const safeCopy = copyCheck.sanitized;
    const nextSlide: StoredBannerSlide = {
      url: composed.desktopDataUrl,
      mobileUrl: composed.mobileDataUrl,
      title: safeCopy.headline.trim() || "شريحة ترويجية",
      subtitle: safeCopy.subtitle.trim() || null,
      ctaLabel: null,
      ctaUrl: subject.ctaUrl.trim() || "/store",
      isActive: true,
      sortOrder: campaignSlides.length,
    };
    setCampaignSlides((prev) => [...prev, nextSlide]);
    notify.ok("أضيفت الشريحة لحملة الكاروسيل — اختر منتجاً أو فئة أخرى لتصميم الشريحة التالية أو اضغط نشر");
  }

  function handlePublish() {
    const title = copy.headline.trim() || campaignSlides[0]?.title?.trim() || "";
    if (!title) {
      notify.err("يرجى كتابة عنوان البنر أولاً.");
      return;
    }

    if (subject.mode !== "UPLOAD" && Boolean(subjectSignature) && !facts) {
      notify.err("يرجى انتظار تحميل بيانات المنتج/العرض من الخادم قبل النشر لضمان مطابقة الأسعار والاسم.");
      return;
    }

    if (subject.mode !== "UPLOAD" && !copyCheck.ok) {
      notify.err("حارس أمانة المنتج والنص أوقف النشر لحماية المتجر من الهلوسة أو الأرقام غير الموثقة.");
      return;
    }

    if (subject.mode === "UPLOAD") {
      const firstDesktop = uploadedDesktop[0]?.dataUrl ?? uploadedDesktop[0]?.url ?? null;
      if (!firstDesktop) {
        notify.err("يرجى رفع صورة البنر أولاً أو التبديل إلى استوديو التصميم.");
        return;
      }
      const singleMob = uploadedMobile[0]?.dataUrl ?? uploadedMobile[0]?.url ?? null;
      onSubmit({
        ...(editingBanner ? { id: editingBanner.id } : {}),
        title,
        subtitle: copy.subtitle.trim() || null,
        imageUrl: firstDesktop,
        mobileImageUrl: uploadedDesktop.length <= 1 ? singleMob : null,
        images: uploadedDesktop
          .map((item, idx) => {
            const url = item.dataUrl || item.url || "";
            const prevMeta = initialSlides.find((s) => s.url === url);
            return {
              url,
              mobileUrl:
                uploadedDesktop.length === 1
                  ? null
                  : (prevMeta?.mobileUrl ?? null),
              title: prevMeta?.title ?? null,
              subtitle: prevMeta?.subtitle ?? null,
              ctaLabel: prevMeta?.ctaLabel ?? null,
              ctaUrl:
                uploadedDesktop.length === 1
                  ? (subject.ctaUrl.trim() || null)
                  : (prevMeta?.ctaUrl ?? (subject.ctaUrl.trim() || null)),
              effectiveFrom: prevMeta?.effectiveFrom ?? null,
              effectiveTo: prevMeta?.effectiveTo ?? null,
              isActive: prevMeta?.isActive !== false,
              sortOrder: idx,
            };
          })
          .filter((i) => i.url),
        ctaLabel: editingBanner?.ctaLabel ?? null,
        ctaUrl: subject.ctaUrl.trim() || null,
        sortOrder: Number(sortOrder) || 0,
        isActive,
        effectiveFrom: effectiveFrom || null,
        effectiveTo: effectiveTo || null,
        placement,
        renderMode:
          (editingBanner?.renderMode as "SMART_CROP" | "PRESERVE_FULL" | "LAYERED" | undefined) ??
          "PRESERVE_FULL",
        focusX: editingBanner?.focusX ?? 50,
        focusY: editingBanner?.focusY ?? 50,
      });
      return;
    }

    if (!isCompositionFresh && (campaignSlides.length === 0 || composing || generateCopyM.isPending)) {
      notify.err("انتظر لحظة حتى تكتمل المعاينة المحدثة للبنر.");
      return;
    }

    const safeCopy = copyCheck.sanitized;
    const currentStudioSlide: StoredBannerSlide | null =
      isCompositionFresh && composed
        ? {
            url: composed.desktopDataUrl,
            mobileUrl: composed.mobileDataUrl,
            title: safeCopy.headline.trim(),
            subtitle: safeCopy.subtitle.trim() || null,
            ctaLabel: null,
            ctaUrl: subject.ctaUrl.trim() || (editingBanner ? null : "/store"),
            isActive: true,
            sortOrder: campaignSlides.length,
          }
        : null;

    const finalSlides =
      campaignSlides.length > 0
        ? currentStudioSlide && !campaignSlides.some((s) => s.url === currentStudioSlide.url)
          ? [...campaignSlides, currentStudioSlide]
          : campaignSlides
        : currentStudioSlide
          ? [currentStudioSlide]
          : [];

    const first = finalSlides[0];
    if (!first) {
      notify.err("لا توجد شرائح جاهزة للنشر — انتظر اكتمال المعاينة أو ثبت شريحة أولاً.");
      return;
    }
    onSubmit({
      ...(editingBanner ? { id: editingBanner.id } : {}),
      title: first.title?.trim() || title,
      subtitle: first.subtitle ?? (safeCopy.subtitle.trim() || null),
      imageUrl: first.url,
      mobileImageUrl: finalSlides.length === 1 ? (first.mobileUrl ?? null) : null,
      images: finalSlides.map((s, idx) => ({
        ...s,
        mobileUrl: finalSlides.length === 1 ? null : s.mobileUrl,
        sortOrder: idx,
      })),
      ctaLabel: null,
      ctaUrl: first.ctaUrl ?? (subject.ctaUrl.trim() || (editingBanner ? null : "/store")),
      sortOrder: Number(sortOrder) || 0,
      isActive,
      effectiveFrom: effectiveFrom || null,
      effectiveTo: effectiveTo || null,
      placement,
      renderMode: "PRESERVE_FULL",
      focusX: 50,
      focusY: 50,
    });
  }

  const activeDimensions =
    previewViewport === "MOBILE"
      ? composed?.quality.mobileDimensions
      : composed?.quality.desktopDimensions;

  const willAppendCurrentSlide =
    Boolean(composed?.desktopDataUrl) &&
    !campaignSlides.some((s) => s.url === composed?.desktopDataUrl);
  const effectiveSlideCount =
    campaignSlides.length > 0
      ? campaignSlides.length + (willAppendCurrentSlide ? 1 : 0)
      : 1;

  return (
    <div className="rounded-2xl border border-border/80 bg-card/95 p-4 shadow-sm backdrop-blur-xl">
      <div className="mb-4 flex items-center justify-between gap-2 border-b border-border/80 pb-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-bold text-foreground">
            <Palette aria-hidden className="size-4 text-primary" />
            {editingBanner
              ? `تعديل البنر: ${editingBanner.title}`
              : "استوديو البنرات الذكي — الصياغة التسويقية والإخراج البصري"}
          </h3>
          <p className="text-xs text-muted-foreground">
            وكيلا الصياغة التسويقية والإخراج البصري بهوية المكتبة العربية: دمج حتى 5 منتجات بحراسة بكسلات 100% وتصدير إعلاني متعدد المنصات.
          </p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="إغلاق مساحة التصميم"
          className="flex size-8 items-center justify-center rounded-full border border-border/70 bg-muted/70 text-muted-foreground transition hover:bg-accent hover:text-foreground active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-7">
          {/* القسم 1: اختيار الهدف + دمج المنتجات وتحديد البطل */}
          <section className="space-y-2.5 rounded-xl border border-border/80 bg-muted/15 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-foreground">1. مادة الإعلان والمنتجات المدمجة</span>
              {generateCopyM.isPending && (
                <span role="status" className="inline-flex items-center gap-1 text-2xs font-semibold text-primary">
                  <Loader2 aria-hidden className="size-3 animate-spin" />
                  جار سحب صور الأصناف الموثقة وتشغيل الوكيلين…
                </span>
              )}
            </div>

            <BannerSubjectPicker value={subject} onChange={setSubject} />

            {subject.mode !== "UPLOAD" && (natureLabelAr || combinedCandidateProducts.length > 0) && (
              <div className="space-y-2 rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-bold text-[var(--sem-pos)]">
                    <Layers aria-hidden className="size-3.5 shrink-0" />
                    {natureLabelAr ? `التصنيف الإعلاني: ${natureLabelAr}` : "المنتجات المدمجة في التكوين الإعلاني"}
                  </span>
                  <button
                    type="button"
                    aria-expanded={showAddProductPicker}
                    onClick={() => setShowAddProductPicker((prev) => !prev)}
                    className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-card px-2.5 py-1 text-2xs font-bold text-primary transition hover:bg-primary/10 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Plus aria-hidden className="size-3" />
                    دمج صنف إضافي (<span className="tabular-nums">{activeProductItems.length}/5</span>)
                  </button>
                </div>

                {combinedCandidateProducts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {combinedCandidateProducts.map((p) => {
                      const active = !excludedProductIds.includes(p.productId);
                      const isHero = active && activeProductItems[0]?.productId === p.productId;
                      return (
                        <div
                          key={p.productId}
                          className={`flex items-center gap-1.5 rounded-xl border bg-card p-1.5 transition ${
                            isHero
                              ? "border-primary ring-2 ring-primary/35"
                              : active
                                ? "border-primary/40"
                                : "border-border opacity-45"
                          }`}
                        >
                          <div className="size-9 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-muted/30 p-0.5">
                            {p.imageUrl ? (
                              <img src={p.imageUrl} alt={p.name} className="size-full object-contain" />
                            ) : (
                              <span className="flex size-full items-center justify-center text-2xs font-bold">#</span>
                            )}
                          </div>
                          <div className="max-w-[120px] min-w-0">
                            <div className="truncate text-2xs font-bold text-foreground">{p.name}</div>
                            <div className="flex items-center gap-1 pt-0.5">
                              <button
                                type="button"
                                aria-pressed={isHero}
                                onClick={() => promoteProductToHero(p.productId)}
                                title="ترقية كمنتج بطل في صدارة المنتصف"
                                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                  isHero
                                    ? "bg-primary text-primary-foreground"
                                    : "bg-muted text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <Crown aria-hidden className="size-2.5" />
                                {isHero ? "البطل" : "اجعله البطل"}
                              </button>
                              <button
                                type="button"
                                aria-pressed={!active}
                                onClick={() =>
                                  setExcludedProductIds((prev) =>
                                    prev.includes(p.productId)
                                      ? prev.filter((id) => id !== p.productId)
                                      : [...prev, p.productId],
                                  )
                                }
                                aria-label={active ? `إخفاء ${p.name}` : `إظهار ${p.name}`}
                                title={active ? "إخفاء من البنر" : "إظهار في البنر"}
                                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {active ? <Eye aria-hidden className="size-3" /> : <EyeOff aria-hidden className="size-3" />}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {showAddProductPicker && (
                  <div className="space-y-2 rounded-lg border border-border/80 bg-card p-2">
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label="بحث عن منتج إضافي لدمجه في البنر"
                        value={extraSearchQuery}
                        onChange={(e) => setExtraSearchQuery(e.target.value)}
                        placeholder="ابحث عن منتج متوفر لدمجه مع المجموعة في البنر…"
                        className="h-8 flex-1 text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => setShowAddProductPicker(false)}
                        className="rounded-md px-2 py-1 text-2xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        إغلاق
                      </button>
                    </div>
                    <div className="grid max-h-36 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                      {(extraProductsQ.data ?? []).map((cand) => {
                        const alreadyIn = activeProductItems.some((a) => a.productId === cand.productId);
                        return (
                          <button
                            key={cand.productId}
                            type="button"
                            disabled={alreadyIn || activeProductItems.length >= 5}
                            onClick={() => addExtraProductToEnsemble(cand)}
                            className="flex items-center gap-2 rounded-lg border border-border/80 bg-muted/20 p-1.5 text-right text-2xs transition hover:bg-accent disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <div className="size-8 shrink-0 overflow-hidden rounded border border-border/80 bg-card p-0.5">
                              {cand.imageUrl && <img src={cand.imageUrl} alt="" className="size-full object-contain" />}
                            </div>
                            <span className="flex-1 truncate font-semibold text-foreground">{cand.name}</span>
                            <span className="shrink-0 text-2xs font-bold text-primary">
                              {alreadyIn ? "مدمج" : "+ دمج"}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {subject.mode !== "UPLOAD" ? (
            <>
              {/* الوكيل الأول: وكيل الاستراتيجية والصياغة التسويقية والترويجية */}
              <section
                aria-label="وكيل الاستراتيجية والصياغة التسويقية"
                className="space-y-3 rounded-xl border border-border/80 bg-muted/15 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                    <Megaphone aria-hidden className="size-4 text-primary" />
                    2. وكيل الاستراتيجية والصياغة التسويقية والترويجية
                  </span>
                  {subjectSignature && aiConfigQ.data?.aiAvailable && (
                    <button
                      type="button"
                      disabled={generateCopyM.isPending}
                      onClick={() => requestAgentCopyGeneration()}
                      className="inline-flex items-center gap-1 rounded-lg border border-border/80 bg-card px-2.5 py-1 text-2xs font-bold text-foreground transition hover:bg-accent active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RefreshCw aria-hidden className={`size-3 ${generateCopyM.isPending ? "animate-spin" : ""}`} />
                      إعادة توليد الزوايا الخمس
                    </button>
                  )}
                </div>

                {/* اختيار هدف الحملة التسويقية */}
                <div className="space-y-1.5">
                  <span className="flex items-center gap-1 text-2xs font-bold text-muted-foreground">
                    <Target aria-hidden className="size-3.5 text-primary" />
                    هدف الحملة الإعلانية
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="هدف الحملة الإعلانية">
                    <button
                      type="button"
                      aria-pressed={campaignGoalOverride === null}
                      onClick={() => handleSelectCampaignGoal(null)}
                      className={`rounded-lg border px-2.5 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        campaignGoalOverride === null
                          ? "border-primary bg-primary text-primary-foreground shadow-2xs"
                          : "border-border/80 bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      تلقائي ذكي
                    </button>
                    {BANNER_CAMPAIGN_GOALS.map((g) => {
                      const active = campaignGoalOverride === g.id || (campaignGoalOverride === null && dualAgents.resolvedGoal === g.id);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          aria-pressed={campaignGoalOverride === g.id}
                          title={g.summaryAr}
                          onClick={() => handleSelectCampaignGoal(g.id)}
                          className={`rounded-lg border px-2.5 py-1 text-2xs font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            campaignGoalOverride === g.id
                              ? "border-primary bg-primary text-primary-foreground font-bold shadow-2xs"
                              : active
                                ? "border-primary/50 bg-primary/10 font-bold text-primary"
                                : "border-border/80 bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
                          }`}
                        >
                          {g.labelAr}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* ملخص الخطة التسويقية الحية */}
                <div className="grid grid-cols-1 gap-2 rounded-xl border border-border/80 bg-card/90 p-2.5 text-2xs sm:grid-cols-3">
                  <div>
                    <span className="block font-bold text-muted-foreground">الجمهور المستهدف</span>
                    <span className="mt-0.5 block font-semibold text-foreground">
                      {dualAgents.marketingAgent.targetAudienceAr}
                    </span>
                  </div>
                  <div>
                    <span className="block font-bold text-muted-foreground">جوهر المنفعة العملية</span>
                    <span className="mt-0.5 block font-semibold text-foreground">
                      {dualAgents.marketingAgent.coreValueHookAr}
                    </span>
                  </div>
                  <div>
                    <span className="block font-bold text-muted-foreground">قناة التحويل المعتمدة</span>
                    <span className="mt-0.5 block font-semibold text-primary">
                      {dualAgents.marketingAgent.recommendedChannelAr}
                    </span>
                  </div>
                </div>

                {/* توجيه تسويقي مخصص للوكيل */}
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label="توجيه تسويقي مخصص لوكيل الصياغة"
                    value={marketingDirective}
                    onChange={(e) => setMarketingDirective(e.target.value)}
                    placeholder="توجيه تسويقي اختياري للوكيل (مثلاً: التركيز على متانة التغليف وسرعة التوصيل للمحافظات)…"
                    className="h-8 min-w-[210px] flex-1 text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleApplyDirectiveToCopy}
                    disabled={generateCopyM.isPending}
                    className="h-8 text-xs font-bold"
                  >
                    تطبيق التوجيه على الصياغة
                  </Button>
                </div>

                {/* العدسات الإبداعية الخمس (generate-fresh-ideas) */}
                {displayVariants.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="block text-2xs font-bold text-muted-foreground">
                      العدسات التسويقية الخمس الموثقة (اختر زاوية الإقناع):
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="العدسات التسويقية الخمس">
                      {displayVariants.map((v, idx) => {
                        const lensMeta = BANNER_CREATIVE_LENSES.find((l) => l.id === v.lensId) ?? BANNER_CREATIVE_LENSES[idx];
                        const isSelected = copy.headline === v.headline && copy.subtitle === v.subtitle;
                        return (
                          <button
                            key={`${v.lensId ?? idx}-${idx}`}
                            type="button"
                            aria-pressed={isSelected}
                            title={lensMeta?.directionAr}
                            onClick={() => setCopy(v)}
                            className={`rounded-full border px-3 py-1 text-2xs transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              isSelected
                                ? "border-primary bg-primary/15 font-bold text-primary ring-1 ring-primary/30"
                                : "border-border/80 bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
                            }`}
                          >
                            {v.angleLabelAr || lensMeta?.labelAr || `زاوية ${idx + 1}`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="text-xs font-medium text-muted-foreground sm:col-span-2">
                    العنوان الرئيسي على البنر (محروس بهوية المنتج/القسم)
                    <Input
                      value={copy.headline}
                      onChange={(e) => setCopy({ ...copy, headline: e.target.value })}
                      className="mt-1 h-9 text-xs font-bold text-foreground"
                    />
                  </label>
                  <label className="text-xs font-medium text-muted-foreground sm:col-span-2">
                    سطر القيمة والوصف المختصر (2–3 فوائد مباشرة بلا حشو)
                    <Input
                      value={copy.subtitle}
                      onChange={(e) => setCopy({ ...copy, subtitle: e.target.value })}
                      className="mt-1 h-9 text-xs text-foreground"
                    />
                  </label>
                </div>

                <details className="rounded-lg border border-border/80 bg-card px-3 py-2 text-xs">
                  <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-muted-foreground">
                    <span>تعديل الشارة العلوية أو السعر أو نص الزر (اختياري)</span>
                    <ChevronDown aria-hidden className="size-3.5" />
                  </summary>
                  <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="text-2xs text-muted-foreground">
                      الشارة العلوية
                      <Input
                        value={copy.eyebrow}
                        onChange={(e) => setCopy({ ...copy, eyebrow: e.target.value })}
                        className="mt-1 h-8 text-xs"
                      />
                    </label>
                    <label className="text-2xs text-muted-foreground">
                      شارة السعر / الخصم
                      <Input
                        value={copy.priceBadge ?? ""}
                        onChange={(e) => setCopy({ ...copy, priceBadge: e.target.value || null })}
                        placeholder="تسحب تلقائياً من السعر الفعلي"
                        className="mt-1 h-8 text-xs"
                      />
                    </label>
                    <label className="text-2xs text-muted-foreground">
                      نص الزر داخل البنر
                      <Input
                        value={copy.ctaLabel}
                        onChange={(e) => setCopy({ ...copy, ctaLabel: e.target.value })}
                        className="mt-1 h-8 text-xs"
                      />
                    </label>
                  </div>
                </details>

                {/* درع حراسة ملامح المنتج وأمانة النصوص والأرقام */}
                <div
                  role={copyCheck.ok ? "status" : "alert"}
                  className={`space-y-1.5 rounded-xl border p-2.5 text-2xs ${
                    copyCheck.ok
                      ? "border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                      : "border-[var(--sem-neg)]/45 bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-bold">
                      {copyCheck.ok ? (
                        <ShieldCheck aria-hidden className="size-4 shrink-0" />
                      ) : (
                        <ShieldAlert aria-hidden className="size-4 shrink-0" />
                      )}
                      {copyCheck.ok
                        ? "حارس أمانة المنتج والنص: ملامح المنتجات وكتابة الأغلفة والأسعار محروسة 100%"
                        : "تنبيه حارس أمانة المنتج والنص (تم تعليق النشر والتصدير مؤقتاً لحين التصحيح):"}
                    </span>
                    {!copyCheck.ok && (
                      <button
                        type="button"
                        onClick={restoreVerifiedCopy}
                        className="inline-flex items-center gap-1 rounded-lg border border-current bg-card px-2 py-0.5 text-2xs font-bold hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <RotateCcw aria-hidden className="size-3" />
                        استعادة الصياغة الموثقة
                      </button>
                    )}
                  </div>
                  {!copyCheck.ok ? (
                    <ul className="list-inside list-disc space-y-0.5 font-semibold">
                      {copyCheck.issues.map((iss, idx) => (
                        <li key={idx}>{iss}</li>
                      ))}
                    </ul>
                  ) : (
                    <div className="text-2xs opacity-90">
                      {composed?.quality.pixelFidelityGuaranteed !== false
                        ? "البكسلات الأصلية لصور المنتجات مركبة مباشرة بلا إعادة رسم أو هلوسة · كل الأرقام مطابقة للبيانات الفعلية."
                        : "المشهد المرجعي محكوم بـ BANNER_PRODUCT_FIDELITY_GUARD (ولقفل بكسلات الأغلفة 100% اختر «هجين أمين 100%»)."}
                    </div>
                  )}
                </div>
              </section>

              {/* الوكيل الثاني: وكيل الإخراج البصري واللوحات والإضاءة */}
              <section
                aria-label="وكيل الإخراج البصري والتكوين"
                className="space-y-3.5 rounded-xl border border-border/80 bg-muted/15 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                    <Aperture aria-hidden className="size-4 text-primary" />
                    3. وكيل الإخراج البصري واللوحات والإضاءة
                  </span>
                  <div
                    role="group"
                    aria-label="محرك الرسم البصري"
                    className="flex flex-wrap gap-1 rounded-xl border border-border/80 bg-[var(--macos-trough-bg,var(--muted))] p-0.5"
                  >
                    <button
                      type="button"
                      aria-pressed={visualMode === "LOCAL_STUDIO"}
                      onClick={() => setVisualMode("LOCAL_STUDIO")}
                      className={`rounded-lg px-2.5 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        visualMode === "LOCAL_STUDIO"
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      استوديو متعدد الطبقات (فوري)
                    </button>
                    <button
                      type="button"
                      aria-pressed={visualMode !== "LOCAL_STUDIO"}
                      onClick={() => setVisualMode("HYBRID_STAGE")}
                      className={`rounded-lg px-2.5 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        visualMode !== "LOCAL_STUDIO"
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      منصة استوديو هجينة (حفظ المنتج 100%)
                    </button>
                  </div>
                </div>

                {/* بطاقة توصية وكيل الإخراج البصري مع أزرار الوصفات الجاهزة */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-card/90 p-2.5 text-2xs">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 font-bold text-foreground">
                      <Compass aria-hidden className="size-3.5 shrink-0 text-primary" />
                      <span>وصفة المخرج البصري المقترحة:</span>
                      <span className="text-primary">
                        {BANNER_STUDIO_PRESETS[dualAgents.visualAgent.presetId]?.labelAr}
                      </span>
                      {dualAgents.visualAgent.cameraAngleMode === "TOP_DOWN" && (
                        <span className="rounded-full bg-[var(--sem-info-bg,var(--muted))] px-2 py-0.5 text-2xs font-bold text-primary">
                          سلك علوي Top-Down
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground">{dualAgents.visualAgent.cameraGrammarAr}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        applyVisualRecipeToState(dualAgents.visualAgent, false);
                        setPresetLockedByUser(false);
                        notify.ok("تم تطبيق وصفة وكيل الإخراج البصري المعتمدة");
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-primary/35 bg-primary/10 px-2.5 py-1 text-2xs font-bold text-primary transition hover:bg-primary/20 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      تطبيق وصفة الوكيل
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        applyVisualRecipeToState(dualAgents.editorialCollageRecipe, true);
                        notify.ok("تم تفعيل وصفة الكولاج الورقي التحريري (#F6F4EE · حدود حبرية · صفر تدرجات)");
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-border/80 bg-muted/50 px-2.5 py-1 text-2xs font-bold text-foreground transition hover:bg-accent active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      كولاج ورقي تحريري
                    </button>
                  </div>
                </div>

                {/* 12 لوحة لونية بمستوى الوكالات وهوية المكتبة العربية */}
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3" role="group" aria-label="اللوحات اللونية المعتمدة">
                  {BANNER_STUDIO_PRESET_IDS.map((id) => {
                    const p = BANNER_STUDIO_PRESETS[id];
                    const selected = presetId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setPresetId(id);
                          setPresetLockedByUser(true);
                          if (id === "AL_ARABIYA_SIGNATURE") {
                            setEffects((prev) =>
                              Array.from(new Set<BannerCreativeEffect>([...prev, "BRAND_LOGO", "CONTACT_STRIP"])),
                            );
                          } else if (id === "EDITORIAL_COLLAGE") {
                            setEffects((prev) =>
                              Array.from(
                                new Set<BannerCreativeEffect>(
                                  ([...prev, "BRAND_LOGO", "CONTACT_STRIP"] as BannerCreativeEffect[]).filter(
                                    (e) => e !== "PODIUM_3D" && e !== "LIGHT_RAYS" && e !== "GLASS_CARD",
                                  ),
                                ),
                              ),
                            );
                          }
                        }}
                        title={p.descriptionAr}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-right text-xs transition active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          selected
                            ? "border-primary bg-primary/10 font-bold text-foreground ring-1 ring-primary/30"
                            : "border-border/80 bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
                        }`}
                      >
                        <span
                          aria-hidden
                          className="size-4 shrink-0 rounded-full border border-black/15"
                          style={{
                            background: p.isFlatCollage
                              ? `conic-gradient(${p.palette.accentHex} 0 50%, ${p.palette.bgStart} 50% 100%)`
                              : `linear-gradient(135deg, ${p.palette.bgStart} 0%, ${p.palette.bgEnd} 58%, ${p.palette.accentHex} 100%)`,
                            borderColor: p.isFlatCollage ? "#121212" : undefined,
                          }}
                        />
                        <span className="truncate">{p.labelAr}</span>
                      </button>
                    );
                  })}
                </div>

                {/* ضبط الإضاءة + زاوية وتكوين المنتجات + حجم الإبراز + التأثيرات */}
                <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/80 bg-card p-2.5 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <span className="flex items-center gap-1 text-2xs font-bold text-foreground">
                      <Sun aria-hidden className="size-3.5 text-primary" />
                      مصدر الإضاءة الرئيسي وعمق الميدان
                    </span>
                    <div className="flex flex-wrap gap-1" role="group" aria-label="مصدر الإضاءة">
                      {LIGHTING_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={lightingMode === opt.id}
                          onClick={() => setLightingMode(opt.id)}
                          className={`rounded-lg border px-2 py-1 text-2xs font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            lightingMode === opt.id
                              ? "border-primary bg-primary/15 font-bold text-primary"
                              : "border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {opt.labelAr}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="flex items-center gap-1 text-2xs font-bold text-foreground">
                      <Layers aria-hidden className="size-3.5 text-primary" />
                      زاوية الكاميرا وتكوين المنتجات (<span className="tabular-nums">{activeProductItems.length}</span>)
                    </span>
                    <div className="flex flex-wrap gap-1" role="group" aria-label="زاوية الكاميرا وتكوين المنتجات">
                      {COMPOSITION_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={compositionStyle === opt.id}
                          onClick={() => setCompositionStyle(opt.id)}
                          className={`rounded-lg border px-2 py-1 text-2xs font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            compositionStyle === opt.id
                              ? "border-primary bg-primary/15 font-bold text-primary"
                              : "border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {opt.labelAr}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="flex items-center gap-1 text-2xs font-bold text-foreground">
                      <SlidersHorizontal aria-hidden className="size-3.5 text-primary" />
                      عناصر الهوية والتأثيرات البصرية
                    </span>
                    <div className="flex flex-wrap gap-1" role="group" aria-label="عناصر الهوية والتأثيرات البصرية">
                      {EFFECT_OPTIONS.map((eff) => {
                        const active = effects.includes(eff.id);
                        return (
                          <button
                            key={eff.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => toggleCreativeEffect(eff.id)}
                            className={`rounded-lg border px-2 py-1 text-2xs font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              active
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {eff.labelAr}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block text-2xs font-bold text-foreground">حجم إبراز المنتجات في الكادر</span>
                    <div className="flex flex-wrap gap-1" role="group" aria-label="حجم إبراز المنتجات">
                      {SCALE_OPTIONS.map((sc) => {
                        const selected = Math.abs(productScale - sc.value) < 0.02;
                        return (
                          <button
                            key={sc.value}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => setProductScale(sc.value)}
                            className={`rounded-lg border px-2.5 py-1 text-2xs font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              selected
                                ? "border-primary bg-primary/15 font-bold text-primary"
                                : "border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {sc.labelAr}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* لوحة التصوير السينمائي عبر المزود المعتمد مع حراسة أمانة بكسلات المنتج */}
                {visualMode !== "LOCAL_STUDIO" && (
                  <div className="space-y-2 rounded-xl border border-primary/30 bg-card p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
                      <span className="font-bold text-foreground">
                        وضع الحماية الموصى به: توليد منصة وإضاءة الاستوديو مع تركيب صور المنتجات الأصلية دون المساس ببكسلاتها
                      </span>
                      <div className="flex gap-1" role="group" aria-label="نوع توليد المشهد">
                        <button
                          type="button"
                          aria-pressed={visualMode === "HYBRID_STAGE"}
                          onClick={() => {
                            if (aiSceneMode !== "STAGE_BACKDROP") {
                              sceneReqSeqRef.current += 1;
                              setAiSceneDataUrl(null);
                              setAiSceneMode(null);
                              setAiSceneProductKey("");
                            }
                            setVisualMode("HYBRID_STAGE");
                          }}
                          className={`rounded px-2 py-0.5 text-2xs font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            visualMode === "HYBRID_STAGE"
                              ? "bg-[var(--sem-pos)] text-background"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          هجين أمين 100%
                        </button>
                        <button
                          type="button"
                          aria-pressed={visualMode === "AI_FULL_SCENE"}
                          onClick={() => {
                            if (aiSceneMode !== "FULL_SCENE" || aiSceneProductKey !== activeProductKey) {
                              sceneReqSeqRef.current += 1;
                              setAiSceneDataUrl(null);
                              setAiSceneMode(null);
                              setAiSceneProductKey("");
                            }
                            setVisualMode("AI_FULL_SCENE");
                          }}
                          className={`rounded px-2 py-0.5 text-2xs font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            visualMode === "AI_FULL_SCENE"
                              ? "bg-primary text-primary-foreground"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          مشهد مرجعي كامل
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label="توجيه بيئة وخامة منصة الاستوديو"
                        value={sceneHint}
                        onChange={(e) => setSceneHint(e.target.value)}
                        placeholder="توجيه بيئة وخامة المنصة فقط (مثلاً: سطح خشبي دافئ وإضاءة نافذة صباحية)…"
                        className="h-8 min-w-[200px] flex-1 text-xs"
                      />
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const reqId = ++sceneReqSeqRef.current;
                          const reqSig = subjectSignature;
                          const reqProductIds = activeProductItems.map((p) => p.productId).slice(0, 5);
                          const reqProductKey = reqProductIds.join(",");
                          const reqSceneMode = visualMode === "AI_FULL_SCENE" ? "FULL_SCENE" : "STAGE_BACKDROP";
                          void generateSceneM
                            .mutateAsync({
                              presetId,
                              placement: studioPlacement,
                              model: DEFAULT_BANNER_SCENE_MODEL,
                              productIds: reqProductIds,
                              customHint: sceneHint.trim() || null,
                              lightingMode,
                              compositionStyle,
                              sceneMode: reqSceneMode,
                            })
                            .then((res) => {
                              const currentProductKey = activeProductItemsRef.current
                                .map((p) => p.productId)
                                .slice(0, 5)
                                .join(",");
                              if (
                                reqId !== sceneReqSeqRef.current ||
                                reqSig !== latestSubjectSigRef.current ||
                                reqProductKey !== currentProductKey
                              ) {
                                return;
                              }
                              setAiSceneDataUrl(res.sceneDataUrl);
                              setAiSceneMode(reqSceneMode);
                              setAiSceneProductKey(reqProductKey);
                              setVisualMode(reqSceneMode === "FULL_SCENE" ? "AI_FULL_SCENE" : "HYBRID_STAGE");
                              notify.ok(
                                reqSceneMode === "FULL_SCENE"
                                  ? "تم توليد المشهد الفوتوغرافي المرجعي بنجاح"
                                  : "تم تجهيز منصة الاستوديو السينمائية مع حفظ أصل المنتجات 100%",
                              );
                            })
                            .catch(() => {
                              /* onError handles toast */
                            });
                        }}
                        disabled={generateSceneM.isPending || !aiConfigQ.data?.aiAvailable}
                        className="h-8 gap-1.5 text-xs font-bold"
                      >
                        {generateSceneM.isPending ? (
                          <Loader2 aria-hidden className="size-3.5 animate-spin" />
                        ) : (
                          <Camera aria-hidden className="size-3.5" />
                        )}
                        {visualMode === "AI_FULL_SCENE"
                          ? "توليد المشهد بالمنتجات المرجعية"
                          : "توليد منصة الاستوديو السينمائية"}
                      </Button>
                    </div>
                    {!aiConfigQ.data?.aiAvailable && (
                      <span className="block text-2xs text-muted-foreground">
                        استعمل «استوديو متعدد الطبقات (فوري)» الجاهز حالياً أو فعل مفتاح مزود الاستوديو في التكاملات.
                      </span>
                    )}
                  </div>
                )}
              </section>
            </>
          ) : (
            <section className="space-y-3 rounded-xl border border-border/80 bg-muted/15 p-3">
              <span className="block text-xs font-bold text-foreground">2. صورة البنر الجاهزة والعنوان</span>
              <label className="block text-xs font-medium text-muted-foreground">
                الاسم التوضيحي للبنر *
                <Input
                  value={copy.headline}
                  onChange={(e) => setCopy({ ...copy, headline: e.target.value })}
                  className="mt-1 h-9 text-xs font-bold text-foreground"
                />
              </label>
              <ImageUploader
                value={uploadedDesktop}
                onChange={setUploadedDesktop}
                maxItems={20}
                singlePrimary={false}
                hint="ارفع صورة سطح المكتب (1600×640 للرئيسي أو 1500×500 للفاصل) — يحفظ الروابط الفردية للشرائح القائمة."
              />
              {uploadedDesktop.length <= 1 && (
                <ImageUploader
                  value={uploadedMobile}
                  onChange={setUploadedMobile}
                  maxItems={1}
                  singlePrimary={false}
                  hint="نسخة الهاتف الاختيارية (1200×600)."
                />
              )}
            </section>
          )}

          {/* القسم 4: موضع الظهور والجدولة */}
          <section className="space-y-2.5 rounded-xl border border-border/80 bg-muted/15 p-3">
            <span className="block text-xs font-bold text-foreground">
              {subject.mode === "UPLOAD" ? "3. أين يظهر البنر في المتجر؟" : "4. موضع النشر والجدولة في المتجر"}
            </span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="group" aria-label="موضع ظهور البنر">
              <button
                type="button"
                aria-pressed={placement === "HERO"}
                onClick={() => setPlacement("HERO")}
                className={`rounded-xl border p-2.5 text-right transition active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${placement === "HERO" ? "border-primary bg-primary/10 font-bold" : "border-border/80 bg-card hover:bg-accent"}`}
              >
                <div className="text-xs font-bold">أعلى المتجر — البنر الرئيسي</div>
                <div className="text-2xs text-muted-foreground">يظهر كبنر سياقي أعلى الفئة المستهدفة</div>
              </button>
              <button
                type="button"
                aria-pressed={placement === "INLINE"}
                onClick={() => setPlacement("INLINE")}
                className={`rounded-xl border p-2.5 text-right transition active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${placement === "INLINE" ? "border-primary bg-primary/10 font-bold" : "border-border/80 bg-card hover:bg-accent"}`}
              >
                <div className="text-xs font-bold">بين صفوف المنتجات — شريط فاصل</div>
                <div className="text-2xs text-muted-foreground">يفصل بين الأقسام أثناء التصفح</div>
              </button>
              <button
                type="button"
                aria-pressed={placement === "SIDE"}
                onClick={() => setPlacement("SIDE")}
                className={`rounded-xl border p-2.5 text-right transition active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${placement === "SIDE" ? "border-primary bg-primary/10 font-bold" : "border-border/80 bg-card hover:bg-accent"}`}
              >
                <div className="text-xs font-bold">جانبي / شريط عروض إضافي</div>
                <div className="text-2xs text-muted-foreground">يظهر ضمن مواضع العروض الجانبية والمساندة</div>
              </button>
            </div>

            <details className="rounded-lg border border-border/80 bg-card px-3 py-2 text-xs">
              <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-muted-foreground">
                <span>خيارات متقدمة اختيارية (جدولة تاريخ الظهور والترتيب)</span>
                <ChevronDown aria-hidden className="size-3.5" />
              </summary>
              <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="text-2xs text-muted-foreground">
                  يبدأ في
                  <Input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} className="mt-1 h-8 text-xs" />
                </label>
                <label className="text-2xs text-muted-foreground">
                  ينتهي في (يسحب تلقائياً من العرض)
                  <Input type="date" value={effectiveTo} onChange={(e) => setEffectiveTo(e.target.value)} className="mt-1 h-8 text-xs" />
                </label>
                <label className="text-2xs text-muted-foreground">
                  أولوية الترتيب
                  <Input type="number" value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} className="mt-1 h-8 text-xs" />
                </label>
              </div>
              <label className="mt-2 flex items-center gap-2 text-xs font-medium">
                <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} className="size-4" />
                نشر البنر مفعلاً في المتجر فور الحفظ
              </label>
            </details>
          </section>
        </div>

        {/* العمود الأيسر: المعاينة الحية + الفحص البصري السداسي + التصدير الإعلاني فائق الدقة + النشر */}
        <div className="lg:col-span-5">
          <div className="sticky top-4 space-y-3 rounded-2xl border border-border/80 bg-muted/20 p-3.5 backdrop-blur-xl">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                <Eye aria-hidden className="size-4 text-primary" />
                المعاينة الحية وفحص الجودة
              </span>
              <div className="flex flex-wrap items-center gap-1">
                {subject.mode !== "UPLOAD" && (
                  <button
                    type="button"
                    aria-pressed={showSafeZoneGuide}
                    onClick={() => setShowSafeZoneGuide((v) => !v)}
                    title="إظهار حدود منطقة الأمان المركزية (80%) لضمان عدم قص المحتوى"
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      showSafeZoneGuide
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border/80 bg-card text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Grid3x3 aria-hidden className="size-3" />
                    منطقة الأمان
                  </button>
                )}
                <div
                  role="group"
                  aria-label="حجم شاشة المعاينة"
                  className="flex gap-0.5 rounded-xl border border-border/80 bg-[var(--macos-trough-bg,var(--muted))] p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={previewViewport === "DESKTOP"}
                    onClick={() => setPreviewViewport("DESKTOP")}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      previewViewport === "DESKTOP"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Laptop aria-hidden className="size-3.5" /> سطح المكتب
                  </button>
                  <button
                    type="button"
                    aria-pressed={previewViewport === "MOBILE"}
                    onClick={() => setPreviewViewport("MOBILE")}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-2xs font-bold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      previewViewport === "MOBILE"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Smartphone aria-hidden className="size-3.5" /> الهاتف
                  </button>
                </div>
              </div>
            </div>

            <div className="relative flex min-h-[195px] items-center justify-center overflow-hidden rounded-xl border border-border/80 bg-card p-2">
              {subject.mode === "UPLOAD" ? (
                (previewViewport === "MOBILE" && (uploadedMobile[0]?.dataUrl ?? uploadedMobile[0]?.url)) ||
                uploadedDesktop[0]?.dataUrl ||
                uploadedDesktop[0]?.url ? (
                  <img
                    src={
                      (previewViewport === "MOBILE" ? (uploadedMobile[0]?.dataUrl ?? uploadedMobile[0]?.url) : null) ??
                      uploadedDesktop[0]?.dataUrl ??
                      uploadedDesktop[0]?.url
                    }
                    onLoad={(e) =>
                      setUploadedDims({
                        width: e.currentTarget.naturalWidth,
                        height: e.currentTarget.naturalHeight,
                      })
                    }
                    alt={copy.headline}
                    className="w-full rounded-lg object-contain"
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">ارفع صورة البنر لمعاينتها هنا</span>
                )
              ) : composed ? (
                <div className={`relative ${previewViewport === "MOBILE" ? "w-full max-w-[320px]" : "w-full"}`}>
                  {composing && (
                    <span className="absolute right-2.5 top-2.5 z-20 rounded-full border border-border/70 bg-card/90 px-2 py-0.5 text-2xs font-bold shadow backdrop-blur-md">
                      تحديث…
                    </span>
                  )}
                  <img
                    src={previewViewport === "DESKTOP" ? composed.desktopDataUrl : composed.mobileDataUrl}
                    alt={copy.headline}
                    className="w-full rounded-lg object-contain shadow-xs"
                  />
                  {showSafeZoneGuide && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-[10%] z-10 rounded border-2 border-dashed border-primary/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.18)]"
                    >
                      <span className="absolute right-1.5 top-1 rounded bg-card/90 px-1.5 py-0.5 text-2xs font-bold text-primary">
                        منطقة الأمان المركزية 80%
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <Loader2 aria-hidden className="size-6 animate-spin text-muted-foreground" />
              )}
            </div>

            {fitWarnings.length > 0 && (
              <div
                role="status"
                className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-2xs font-semibold text-[var(--sem-warn)]"
              >
                {fitWarnings.map((w, idx) => (
                  <p key={idx}>{w}</p>
                ))}
              </div>
            )}

            {/* شريط دقة المتجر ومؤشرات الإخراج الحية */}
            {subject.mode !== "UPLOAD" && composed && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card px-3 py-2 text-2xs text-muted-foreground">
                <span className="inline-flex items-center gap-1 font-semibold text-foreground tabular-nums">
                  <CheckCircle2 aria-hidden className="size-3.5 text-[var(--sem-pos)]" />
                  {activeDimensions ? `${activeDimensions.width}×${activeDimensions.height}` : ""} · تباين{" "}
                  {composed.quality.contrastRatio}:1 · {composed.quality.mergedProductCount} أصناف
                </span>
                <div className="flex items-center gap-1" role="group" aria-label="دقة حفظ بنر المتجر">
                  <button
                    type="button"
                    aria-pressed={storeResolutionMode === "STANDARD"}
                    onClick={() => setStoreResolutionMode("STANDARD")}
                    className={`rounded px-1.5 py-0.5 text-2xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      storeResolutionMode === "STANDARD"
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    قياسي
                  </button>
                  <button
                    type="button"
                    aria-pressed={storeResolutionMode === "RETINA_HD"}
                    onClick={() => setStoreResolutionMode("RETINA_HD")}
                    className={`rounded px-1.5 py-0.5 text-2xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      storeResolutionMode === "RETINA_HD"
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    عالي الوضوح HD
                  </button>
                </div>
                <code dir="ltr" className="rounded bg-muted px-1.5 py-0.5 text-2xs text-foreground">
                  {subject.ctaUrl}
                </code>
              </div>
            )}

            {/* بطاقة الفحص البصري والتسويقي السداسي لوكيل الإخراج البصري */}
            {subject.mode !== "UPLOAD" && (
              <div
                aria-label="تقرير فحص الجودة البصرية والتسويقية"
                className="space-y-2 rounded-xl border border-border/80 bg-card p-2.5 text-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-bold text-foreground">
                    <ShieldCheck
                      aria-hidden
                      className={`size-4 shrink-0 ${
                        dualAgents.audit.hasAutoFixableWarnings ? "text-[var(--sem-warn)]" : "text-[var(--sem-pos)]"
                      }`}
                    />
                    <span>فحص الإخراج العالمي والهوية:</span>
                    <span className="tabular-nums text-primary">
                      {dualAgents.audit.passedCount}/{dualAgents.audit.totalCount} ({dualAgents.audit.score}%)
                    </span>
                  </span>
                  {dualAgents.audit.hasAutoFixableWarnings && (
                    <button
                      type="button"
                      onClick={handleAutoRemediateAudit}
                      className="inline-flex items-center gap-1 rounded-lg border border-primary/40 bg-primary/10 px-2 py-0.5 text-2xs font-bold text-primary transition hover:bg-primary/20 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Wrench aria-hidden className="size-3" />
                      معالجة الملاحظات تلقائياً
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {dualAgents.audit.checks.map((chk) => (
                    <div
                      key={chk.id}
                      title={chk.detailAr}
                      className={`flex items-start gap-1.5 rounded-lg border px-2 py-1 ${
                        chk.passed
                          ? "border-border/60 bg-muted/20 text-foreground"
                          : "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] font-semibold"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-1 size-1.5 shrink-0 rounded-full ${
                          chk.passed ? "bg-[var(--sem-pos)]" : "bg-[var(--sem-warn)]"
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-bold">{chk.labelAr}</div>
                        {!chk.passed && <div className="mt-0.5 text-2xs leading-snug">{chk.detailAr}</div>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* مركز التصدير الإعلاني متعدد المنصات فائق الدقة */}
            {subject.mode !== "UPLOAD" && (
              <div
                aria-label="مركز تصدير البنرات الإعلانية عالية الدقة"
                className="space-y-2 rounded-xl border border-border/80 bg-card p-2.5 text-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-bold text-foreground">
                    <Download aria-hidden className="size-3.5 text-primary" />
                    تصدير إعلاني عالي الدقة للسوشيال والحملات
                  </span>
                  <div
                    role="group"
                    aria-label="صيغة ملف التصدير"
                    className="flex gap-0.5 rounded-lg border border-border/80 bg-muted/40 p-0.5"
                  >
                    <button
                      type="button"
                      aria-pressed={exportMime === "image/png"}
                      onClick={() => setExportMime("image/png")}
                      className={`rounded px-2 py-0.5 text-2xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        exportMime === "image/png"
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      PNG صافي
                    </button>
                    <button
                      type="button"
                      aria-pressed={exportMime === "image/webp"}
                      onClick={() => setExportMime("image/webp")}
                      className={`rounded px-2 py-0.5 text-2xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        exportMime === "image/webp"
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      WebP خفيف
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <div className="sm:col-span-7">
                    <AppSelect
                      value={exportFormatId}
                      onValueChange={(v) => setExportFormatId(v as BannerExportFormatId)}
                      aria-label="مقاس التصدير الإعلاني"
                    >
                      {BANNER_EXPORT_FORMATS.map((fmt) => (
                        <option key={fmt.id} value={fmt.id}>
                          {fmt.shortLabelAr} ({fmt.ratioLabel})
                        </option>
                      ))}
                    </AppSelect>
                  </div>
                  <div className="flex gap-1.5 sm:col-span-5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={exportingState !== "IDLE" || !copyCheck.ok}
                      onClick={() => void handleExportSingleFormat()}
                      className="h-9 flex-1 gap-1 text-2xs font-bold"
                    >
                      {exportingState === "SINGLE" ? (
                        <Loader2 aria-hidden className="size-3 animate-spin" />
                      ) : (
                        <Download aria-hidden className="size-3" />
                      )}
                      تنزيل المقاس
                    </Button>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={exportingState !== "IDLE" || !copyCheck.ok}
                  onClick={() => void handleExportCampaignPack()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-2xs font-bold text-primary transition hover:bg-primary/20 active:scale-[0.985] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {exportingState === "PACK" ? (
                    <Loader2 aria-hidden className="size-3.5 animate-spin" />
                  ) : (
                    <Layers aria-hidden className="size-3.5" />
                  )}
                  تصدير حزمة الحملة الكاملة (5 مقاسات للمتجر والسوشيال)
                </button>
              </div>
            )}

            {/* شريط شرائح الكاروسيل الاختياري لبناء حملة متعددة الشرائح بروابط مستقلة */}
            {subject.mode !== "UPLOAD" && (
              <div className="space-y-2 rounded-xl border border-dashed border-border/80 bg-card/70 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs font-semibold text-muted-foreground">
                    {campaignSlides.length > 0
                      ? `شرائح الحملة المجمعة (${campaignSlides.length})`
                      : "هل تريد جمع عدة شرائح في كاروسيل واحد؟"}
                  </span>
                  <button
                    type="button"
                    onClick={stageCurrentSlideIntoTray}
                    disabled={!composed || !copyCheck.ok}
                    className="inline-flex items-center gap-1 rounded-lg border border-primary/35 bg-primary/10 px-2 py-1 text-2xs font-bold text-primary transition hover:bg-primary/20 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Plus aria-hidden className="size-3" />
                    تثبيت كشريحة وإضافة أخرى
                  </button>
                </div>
                {campaignSlides.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {campaignSlides.map((slide, idx) => (
                      <div
                        key={idx}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2 py-1 text-2xs"
                      >
                        <img src={slide.url} alt="" className="h-5 w-10 rounded object-cover" />
                        <span className="max-w-[110px] truncate font-semibold">{slide.title || `شريحة ${idx + 1}`}</span>
                        <button
                          type="button"
                          onClick={() => setCampaignSlides((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label={`إزالة الشريحة ${idx + 1}`}
                          className="text-[var(--sem-neg)] hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                        >
                          <Trash2 aria-hidden className="size-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <Button
                type="button"
                onClick={handlePublish}
                disabled={
                  saving ||
                  (subject.mode !== "UPLOAD" &&
                    (!copyCheck.ok || composing || generateCopyM.isPending || (!isCompositionFresh && campaignSlides.length === 0)))
                }
                className="flex-1 gap-2 font-bold"
              >
                {saving ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Save aria-hidden className="size-4" />}
                {editingBanner
                  ? "حفظ تعديلات البنر"
                  : effectiveSlideCount > 1
                    ? `نشر الكاروسيل (${effectiveSlideCount} شرائح)`
                    : "نشر البنر في المتجر الآن"}
              </Button>
              <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
                إلغاء
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
