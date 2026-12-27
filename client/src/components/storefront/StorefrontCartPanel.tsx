import { StorefrontB2BQuoteButton } from "@/components/storefront/StorefrontB2BQuoteButton";
import {
  type CartLine,
  money,
} from "@/components/storefront/storefrontCartMath";
import { type Panel } from "@/components/storefront/storefrontCatalogModel";
import {
  CuratedRow,
  type RowProduct,
} from "@/components/storefront/StorefrontCuratedRows";
import { summarizeStorefrontCustomization } from "@/components/storefront/storefrontCustomizationModel";
import { ProductImage } from "@/components/storefront/StorefrontMedia";
import { StorefrontPanelShell } from "@/components/storefront/StorefrontPanelShell";
import { storefrontProductCanBeOrdered } from "@/components/storefront/StorefrontRecommendations";
import { StorefrontShippingBar } from "@/components/storefront/StorefrontShippingBar";
import { formatQuantity } from "@/lib/money";
import { type RouterOutputs, trpc } from "@/lib/trpc";
import { buildStorefrontCartMessage, openWhatsApp } from "@/lib/whatsapp";
import {
  ArrowRight,
  MessageCircle,
  Minus,
  Pencil,
  Plus,
  Share2,
  ShoppingCart,
  Tag,
  Trash2,
} from "lucide-react";
import React from "react";
export interface StorefrontCartPanelProps {
  setPanel: React.Dispatch<React.SetStateAction<Panel>>;
  cartLines: CartLine[];
  setQty: (cartKey: string, qty: number) => void;
  onEditLine?: (line: CartLine) => void;
  cartRecommendations:
    | RouterOutputs["storefront"]["cartRecommendations"]
    | undefined;
  setSelectedId: React.Dispatch<React.SetStateAction<number | null>>;
  addFeaturedToCart: (
    p: RowProduct,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => boolean;
  recentlyAddedProductId: number | null;
  cartSubtotal: number;
  freeThreshold: number;
  setShowWishlist: React.Dispatch<React.SetStateAction<boolean>>;
  scrollToResults: () => void;
  shareCart: () => Promise<void>;
  cartHasCustomization: boolean;
  sharePulseTarget: string | null;
  sharePulseNonce: number;
  openCheckout: () => void;
  storeOpen: boolean;
  orderingEnabled: boolean;
  settingsQ: Pick<
    ReturnType<typeof trpc.storefront.settings.useQuery>,
    "isFetching" | "isError" | "isLoading"
  >;
  settings: RouterOutputs["storefront"]["settings"] | undefined;
}
export function StorefrontCartPanel({
  setPanel,
  cartLines,
  setQty,
  onEditLine,
  cartRecommendations,
  setSelectedId,
  addFeaturedToCart,
  recentlyAddedProductId,
  cartSubtotal,
  freeThreshold,
  setShowWishlist,
  scrollToResults,
  shareCart,
  cartHasCustomization,
  sharePulseTarget,
  sharePulseNonce,
  openCheckout,
  storeOpen,
  orderingEnabled,
  settingsQ,
  settings,
}: StorefrontCartPanelProps) {
  const [emptyVisualFailed, setEmptyVisualFailed] = React.useState(false);

  return (
    <StorefrontPanelShell title="سلة المشتريات" onClose={() => setPanel(null)}>
      {cartLines.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-center text-slate-500 dark:text-slate-400">
          {!emptyVisualFailed ? (
            <img
              src="/visuals/empty-cart.webp"
              alt=""
              aria-hidden="true"
              onError={() => setEmptyVisualFailed(true)}
              className="w-24 h-24 mx-auto object-contain select-none"
              draggable={false}
            />
          ) : (
            <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-[#0A6B53]/10 text-[#0A6B53]">
              <ShoppingCart aria-hidden className="size-9 opacity-80" />
            </div>
          )}
          <p className="mt-3.5 text-sm font-extrabold text-slate-800 dark:text-slate-100">
            سلتك فارغة
          </p>
          <p className="mt-1 text-xs font-medium text-slate-500 dark:text-slate-400">
            تصفّح أقسام المكتبة وأضف ما تحتاجه ليصلك لباب البيت
          </p>
          <button
            type="button"
            onClick={() => {
              setPanel(null);
              setShowWishlist(false);
              scrollToResults();
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--store-brand)] px-4 py-2.5 text-xs font-extrabold text-white shadow-xs transition hover:bg-[var(--store-brand-strong)] active:scale-[0.98]"
          >
            تصفّح المنتجات
          </button>
          <div className="mt-6 w-full rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 text-right dark:border-slate-700 dark:bg-slate-900/70">
            <p className="text-xs font-extrabold text-slate-800 dark:text-slate-100">
              طلب عرض سعر رسمي للمدارس والمؤسسات والجملة
            </p>
            <p className="mt-1 text-2xs font-medium leading-relaxed text-slate-600 dark:text-slate-300">
              أضف الأصناف والكميات المطلوبة إلى السلة لتوليد عرض سعر رسمي فوري (PDF)، أو تواصل مباشرةً مع قسم المدارس والمناهج والجملة:
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  openWhatsApp(
                    "07838000017",
                    "مرحباً مكتبة ومطبعة العربية، أرغب بطلب عرض سعر رسمي للمدارس / المؤسسات.",
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600/30 bg-white px-3 py-1.5 text-2xs font-bold text-[#0A6B53] transition hover:bg-emerald-50 dark:border-emerald-500/40 dark:bg-slate-950 dark:text-emerald-400"
              >
                <MessageCircle aria-hidden className="size-3.5" />
                واتساب المدارس والجملة (<span dir="ltr">07838000017</span>)
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-3">
            {cartLines.map((l) => (
              <div
                key={l.cartKey}
                className="flex flex-col gap-2.5 rounded-xl bg-white p-2.5 ring-1 ring-slate-100 sm:flex-row sm:items-center sm:gap-3 dark:bg-slate-900 dark:ring-slate-800"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <ProductImage
                    url={l.imageUrl}
                    alt={l.name}
                    className="size-14 sm:size-16 shrink-0 rounded-xl"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-xs font-bold leading-tight text-slate-800 dark:text-slate-100">
                      {l.name}
                    </p>
                    {summarizeStorefrontCustomization(l.customization) && (
                      <p className="mt-1 line-clamp-2 text-2xs font-bold leading-relaxed text-[#0A6B53] dark:text-emerald-400">
                        تخصيص:{" "}
                        {summarizeStorefrontCustomization(l.customization)}
                      </p>
                    )}
                    <div className="mt-1 flex items-center justify-between sm:justify-start sm:gap-3">
                      <p className="text-sm font-extrabold text-[var(--store-brand)] whitespace-nowrap">
                        {money(l.price)} د.ع
                      </p>
                      <p className="text-2xs sm:text-xs font-bold text-[#59636a] whitespace-nowrap">
                        {l.stockLimit != null
                          ? `المتوفر: ${formatQuantity(l.stockLimit)}`
                          : "متوفر للطلب"}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-between border-t border-slate-100 pt-2 sm:border-0 sm:pt-0 sm:flex-col sm:items-center sm:gap-1.5 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setQty(l.cartKey, l.qty - 1)}
                      aria-label={`إنقاص كمية ${l.name}`}
                      className="flex size-11 items-center justify-center rounded-full bg-slate-100 text-slate-600 transition hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                    >
                      <Minus aria-hidden className="size-3.5" />
                    </button>
                    <span className="w-6 text-center text-sm font-extrabold tabular-nums">
                      {formatQuantity(l.qty)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setQty(l.cartKey, l.qty + 1)}
                      disabled={l.stockLimit != null && l.qty >= l.stockLimit}
                      aria-label={`زيادة كمية ${l.name}`}
                      className="flex size-11 items-center justify-center rounded-full bg-[#1d1d1f] text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500 dark:bg-white dark:text-[#1d1d1f]"
                    >
                      <Plus aria-hidden className="size-3.5" />
                    </button>
                  </div>
                  <div className="flex items-center gap-3">
                    {Boolean(l.customization) && onEditLine && (
                      <button
                        type="button"
                        onClick={() => onEditLine(l)}
                        aria-label={`تعديل تخصيص ${l.name}`}
                        className="flex min-h-11 items-center gap-1 text-xs font-bold text-[var(--store-brand)] hover:underline"
                      >
                        <Pencil aria-hidden className="size-3" />
                        تعديل التخصيص
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setQty(l.cartKey, 0)}
                      aria-label={`حذف ${l.name} من السلة`}
                      className="flex min-h-11 items-center gap-1 text-xs font-medium text-[var(--sem-neg)] hover:underline"
                    >
                      <Trash2 aria-hidden className="size-3" />
                      حذف
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          {cartRecommendations && cartRecommendations.length > 0 && (
            <div className="mt-5 rounded-xl border border-slate-900/[0.08] bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900/60">
              <CuratedRow
                title="أكمل تجهيزك"
                icon={<Tag aria-hidden className="size-4 text-[var(--store-brand)]" />}
                products={cartRecommendations}
                onSelect={setSelectedId}
                onAdd={addFeaturedToCart}
                recentlyAddedId={recentlyAddedProductId}
                canBeOrdered={storefrontProductCanBeOrdered}
              />
            </div>
          )}
          <div className="mt-4 rounded-xl bg-white p-3.5 text-sm ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800">
            <div className="flex justify-between text-slate-500">
              <span>المجموع الفرعي</span>
              <span className="font-extrabold text-slate-800 tabular-nums dark:text-slate-100">
                {money(cartSubtotal)} د.ع
              </span>
            </div>
          </div>
          <StorefrontShippingBar
            cartSubtotal={cartSubtotal}
            freeShippingThreshold={freeThreshold}
            className="mt-3"
          />
          <div className="mt-4 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setPanel(null);
                setShowWishlist(false);
                scrollToResults();
              }}
              className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-[#f5f5f7] py-3 text-xs font-bold text-slate-800 transition hover:bg-slate-200/70 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Plus aria-hidden className="size-4" /> أضف المزيد
            </button>
            <button
              type="button"
              onClick={shareCart}
              disabled={cartHasCustomization}
              title={
                cartHasCustomization
                  ? "رابط السلة لا ينقل تفاصيل التخصيص"
                  : undefined
              }
              className={`store-action-button flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white py-3 text-xs font-bold text-slate-800 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 ${sharePulseTarget === "cart" ? "store-action-button--active" : ""}`}
            >
              <Share2
                key={`share-cart-${sharePulseNonce}`}
                aria-hidden
                className="size-4"
              />{" "}
              مشاركة السلة
            </button>
          </div>
          <button
            onClick={openCheckout}
            disabled={!storeOpen || !orderingEnabled}
            className="store-primary-action store-mobile-action mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--store-brand)] py-4 text-sm font-extrabold text-white shadow-xs transition motion-safe:active:scale-[0.98] hover:bg-[var(--store-brand-strong)] disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-none dark:disabled:bg-slate-800"
          >
            {storeOpen && orderingEnabled ? (
              <>
                متابعة إلى الدفع عند الاستلام
                <ArrowRight aria-hidden className="size-4 rotate-180" />
              </>
            ) : settingsQ.isLoading || settingsQ.isFetching ? (
              "جارٍ التحقق من حالة المتجر"
            ) : settingsQ.isError ? (
              "تعذّر التحقق من استقبال الطلبات — أعد المحاولة"
            ) : storeOpen && !orderingEnabled ? (
              "استقبال الطلبات متوقف مؤقتاً — التصفح متاح"
            ) : (
              "المتجر مغلق مؤقتاً — تعذّر إتمام الطلب"
            )}
          </button>
          {settings?.whatsappNumber && (
            <button
              onClick={() =>
                openWhatsApp(
                  settings!.whatsappNumber,
                  buildStorefrontCartMessage(
                    cartLines.map((l) => ({
                      name: summarizeStorefrontCustomization(l.customization)
                        ? `${l.name} — تخصيص: ${summarizeStorefrontCustomization(l.customization)}`
                        : l.name,
                      quantity: l.qty,
                      total: Number(l.price) * l.qty,
                    })),
                    cartSubtotal,
                  ),
                )
              }
              className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white py-3 text-sm font-bold text-slate-800 transition motion-safe:active:scale-[0.98] hover:border-emerald-500 hover:bg-emerald-50/40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <MessageCircle aria-hidden className="size-4 text-emerald-500" /> أو أرسل سلّتك عبر
              واتساب
            </button>
          )}
          <StorefrontB2BQuoteButton
            cartLines={cartLines}
            cartSubtotal={cartSubtotal}
            orderingEnabled={orderingEnabled}
            turnstileSiteKey={settings?.turnstileSiteKey ?? null}
            className="mt-2 w-full"
          />
        </>
      )}
    </StorefrontPanelShell>
  );
}
