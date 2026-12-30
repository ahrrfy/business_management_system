/**
 * StoreAnalytics — «التحليلات» في لوحة hPanel (تبويب مديري، للقراءة).
 * أداء المتجر الإلكترونيّ على مدى فترة: مؤشّرات (إيراد/عدد/متوسّط/تسليم/إلغاء) + اتّجاه يوميّ +
 * قُمع الحالات + أعلى المنتجات + التوزيع الجغرافيّ. إيرادٌ فقط — بلا تكلفة/ربح (خطّ §٦).
 */
import { useMemo, useState } from "react";
import { BarChart3, Eye, Loader2, MapPin, MousePointerClick, PackageCheck, Printer, ShoppingBag, ShoppingCart, TrendingUp, Trophy, XCircle } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { Card, CardContent } from "@/components/ui/card";
import { fmt, fmtInt, formatQuantity } from "@/lib/money";
import { ONLINE_ORDER_STATUSES, orderStatusLabel, orderStatusChartColor } from "@shared/onlineOrderStatus";
import { formatOrderGovernorate } from "@/components/store-admin/OrderCustomizationAssets";

// النطاقات بحبيبة يوم بغداد (UTC+3) لتطابق تفسير الخادم — لا بمنطقة المتصفّح (قد تنزلق يوماً على جهازٍ
// بمنطقةٍ أخرى). نأخذ مكوّنات UTC للحظة (الآن + ٣ ساعات) فتكون التاريخَ التقويميّ ببغداد أياً كان المتصفّح.
const pad = (n: number) => String(n).padStart(2, "0");
function baghdadNow(offsetDays = 0): Date {
  return new Date(Date.now() + 3 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000);
}
function ymdBaghdad(offsetDays = 0): string {
  const t = baghdadNow(offsetDays);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function firstOfMonthBaghdad(): string {
  const t = baghdadNow();
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-01`;
}

type Preset = "7" | "30" | "month";
const PRESETS: { key: Preset; label: string; range: () => { fromYmd: string; toYmd: string } }[] = [
  { key: "7", label: "آخر 7 أيام", range: () => ({ fromYmd: ymdBaghdad(-6), toYmd: ymdBaghdad() }) },
  { key: "30", label: "آخر 30 يوماً", range: () => ({ fromYmd: ymdBaghdad(-29), toYmd: ymdBaghdad() }) },
  { key: "month", label: "هذا الشهر", range: () => ({ fromYmd: firstOfMonthBaghdad(), toYmd: ymdBaghdad() }) },
];

const BRAND_STATUS_FILL: Record<string, string> = {
  PENDING: "#C8940A",
  CONFIRMED: "#1E3A5F",
  PROCESSING: "#2B5B84",
  SHIPPED: "#0F8A6B",
  DELIVERED: "#0A6B53",
  CANCELLED: "#DC2626",
};

export default function StoreAnalytics() {
  const [preset, setPreset] = useState<Preset>("30");
  const range = useMemo(() => PRESETS.find((p) => p.key === preset)!.range(), [preset]);
  const q = trpc.storeAdmin.analytics.summary.useQuery(range);
  const bannerMetricsQ = trpc.storeAdmin.banners.metrics.useQuery({ days: preset === "7" ? 7 : 30 });
  const d = q.data;
  const bm = bannerMetricsQ.data;
  const pct = (v: number) => `${Math.round(v * 100)}٪`;

  return (
    <div className="space-y-4 font-['Cairo',sans-serif]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-bold"><BarChart3 aria-hidden className="size-5 text-[#0A6B53] dark:text-[#28B491]" /> تحليلات المتجر</h2>
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <button key={p.key} type="button" onClick={() => setPreset(p.key)} className={`rounded-full px-3 py-1 text-xs font-bold transition ${preset === p.key ? "bg-[#0A6B53] text-white shadow-2xs" : "border border-border/75 text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
              {p.label}
            </button>
          ))}
          <button
            type="button"
            disabled={!d}
            onClick={() => {
              if (!d) return;
              const ok = printReportDoc({
                title: "تقرير تحليلات المتجر الإلكتروني",
                headerExtra: [
                  { label: "الفترة", value: `${range.fromYmd} — ${range.toYmd}` },
                  { label: "إجمالي الطلبات", value: fmtInt(d.kpis.totalOrders) },
                ],
                meta: [
                  {
                    title: "مؤشّرات الأداء",
                    fields: [
                      { label: "قيمة الطلبات", value: `${fmt(d.kpis.revenue)} د.ع` },
                      { label: "الطلبات المُسلّمة", value: `${fmt(d.kpis.deliveredRevenue)} د.ع` },
                      { label: "متوسط الطلب", value: `${fmt(d.kpis.aov)} د.ع` },
                      { label: "نسبة التسليم", value: pct(d.kpis.fulfillmentRate) },
                      { label: "نسبة الإلغاء", value: pct(d.kpis.cancellationRate) },
                    ],
                  },
                ],
                columns: [
                  { key: "name", label: "المنتج الأكثر مبيعاً" },
                  { key: "qty", label: "الكمية", align: "center", numeric: true },
                  { key: "revenue", label: "الإيراد", align: "left", numeric: true },
                ],
                rows: d.topProducts.map((p) => ({
                  name: p.name,
                  qty: formatQuantity(p.qty),
                  revenue: fmt(p.revenue),
                })),
                emptyText: "لا بيانات مبيعات في هذه الفترة.",
              });
              if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
            }}
            className="inline-flex items-center gap-1 rounded-full border border-border/75 px-3 py-1 text-xs font-bold text-foreground transition hover:bg-accent disabled:opacity-50"
          >
            <Printer aria-hidden className="size-3.5" /> طباعة A4
          </button>
        </div>
      </div>

      {q.isLoading ? (
        <div className="flex justify-center py-20 text-muted-foreground"><Loader2 aria-hidden className="size-6 animate-spin" /></div>
      ) : !d || (d.kpis.totalOrders === 0 && d.conversionFunnel.productViews === 0 && d.conversionFunnel.cartAdds === 0 && d.conversionFunnel.checkoutStarts === 0 && d.recommendationClicks.length === 0) ? (
        <div className="rounded-2xl border border-dashed border-border/75 bg-card/50 py-14 text-center text-sm text-muted-foreground">
          <img src="/visuals/empty-cart.webp" alt="" aria-hidden draggable={false} className="mx-auto mb-3 size-20 object-contain drop-shadow-sm" />
          لا طلبات في هذه الفترة — ستظهر التحليلات مع أوّل طلب.
        </div>
      ) : (
        <>
          {/* المؤشّرات */}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
            <Kpi icon={TrendingUp} label="قيمة الطلبات" value={`${fmt(d.kpis.revenue)}`} unit="د.ع" tone="primary" hint={`المُسلَّم: ${fmt(d.kpis.deliveredRevenue)}`} />
            <Kpi icon={ShoppingBag} label="عدد الطلبات" value={fmtInt(d.kpis.activeOrders)} unit="طلب" hint={`إجمالي: ${fmtInt(d.kpis.totalOrders)}`} />
            <Kpi icon={BarChart3} label="متوسّط الطلب" value={fmt(d.kpis.aov)} unit="د.ع" />
            <Kpi icon={PackageCheck} label="نسبة التسليم" value={pct(d.kpis.fulfillmentRate)} tone="positive" hint={`${fmtInt(d.kpis.deliveredOrders)} مُسلَّم`} />
            <Kpi icon={XCircle} label="نسبة الإلغاء" value={pct(d.kpis.cancellationRate)} tone={d.kpis.cancellationRate > 0.2 ? "danger" : "muted"} hint={`${fmtInt(d.kpis.cancelledOrders)} ملغى`} />
          </div>

          <ConversionFunnel funnel={d.conversionFunnel} pct={pct} />

          {bm && bm.totalImpressions > 0 && (
            <Card>
              <CardContent className="p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-sm font-bold text-muted-foreground">
                    <MousePointerClick aria-hidden className="size-4" /> أداء البنرات الإعلانية (آخر {bm.days} يوماً)
                  </div>
                  <span className="text-xs font-bold text-primary tabular-nums">
                    نسبة التفاعل الإجمالية: {(bm.overallCtr * 100).toFixed(1)}%
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="rounded-xl bg-muted/50 p-3">
                    <div className="text-2xs text-muted-foreground">إجمالي مشاهدات البنرات</div>
                    <div className="mt-1 text-xl font-bold tabular-nums">{fmtInt(bm.totalImpressions)}</div>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <div className="text-2xs text-muted-foreground">إجمالي نقرات البنرات</div>
                    <div className="mt-1 text-xl font-bold tabular-nums">{fmtInt(bm.totalClicks)}</div>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <div className="text-2xs text-muted-foreground">نسبة النقر والتفاعل</div>
                    <div className="mt-1 text-xl font-bold tabular-nums">{(bm.overallCtr * 100).toFixed(1)}%</div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* الاتّجاه اليوميّ */}
          <TrendChart trend={d.trend} />

          <div className="grid gap-4 lg:grid-cols-2">
            {/* قُمع الحالات */}
            <div className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
              <h3 className="mb-3 flex items-center gap-1.5 text-sm font-bold text-muted-foreground"><ShoppingBag aria-hidden className="size-4 text-[#0A6B53] dark:text-[#28B491]" /> حالات الطلبات</h3>
              <div className="space-y-2">
                {ONLINE_ORDER_STATUSES.filter((s) => (d.statusBreakdown[s] ?? 0) > 0).map((s) => {
                  const n = d.statusBreakdown[s] ?? 0;
                  const w = d.kpis.totalOrders > 0 ? Math.max((n / d.kpis.totalOrders) * 100, 3) : 0;
                  const brandFill = BRAND_STATUS_FILL[s];
                  return (
                    <div key={s} className="group relative flex items-center gap-2 text-xs">
                      <span className="w-20 shrink-0 text-muted-foreground">{orderStatusLabel(s)}</span>
                      <div className="h-5 flex-1 overflow-hidden rounded-md bg-muted/70">
                        <div
                          className={`h-full ${brandFill ? "" : orderStatusChartColor(s)} rounded-md transition-all group-hover:opacity-90`}
                          style={{ width: `${w}%`, ...(brandFill ? { backgroundColor: brandFill } : {}) }}
                        />
                      </div>
                      <span className="w-8 shrink-0 text-left font-bold tabular-nums">{fmtInt(n)}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* أعلى المنتجات */}
            <div className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
              <h3 className="mb-3 flex items-center gap-1.5 text-sm font-bold text-muted-foreground"><Trophy aria-hidden className="size-4 text-[#C8940A]" /> الأكثر مبيعاً</h3>
              {d.topProducts.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">لا بيانات</p>
              ) : (
                <div className="space-y-1.5">
                  {d.topProducts.map((p, i) => (
                    <div key={p.productId} className="flex items-center gap-2 text-sm">
                      <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-bold ${i === 0 ? "bg-[#C8940A]/15 text-[#C8940A]" : "bg-[#0A6B53]/12 text-[#0A6B53] dark:text-[#28B491]"}`}>{i + 1}</span>
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="shrink-0 text-2xs text-muted-foreground">{formatQuantity(p.qty)} قطعة</span>
                      <span className="w-24 shrink-0 text-left font-bold tabular-nums text-xs">{fmt(p.revenue)} د.ع</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* الأكثر نقراً في التوصيات */}
          <div className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
            <h3 className="mb-3 flex items-center gap-1.5 text-sm font-bold text-muted-foreground"><MousePointerClick aria-hidden className="size-4 text-[#1E3A5F] dark:text-[#5B8FD9]" /> الأكثر نقراً في «قد يعجبك أيضاً»</h3>
            {d.recommendationClicks.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">لا توجد نقرات مسجلة في هذه الفترة أو لم تُمنح موافقة التحليلات.</p>
            ) : (
              <div className="space-y-1.5">
                {d.recommendationClicks.map((item, i) => (
                  <div key={item.recommendedProductId} className="flex items-center gap-2 text-sm">
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[#0A6B53]/12 text-2xs font-bold text-[#0A6B53] dark:text-[#28B491]">{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    <span className="shrink-0 text-xs font-bold tabular-nums">{fmtInt(item.clicks)} نقرة</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* التوزيع الجغرافيّ */}
          <div className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
            <h3 className="mb-3 flex items-center gap-1.5 text-sm font-bold text-muted-foreground"><MapPin aria-hidden className="size-4 text-[#1E3A5F] dark:text-[#5B8FD9]" /> التوزيع حسب المحافظة</h3>
            {d.byGovernorate.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">لا بيانات</p>
            ) : (
              <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                {d.byGovernorate.map((g) => {
                  const maxOrders = Math.max(...d.byGovernorate.map((x) => x.orders), 1);
                  return (
                    <div key={g.governorate} className="flex items-center gap-2 text-xs">
                      <span className="w-24 shrink-0 truncate text-muted-foreground">
                        {formatOrderGovernorate(g.governorate) ?? g.governorate}
                      </span>
                      <div className="h-4 flex-1 overflow-hidden rounded bg-muted/70">
                        <div className="h-full rounded bg-[#1E3A5F]/85 dark:bg-[#3B73B9]" style={{ width: `${(g.orders / maxOrders) * 100}%` }} />
                      </div>
                      <span className="w-8 shrink-0 text-left font-bold tabular-nums">{fmtInt(g.orders)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function ConversionFunnel({ funnel, pct }: { funnel: { productViews: number; cartAdds: number; checkoutStarts: number; completedOrders: number; viewToCartRate: number; cartToCheckoutRate: number; checkoutToOrderRate: number }; pct: (v: number) => string }) {
  const steps = [
    { label: "مشاهدات المنتج", value: funnel.productViews, icon: Eye, hint: "حدث مجمّع بلا هوية زائر" },
    { label: "إضافة للسلة", value: funnel.cartAdds, icon: ShoppingCart, hint: `من المشاهدة: ${pct(funnel.viewToCartRate)}` },
    { label: "بدء الدفع", value: funnel.checkoutStarts, icon: ShoppingBag, hint: `من السلة: ${pct(funnel.cartToCheckoutRate)}` },
    { label: "طلبات مكتملة", value: funnel.completedOrders, icon: PackageCheck, hint: `من الدفع: ${pct(funnel.checkoutToOrderRate)}` },
  ];
  return (
    <section className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
      <div className="mb-3 flex items-center gap-1.5 text-sm font-bold text-muted-foreground"><TrendingUp aria-hidden className="size-4 text-[#0A6B53] dark:text-[#28B491]" /> قمع التحويل</div>
      <div className="grid gap-2 sm:grid-cols-4">
        {steps.map(({ label, value, icon: Icon, hint }) => (
          <div key={label} className="rounded-xl bg-muted/50 p-3">
            <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground"><Icon aria-hidden className="size-3.5" /> {label}</div>
            <div className="mt-1 text-xl font-bold tabular-nums">{fmtInt(value)}</div>
            <div className="mt-0.5 text-2xs text-muted-foreground">{hint}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

function Kpi({ icon: Icon, label, value, unit, hint, tone = "muted" }: { icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>; label: string; value: string; unit?: string; hint?: string; tone?: "primary" | "positive" | "danger" | "muted" }) {
  // ألوان الحالة من التوكنز الدلالية (تتنفّس مع الوضع الداكن) بدل emerald/rose الخام.
  const toneCls = tone === "primary" ? "text-[#0A6B53] dark:text-[#28B491]" : tone === "positive" ? "text-[var(--sem-pos)]" : tone === "danger" ? "text-[#DC2626] dark:text-[var(--sem-neg)]" : "text-foreground";
  return (
    <div className="rounded-2xl border border-border/70 bg-card p-3 shadow-2xs">
      <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
        <Icon aria-hidden className="size-3.5" /> {label}
      </div>
      <div className={`flex items-baseline gap-1 ${toneCls}`}>
        <span className="text-xl font-bold tabular-nums">{value}</span>
        {unit && <span className="text-2xs font-medium opacity-70">{unit}</span>}
      </div>
      {hint && <div className="mt-0.5 text-2xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function TrendChart({ trend }: { trend: { ymd: string; orders: number; revenue: string }[] }) {
  const [hovered, setHovered] = useState<{ ymd: string; orders: number; revenue: string } | null>(null);
  const maxRev = Math.max(...trend.map((t) => Number(t.revenue)), 1);
  return (
    <div className="rounded-2xl border border-border/70 bg-card p-4 shadow-2xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-bold text-muted-foreground">
          <TrendingUp aria-hidden className="size-4 text-[#0A6B53] dark:text-[#28B491]" /> إيراد الطلبات اليوميّ
        </h3>
        {hovered && (
          <div
            dir="rtl"
            className="flex items-center gap-3 rounded-xl border border-border/75 bg-popover/95 px-3 py-1 text-xs text-popover-foreground shadow-md backdrop-blur-md"
          >
            <span className="font-bold tabular-nums" dir="ltr">{hovered.ymd}</span>
            <span className="font-bold tabular-nums text-[#0A6B53] dark:text-[#28B491]">{fmt(hovered.revenue)} د.ع</span>
            <span className="text-muted-foreground tabular-nums">{fmtInt(hovered.orders)} طلب</span>
          </div>
        )}
      </div>
      <div
        className="flex h-32 items-end gap-0.5 overflow-x-auto rounded-lg bg-muted/25 px-1.5 pt-2"
        dir="ltr"
        onMouseLeave={() => setHovered(null)}
      >
        {trend.map((t) => {
          const h = Math.max((Number(t.revenue) / maxRev) * 100, t.revenue !== "0.00" ? 4 : 0);
          return (
            <div
              key={t.ymd}
              className="group relative flex h-full min-w-[6px] flex-1 flex-col items-center justify-end"
              title={`${t.ymd}: ${fmt(t.revenue)} د.ع · ${t.orders} طلب`}
              onMouseEnter={() => setHovered(t)}
            >
              <div
                className="w-full rounded-t bg-[#0A6B53]/85 transition-all group-hover:bg-[#C8940A] dark:bg-[#199D7B]/85 dark:group-hover:bg-[#E0A814]"
                style={{ height: `${h}%` }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-2xs text-muted-foreground tabular-nums" dir="ltr">
        <span>{trend[0]?.ymd}</span>
        <span>{trend[trend.length - 1]?.ymd}</span>
      </div>
    </div>
  );
}
