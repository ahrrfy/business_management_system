/**
 * bannerStudioAgentsHelper — منسق الوكيلين المختصين في استوديو البنرات الذكي:
 * 1. «وكيل الاستراتيجية والصياغة التسويقية والترويجية» (العدسات الإبداعية الخمس + هدف الحملة + الجمهور + القناة الرسمية).
 * 2. «وكيل الإخراج البصري وفحص الجودة العالمية» (وصفة اللوحة والإضاءة وزاوية الكاميرا + فحص الجودة السداسي + المعالجة التلقائية).
 */

import {
  BANNER_STUDIO_PRESETS,
  buildMarketingStrategistPlan,
  checkBannerCopyAndAspectFit,
  evaluateBannerArtDirectionAudit,
  extractNumericTokens,
  inferRecommendedCampaignGoal,
  isTopSpiralProductSubject,
  orchestrateVisualArtDirection,
  validateBannerMarketingCopy,
  type BannerArtDirectionAuditReport,
  type BannerCampaignGoal,
  type BannerCompositionStyle,
  type BannerCopySourceFacts,
  type BannerCopyVariant,
  type BannerCreativeEffect,
  type BannerLightingMode,
  type BannerStudioPresetId,
  type BannerStudioProductPreview,
  type BannerTargetKind,
  type MarketingStrategistBrief,
  type StudioBannerPlacement,
  type VisualArtDirectorRecommendation,
} from "@shared/imageStudio/bannerStudioContract";
import type {
  RenderedMarketingBannerExport,
  StudioVisualRenderMode,
} from "@/lib/imageStudio/bannerCanvasCompositor";
import type { BannerSubjectState } from "@/components/store-admin/BannerSubjectPicker";

export function resolveSubjectTargetKind(subject: BannerSubjectState): BannerTargetKind {
  if (subject.mode === "PRODUCTS") return "PRODUCTS";
  if (subject.mode === "CATEGORY") return "CATEGORY";
  if (subject.specialTarget === "QUOTE") return "QUOTE";
  if (subject.specialTarget === "DEALS") return "DEALS";
  return "PROMOTION";
}

/** يبني حقائق مصدرية فورية وآمنة على العميل قبل وصول رد الخادم أو أثناء التخطيط الفوري (0$). */
export function buildClientFallbackFacts(
  subject: BannerSubjectState,
  activeProducts: BannerStudioProductPreview[],
): BannerCopySourceFacts {
  const targetKind = resolveSubjectTargetKind(subject);
  const hero = activeProducts[0];
  const subjectTitle =
    targetKind === "QUOTE"
      ? "تجهيز المدارس الأهلية والمؤسسات بالجملة"
      : targetKind === "DEALS"
        ? "تخفيضات وعروض المكتبة العربية"
        : hero?.name?.trim()
          ? hero.name.trim()
          : "تشكيلة مختارة من المكتبة العربية";

  const priceBadgeText = hero?.priceText?.trim() || null;
  const categoryName = hero?.categoryName?.trim() || null;
  const brandName = hero?.brand?.trim() || null;
  const verifiedNumbers = Array.from(
    new Set([
      ...extractNumericTokens(subjectTitle),
      ...activeProducts.flatMap((p) => [
        ...extractNumericTokens(p.name),
        ...extractNumericTokens(p.priceText ?? ""),
      ]),
      ...(activeProducts.length > 1 ? [String(activeProducts.length)] : []),
    ]),
  );

  return {
    targetKind,
    subjectTitle,
    subjectSummary: activeProducts.length > 1 ? `${activeProducts.length} أصناف مختارة` : null,
    priceBadgeText,
    verifiedNumbers,
    ctaUrl: subject.ctaUrl?.trim() || "/store",
    categoryName,
    brandName,
    itemCount: activeProducts.length > 0 ? activeProducts.length : undefined,
  };
}

export interface AppliedVisualRecipeState {
  presetId: BannerStudioPresetId;
  lightingMode: BannerLightingMode;
  compositionStyle: BannerCompositionStyle;
  productScale: number;
  effects: BannerCreativeEffect[];
}

