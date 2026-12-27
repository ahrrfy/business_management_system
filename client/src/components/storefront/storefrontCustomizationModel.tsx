import React from "react";
import {
  DEFAULT_STOREFRONT_CUSTOMIZATION_MAX_LENGTH,
  serializeStorefrontCustomizationIdentity,
  storefrontVisibleCustomizationFieldKeys,
} from "@/pages/store/storefrontCustomization";
import { getCachedCustomizationLogoDataUrl } from "./storefrontCustomizationUpload";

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
  logoDataUrl?: string;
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
  customText?: string;
  secondaryText?: string;
  fontFamily?: string;
  textColor?: string;
};

export type StorefrontCustomizerStudioInitialState = {
  customText: string;
  secondaryText: string;
  fontFamily: string;
  textColor: string;
  logoAssetKey?: string;
  logoDataUrl?: string;
  previewAssetKey?: string;
  logoFileName?: string;
  applied: boolean;
};

const STUDIO_FONT_OPTIONS = [
  { id: "cairo", name: "خط كايرو المعاصر" },
  { id: "tajawal", name: "خط تجوال الأنيق" },
  { id: "amiri", name: "خط أميري الكلاسيكي" },
  { id: "scheherazade", name: "خط النسخ الشريف" },
] as const;

const STUDIO_COLOR_OPTIONS = [
  { id: "gold", name: "ذهبي ملكي", hex: "#D4AF37" },
  { id: "silver", name: "فضي مصقول", hex: "#E2E8F0" },
  { id: "black", name: "أسود داكن", hex: "#0F172A" },
  { id: "white", name: "أبيض ناصع", hex: "#FFFFFF" },
  { id: "navy", name: "كحلي فاخر", hex: "#1E3A8A" },
  { id: "emerald", name: "أخضر زمردي", hex: "#0E806A" },
] as const;

