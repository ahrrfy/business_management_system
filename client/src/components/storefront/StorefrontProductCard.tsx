import React, { useMemo, useState } from "react";
import { Heart, Share2, Plus, Minus, PenTool, Package, Eye, Star } from "lucide-react";
import { fmtInt } from "@/lib/money";
import { formatQuantity } from "@shared/quantityFormat";
import { AnimatedAddToCartButton } from "./AnimatedAddToCartButton";
import {
  isRawWarehouseCode,
  resolveCustomerFacingBrandOrCategory,
} from "./storefrontCatalogModel";
import { recommendationNeedsSelection } from "./StorefrontRecommendations";

export { isRawWarehouseCode, resolveCustomerFacingBrandOrCategory };

export interface StorefrontCatalogProduct {
  productId: number;
  productUnitId?: number;
  productName: string;
  brand: string | null;
  price: string | number | null;
  salePrice: string | number | null;
  stockLeft: number | null;
  unitName: string;
  soldCount: number;
  inStock: boolean;
  isBundle?: boolean;
  isCustomizable?: boolean;
  bundleImageUrls?: string[];
  imageUrls?: string[];
  imageUrl?: string | null;
  [key: string]: any;
}

interface StorefrontProductCardProps {
  product: any;
  isWishlisted: boolean;
  heartPulseTarget?: string | null;
  heartPulseNonce?: number;
  sharePulseTarget?: string | null;
  sharePulseNonce?: number;
  onOpen: (productId: number, options?: { openReview?: boolean; orderNumber?: string | null }) => void;
  onAdd: (
    product: any,
    event: React.MouseEvent<HTMLButtonElement>,
    selectedProductUnitId?: number | null,
  ) => boolean;
  onToggleWishlist: (productId: number) => void;
  onShare: (productId: number, productName: string) => void;
  canBeOrdered: (product: any) => boolean;
  actionLabel: string;
  mediaComponent?: React.ReactNode;
  isRecentlyAdded?: boolean;
  cartQuantity?: number;
  getUnitCartQuantity?: (productId: number, productUnitId?: number | null) => number;
  onUpdateQuantity?: (productId: number, delta: number, productUnitId?: number | null) => void;
}

