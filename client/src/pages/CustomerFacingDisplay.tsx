import { useState } from "react";
import { CheckCircle2, Globe, Phone, Tag, User } from "lucide-react";
import { fmt, D } from "@/lib/money";
import { useCustomerFacingDisplay } from "@/lib/realtime";
import type { CustomerFacingDisplayUpdatedPayload } from "@shared/realtimeEvents";

const OFFICIAL_STORE_DOMAIN = "alarabiya.online/store/";
const ORDERS_PHONE = "07838666999";

export default function CustomerFacingDisplay() {
  const [data, setData] = useState<CustomerFacingDisplayUpdatedPayload | null>(null);

  useCustomerFacingDisplay((update) => {
    setData(update);
  });

  const lines = data?.lines ?? [];
  const hasItems = lines.length > 0;
  const total = data?.total ?? "0";
  const discount = data?.discount;
  const changeDue = data?.changeDue;
  const customerName = data?.customerName;
  const totalUnits = lines.reduce((acc, item) => acc + (Number(item.quantity) || 0), 0);

  return (
    <div
      className="min-h-screen bg-[#F5F7F6] text-[#111917] dark:bg-[#090F0D] dark:text-[#F2F6F4] flex flex-col justify-between p-5 md:p-7 select-none"
      dir="rtl"
    >
      {/* ترويسة زجاجية أنيقة */}
      <header
        className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-black/[0.07] bg-white/85 px-5 py-3.5 shadow-xs backdrop-blur-xl dark:border-white/10 dark:bg-white/[0.05]"
        role="banner"
      >
        <div className="flex items-center gap-3.5">
          <div className="flex h-14 items-center justify-center rounded-xl border border-black/[0.08] bg-white px-3 py-1.5 shadow-2xs">
            <img
              src="/logo.png"
              alt="شعار مكتبة ومطبعة العربية"
              className="h-11 w-auto object-contain"
              draggable={false}
            />
          </div>
          <div>
            <div className="text-xl md:text-2xl font-black tracking-tight text-[#111917] dark:text-white">
              مكتبة ومطبعة العربية
            </div>
            <p className="text-xs md:text-sm text-[#52635D] dark:text-[#A6B8B1] font-semibold">
              مكتبة العربية للطباعة والقرطاسية
            </p>
          </div>
        </div>

        {customerName ? (
          <div
            className="inline-flex items-center gap-2 rounded-full border border-[#0A6B53]/25 bg-[#0A6B53]/10 px-4 py-2 text-sm font-extrabold text-[#0A6B53] dark:border-[#0A6B53]/40 dark:bg-[#0A6B53]/20 dark:text-[#7CE2C4]"
            aria-label={`العميل: ${customerName}`}
          >
            <User aria-hidden className="size-4" />
            <span>أهلاً بك، {customerName}</span>
          </div>
        ) : (
          <div className="inline-flex items-center gap-2 rounded-full border border-[#C8940A]/30 bg-[#C8940A]/10 px-4 py-1.5 text-xs md:text-sm font-extrabold text-[#8E6805] dark:text-[#F3C969]">
            <span className="size-2 rounded-full bg-[#0A6B53]" aria-hidden />
            <span>أهلاً وسهلاً بكم</span>
          </div>
        )}
      </header>

      {/* المحتوى الرئيسي: وضع الاستعداد أو قائمة المشتريات */}
      <main className="flex-1 flex flex-col justify-center py-5" role="main">
        {!hasItems ? (
          <div className="mx-auto w-full max-w-2xl rounded-3xl border border-black/[0.07] bg-white p-8 md:p-12 text-center shadow-[0_24px_60px_-30px_rgba(10,107,83,0.18)] dark:border-white/10 dark:bg-white/[0.04]">
            <div className="mx-auto mb-6 flex size-28 items-center justify-center rounded-[26px] border border-[#0A6B53]/15 bg-gradient-to-b from-white to-[#EEF5F2] p-3.5 shadow-[0_18px_36px_-16px_rgba(10,107,83,0.28)] dark:border-white/12 dark:from-white/10 dark:to-white/[0.03]">
              <img
                src="/icons/home/pos.webp"
                alt=""
                aria-hidden="true"
                className="size-full object-contain drop-shadow-sm"
                draggable={false}
              />
            </div>

            <div className="space-y-2">
              <h2 className="text-2xl md:text-3xl font-black tracking-tight text-[#111917] dark:text-white">
                أهلاً وسهلاً بكم في مكتبة ومطبعة العربية
              </h2>
              <p className="mx-auto max-w-md text-sm md:text-base text-[#52635D] dark:text-[#A6B8B1] leading-relaxed">
                تفضّل باختيار مشترياتك — ستظهر تفاصيل فاتورتك هنا فوراً بوضوح.
              </p>
            </div>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-3 border-t border-black/[0.06] pt-6 dark:border-white/10">
              <div className="inline-flex items-center gap-2 rounded-full border border-black/[0.08] bg-[#F7F9F8] px-4 py-2 text-sm font-bold text-[#1B2824] dark:border-white/10 dark:bg-white/[0.05] dark:text-white">
                <Globe aria-hidden className="size-4 text-[#0A6B53]" />
                <span className="text-xs font-semibold text-[#52635D] dark:text-[#A6B8B1]">المتجر الرسمي</span>
                <span dir="ltr" className="font-extrabold tracking-tight text-[#0A6B53] dark:text-[#7CE2C4]">
                  {OFFICIAL_STORE_DOMAIN}
                </span>
              </div>

              <div className="inline-flex items-center gap-2 rounded-full border border-black/[0.08] bg-[#F7F9F8] px-4 py-2 text-sm font-bold text-[#1B2824] dark:border-white/10 dark:bg-white/[0.05] dark:text-white">
                <Phone aria-hidden className="size-4 text-[#C8940A]" />
                <span className="text-xs font-semibold text-[#52635D] dark:text-[#A6B8B1]">الطلبات والواتساب</span>
                <span dir="ltr" className="font-extrabold tabular-nums text-[#111917] dark:text-white">
                  {ORDERS_PHONE}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="mx-auto w-full max-w-5xl space-y-3">
            <div className="flex items-center justify-between px-1 text-xs md:text-sm font-bold text-[#52635D] dark:text-[#A6B8B1]">
              <span>تفاصيل الفاتورة الحالية</span>
              <span className="tabular-nums">
                {lines.length} صنف · إجمالي القطع: {totalUnits}
              </span>
            </div>

            <div
              className="max-h-[54vh] overflow-y-auto space-y-2.5 pe-1"
              role="list"
              aria-label="قائمة الأصناف المشتراة"
              aria-live="polite"
            >
              {lines.map((line, idx) => (
                <div
                  key={`${line.name}_${idx}`}
                  role="listitem"
                  className="flex items-center justify-between gap-4 rounded-2xl border border-black/[0.08] bg-white px-5 py-4 shadow-2xs dark:border-white/10 dark:bg-white/[0.05]"
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#0A6B53]/10 text-sm font-black text-[#0A6B53] tabular-nums dark:bg-[#0A6B53]/25 dark:text-[#7CE2C4]">
                      {idx + 1}
                    </span>
                    <div className="min-w-0 space-y-0.5">
                      <span className="block truncate text-lg md:text-xl font-extrabold text-[#111917] dark:text-white">
                        {line.name}
                      </span>
                      <span className="block text-sm font-semibold text-[#52635D] dark:text-[#A6B8B1] tabular-nums">
                        الكمية: {line.quantity} × {fmt(line.price)} د.ع
                      </span>
                    </div>
                  </div>
                  <span className="shrink-0 text-xl md:text-2xl font-black tabular-nums text-[#0A6B53] dark:text-[#7CE2C4]">
                    {fmt(D(line.price).mul(line.quantity).toString())}{" "}
                    <span className="text-sm font-bold text-[#52635D] dark:text-[#A6B8B1]">د.ع</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* الشريط السفلي الزمردي البارز للمجاميع والدفع */}
      <footer
        className={`rounded-2xl transition-colors ${
          hasItems || (changeDue && D(changeDue).gt(0))
            ? "mx-auto w-full max-w-5xl border border-[#085743] bg-[#0A6B53] px-6 py-5 text-white shadow-[0_20px_48px_-20px_rgba(10,107,83,0.65)]"
            : "border border-black/[0.06] bg-white/75 px-5 py-3.5 text-[#52635D] backdrop-blur-md dark:border-white/10 dark:bg-white/[0.04] dark:text-[#A6B8B1]"
        }`}
        role="contentinfo"
        aria-label="ملخص الحساب والدفع"
      >
        {hasItems || (changeDue && D(changeDue).gt(0)) ? (
          <div className="space-y-3">
            {discount && D(discount).gt(0) && (
              <div className="flex items-center justify-between border-b border-white/15 pb-2.5 text-base md:text-lg font-bold text-white/90">
                <span className="inline-flex items-center gap-2">
                  <Tag aria-hidden className="size-5 text-[#F3C969]" />
                  <span>الخصم</span>
                </span>
                <span className="text-xl md:text-2xl font-black text-[#F3C969] tabular-nums">
                  -{fmt(discount)} د.ع
                </span>
              </div>
            )}

            <div className="flex flex-wrap items-baseline justify-between gap-4" aria-live="polite" aria-atomic="true">
              <span className="text-xl md:text-2xl font-extrabold text-white">المجموع الكلي</span>
              <span className="text-4xl md:text-5xl font-black tracking-tight text-white tabular-nums">
                {fmt(total)} <span className="text-lg md:text-xl font-bold text-white/85">د.ع</span>
              </span>
            </div>

            {changeDue && D(changeDue).gt(0) && (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#C8940A]/45 bg-black/20 px-4 py-3 text-white"
                aria-live="polite"
                aria-atomic="true"
              >
                <span className="inline-flex items-center gap-2 text-lg md:text-xl font-extrabold text-[#F3C969]">
                  <CheckCircle2 aria-hidden className="size-6 shrink-0" />
                  <span>المتبقي للزبون (الباقي)</span>
                </span>
                <span className="text-3xl md:text-4xl font-black text-[#F3C969] tabular-nums">
                  {fmt(changeDue)} <span className="text-base md:text-lg font-bold">د.ع</span>
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs md:text-sm font-bold" aria-live="polite" aria-atomic="true">
            <span>المجموع الكلي</span>
            <span className="text-base md:text-lg font-black text-[#0A6B53] dark:text-[#7CE2C4] tabular-nums">
              {fmt(total)} د.ع
            </span>
          </div>
        )}
      </footer>
    </div>
  );
}
