export type Panel =
  | null
  | "cart"
  | "checkout"
  | "confirmation"
  | "track"
  | "label";

export type AvailabilityFilter = "IN_STOCK" | "ALL";

export type PriceFilter =
  | "ALL"
  | "ON_SALE"
  | "UNDER_5000"
  | "FROM_5000_TO_15000"
  | "OVER_15000";

export type CatalogSort =
  | "RECOMMENDED"
  | "PRICE_ASC"
  | "PRICE_DESC"
  | "BEST_SELLERS";

export type StorefrontSource = "settings" | "categories" | "offers" | "catalog";

export const STOREFRONT_SOURCE_LABELS: Record<StorefrontSource, string> = {
  settings: "إعدادات المتجر",
  categories: "الفئات والأقسام",
  offers: "العروض",
  catalog: "المنتجات",
};

export function collectStorefrontFailures(
  failed: Record<StorefrontSource, boolean>,
): StorefrontSource[] {
  return (Object.keys(STOREFRONT_SOURCE_LABELS) as StorefrontSource[]).filter(
    (source) => failed[source],
  );
}

export function storefrontCategoryCount(
  category: { productCount: number; availableCount?: number },
  availability: AvailabilityFilter,
): number {
  return availability === "IN_STOCK"
    ? (category.availableCount ?? category.productCount)
    : category.productCount;
}

export function shouldAutoLoadStorefrontNextPage(input: {
  isIntersecting: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
}): boolean {
  return (
    input.isIntersecting &&
    input.hasNextPage &&
    !input.isFetchingNextPage &&
    !input.isError
  );
}

export function matchesPriceFilter(
  price: number | null | undefined,
  filter: PriceFilter,
  onSale = false,
): boolean {
  if (filter === "ALL") return true;
  if (filter === "ON_SALE") return onSale;
  if (price == null || !Number.isFinite(price)) return false;
  switch (filter) {
    case "UNDER_5000":
      return price < 5_000;
    case "FROM_5000_TO_15000":
      return price >= 5_000 && price <= 15_000;
    case "OVER_15000":
      return price > 15_000;
    default:
      return true;
  }
}

export function hasStorefrontAnalyticsConsent(): boolean {
  try {
    const raw = window.localStorage.getItem("arabia_store_consent_v1");
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { analytics?: unknown };
    return parsed.analytics === true;
  } catch {
    return false;
  }
}

export type ShareFeedbackTone = "ok" | "info" | "warn" | "err";

export const SHARE_FEEDBACK_TONE_CLASS: Record<ShareFeedbackTone, string> = {
  ok: "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  info: "border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)] text-[var(--sem-info)]",
  warn: "border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  err: "border-[var(--sem-neg)]/30 bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]",
};

export function formatStorefrontReservationDeadline(
  value: Date | string,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "وقت غير متاح";
  return new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Baghdad",
  }).format(date);
}

export const STORE_NAME = "مكتبة ومطبعة العربية";
export const STORE_ORDERS_PHONE = "07838666999";
export const STORE_B2B_PHONE = "07838000017";
export const STORE_SOCIAL_PRIMARY = "@alarabiya_st";
export const STORE_SOCIAL_SECONDARY = "@alarabiya_st2";

export function toIraqiWhatsAppDigits(rawPhone: string): string {
  const digits = rawPhone.replace(/[^\d]/g, "");
  if (digits.startsWith("00964")) return digits.slice(2);
  if (digits.startsWith("07") && digits.length === 11) return `964${digits.slice(1)}`;
  return digits;
}
export const STORE_TAGLINE =
  "قرطاسية • طباعة • هدايا — يصلك أينما كنت في العراق";

/** An explicit empty collection stays empty; undefined delegates to the category/search scope. */
export function storefrontCatalogProductScope(
  showWishlist: boolean,
  wishlistIds: ReadonlySet<number>,
  thematicIds?: readonly number[],
): number[] | undefined {
  if (showWishlist) {
    const scope = thematicIds == null ? null : new Set(thematicIds);
    return Array.from(wishlistIds)
      .filter((id) => scope == null || scope.has(id))
      .slice(0, 500);
  }
  return thematicIds?.slice(0, 500);
}

export const STOREFRONT_FIVE_COL_MEDIA_QUERY = "(min-width: 1280px)";

export function storefrontInlineBannerGroupSize(isFiveColumn: boolean): number {
  return isFiveColumn ? 10 : 12;
}

export function storefrontCatalogPageLimit(isFiveColumn: boolean): number {
  return isFiveColumn ? 20 : 24;
}