export const StorefrontProductCard = React.memo(function StorefrontProductCard({
  product: p,
  isWishlisted,
  heartPulseTarget,
  heartPulseNonce = 0,
  sharePulseTarget,
  sharePulseNonce = 0,
  onOpen,
  onAdd,
  onToggleWishlist,
  onShare,
  canBeOrdered,
  actionLabel,
  mediaComponent,
  isRecentlyAdded = false,
  cartQuantity = 0,
  getUnitCartQuantity,
  onUpdateQuantity,
}: StorefrontProductCardProps) {
  const productTitle = p.productName ?? p.name ?? "منتج بدون اسم";
  const unitOptions = useMemo(() => {
    if ((p.variants?.length ?? 0) > 1) return [];
    const rawUnits: Array<{
      productUnitId: number;
      unitName: string;
      price: string | number | null;
      salePrice?: string | number | null;
      inStock?: boolean;
      stockLeft?: number | null;
    }> = p.storeUnits?.length
      ? p.storeUnits
      : p.variants?.length === 1 && p.variants[0]?.units?.length
        ? p.variants[0].units
        : [];
    const seen = new Set<string>();
    return rawUnits.filter((u) => {
      if (!u?.unitName) return false;
      const key = `${u.productUnitId ?? ""}:${u.unitName.trim()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [p.storeUnits, p.variants]);

  const [selectedUnitId, setSelectedUnitId] = useState<number | null>(
    p.productUnitId ?? null,
  );
  const activeUnitOption =
    unitOptions.length > 1
      ? (unitOptions.find((u) => u.productUnitId === selectedUnitId) ??
        unitOptions.find((u) => u.inStock !== false) ??
        unitOptions[0] ??
        null)
      : null;

  const basePrice = activeUnitOption ? activeUnitOption.price : p.price;
  const effectiveSale =
    activeUnitOption && activeUnitOption.salePrice !== undefined
      ? activeUnitOption.salePrice
      : p.salePrice;
  const effectiveUnitName = (
    activeUnitOption?.unitName ??
    p.unitName ??
    ""
  ).trim();
  const effectiveStockLeft =
    activeUnitOption && activeUnitOption.stockLeft !== undefined
      ? activeUnitOption.stockLeft
      : p.stockLeft;
  const activeProductUnitId = activeUnitOption?.productUnitId ?? null;
  const effectiveCartQuantity =
    activeProductUnitId != null && getUnitCartQuantity
      ? getUnitCartQuantity(p.productId, activeProductUnitId)
      : cartQuantity;
  const customerMetaLabel = resolveCustomerFacingBrandOrCategory(
    p.brand,
    p.category ?? p.categoryName ?? null,
  );

  const onSale =
    effectiveSale != null &&
    basePrice != null &&
    Number(effectiveSale) < Number(basePrice);
  const pct = onSale
    ? Math.round((1 - Number(effectiveSale) / Number(basePrice)) * 100)
    : 0;
  const savings = onSale ? Number(basePrice) - Number(effectiveSale) : 0;
  const currentPrice = effectiveSale ?? basePrice;
  const selectedUnitOutOfStock =
    activeUnitOption != null &&
    (activeUnitOption.inStock === false ||
      (activeUnitOption.stockLeft != null && activeUnitOption.stockLeft <= 0));
  const orderable = canBeOrdered(p) && !selectedUnitOutOfStock;
  const showAdded = isRecentlyAdded;

  const cardButtonLabel =
    !p.inStock || selectedUnitOutOfStock
      ? "نافد من المخزون"
      : activeUnitOption && !p.isCustomizable
        ? "أضف إلى السلة"
        : (actionLabel ?? "أضف إلى السلة").length > 20
          ? "غير متاح إلكترونياً"
          : (actionLabel ?? "أضف إلى السلة");

  return (
    <article
      className={`store-product-card group relative flex h-full flex-col overflow-hidden rounded-2xl border bg-white dark:bg-slate-900 ${
        showAdded
          ? "border-[var(--store-brand)] ring-2 ring-[var(--store-brand)]/20"
          : p.inStock
          ? "border-slate-900/[0.08] dark:border-slate-800"
          : "border-slate-900/[0.08] opacity-75 dark:border-slate-800"
      }`}
    >
      {/* منطقة صورة المنتج والوسائط — نسبة ثابتة محكمة */}
      <div className="relative aspect-[4/3] w-full shrink-0 overflow-hidden bg-[#f5f5f7] text-right dark:bg-slate-950">
        <button
          type="button"
          onClick={() => onOpen(p.productId)}
          aria-label={`فتح تفاصيل ${productTitle}`}
          className="relative block size-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--store-brand)]"
        >
          {mediaComponent}

          {!p.inStock && (
            <span className="absolute inset-x-0 bottom-0 bg-[#1d1d1f]/85 py-1.5 text-center text-2xs font-bold text-white backdrop-blur-xs">
              نافد حالياً
            </span>
          )}
        </button>

        {/* شريط الشارات والإجراءات العلوي — مبسّط وهادئ */}
        <div className="pointer-events-none absolute inset-x-2 top-2 z-10 flex items-start justify-between gap-1">
          <div className="pointer-events-auto flex flex-wrap items-start gap-1 max-w-[calc(100%-36px)]">
            {!p.inStock && (
              <span className="inline-flex items-center rounded-md bg-[#1d1d1f] px-2 py-0.5 text-2xs font-bold text-white whitespace-nowrap">
                نافد حالياً
              </span>
            )}
            {p.inStock && onSale && pct > 0 && (
              <span className="inline-flex items-center rounded-md bg-[var(--store-accent)] px-1.5 py-0.5 text-2xs font-extrabold text-[#1d1d1f] whitespace-nowrap tabular-nums">
                خصم {pct}٪
              </span>
            )}
            {!onSale && p.isBundle && (
              <span className="inline-flex items-center gap-1 rounded-md bg-slate-900/85 px-1.5 py-0.5 text-2xs font-semibold text-white whitespace-nowrap">
                <Package aria-hidden className="size-2.5" />
                <span>مجموعة</span>
              </span>
            )}
            {p.isCustomizable && (
              <span className="inline-flex items-center rounded-md bg-white/95 px-1.5 py-0.5 text-2xs font-semibold text-slate-800 ring-1 ring-slate-900/10 backdrop-blur-xs whitespace-nowrap dark:bg-slate-900/90 dark:text-slate-100 dark:ring-white/15">
                {p.customizationKind === "PRINT"
                  ? "تخصيص وطباعة"
                  : p.customizationKind === "GIFT"
                    ? "تخصيص وإهداء"
                    : "قابل للتخصيص"}
              </span>
            )}
          </div>

          {/* أزرار الإجراءات — تلتصق باليسار في RTL وتمنع التزاحم */}
          <div className="pointer-events-auto flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onToggleWishlist(p.productId)}
              aria-label={
                isWishlisted
                  ? `إزالة ${productTitle} من المفضلة`
                  : `إضافة ${productTitle} إلى المفضلة`
              }
              aria-pressed={isWishlisted}
              className={`store-action-button flex !size-8 sm:!size-8 !min-h-8 !min-w-8 touch-manipulation items-center justify-center rounded-full bg-white/95 shadow-xs ring-1 ring-slate-900/[0.08] transition-[transform,color] duration-150 ease-out hover:scale-105 active:scale-[0.94] before:absolute before:-inset-2 before:content-[''] dark:bg-slate-800/95 dark:ring-slate-700 ${
                isWishlisted
                  ? "text-rose-600"
                  : "text-slate-500 hover:text-rose-500 dark:text-slate-400"
              } ${heartPulseTarget === `product-${p.productId}` ? "store-action-button--active" : ""}`}
            >
              <Heart
                key={`wishlist-${p.productId}-${heartPulseNonce}`}
                aria-hidden
                className={`size-3 sm:size-3.5 ${isWishlisted ? "fill-current" : ""}`}
              />
            </button>

            {/* زر المشاركة — متاح على الشاشات الكبيرة لتفادي التزاحم على الهواتف */}
            <button
              type="button"
              onClick={() => onShare(p.productId, productTitle)}
              aria-label={`مشاركة ${productTitle}`}
              className={`store-action-button hidden sm:flex !size-8 !min-h-8 !min-w-8 touch-manipulation items-center justify-center rounded-full bg-white/95 text-slate-600 shadow-xs ring-1 ring-slate-900/[0.08] transition-[transform,color] duration-150 ease-out hover:scale-105 hover:text-[var(--store-brand)] active:scale-[0.94] before:absolute before:-inset-1.5 before:content-[''] dark:bg-slate-800/95 dark:text-slate-300 dark:ring-slate-700 ${
                sharePulseTarget === `product-${p.productId}` ? "store-action-button--active" : ""
              }`}
            >
              <Share2
                key={`share-${p.productId}-${sharePulseNonce}`}
                aria-hidden
                className="size-3.5"
              />
            </button>
          </div>
        </div>

        {/* زر نظرة سريعة يظهر بنعومة عند تمرير الماوس على سطح المكتب */}
        <div className="pointer-events-none absolute inset-x-0 bottom-2.5 z-10 hidden justify-center px-4 opacity-0 transition-opacity duration-200 group-hover:opacity-100 md:flex">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen(p.productId);
            }}
            className="pointer-events-none group-hover:pointer-events-auto flex touch-manipulation items-center gap-1.5 rounded-full bg-slate-950/85 px-3 py-1 text-2xs font-black text-white shadow-md backdrop-blur-[12px] transition-[transform,background-color] duration-150 ease-out hover:bg-slate-900 active:scale-[0.95]"
          >
            <Eye aria-hidden className="size-3" />
            <span>نظرة سريعة</span>
          </button>
        </div>
      </div>

      {/* تفاصيل ومعلومات المنتج — تدرج بصري هادئ وواضح */}
      <div className="flex flex-1 flex-col p-3 sm:p-4">
        {(customerMetaLabel || Boolean(p.reviewsCount)) && (
          <div className="mb-1 flex min-h-4 items-center justify-between gap-1">
            {customerMetaLabel ? (
              <span className="truncate text-2xs font-medium text-slate-500 no-underline dark:text-slate-400">
                {customerMetaLabel}
              </span>
            ) : (
              <span />
            )}
            {p.reviewsCount ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(p.productId, { openReview: true });
                }}
                aria-label={`تقييمات ومراجعات ${productTitle}`}
                className="flex items-center gap-0.5 text-2xs font-semibold text-slate-600 shrink-0 transition-opacity hover:opacity-80 dark:text-slate-300"
              >
                <Star aria-hidden className="size-2.5 fill-amber-500 text-amber-500" />
                <span className="font-mono tabular-nums">{Number(p.ratingAverage ?? 5).toFixed(1)}</span>
                <span className="text-slate-400 font-normal font-mono tabular-nums">({formatQuantity(p.reviewsCount)})</span>
              </button>
            ) : null}
          </div>
        )}

        <div className="flex min-h-[2.35rem] sm:min-h-[2.5rem] items-start">
          <button
            type="button"
            onClick={() => onOpen(p.productId)}
            className="w-full rounded text-right focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--store-brand)]"
          >
            <span className="line-clamp-2 text-xs sm:text-[13px] font-semibold leading-snug text-slate-900 transition-colors group-hover:text-[var(--store-brand)] dark:text-slate-100 dark:group-hover:text-emerald-400">
              {productTitle}
            </span>
          </button>
        </div>

        <div className="mt-2 mb-2 flex min-h-[2.25rem] flex-col justify-center">
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="text-sm sm:text-base font-bold tracking-tight text-slate-900 whitespace-nowrap tabular-nums dark:text-white">
              {currentPrice != null ? `${fmtInt(Number(currentPrice))} د.ع` : "غير محدد"}
            </span>
            {effectiveUnitName && unitOptions.length <= 1 && (
              <span className="inline-flex items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-2xs font-medium text-slate-600 no-underline whitespace-nowrap dark:bg-slate-800 dark:text-slate-300">
                / {effectiveUnitName}
              </span>
            )}
            {onSale && basePrice != null && (
              <span className="text-2xs font-medium text-slate-400 line-through whitespace-nowrap tabular-nums">
                {fmtInt(Number(basePrice))} د.ع
              </span>
            )}
          </div>
          {onSale && savings > 0 ? (
            <span className="mt-0.5 text-2xs font-semibold text-[var(--store-brand)] whitespace-nowrap">
              توفير {fmtInt(savings)} د.ع
            </span>
          ) : null}

          {unitOptions.length > 1 && (
            <div
              role="group"
              aria-label={`وحدات بيع ${productTitle}`}
              className="mt-1.5 inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-[#f5f5f7] p-0.5 dark:bg-slate-800"
            >
              {unitOptions.map((u) => {
                const isActive =
                  u.productUnitId === activeUnitOption?.productUnitId;
                return (
                  <button
                    key={`${u.productUnitId}-${u.unitName}`}
                    type="button"
                    aria-pressed={isActive}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedUnitId(u.productUnitId);
                    }}
                    className={`rounded-md px-2 py-0.5 text-2xs font-bold no-underline transition ${
                      isActive
                        ? "bg-white text-[#0A6B53] shadow-2xs ring-1 ring-[#0A6B53]/20 dark:bg-slate-900 dark:text-emerald-400"
                        : "text-slate-600 hover:text-slate-900 dark:text-slate-300"
                    }`}
                  >
                    {u.unitName}
                  </button>
                );
              })}
            </div>
          )}

          {effectiveStockLeft != null &&
            effectiveStockLeft > 0 &&
            effectiveStockLeft <= 5 && (
              <span className="mt-1 truncate text-2xs font-semibold text-[#8A6504] no-underline dark:text-amber-400">
                متبقي {formatQuantity(effectiveStockLeft)} فقط
              </span>
            )}
        </div>

        {/* زر الإضافة السريع للسلة أو وحدة التحكم بالكمية المتحولة — متطابق أفقياً ومرن للهواتف */}
        {!p.isCustomizable && effectiveCartQuantity > 0 && onUpdateQuantity ? (
          <div className="mt-auto flex h-10 w-full items-center justify-between rounded-xl border border-slate-900/12 bg-[#f5f5f7] px-1.5 sm:px-2 text-[#1d1d1f] shadow-2xs dark:border-slate-700 dark:bg-slate-800 dark:text-white">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onUpdateQuantity(p.productId, -1, activeProductUnitId);
              }}
              aria-label={`تقليل كمية ${productTitle}`}
              className="flex size-7 sm:size-8 shrink-0 touch-manipulation items-center justify-center rounded-lg bg-white text-[#1d1d1f] shadow-xs transition-[transform,background-color] duration-100 ease-out hover:bg-slate-100 active:scale-[0.92] dark:bg-slate-900 dark:text-white"
            >
              <Minus aria-hidden className="size-3 sm:size-3.5 stroke-[2.5]" />
            </button>

            <div className="flex min-w-0 flex-1 items-center justify-center gap-1 px-1 font-mono text-xs font-black tabular-nums">
              <span className="text-xs sm:text-sm shrink-0">{formatQuantity(effectiveCartQuantity)}</span>
              <span className="truncate text-2xs font-bold text-slate-600 dark:text-slate-300">
                {effectiveUnitName || "بالسلة"}
              </span>
            </div>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onUpdateQuantity(p.productId, 1, activeProductUnitId);
              }}
              disabled={!recommendationNeedsSelection(p) && effectiveStockLeft != null && effectiveCartQuantity >= effectiveStockLeft}
              aria-label={`زيادة كمية ${productTitle}`}
              className="flex size-7 sm:size-8 shrink-0 touch-manipulation items-center justify-center rounded-lg bg-[#1d1d1f] text-white shadow-xs transition-[transform,background-color] duration-100 ease-out hover:bg-slate-800 active:scale-[0.92] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-[#1d1d1f]"
            >
              <Plus aria-hidden className="size-3 sm:size-3.5 stroke-[2.5]" />
            </button>
          </div>
        ) : (
          <div className="mt-auto w-full">
            <AnimatedAddToCartButton
              size="sm"
              disabled={!orderable}
              label={cardButtonLabel}
              addedLabel="تمت الإضافة"
              icon={p.isCustomizable ? <PenTool aria-hidden className="size-3.5" /> : undefined}
              onAdd={(btnEl) => {
                return onAdd(
                  p,
                  { currentTarget: btnEl, stopPropagation: () => {} } as unknown as React.MouseEvent<HTMLButtonElement>,
                  activeUnitOption?.productUnitId ?? null,
                );
              }}
              cartCount={effectiveCartQuantity}
              showCartCount={false}
            />
          </div>
        )}
      </div>
    </article>
  );
});
