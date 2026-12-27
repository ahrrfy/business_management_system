import React from "react";
import { ArrowLeft } from "lucide-react";
import {
  BannerFrame,
  dispatchStorefrontBannerNavigate,
  type StoreBannerCreative,
} from "@/components/store-admin/BannerFrame";
import { polishStorefrontArabicCopy } from "./storefrontCatalogModel";

export type BannerItem = StoreBannerCreative;

export function StorefrontFallbackBanner({
  banner,
  slot = "INLINE",
}: {
  banner: BannerItem;
  slot?: "HERO" | "INLINE";
}) {
  const title = polishStorefrontArabicCopy(banner.title);
  const subtitle = banner.subtitle
    ? polishStorefrontArabicCopy(banner.subtitle)
    : null;
  const ctaLabel = polishStorefrontArabicCopy(banner.ctaLabel || "تسوّق الآن");
  const isHero = slot === "HERO";

  const inner = (
    <div
      className={`relative flex size-full flex-col justify-between overflow-hidden bg-[#0A6B53] text-white ${
        isHero ? "p-4 sm:p-7" : "p-3.5 sm:p-5"
      }`}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-1.5 bg-[#C8940A]"
      />
      <div className="relative z-10 flex items-center gap-2">
        <span className="inline-flex items-center rounded-full bg-[#C8940A] px-2.5 py-0.5 text-2xs font-extrabold text-[#1d1d1f]">
          عروض مكتبة ومطبعة العربية
        </span>
      </div>
      <div className="relative z-10 mt-2 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p
            className={`font-black leading-snug text-white ${
              isHero ? "text-base sm:text-2xl" : "text-sm sm:text-xl"
            }`}
          >
            {title}
          </p>
          {subtitle && (
            <p className="mt-1 line-clamp-2 max-w-2xl text-xs font-medium text-white/90 sm:text-sm">
              {subtitle}
            </p>
          )}
        </div>
        {banner.ctaLabel !== null && (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#C8940A] px-3.5 py-1.5 text-xs font-extrabold text-[#1d1d1f] shadow-xs transition-transform group-hover:scale-[1.02]">
            <span>{ctaLabel}</span>
            <ArrowLeft aria-hidden className="size-3.5" />
          </span>
        )}
      </div>
    </div>
  );

  if (!banner.ctaUrl) {
    return <div className="group relative size-full">{inner}</div>;
  }

  return (
    <a
      href={banner.ctaUrl}
      onClick={(e) => {
        if (
          banner.ctaUrl &&
          e.button === 0 &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.shiftKey &&
          !e.altKey
        ) {
          const handled = dispatchStorefrontBannerNavigate(banner.ctaUrl);
          if (handled) e.preventDefault();
        }
      }}
      className="group relative block size-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C8940A]"
    >
      {inner}
    </a>
  );
}

export function InlineStrip({
  banner,
}: {
  banner: BannerItem;
  tone?: "emerald" | "amber";
}) {
  const polishedBanner: BannerItem = {
    ...banner,
    title: polishStorefrontArabicCopy(banner.title),
    subtitle: banner.subtitle
      ? polishStorefrontArabicCopy(banner.subtitle)
      : banner.subtitle,
    ctaLabel: banner.ctaLabel
      ? polishStorefrontArabicCopy(banner.ctaLabel)
      : banner.ctaLabel,
  };

  return (
    <div className="relative col-span-full aspect-[2/1] sm:aspect-[3/1] overflow-hidden rounded-2xl border border-[#0A6B53]/15 shadow-sm">
      {polishedBanner.imageUrl ? (
        <BannerFrame banner={polishedBanner} slot="INLINE" />
      ) : (
        <StorefrontFallbackBanner banner={polishedBanner} slot="INLINE" />
      )}
    </div>
  );
}