export function deriveInitialCustomizerStudioState(
  customization?: StorefrontCustomization | null,
  fields: readonly StorefrontCustomizationField[] = [],
): StorefrontCustomizerStudioInitialState {
  const defaultFont = STUDIO_FONT_OPTIONS[0].id;
  const defaultColor = STUDIO_COLOR_OPTIONS[0].hex;
  if (!customization) {
    return {
      customText: "",
      secondaryText: "",
      fontFamily: defaultFont,
      textColor: defaultColor,
      applied: false,
    };
  }
  const values = customization.values ?? {};
  const textFields = fields.filter(
    (f) => f.fieldType === "TEXT" || f.fieldType === "TEXTAREA",
  );
  const primaryField = textFields[0];
  const secondaryField = fields.find((f) =>
    /^(secondary_?text|line_?2|subtitle|sub_?text)$/i.test(f.fieldKey),
  );
  const fontField = fields.find((f) =>
    /^(font|font_?family|arabic_?font)$/i.test(f.fieldKey),
  );
  const colorField = fields.find((f) =>
    /^(text_?color|print_?color|engraving_?color|color)$/i.test(f.fieldKey),
  );
  const fileField = fields.find((f) => f.fieldType === "FILE");
  const notesField = textFields.find(
    (f) => f !== primaryField && f !== secondaryField,
  );

  const rawPrimary = primaryField ? (values[primaryField.fieldKey] ?? "") : "";
  const rawNotes = notesField ? (values[notesField.fieldKey] ?? "") : "";
  const extractTaggedPart = (prefix: string): string | undefined => {
    for (const source of [rawNotes, rawPrimary]) {
      for (const segment of source.split(" | ")) {
        const trimmed = segment.trim();
        if (trimmed.startsWith(prefix)) {
          const rest = trimmed.slice(prefix.length).trim();
          if (rest) return rest;
        }
      }
    }
    return undefined;
  };

  const customText = (
    customization.customText ??
    rawPrimary
      .split(" | السطر الثاني:")[0]!
      .split(" | الخط:")[0]!
      .split(" | اللون:")[0]!
  ).trim();

  const secondaryText = (
    customization.secondaryText ??
    (secondaryField ? values[secondaryField.fieldKey] : undefined) ??
    extractTaggedPart("السطر الثاني:") ??
    ""
  ).trim();

  const resolveFontId = (candidates: Array<string | undefined>): string => {
    for (const raw of candidates) {
      const clean = raw?.trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      const matched = STUDIO_FONT_OPTIONS.find(
        (f) => f.id === lower || f.name === clean,
      );
      if (matched) return matched.id;
    }
    return defaultFont;
  };

  const resolveColorHex = (candidates: Array<string | undefined>): string => {
    for (const raw of candidates) {
      const clean = raw?.trim();
      if (!clean) continue;
      const hexMatch = clean.match(/#[0-9a-fA-F]{6}/);
      if (hexMatch) {
        const upperHex = hexMatch[0].toUpperCase();
        const preset = STUDIO_COLOR_OPTIONS.find(
          (c) => c.hex.toUpperCase() === upperHex,
        );
        return preset ? preset.hex : upperHex;
      }
      const lower = clean.toLowerCase();
      const matched = STUDIO_COLOR_OPTIONS.find(
        (c) => c.id === lower || c.name === clean || clean.startsWith(c.name),
      );
      if (matched) return matched.hex;
    }
    return defaultColor;
  };

  const fontFamily = resolveFontId([
    customization.fontFamily,
    fontField ? values[fontField.fieldKey] : undefined,
    extractTaggedPart("الخط:"),
  ]);
  const textColor = resolveColorHex([
    customization.textColor,
    colorField ? values[colorField.fieldKey] : undefined,
    extractTaggedPart("اللون:"),
  ]);
  const logoAssetKey = customization.logoAssetKey?.trim() || undefined;
  const logoDataUrl =
    customization.logoDataUrl?.trim() ||
    (logoAssetKey
      ? getCachedCustomizationLogoDataUrl(logoAssetKey)
      : undefined);
  const previewAssetKey = customization.previewAssetKey?.trim() || undefined;
  const logoFileName =
    (
      customization.uploadName ??
      (fileField ? values[fileField.fieldKey] : undefined)
    )?.trim() || undefined;

  const hasSavedContent = Boolean(
    logoAssetKey ||
      previewAssetKey ||
      Object.keys(values).length > 0 ||
      customization.customText ||
      customization.secondaryText ||
      customization.fontFamily ||
      customization.textColor,
  );
  const applied =
    hasSavedContent &&
    Boolean(
      previewAssetKey ||
        logoAssetKey ||
        customText ||
        secondaryText ||
        fontFamily !== defaultFont ||
        textColor !== defaultColor,
    );

  return {
    customText,
    secondaryText,
    fontFamily,
    textColor,
    logoAssetKey,
    logoDataUrl,
    previewAssetKey,
    logoFileName,
    applied,
  };
}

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
        aria-labelledby={labelId}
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
        aria-labelledby={labelId}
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
      aria-labelledby={labelId}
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

export function resolveVisibleStorefrontCustomizationFields(
  customizationConfig: StorefrontCustomizationConfig | null,
  customizationValues: Record<string, string>,
): StorefrontCustomizationField[] {
  const fields = customizationConfig?.fields ?? [];
  const visibleKeys = storefrontVisibleCustomizationFieldKeys(
    fields,
    customizationValues,
  );
  return fields.filter((field) => visibleKeys.has(field.fieldKey));
}

export function applyStorefrontCustomizationFieldUpdate(
  previous: StorefrontCustomization,
  customizationConfig: StorefrontCustomizationConfig | null,
  field: StorefrontCustomizationField,
  value: string,
): StorefrontCustomization {
  const values = { ...(previous.values ?? {}), [field.fieldKey]: value };
  const visibleKeys = storefrontVisibleCustomizationFieldKeys(
    customizationConfig?.fields ?? [],
    values,
  );
  for (const key of Object.keys(values)) {
    if (!visibleKeys.has(key)) delete values[key];
  }
  const next: StorefrontCustomization = {
    ...previous,
    templateId: customizationConfig?.id ?? previous.templateId,
    kind: customizationConfig?.kind ?? previous.kind,
    values,
  };
  if (field.fieldKey === "service") {
    next.service = value;
    next.serviceLabel = field.options.find(
      (option) => option.value === value,
    )?.label;
  }
  if (field.fieldKey === "packaging")
    next.packaging = value as "standard" | "gift";
  if (field.fieldKey === "recipient") next.recipient = value;
  if (field.fieldKey === "message") next.message = value;
  if (field.fieldKey === "designFile") next.uploadName = value;
  return next;
}
