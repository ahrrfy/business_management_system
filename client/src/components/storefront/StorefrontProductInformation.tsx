import React from "react";
import { money, priceLabel } from "@/components/storefront/storefrontCartMath";
import {
  CustomizationFieldControl,
  deriveInitialCustomizerStudioState,
  type StorefrontCustomization,
} from "@/components/storefront/storefrontCustomizationModel";
import {
  StorefrontCustomizerStudio,
  type StorefrontCustomizerStudioHandle,
} from "@/components/storefront/StorefrontCustomizerStudio";
import { type CustomizationStudioUploadState } from "@/components/storefront/storefrontCustomizationUpload";
import { formatQuantity } from "@/lib/money";
import { ArrowRight, Flame, Star, Store, Tag } from "lucide-react";
import type { StorefrontProductDialogProps } from "./StorefrontProductDialog";
import { StorefrontVariantChoices } from "./StorefrontVariantChoices";

type Props = Pick<
  StorefrontProductDialogProps,
  | "setProductReviewOpenRequest"
  | "setSelectedId"
  | "selectCategory"
  | "detailUnit"
  | "variantQuantities"
  | "setSelectedVariantId"
  | "setSelectedStoreUnitId"
  | "setVariantQuantity"
  | "detailVariant"
  | "customizationConfig"
  | "visibleCustomizationFields"
  | "customizationValues"
  | "customizationValidation"
  | "updateCustomizationField"
  | "detailMedia"