export function applyVisualDirectorRecipe(rec: VisualArtDirectorRecommendation): AppliedVisualRecipeState {
  return {
    presetId: rec.presetId,
    lightingMode: rec.lightingMode,
    compositionStyle: rec.compositionStyle,
    productScale: rec.productScale,
    effects: [...rec.recommendedEffects],
  };
}

export interface OrchestrateDualAgentsInput {
  facts: BannerCopySourceFacts | null;
  subject: BannerSubjectState;
  activeProducts: BannerStudioProductPreview[];
  campaignGoalOverride: BannerCampaignGoal | null;
  marketingDirective: string;
  placement: StudioBannerPlacement;
  presetId: BannerStudioPresetId;
  compositionStyle: BannerCompositionStyle;
  effects: BannerCreativeEffect[];
  copy: BannerCopyVariant;
  copyValidationOk: boolean;
  copyTruncated?: boolean;
  fitWarningsCount?: number;
  pixelFidelityGuaranteed?: boolean;
  serverMarketingAgent?: MarketingStrategistBrief | null;
  serverVisualAgent?: VisualArtDirectorRecommendation | null;
}

export interface OrchestratedDualAgentsState {
  effectiveFacts: BannerCopySourceFacts;
  resolvedGoal: BannerCampaignGoal;
  marketingAgent: MarketingStrategistBrief;
  visualAgent: VisualArtDirectorRecommendation;
  editorialCollageRecipe: VisualArtDirectorRecommendation;
  audit: BannerArtDirectionAuditReport;
  subjectText: string;
}

/** يشغّل الوكيلين المختصين بتناغم فوري بين الخادم والمحرك الحتمي المحلي مع فحص الجودة السداسي الحي. */
export function orchestrateBannerStudioDualAgents(
  input: OrchestrateDualAgentsInput,
): OrchestratedDualAgentsState {
  const effectiveFacts = input.facts ?? buildClientFallbackFacts(input.subject, input.activeProducts);
  const resolvedGoal = input.campaignGoalOverride ?? inferRecommendedCampaignGoal(effectiveFacts);
  const trimmedDirective = input.marketingDirective.trim();

  const deterministicMarketing = buildMarketingStrategistPlan(effectiveFacts, {
    campaignGoal: resolvedGoal,
    marketingDirective: trimmedDirective || null,
  });

  const canUseServerMarketing =
    Boolean(input.serverMarketingAgent) &&
    input.serverMarketingAgent!.campaignGoal === resolvedGoal &&
    trimmedDirective.length === 0 &&
    input.serverMarketingAgent!.variants.length > 0;

  const marketingAgent: MarketingStrategistBrief = canUseServerMarketing
    ? input.serverMarketingAgent!
    : deterministicMarketing;

  const productNames = input.activeProducts.map((p) => p.name);
  const productCount = input.activeProducts.length || effectiveFacts.itemCount || 1;

  const deterministicVisual = orchestrateVisualArtDirection({
    facts: effectiveFacts,
    productNames,
    productCount,
    campaignGoal: resolvedGoal,
    placement: input.placement,
    preferEditorialCollage: false,
  });

  const editorialCollageRecipe = orchestrateVisualArtDirection({
    facts: effectiveFacts,
    productNames,
    productCount,
    campaignGoal: resolvedGoal,
    placement: input.placement,
    preferEditorialCollage: true,
  });

  const canUseServerVisual =
    Boolean(input.serverVisualAgent) &&
    canUseServerMarketing &&
    (deterministicVisual.cameraAngleMode !== "TOP_DOWN" ||
      input.serverVisualAgent!.compositionStyle === "TOP_DOWN_FLATLAY");

  const visualAgent: VisualArtDirectorRecommendation = canUseServerVisual
    ? input.serverVisualAgent!
    : deterministicVisual;

  const subjectText = [
    effectiveFacts.subjectTitle,
    effectiveFacts.categoryName ?? "",
    ...productNames,
  ]
    .filter(Boolean)
    .join(" ");

  const audit = evaluateBannerArtDirectionAudit({
    presetId: input.presetId,
    placement: input.placement,
    compositionStyle: input.compositionStyle,
    effects: input.effects,
    copy: input.copy,
    copyValidationOk: input.copyValidationOk,
    copyTruncated: input.copyTruncated,
    fitWarningsCount: input.fitWarningsCount,
    pixelFidelityGuaranteed: input.pixelFidelityGuaranteed,
    subjectText,
    campaignGoal: resolvedGoal,
  });

  return {
    effectiveFacts,
    resolvedGoal,
    marketingAgent,
    visualAgent,
    editorialCollageRecipe,
    audit,
    subjectText,
  };
}

