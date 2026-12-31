import { type RouterOutputs } from "@/lib/trpc";
import { Briefcase, Building2, MessageCircle, Package, Phone } from "lucide-react";
import { Link } from "wouter";
import { useOptionalStorefrontConsent } from "./ConsentChoice";
import {
  STORE_B2B_PHONE,
  STORE_NAME,
  STORE_ORDERS_PHONE,
  STORE_SOCIAL_PRIMARY,
  STORE_SOCIAL_SECONDARY,
  STORE_TAGLINE,
  toIraqiWhatsAppDigits,
} from "./storefrontCatalogModel";

interface Props {
  openTrack: (orderNumber?: string) => void;
  settings: RouterOutputs["storefront"]["settings"] | undefined;
}

export function StorefrontFooter({ openTrack, settings }: Props) {
  const consent = useOptionalStorefrontConsent();
  const ordersPhone = settings?.whatsappNumber?.trim() || STORE_ORDERS_PHONE;

  return (
    <footer className="mt-12 border-t border-slate-900/[0.08] bg-white pb-24 dark:border-slate-800 dark:bg-slate-900">
      <div className="mx-auto max-w-[1500px] px-4 py-8 lg:px-8">
        <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <img
              src="/logo.png"
              alt="مكتبة ومطبعة العربية"
              className="h-9 w-auto shrink-0 object-contain"
            />
            <div className="min-w-0">
              <p className="store-display-title text-base font-bold text-slate-900 dark:text-white">
                {STORE_NAME}
              </p>
              <p className="mt-0.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                {STORE_TAGLINE}
              </p>
            </div>
          </div>

          <nav
            className="flex flex-wrap items-center gap-2"
            aria-label="خدمات المتجر والدعم"
          >
            <button
              type="button"
              onClick={() => openTrack()}
              className="flex touch-manipulation items-center gap-1.5 rounded-full border border-slate-200 bg-[#f8f8fa] px-3.5 py-2 text-xs font-semibold text-slate-700 transition-[transform,border-color,background-color] duration-150 ease-out hover:border-slate-300 hover:bg-white active:scale-[0.97] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Package aria-hidden className="size-3.5" />
              تتبّع طلبي
            </button>
            <Link
              href="/apply"
              className="flex touch-manipulation items-center gap-1.5 rounded-full border border-slate-200 bg-[#f8f8fa] px-3.5 py-2 text-xs font-semibold text-slate-700 transition-[transform,border-color,background-color] duration-150 ease-out hover:border-slate-300 hover:bg-white active:scale-[0.97] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Briefcase aria-hidden className="size-3.5" />
              الوظائف
            </Link>
            <a
              href={`https://wa.me/${toIraqiWhatsAppDigits(ordersPhone)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex touch-manipulation items-center gap-1.5 rounded-full border border-slate-200 bg-[#f8f8fa] px-3.5 py-2 text-xs font-semibold text-slate-700 transition-[transform,border-color,background-color] duration-150 ease-out hover:border-slate-300 hover:bg-white active:scale-[0.97] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <MessageCircle aria-hidden className="size-3.5" />
              <span>الطلبات والواتساب:</span>
              <span dir="ltr" className="font-mono font-bold">{ordersPhone}</span>
            </a>
            <a
              href={`https://wa.me/${toIraqiWhatsAppDigits(STORE_B2B_PHONE)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex touch-manipulation items-center gap-1.5 rounded-full border border-slate-200 bg-[#f8f8fa] px-3.5 py-2 text-xs font-semibold text-slate-700 transition-[transform,border-color,background-color] duration-150 ease-out hover:border-slate-300 hover:bg-white active:scale-[0.97] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Building2 aria-hidden className="size-3.5" />
              <span>المدارس والمناهج والجملة:</span>
              <span dir="ltr" className="font-mono font-bold">{STORE_B2B_PHONE}</span>
            </a>
          </nav>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
          <a
            href={`tel:${STORE_ORDERS_PHONE}`}
            className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
          >
            <Phone aria-hidden className="size-3.5" />
            <span>المبيعات:</span>
            <span dir="ltr" className="font-mono font-semibold">{STORE_ORDERS_PHONE}</span>
          </a>
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <a
            href={`tel:${STORE_B2B_PHONE}`}
            className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
          >
            <span>المدارس الأهلية ورياض الأطفال والجملة:</span>
            <span dir="ltr" className="font-mono font-semibold">{STORE_B2B_PHONE}</span>
          </a>
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <a
            href="https://www.instagram.com/alarabiya_st"
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="font-mono font-semibold hover:text-slate-900 dark:hover:text-white"
          >
            {STORE_SOCIAL_PRIMARY}
          </a>
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <a
            href="https://www.instagram.com/alarabiya_st2"
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="font-mono font-semibold hover:text-slate-900 dark:hover:text-white"
          >
            {STORE_SOCIAL_SECONDARY}
          </a>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-900/[0.06] pt-5 text-2xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <Link href="/legal/privacy" className="hover:text-slate-900 dark:hover:text-white">
              سياسة الخصوصية
            </Link>
            <Link href="/legal/terms" className="hover:text-slate-900 dark:hover:text-white">
              الشروط والأحكام
            </Link>
            <Link href="/legal/returns" className="hover:text-slate-900 dark:hover:text-white">
              الاسترجاع والاستبدال
            </Link>
            {consent && (
              <button
                type="button"
                onClick={consent.openPreferences}
                className="hover:text-slate-900 dark:hover:text-white"
              >
                تفضيلات الخصوصية
              </button>
            )}
          </div>
          <span>مكتبة ومطبعة العربية — العراق</span>
        </div>

        <p className="mt-3 text-2xs leading-relaxed text-slate-400 dark:text-slate-500">
          مكتبة العربية علامة تجارية تابعة لشركة الرؤية العربية للتجارة العامة وتجارة المواد والمستلزمات المكتبية والقرطاسية والطباعة والنشر محدودة المسؤولية (شركة خاصة) · شهادة التأسيس: م.ش.أ - 2 - 33186 · الرقم الضريبي: 902278798 · بغداد — العامرية / شارع العمل الشعبي
        </p>
      </div>
    </footer>
  );
}
