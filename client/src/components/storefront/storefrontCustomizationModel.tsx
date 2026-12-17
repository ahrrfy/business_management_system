import React from "react";
import {
  DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH,
  serializeStorefrontCustomizationIdentity,
} from "@/pages/store/storefrontCustomization";

export function storefrontTurnstileSubmissionReady(
  orderingEnabled: boolean,
  siteKey: string | null | undefined,
  token: string | null | undefined,
): boolean {
  return orderingEnabled && !!siteKey?.trim() && !!token?.trim();
}

export function createStorefrontCatalogSeedBucket(
  now: number = Date.now(),
): string {
  return `sf-${Math.floor(now / (15 * 60 * 1000))}`;
}

export type StorefrontCustomizationKind = "PRINT" | "GIFT";

export type StorefrontCustomizationField = {
  id: number;
  fieldKey: string;
  label: string;
  fieldType: "TEXT" | "TEXTAREA" | "SELECT" | "FILE" | "NUMBER" | "SWATCH";
  isRequired: boolean;
  sortOrder: number;
  maxLength: number | null;
  options: { value: string; label: string; priceDelta: string }[];
  dependency: {
    fieldKey: string;
    operator: "equals" | "notEquals";
    value: string | string[];
  } | null;
  priceDelta: string;
  isActive?: boolean;
};

export type StorefrontCustomizationTemplate = {
  id: number;
  kind: StorefrontCustomizationKind | "GENERAL";
  title: string;
  description: string | null;
  fields: StorefrontCustomizationField[];
};

export type StorefrontCustomization = {
  templateId: number;
  kind: StorefrontCustomizationKind;
  values?: Record<string, string>;
  logoAssetKey?: string;
  previewAssetKey?: string;
  selections?: Array<{
    fieldKey: string;
    label: string;
    value: string;
    displayValue: string;
  }>;
  priceDelta?: string;
  service?: string;
  serviceLabel?: string;
  packaging?: "standard" | "gift";
  recipient?: string;
  message?: string;
  uploadName?: string;
  secondaryText?: string;
  fontFamily?: string;
  textColor?: string;
};

export type StorefrontCustomizationOrderPayload = {
  templateId: number;
  values: Record<string, string>;
  logoAssetKey?: string;
  previewAssetKey?: string;
};

export function buildStorefrontCustomizationPayload(
  customization?: StorefrontCustomization,
): StorefrontCustomizationOrderPayload | undefined {
  if (!customization) return undefined;
  return {
    templateId: customization.templateId,
    values: customization.values ?? {},
    logoAssetKey: customization.logoAssetKey?.trim() || undefined,
    previewAssetKey: customization.previewAssetKey?.trim() || undefined,
  };
}

export type StorefrontCustomizationConfig = {
  id: number;
  kind: StorefrontCustomizationKind;
  title: string;
  description: string | null;
  fields: StorefrontCustomizationField[];
};

export function getStorefrontCustomizationConfig(
  isCustomizable: boolean,
  customizationKind: "PRINT" | "GIFT" | null | undefined,
  template?: StorefrontCustomizationTemplate | null,
): StorefrontCustomizationConfig | null {
  if (!isCustomizable || !customizationKind || !template) return null;
  if (template.kind !== customizationKind && template.kind !== "GENERAL")
    return null;
  return {
    id: template.id,
    kind: customizationKind,
    title: template.title,
    description: template.description,
    fields: template.fields
      .filter((field) => field.isActive !== false)
      .sort((a, b) => a.sortOrder - b.sortOrder),
  };
}

export function CustomizationFieldControl({
  field,
  value,
  onChange,
  controlId,
  labelId,
  describedBy,
  invalid = false,
}: {
  field: StorefrontCustomizationField;
  value: string;
  onChange: (value: string) => void;
  controlId: string;
  labelId: string;
  describedBy?: string;
  invalid?: boolean;
}) {
  const common =
    "mt-1.5 w-full rounded-xl border border-slate-200/90 bg-white px-3 py-2 text-xs font-bold text-[#1d1d1f] outline-none transition focus:border-[var(--store-brand)] focus:ring-1 focus:ring-[var(--store-brand)] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100";
  if (field.fieldType === "SELECT") {
    // ⛔ يبقى `<select>` خامّاً عمداً (لا AppSelect): حقول التخصيص كلّها تتقاسم `common` نفسه —
    // input/textarea/select بارتفاعٍ واحد (~٣٢px) وهويّة المتجر (rounded-xl + لوحة #ead8c8).
    // وارتفاعُ AppSelect مربوطٌ بمقياس الراحة (`--ui-control` = 44px) بأولويّةٍ لا يهزمها صنفٌ
    // من الخارج ⇒ سيصير المنتقي جزيرةً أطول من جيرانه داخل النموذج نفسه. راجع تبرير الموجة.
    return (
      <select
        id={controlId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={field.isRequired}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className={common}
      >
        <option value="">اختر {field.label}</option>
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
            {option.priceDelta !== "0" ? ` (+${option.priceDelta} د.ع)` : ""}
          </option>
        ))}
      </select>
    );
  }
  if (field.fieldType === "SWATCH") {
    return (
      <div
        className="mt-1.5 flex flex-wrap gap-1.5"
        role="radiogroup"
        aria-labelledby={labelId}
        aria-required={field.isRequired}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
      >
        {field.options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            onClick={() => onChange(option.value)}
            className={`min-h-11 rounded-full border px-3 py-1.5 text-xs font-bold transition ${value === option.value ? "border-[var(--store-brand)] bg-[var(--store-brand)] text-white" : "border-slate-200 bg-white text-slate-700 hover:border-[var(--store-brand)] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"}`}
          >
            {option.label}
            {option.priceDelta !== "0" ? ` · +${option.priceDelta}` : ""}
          </button>
        ))}
      </div>
    );
  }
  if (field.fieldType === "TEXTAREA") {
    return (
      <textarea
        id={controlId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={field.isRequired}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        maxLength={
          field.maxLength ?? DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH
        }
        rows={3}
        placeholder={field.label}
        className={`${common} resize-none placeholder:text-[#6c747b]`}
      />
    );
  }
  return (
    <input
      id={controlId}
      type={field.fieldType === "NUMBER" ? "number" : "text"}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      required={field.isRequired}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      maxLength={field.maxLength ?? DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH}
      inputMode={field.fieldType === "NUMBER" ? "numeric" : undefined}
      placeholder={
        field.fieldType === "FILE" ? "اسم الملف أو مرجع التصميم" : field.label
      }
      className={`${common} placeholder:text-[#6c747b]`}
    />
  );
}