const EASTERN_ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

function toAsciiDigits(input: string): string {
  return input.replace(/[٠-٩]/g, (ch) =>
    String(EASTERN_ARABIC_DIGITS.indexOf(ch)),
  );
}

/**
 * يكتشف الأكواد المخزنية والرقمية الخام (مثل `1-16`, `2-192`, `C-198`, `SKU-104`, `PR-22`)
 * كي لا تظهر فوق اسم المنتج للزبون بدل الماركة أو التصنيف الحقيقي.
 */
export function isRawWarehouseCode(
  value: string | null | undefined,
): boolean {
  if (value == null) return true;
  const trimmed = toAsciiDigits(String(value)).trim();
  if (!trimmed) return true;
  if (/^3m$/i.test(trimmed)) return false;
  if (/^(?:n\/a|na|null|none|undefined|-+|—+|بدون|غير\s*محدد)$/i.test(trimmed)) {
    return true;
  }
  // أرقام وفواصل/شرطات فقط (مثل 1-16 أو 2-192 أو 12/04)
  if (/^[\d\s._/#+-]+$/.test(trimmed)) return true;
  // بادئات مخزنية داخلية شائعة (SKU-..., PR-..., ALR-..., ITEM-..., CODE-...)
  if (
    /^(?:sku|pr|prd|item|code|ref|bin|loc|wh|id|no|num|alr|qr|bc)[-_\s.#:/]*[a-z0-9._/-]+$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  // رموز كود قصيرة بحروف لاتينية وأرقام (مثل C-198, A12, B-04-2, A4)
  if (/^[A-Za-z]{1,3}[-_./\s]?\d+(?:[-_./]\d+)*[A-Za-z]?$/.test(trimmed)) {
    return true;
  }
  if (/^\d+(?:[-_./]\d+)*[-_./\s][A-Za-z]{1,3}$/.test(trimmed)) {
    return true;
  }
  if (/^\d{2,}[A-Za-z]{1,3}$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * يعيد اسم ماركة حقيقي أو تصنيفاً مفيداً للزبون، أو `null` إذا كانت القيم أكواداً مخزنية خاماً.
 */
export function resolveCustomerFacingBrandOrCategory(
  brand: string | null | undefined,
  category?: string | null,
): string | null {
  if (brand && !isRawWarehouseCode(brand)) {
    return brand.trim();
  }
  if (category && !isRawWarehouseCode(category)) {
    return category.trim();
  }
  return null;
}

const ARABIC_HAMZA_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|[\s«"'(،؛:—-])الاعدادي(?=$|[\s»"').،؛:!؟—-])/g, "$1الإعدادي"],
  [/(^|[\s«"'(،؛:—-])الاعدادية(?=$|[\s»"').،؛:!؟—-])/g, "$1الإعدادية"],
  [/(^|[\s«"'(،؛:—-])الان(?=$|[\s»"').،؛:!؟—-])/g, "$1الآن"],
  [/(^|[\s«"'(،؛:—-])اقوى(?=$|[\s»"').،؛:!؟—-])/g, "$1أقوى"],
  [/(^|[\s«"'(،؛:—-])باقوى(?=$|[\s»"').،؛:!؟—-])/g, "$1بأقوى"],
  [/(^|[\s«"'(،؛:—-])افضل(?=$|[\s»"').،؛:!؟—-])/g, "$1أفضل"],
  [/(^|[\s«"'(،؛:—-])احدث(?=$|[\s»"').،؛:!؟—-])/g, "$1أحدث"],
  [/(^|[\s«"'(،؛:—-])اكبر(?=$|[\s»"').،؛:!؟—-])/g, "$1أكبر"],
  [/(^|[\s«"'(،؛:—-])اسعار(?=$|[\s»"').،؛:!؟—-])/g, "$1أسعار"],
  [/(^|[\s«"'(،؛:—-])ادوات(?=$|[\s»"').،؛:!؟—-])/g, "$1أدوات"],
  [/(^|[\s«"'(،؛:—-])اقلام(?=$|[\s»"').،؛:!؟—-])/g, "$1أقلام"],
  [/(^|[\s«"'(،؛:—-])الوان(?=$|[\s»"').،؛:!؟—-])/g, "$1ألوان"],
];

/** يصحّح أخطاء الهمزات الشائعة في نصوص البنرات والعروض الاحتياطية المعروضة للزبون. */
export function polishStorefrontArabicCopy(
  text: string | null | undefined,
): string {
  if (!text) return "";
  let out = text;
  for (const [pattern, replacement] of ARABIC_HAMZA_FIXES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
