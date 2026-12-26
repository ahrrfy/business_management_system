import React from "react";
import { Banknote, MessageCircle, Phone, Truck } from "lucide-react";
import { fmtInt } from "@/lib/money";
import { toIraqiWhatsAppDigits } from "./storefrontCatalogModel";

interface StoreTrustAndHelpProps {
  whatsappNumber?: string | null;
  freeShippingThreshold: number;
  freeShippingThresholdBaghdad?: number | string | null;
  freeShippingThresholdGovernorates?: number | string | null;
}

export function StoreTrustAndHelp({
  whatsappNumber,
  freeShippingThreshold,
  freeShippingThresholdBaghdad,
  freeShippingThresholdGovernorates,
}: StoreTrustAndHelpProps) {
  const baghdadThr = Number(freeShippingThresholdBaghdad ?? freeShippingThreshold ?? 0);
  const govThr = Number(freeShippingThresholdGovernorates ?? 0);

  const shippingLabel =
    baghdadThr > 0 && govThr > 0 && baghdadThr !== govThr
      ? `توصيل مجاني لبغداد من ${fmtInt(baghdadThr)} د.ع وللمحافظات من ${fmtInt(govThr)} د.ع`
      : freeShippingThreshold > 0
        ? `توصيل مجاني للطلبات من ${fmtInt(freeShippingThreshold)} د.ع`
        : "توصيل سريع لكافة المحافظات";

  const cleanWhatsapp = whatsappNumber?.trim();

  return (
    <section
      aria-label="مزايا الطلب من المتجر"
      className="mt-4 rounded-2xl border border-slate-900/[0.06] bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
        <span className="inline-flex items-center gap-1.5">
          <Truck aria-hidden className="size-3.5 text-[var(--store-brand)]" />
          <span>{shippingLabel}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Banknote aria-hidden className="size-3.5 text-[var(--store-brand)]" />
          <span>الدفع نقداً عند الاستلام</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Phone aria-hidden className="size-3.5 text-[var(--store-brand)]" />
          <span>تأكيد الطلب قبل الإرسال</span>
        </span>
        {cleanWhatsapp && (
          <a
            href={`https://wa.me/${toIraqiWhatsAppDigits(cleanWhatsapp)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-full bg-[#0A6B53]/10 px-2.5 py-1 text-[11px] font-bold text-[#0A6B53] transition hover:bg-[#0A6B53]/15 dark:text-emerald-400"
          >
            <MessageCircle aria-hidden className="size-3.5" />
            <span>مساعدة واتساب المباشرة</span>
          </a>
        )}
      </div>
    </section>
  );
}