> & {
  product: NonNullable<StorefrontProductDialogProps["product"]>;
  customizationDraft?: StorefrontCustomization;
  studioSessionKey?: number;
  setCustomizationAssets?: (assets: {
    logoAssetKey?: string;
    previewAssetKey?: string;
  }) => void;
  setCustomizationUploadState?: (state: CustomizationStudioUploadState) => void;
  setCustomizationStudioPending?: (pending: boolean) => void;
  setCustomizationStudioSpecs?: (specs: {
    customText?: string;
    secondaryText?: string;
    fontFamily?: string;
    textColor?: string;
  }) => void;
};
export function StorefrontProductInformation({
  product,
  setProductReviewOpenRequest,
  setSelectedId,
  selectCategory,
  detailUnit,
  variantQuantities,
  setSelectedVariantId,
  setSelectedStoreUnitId,
  setVariantQuantity,
  detailVariant,
  customizationConfig,
  visibleCustomizationFields,
  customizationValues,
  customizationValidation,
  updateCustomizationField,
  detailMedia,
  customizationDraft,
  studioSessionKey,
  setCustomizationAssets,
  setCustomizationUploadState,
  setCustomizationStudioPending,
  setCustomizationStudioSpecs,
}: Props) {
  const autoFilledFileValueRef = React.useRef<string | null>(null);
  const studioRef = React.useRef<StorefrontCustomizerStudioHandle | null>(null);
  const latestLogoAssetKeyRef = React.useRef<string | undefined>(
    customizationDraft?.logoAssetKey,
  );
  React.useEffect(() => {
    latestLogoAssetKeyRef.current = customizationDraft?.logoAssetKey;
  }, [product.productId, studioSessionKey]);
  const initialStudioState = React.useMemo(
    () =>
      deriveInitialCustomizerStudioState(
        customizationDraft,
        customizationConfig?.fields ?? visibleCustomizationFields,
      ),
    // Computed once per product/edit session when the studio mounts
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [product.productId, studioSessionKey, customizationConfig?.id],
  );
  return (
    <div className="min-w-0">
      {product.brand && (
        <p className="text-xs font-medium text-slate-400">{product.brand}</p>
      )}
      <h3 className="text-base font-extrabold leading-snug text-slate-900 dark:text-white">
        {product.productName}
      </h3>

      {/* شريط التقييمات والنجوم السريع مع زر كتابة التقييم */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50/80 p-2.5 ring-1 ring-slate-200/70 dark:bg-slate-800/60 dark:ring-slate-700/80">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-0.5 text-amber-500">
            {[1, 2, 3, 4, 5].map((s) => (
              <Star
                key={s}
                aria-hidden
                className={`size-3.5 ${
                  product?.reviewsCount &&
                  s <= Math.round(Number(product?.ratingAverage ?? 0))
                    ? "fill-current text-amber-400"
                    : "text-slate-300 dark:text-slate-600"
                }`}
              />
            ))}
          </div>
          {product?.reviewsCount ? (
            <>
              <span className="font-mono text-xs font-black text-slate-800 dark:text-slate-100">
                {Number(product.ratingAverage ?? 0).toFixed(1)}
              </span>
              <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                {`(${formatQuantity(product.reviewsCount)} تقييم معتمد)`}
              </span>
            </>
          ) : (
            <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
              لا توجد تقييمات بعد — كن أول من يقيّم المنتج
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            setProductReviewOpenRequest({
              open: true,
              orderNumber: null,
            });
            document
              .getElementById("storefront-product-reviews")
              ?.scrollIntoView({ behavior: "smooth" });
          }}
          className="inline-flex items-center gap-1 rounded-lg bg-[#1d1d1f] px-2.5 py-1 text-[11px] font-black text-white shadow-xs transition hover:bg-slate-800 active:scale-95 dark:bg-white dark:text-[#1d1d1f]"
        >
          <Star aria-hidden className="size-3 fill-current" />
          <span>اكتب تقييمك</span>
        </button>
      </div>

      {product.description && (
        <p className="mt-3 whitespace-pre-line text-xs leading-6 text-slate-600 dark:text-slate-300">
          {product.description}
        </p>
      )}
      {product.category && (
        <p className="mt-1 text-xs text-slate-500">الفئة: {product.category}</p>
      )}
      {product.categoryId != null && product.category && (
        <button
          type="button"
          onClick={() => {
            setSelectedId(null);
            selectCategory(product!.categoryId!);
          }}
          className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-[#f5f5f7] px-3 py-1.5 text-[11px] font-bold text-slate-800 transition hover:border-[var(--store-brand)] hover:text-[var(--store-brand)] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          aria-label={`تصفح منتجات فئة ${product.category}`}
        >
          <Store aria-hidden className="size-3.5" /> تصفح منتجات «
          {product.category}»{" "}
          <ArrowRight aria-hidden className="size-3.5 rotate-180" />
        </button>
      )}
      <p className="mt-0.5 text-xs text-slate-500">
        الوحدة: {detailUnit?.unitName ?? product.unitName}
      </p>
      <StorefrontVariantChoices
        product={product}
        detailUnit={detailUnit}
        variantQuantities={variantQuantities}
        setSelectedVariantId={setSelectedVariantId}
        setSelectedStoreUnitId={setSelectedStoreUnitId}
        setVariantQuantity={setVariantQuantity}
        detailVariant={detailVariant}
      />
      {product.isCustomizable && !customizationConfig ? (
        <div
          role="status"
          className="mt-3 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-sm font-bold text-[var(--sem-warn)]"
        >
          إعداد حقول التخصيص غير مكتمل لهذا المنتج. تواصل معنا أو حاول لاحقاً.
        </div>
      ) : customizationConfig ? (
        <section
          className="mt-3 rounded-2xl border border-slate-200/90 bg-[#f5f5f7] p-3.5 dark:border-slate-800 dark:bg-slate-900/70"
          aria-label="خيارات تخصيص المنتج"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-bold text-slate-900 dark:text-white">
                {customizationConfig.title}
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                {customizationConfig.description ??
                  "أكمل الحقول المطلوبة قبل إضافة المنتج للسلة."}
              </p>
            </div>
            <Tag aria-hidden className="size-4 shrink-0 text-[var(--store-brand)]" />
          </div>
          <div className="mt-3 space-y-2.5">
            {visibleCustomizationFields.map((field) => {
              const controlId = `storefront-customization-${field.id}`;
              const labelId = `${controlId}-label`;
              const hintId =
                field.fieldType === "FILE" ? `${controlId}-hint` : undefined;
              const invalid =
                field.isRequired &&
                !(customizationValues[field.fieldKey] ?? "").trim() &&
                Boolean(customizationValidation);
              const describedBy =
                [hintId, invalid ? "storefront-customization-error" : undefined]
                  .filter(Boolean)
                  .join(" ") || undefined;
              return (
                <div
                  key={field.id}
                  className="block text-xs font-bold text-slate-900 dark:text-slate-100"
                >
                  <label
                    id={labelId}
                    htmlFor={
                      field.fieldType === "SWATCH" ? undefined : controlId
                    }
                  >
                    {field.label}
                    {field.isRequired && (
                      <span
                        aria-hidden="true"
                        className="text-[var(--store-accent)]"
                      >
                        {" "}
                        *
                      </span>
                    )}
                    {field.isRequired && (
                      <span className="sr-only"> — مطلوب</span>
                    )}
                  </label>
                  <CustomizationFieldControl
                    field={field}
                    value={customizationValues[field.fieldKey] ?? ""}
                    onChange={(value) => {
                      updateCustomizationField(field, value);
                      const primaryField = visibleCustomizationFields.find(
                        (f) => f.fieldType === "TEXT" || f.fieldType === "TEXTAREA",
                      );
                      const syncPrimaryText =
                        primaryField && field.fieldKey === primaryField.fieldKey
                          ? value.split(" | السطر الثاني:")[0]!.split(" | الخط:")[0]!.split(" | اللون:")[0]!
                          : undefined;
                      if (studioRef.current) {
                        studioRef.current.invalidateSavedPreview(syncPrimaryText);
                      } else {
                        setCustomizationAssets?.({
                          logoAssetKey: latestLogoAssetKeyRef.current,
                          previewAssetKey: undefined,
                        });
                      }
                    }}
                    controlId={controlId}
                    labelId={labelId}
                    describedBy={describedBy}
                    invalid={invalid}
                  />
                  {field.fieldType === "FILE" && (
                    <span
                      id={hintId}
                      className="mt-1 block text-xs font-medium text-slate-500 dark:text-slate-400"
                    >
                      ارفع الشعار من استوديو المعاينة الحية أدناه ليُحفظ مع الطلب أو اكتب مرجع التصميم.
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {customizationValidation && (
            <p
              id="storefront-customization-error"
              role="alert"
              className="mt-2 rounded-xl bg-[var(--store-accent)]/10 px-2.5 py-2 text-xs font-bold text-[var(--store-accent-strong)]"
            >
              {customizationValidation}
            </p>
          )}
        </section>
      ) : null}

      {product.isCustomizable && Boolean(customizationConfig) && (
        <StorefrontCustomizerStudio
          key={`${product.productId}:${studioSessionKey ?? 0}`}
          studioRef={studioRef}
          initialState={initialStudioState}
          productName={product.productName}
          baseImageUrl={detailMedia.fallbackUrl ?? product.imageUrl}
          onAssetsChange={(assets) => {
            latestLogoAssetKeyRef.current = assets.logoAssetKey;
            setCustomizationAssets?.(assets);
            const fileField = visibleCustomizationFields.find(
              (f) => f.fieldType === "FILE",
            );
            if (!fileField) return;
            const currentFileVal = (customizationValues[fileField.fieldKey] ?? "").trim();
            if (assets.logoAssetKey && !currentFileVal) {
              autoFilledFileValueRef.current = "شعار مرفوع مع الطلب";
              updateCustomizationField(fileField, "شعار مرفوع مع الطلب");
            } else if (
              !assets.logoAssetKey &&
              currentFileVal &&
              (currentFileVal === "شعار مرفوع مع الطلب" ||
                currentFileVal === "شعار مرفق من استوديو المعاينة الحية" ||
                currentFileVal === autoFilledFileValueRef.current)
            ) {
              autoFilledFileValueRef.current = null;
              updateCustomizationField(fileField, "");
            }
          }}
          onUploadStateChange={setCustomizationUploadState}
          onPendingApprovalChange={setCustomizationStudioPending}
          onApplyCustomization={(customData) => {
            latestLogoAssetKeyRef.current = customData.logoAssetKey;
            setCustomizationAssets?.({
              logoAssetKey: customData.logoAssetKey,
              previewAssetKey: customData.previewAssetKey,
            });
            const secClean = customData.secondaryText?.trim() || "";
            const fontDisplay = customData.fontLabel || customData.fontFamily;
            const colorDisplay = customData.colorLabel
              ? `${customData.colorLabel} (${customData.textColor})`
              : customData.textColor;
            setCustomizationStudioSpecs?.({
              customText: customData.customText.trim() || undefined,
              secondaryText: secClean || undefined,
              fontFamily: fontDisplay,
              textColor: colorDisplay,
            });
            const textFields = visibleCustomizationFields.filter(
              (f) => f.fieldType === "TEXT" || f.fieldType === "TEXTAREA",
            );
            const primaryField = textFields[0];
            const secondaryField = visibleCustomizationFields.find((f) =>
              /^(secondary_?text|line_?2|subtitle|sub_?text)$/i.test(f.fieldKey),
            );
            const fontField = visibleCustomizationFields.find((f) =>
              /^(font|font_?family|arabic_?font)$/i.test(f.fieldKey),
            );
            const colorField = visibleCustomizationFields.find((f) =>
              /^(text_?color|print_?color|engraving_?color|color)$/i.test(f.fieldKey),
            );
            const resolveFieldVal = (
              field: (typeof visibleCustomizationFields)[number],
              candidates: string[],
            ): string | null => {
              if (field.fieldType === "SELECT" || field.fieldType === "SWATCH") {
                const opt = field.options.find((o) =>
                  candidates.some(
                    (c) =>
                      c &&
                      (o.value.toLowerCase() === c.toLowerCase() ||
                        o.label === c),
                  ),
                );
                return opt ? opt.value : null;
              }
              return candidates.find(Boolean) ?? null;
            };
            let handledSecondary = false;
            if (secondaryField && secClean) {
              const val = resolveFieldVal(secondaryField, [secClean]);
              if (val != null) {
                updateCustomizationField(secondaryField, val.slice(0, secondaryField.maxLength ?? 2000));
                handledSecondary = true;
              }
            }
            let handledFont = false;
            if (fontField) {
              const val = resolveFieldVal(fontField, [customData.fontFamily, fontDisplay]);
              if (val != null) {
                updateCustomizationField(fontField, val);
                handledFont = true;
              }
            }
            let handledColor = false;
            if (colorField) {
              const val = resolveFieldVal(colorField, [
                customData.textColor,
                customData.colorLabel ?? "",
                colorDisplay,
              ]);
              if (val != null) {
                updateCustomizationField(colorField, val);
                handledColor = true;
              }
            }
            const includeNonDefaultTypography =
              Boolean(secClean) ||
              customData.fontFamily !== "cairo" ||
              customData.textColor !== "#D4AF37";
            const extraParts = [
              !handledSecondary && secClean ? `السطر الثاني: ${secClean}` : null,
              !handledFont && includeNonDefaultTypography ? `الخط: ${fontDisplay}` : null,
              !handledColor && includeNonDefaultTypography ? `اللون: ${colorDisplay}` : null,
            ].filter(Boolean) as string[];
            const notesField = textFields.find(
              (f) => f !== primaryField && f !== secondaryField,
            );
            if (notesField && extraParts.length > 0) {
              updateCustomizationField(
                notesField,
                extraParts.join(" | ").slice(0, notesField.maxLength ?? 2000),
              );
              if (primaryField && customData.customText) {
                updateCustomizationField(
                  primaryField,
                  customData.customText.slice(0, primaryField.maxLength ?? 2000),
                );
              }
            } else if (primaryField && (customData.customText || extraParts.length > 0)) {
              const combined = [
                customData.customText.trim(),
                ...extraParts,
              ]
                .filter(Boolean)
                .join(" | ")
                .slice(0, primaryField.maxLength ?? 2000);
              if (combined) updateCustomizationField(primaryField, combined);
            }
            const fileField = visibleCustomizationFields.find(
              (f) => f.fieldType === "FILE",
            );
            if (fileField && customData.hasLogo) {
              const nextFileLabel =
                customData.logoFileName || "شعار مرفق من استوديو المعاينة الحية";
              autoFilledFileValueRef.current = nextFileLabel;
              updateCustomizationField(fileField, nextFileLabel);
            }
          }}
          className="mt-4"
        />
      )}
      <div className="mt-3 flex items-baseline gap-2">
        <p className="text-xl font-extrabold text-money-positive">
          {priceLabel(detailUnit?.salePrice ?? detailUnit?.price ?? null)}
        </p>
        {detailUnit?.salePrice != null &&
          detailUnit.price != null &&
          Number(detailUnit.salePrice) < Number(detailUnit.price) && (
            <span className="text-sm text-slate-400 line-through">
              {money(detailUnit.price)}
            </span>
          )}
      </div>
      {!product.isCustomizable && detailUnit?.promotionName && (
        <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-700 dark:bg-amber-500/15 dark:text-amber-400">
          <Tag aria-hidden className="size-3" /> {detailUnit.promotionName}
        </span>
      )}
      {!product.isCustomizable && (
        <p
          className={`mt-2 text-xs font-bold ${detailUnit?.inStock ? "text-[var(--stock-ok)]" : "text-stock-out"}`}
        >
          {detailUnit?.inStock
            ? detailUnit.stockLeft != null
              ? `متوفّر — بقي ${formatQuantity(detailUnit.stockLeft)} فقط، سارع بالطلب`
              : "متوفّر"
            : "غير متوفّر حالياً"}
        </p>
      )}
      {!product.isCustomizable && product.soldCount >= 3 && (
        <p className="mt-1 flex items-center gap-1 text-xs font-bold text-orange-500">
          <Flame aria-hidden className="size-3.5" />{" "}
          {product.soldCount >= 10
            ? "من الأكثر مبيعاً"
            : `بيع ${formatQuantity(product.soldCount)} مرة`}
        </p>
      )}
    </div>
  );
}