export interface AutoRemediateAuditInput {
  presetId: BannerStudioPresetId;
  visualMode: StudioVisualRenderMode;
  lightingMode: BannerLightingMode;
  compositionStyle: BannerCompositionStyle;
  effects: BannerCreativeEffect[];
  copy: BannerCopyVariant;
  placement: StudioBannerPlacement;
  viewport: "DESKTOP" | "MOBILE";
  effectiveFacts: BannerCopySourceFacts;
  resolvedGoal: BannerCampaignGoal;
  marketingAgent: MarketingStrategistBrief;
  visualAgent: VisualArtDirectorRecommendation;
  subjectText: string;
  pixelFidelityGuaranteed: boolean;
  copyTruncated: boolean;
}

export interface AutoRemediateAuditResult {
  presetId: BannerStudioPresetId;
  visualMode: StudioVisualRenderMode;
  lightingMode: BannerLightingMode;
  compositionStyle: BannerCompositionStyle;
  effects: BannerCreativeEffect[];
  copy: BannerCopyVariant;
  appliedFixesAr: string[];
}

/** يعالج ملاحظات فحص الجودة السداسي تلقائياً بضغطة واحدة للوصول إلى امتثال بصري وتسويقي كامل (6/6). */
export function autoRemediateBannerAuditIssues(
  input: AutoRemediateAuditInput,
): AutoRemediateAuditResult {
  let nextPresetId = input.presetId;
  let nextVisualMode = input.visualMode;
  let nextLightingMode = input.lightingMode;
  let nextCompositionStyle = input.compositionStyle;
  const effectsSet = new Set<BannerCreativeEffect>(input.effects);
  let nextCopy = input.copy;
  const appliedFixesAr: string[] = [];

  if (!input.pixelFidelityGuaranteed && nextVisualMode === "AI_FULL_SCENE") {
    nextVisualMode = "HYBRID_STAGE";
    appliedFixesAr.push("تفعيل الوضع الهجين الأمين لحراسة بكسلات المنتج 100%");
  }

  const topSpiral = isTopSpiralProductSubject(`${input.subjectText} ${nextCopy.headline}`);
  if (topSpiral && nextCompositionStyle !== "TOP_DOWN_FLATLAY") {
    nextCompositionStyle = "TOP_DOWN_FLATLAY";
    nextLightingMode = "STUDIO_SOFTBOX";
    effectsSet.delete("PODIUM_3D");
    appliedFixesAr.push("اعتماد زاوية التصوير العلوي (Top-Down) لمنتج السلك العلوي");
  }

  const preset = BANNER_STUDIO_PRESETS[nextPresetId] ?? BANNER_STUDIO_PRESETS.CLEAN_MINIMAL_APPLE;
  if (preset.isFlatCollage) {
    const hadGradientEffects =
      effectsSet.has("PODIUM_3D") || effectsSet.has("LIGHT_RAYS") || effectsSet.has("GLASS_CARD");
    effectsSet.delete("PODIUM_3D");
    effectsSet.delete("LIGHT_RAYS");
    effectsSet.delete("GLASS_CARD");
    effectsSet.add("BRAND_LOGO");
    effectsSet.add("CONTACT_STRIP");
    if (hadGradientEffects) {
      appliedFixesAr.push("تنظيف الكولاج الورقي من التوهج والمنصة ثلاثية الأبعاد (صفر تدرجات)");
    }
  }

  if (input.resolvedGoal === "B2B_WHOLESALE") {
    if (!effectsSet.has("BRAND_LOGO") || !effectsSet.has("CONTACT_STRIP")) {
      effectsSet.add("BRAND_LOGO");
      effectsSet.add("CONTACT_STRIP");
      appliedFixesAr.push("إظهار الشعار وشريط أرقام المدارس والجملة الرسمية");
    }
  }

  const currentValidation = validateBannerMarketingCopy(nextCopy, input.effectiveFacts);
  const currentFitWarnings = checkBannerCopyAndAspectFit({
    placement: input.placement,
    viewport: input.viewport,
    copy: nextCopy,
  });
  const currentAudit = evaluateBannerArtDirectionAudit({
    presetId: nextPresetId,
    placement: input.placement,
    compositionStyle: nextCompositionStyle,
    effects: Array.from(effectsSet),
    copy: nextCopy,
    copyValidationOk: currentValidation.ok,
    copyTruncated: input.copyTruncated,
    fitWarningsCount: currentFitWarnings.length,
    pixelFidelityGuaranteed: true,
    subjectText: input.subjectText,
    campaignGoal: input.resolvedGoal,
  });

  if (!currentAudit.checks.find((c) => c.id === "WCAG_CONTRAST")?.passed) {
    nextPresetId = input.visualAgent.presetId;
    appliedFixesAr.push("تطبيق لوحة ألوان متوافقة مع تباين القراءة القياسي WCAG AA");
  }

  const needsCopyRemediation =
    !currentValidation.ok ||
    input.copyTruncated ||
    currentFitWarnings.length > 0 ||
    !currentAudit.checks.find((c) => c.id === "SAFE_ZONE_AND_TRUNCATION")?.passed ||
    !currentAudit.checks.find((c) => c.id === "AD_TEXT_RATIO")?.passed ||
    !currentAudit.checks.find((c) => c.id === "TYPOGRAPHY_AND_CTA")?.passed;

  if (needsCopyRemediation) {
    const candidatePool = [...input.marketingAgent.variants];
    let selectedCopy: BannerCopyVariant | null = null;
    for (const cand of candidatePool) {
      const vCheck = validateBannerMarketingCopy(cand, input.effectiveFacts);
      if (!vCheck.ok) continue;
      const fit = checkBannerCopyAndAspectFit({
        placement: input.placement,
        viewport: input.viewport,
        copy: vCheck.sanitized,
      });
      const candAudit = evaluateBannerArtDirectionAudit({
        presetId: nextPresetId,
        placement: input.placement,
        compositionStyle: nextCompositionStyle,
        effects: Array.from(effectsSet),
        copy: vCheck.sanitized,
        copyValidationOk: true,
        copyTruncated: false,
        fitWarningsCount: fit.length,
        pixelFidelityGuaranteed: true,
        subjectText: input.subjectText,
        campaignGoal: input.resolvedGoal,
      });
      if (candAudit.passedCount === candAudit.totalCount) {
        selectedCopy = {
          ...vCheck.sanitized,
          lensId: cand.lensId,
          angleLabelAr: cand.angleLabelAr,
        };
        break;
      }
      if (!selectedCopy) {
        selectedCopy = {
          ...vCheck.sanitized,
          lensId: cand.lensId,
          angleLabelAr: cand.angleLabelAr,
        };
      }
    }
    if (selectedCopy) {
      nextCopy = selectedCopy;
      appliedFixesAr.push("اعتماد صياغة تسويقية موثقة ومنضبطة الطول ضمن منطقة الأمان (< 20% نص)");
    } else if (!currentValidation.ok) {
      nextCopy = currentValidation.sanitized;
      appliedFixesAr.push("تطهير النص التسويقي وفق حارس أمانة المنتج والأرقام");
    }
  }

  return {
    presetId: nextPresetId,
    visualMode: nextVisualMode,
    lightingMode: nextLightingMode,
    compositionStyle: nextCompositionStyle,
    effects: Array.from(effectsSet),
    copy: nextCopy,
    appliedFixesAr,
  };
}

/** يطلق تنزيل ملف البنر الإعلاني فائق الدقة (PNG أو WebP) مع تنظيف رابط الذاكرة المؤقت بأمان. */
export function triggerRenderedBannerDownload(
  exported: Pick<RenderedMarketingBannerExport, "blob" | "dataUrl" | "filename">,
): void {
  if (typeof document === "undefined") return;
  const objectUrl =
    exported.blob && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(exported.blob)
      : null;
  const href = objectUrl ?? exported.dataUrl;
  const link = document.createElement("a");
  link.href = href;
  link.download = exported.filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    if (objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    }
  }
}