export function customizationCartKey(
  productUnitId: number,
  customization?: StorefrontCustomization,
): string {
  return `${productUnitId}:${serializeStorefrontCustomizationIdentity(customization)}`;
}

export function summarizeStorefrontCustomization(
  customization?: StorefrontCustomization,
): string | null {
  if (!customization) return null;
  if (customization.selections?.length) {
    const baseSummary = customization.selections
      .map((selection) => `${selection.label}: ${selection.displayValue}`)
      .join(" • ");
    const extraSpecs = [
      customization.secondaryText && !baseSummary.includes(customization.secondaryText)
        ? `السطر الثانوي: ${customization.secondaryText}`
        : null,
      customization.fontFamily && !baseSummary.includes(customization.fontFamily)
        ? `الخط: ${customization.fontFamily}`
        : null,
      customization.textColor && !baseSummary.includes(customization.textColor)
        ? `اللون: ${customization.textColor}`
        : null,
    ].filter(Boolean);
    return [baseSummary, ...extraSpecs].join(" • ");
  }
  return (
    [
      customization.service,
      customization.packaging === "gift" ? "تغليف هدية" : null,
      customization.recipient ? `إلى: ${customization.recipient}` : null,
      customization.message ? `رسالة: ${customization.message}` : null,
      customization.uploadName ? `ملف: ${customization.uploadName}` : null,
    ]
      .filter(Boolean)
      .join(" • ") || null
  );
}

export const STOREFRONT_PREVIEW_CUSTOMIZATION_TEMPLATE: StorefrontCustomizationTemplate = {
  id: 0,
  kind: "PRINT",
  title: "خصّص طلبك قبل الإضافة",
  description: "وضع معاينة تطويري فقط — القالب الحقيقي يأتي من الخادم بعد تطبيق الهجرة.",
  fields: [
    { id: 0, fieldKey: "service", label: "نوع التنفيذ", fieldType: "SELECT", isRequired: true, sortOrder: 10, maxLength: null, priceDelta: "0", dependency: null, options: [{ value: "text", label: "اسم أو عبارة", priceDelta: "0" }, { value: "file", label: "صورة أو تصميم", priceDelta: "0" }, { value: "full", label: "طباعة كاملة", priceDelta: "0" }] },
    { id: 1, fieldKey: "packaging", label: "التغليف", fieldType: "SELECT", isRequired: false, sortOrder: 20, maxLength: null, priceDelta: "0", dependency: null, options: [{ value: "standard", label: "تغليف عادي", priceDelta: "0" }, { value: "gift", label: "تغليف هدية", priceDelta: "0" }] },
    { id: 2, fieldKey: "message", label: "رسالة أو تفاصيل إضافية", fieldType: "TEXTAREA", isRequired: false, sortOrder: 30, maxLength: 300, priceDelta: "0", dependency: { fieldKey: "service", operator: "equals", value: ["text", "full"] }, options: [] },
    { id: 3, fieldKey: "designFile", label: "مرجع ملف التصميم", fieldType: "FILE", isRequired: true, sortOrder: 40, maxLength: null, priceDelta: "0", dependency: { fieldKey: "service", operator: "equals", value: ["file", "full"] }, options: [] },
  ],
};

export function computeSelectedStorefrontCustomization(
  customizationConfig: StorefrontCustomizationConfig | null,
  visibleCustomizationFields: StorefrontCustomizationField[],
  customizationValues: Record<string, string | undefined>,
  customizationDraft: StorefrontCustomization,
): StorefrontCustomization | undefined {
  if (!customizationConfig) return undefined;
  const values = Object.fromEntries(
    visibleCustomizationFields.flatMap((field) => {
      const value = customizationValues[field.fieldKey]?.trim() ?? "";
      return value ? [[field.fieldKey, value]] : [];
    }),
  );
  const selections = visibleCustomizationFields.flatMap((field) => {
    const value = values[field.fieldKey]?.trim() ?? "";
    if (!value) return [];
    return [
      {
        fieldKey: field.fieldKey,
        label: field.label,
        value,
        displayValue:
          field.options.find((option) => option.value === value)?.label ?? value,
      },
    ];
  });
  const priceDelta = visibleCustomizationFields.reduce((sum, field) => {
    const value = values[field.fieldKey]?.trim() ?? "";
    if (!value) return sum;
    return (
      sum +
      Number(field.priceDelta || 0) +
      Number(
        field.options.find((option) => option.value === value)?.priceDelta ?? 0,
      )
    );
  }, 0);
  return {
    ...customizationDraft,
    templateId: customizationConfig.id,
    kind: customizationConfig.kind,
    values,
    selections,
    priceDelta: priceDelta.toFixed(2),
  };
}
