// PageTabs — شريط تبويبات ثانوية أعلى صفحة الوحدة (hub)، مَربوط بـ ?tab= في الـURL.
//
// لماذا ?tab= لا state داخلي: روابط قابلة للمشاركة (deep-link) + زرّ رجوع المتصفّح يعمل
// لكل تبويب — على نمط ?mode= المُثبَت في PointOfSale.tsx. كل تبويب يَعرض صفحة كاملة قائمة
// عبر lazy + Suspense (Radix يُركّب التبويب النشط فقط ⇒ لا تَحميل للصفحات غير المرئية).
//
// التصميم: أزرار تبويب مُحدَّدة بأوتلاين (segmented) — RTL (تبدأ يميناً)، حالة نشطة بارزة
// (تعبئة primary + ظلّ)، وتأثيرات hover/focus/press ناعمة. نستعمل بدائل Radix مباشرةً
// (لا غلاف shadcn الافتراضي الباهت) لتحكّم كامل بالستايل مع إبقاء الإتاحة (tablist/tab/
// tabpanel + تنقّل لوحة المفاتيح بالأسهم، dir=rtl يَعكس اتّجاه الأسهم صحيحاً).
//
// العنوان: الـ hub لا يَرسم h1 خاصّاً به — كل صفحة مُضمَّنة تَحتفظ بـ PageHeader خاصّها،
// فلا ازدواج عناوين (شريط تبويبات + PageHeader واحد).
import React, { Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion, useReducedMotion } from "framer-motion";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { trpc } from "@/lib/trpc";
import { resolveModuleIconSrc } from "@/lib/moduleRegistry";
import { canSeeGate, type RoleGate } from "@/lib/navVisibility";
import type { OperationPolicy } from "@shared/operationPermissions";
import { EmbeddedPageHeaderProvider } from "@/components/PageHeader";
import { Skeleton } from "@/components/ui/skeleton";

export type HubTab = {
  /** معرف التبويب (قيمة ?tab=). */
  value: string;
  /** نص التبويب الظاهر. */
  label: string;
  /** قيد دور اختياري (يخفي التبويب لغير المسموح). */
  gate?: RoleGate;
  /** مسارات عمليات بديلة يكفي منح اي منها لاظهار التبويب. */
  anyOperations?: readonly string[];
  /** الصفحة المضمنة (lazy) — تحمل عند تنشيط التبويب فقط. */
  Component: React.ComponentType;
};

function resolveHubTabGate(tab: HubTab): RoleGate | undefined {
  if (!tab.anyOperations?.length) return tab.gate;
  const mergedOps = Array.from(new Set([...(tab.gate?.operations ?? []), ...tab.anyOperations]));
  if (!tab.gate) return { operations: mergedOps };
  if (tab.gate.anyOf || tab.gate.allOf) {
    return {
      allOf: [tab.gate, { operations: mergedOps }],
    };
  }
  return { ...tab.gate, operations: mergedOps };
}

function TabFallback() {
  return (
    <div role="status" aria-live="polite" className="space-y-3 p-4">
      <span className="sr-only">جارٍ التحميل…</span>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-card/70 p-2.5">
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-44 rounded-lg" />
          <Skeleton className="h-8 w-24 rounded-lg" />
        </div>
        <Skeleton className="h-8 w-28 rounded-lg" />
      </div>
      <div className="space-y-2 rounded-xl border border-border/60 bg-card/70 p-3">
        {Array.from({ length: 5 }).map((_, idx) => (
          <Skeleton key={idx} className="h-9 w-full rounded-lg" />
        ))}
      </div>
    </div>
  );
}

// ستايل زرّ التبويب بنمط macOS Segmented Control: كبسولة زجاجية تنزلق بنعومة نابض أبل عند التنشيط.
const tabClass = cn(
  "relative inline-flex h-8 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[10px] px-3",
  "text-xs font-bold whitespace-nowrap outline-none transition-colors duration-150 ease-out",
  "text-muted-foreground hover:text-foreground",
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
  "active:scale-[0.985]",
  "data-[state=active]:text-foreground",
);

export function PageTabs({
  tabs,
  ariaLabel,
  header,
  actions,
  tabAliases,
  defaultTab,
}: {
  tabs: HubTab[];
  ariaLabel?: string;
  /** عنوان أو أيقونة الوحدة في بداية شريط التبويبات الموحّد (اختياري). */
  header?: React.ReactNode;
  /** إجراءات على مستوى الوحدة كلّها (تظهر بمحاذاة شريط التبويبات، خارج tablist حفاظاً على الإتاحة). */
  actions?: React.ReactNode;
  /** Nested tab deep links activate their visible parent without rewriting the URL. */
  tabAliases?: Readonly<Record<string, string>>;
  /** التبويب الافتراضي عند غياب ?tab= من الرابط. */
  defaultTab?: string;
}) {
  const [loc, navigate] = useLocation();
  const search = useSearch();
  const pillId = useId();
  const reduceMotion = Boolean(useReducedMotion());
  const me = trpc.auth.me.useQuery();
  const role = me.data?.isOwner ? "admin" : me.data?.role;
  const permsOverride = (me.data?.isOwner ? null : me.data?.permissionsOverride ?? null) as
    | import("@shared/permissions").PermissionMap
    | null;

  // تصفية حسب الدور + المنح الصريح — الإنفاذ الحقيقي خادمي؛ هذا إخفاء بصري + سقوط آمن للتبويب الأوّل.
  const operationPolicy = !me.data?.isOwner && (me.data as { operationPolicyEnabled?: boolean })
    ?.operationPolicyEnabled
    ? (me.data as { resolvedOperationPolicy?: OperationPolicy })
        .resolvedOperationPolicy
    : null;
  const visible = tabs.filter((t) =>
    canSeeGate(resolveHubTabGate(t), role, permsOverride, operationPolicy),
  );
  const requested = new URLSearchParams(search).get("tab");
  const effectiveDefault =
    (defaultTab ? visible.find((t) => t.value === defaultTab) : undefined) ?? visible[0];
  const active = visible.find((t) => t.value === requested)
    ?? (requested ? visible.find((t) => t.value === tabAliases?.[requested]) : undefined)
    ?? effectiveDefault;
  const activeTriggerRef = useRef<HTMLButtonElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState({ canStart: false, canEnd: false });

  const updateScrollIndicators = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 2) {
      setScrollState((prev) => (prev.canStart || prev.canEnd ? { canStart: false, canEnd: false } : prev));
      return;
    }
    const offset = Math.abs(el.scrollLeft);
    const canStart = offset > 2;
    const canEnd = offset < maxScroll - 2;
    setScrollState((prev) =>
      prev.canStart === canStart && prev.canEnd === canEnd ? prev : { canStart, canEnd },
    );
  }, []);

  const scrollTabs = useCallback((direction: "start" | "end") => {
    const el = tabListRef.current;
    if (!el) return;
    const step = Math.max(160, Math.round(el.clientWidth * 0.55));
    // In RTL (dir="rtl"), scrolling toward visual end (left) uses negative delta.
    const delta = direction === "end" ? -step : step;
    el.scrollBy({ left: delta, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    updateScrollIndicators();
    const onScroll = () => updateScrollIndicators();
    el.addEventListener("scroll", onScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updateScrollIndicators());
      ro.observe(el);
    } else {
      window.addEventListener("resize", onScroll);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      window.removeEventListener("resize", onScroll);
    };
  }, [updateScrollIndicators, visible.length]);

  // On narrow screens the tabs stay on one scrollable row. Deep links can open
  // a tab that starts outside the visible portion, so keep the active trigger
  // fully in view without changing the page's vertical position.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      activeTriggerRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
      updateScrollIndicators();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active?.value, updateScrollIndicators]);

  /*
   * ⚠️ **بعد الخطّافات** (٢/٩/٢٦): كان هذا الحارس فوق `useRef` و`useEffect`. و`visible`
   * يُشتقّ من `me.data.role` الذي يصل **بعد** أوّل تصيير: فالتصييرُ الأوّل بلا دورٍ قد
   * يُفرغ التبويبات فيخرج المكوّن مبكّراً بخطّافَين أقلّ، ثمّ يصل الدور فيُصيَّران —
   * وReact يسقط على اختلاف العدد. أمسكه `react-hooks/rules-of-hooks`.
   * ولذلك صار `active` قد يكون `undefined` هنا: الخطّافات تُنفَّذ قبل التأكّد من وجوده.
   */
  if (visible.length === 0) return null; // دور محدود جداً — لا تبويبات (نادر).

  function selectTab(value: string) {
    if (value === active.value) return;
    // التبويب الافتراضي الفعّال ⇒ URL نظيف بلا ?tab ؛ غيره ⇒ ?tab=value.
    // push (لا replace) ⇒ زرّ الرجوع يَتنقّل بين التبويبات.
    const isDefault = value === effectiveDefault?.value;
    const curParams = new URLSearchParams(search);
    const preservedBranchId = curParams.get("branchId");
    const preservedBranch = curParams.get("branch");
    const nextParams = new URLSearchParams();
    if (!isDefault) nextParams.set("tab", value);
    if (preservedBranchId && Number(preservedBranchId) > 0) nextParams.set("branchId", preservedBranchId);
    if (preservedBranch && Number(preservedBranch) > 0) nextParams.set("branch", preservedBranch);
    const qs = nextParams.toString();
    navigate(qs ? `${loc}?${qs}` : loc);
  }

  const resolvedModuleIconSrc = !header ? resolveModuleIconSrc(loc) : null;
  const effectiveHeader =
    header ??
    (resolvedModuleIconSrc ? (
      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-[9px] border border-black/[0.07] bg-gradient-to-b from-white to-muted/70 shadow-[0_1px_3px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.9)] transition-transform duration-200 ease-out hover:-translate-y-0.5 hover:scale-105 dark:border-white/[0.11] dark:from-white/[0.11] dark:to-white/[0.03] dark:shadow-[0_2px_6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.12)]">
        <img
          src={resolvedModuleIconSrc}
          alt=""
          aria-hidden
          width={22}
          height={22}
          decoding="async"
          className="size-5 shrink-0 object-contain drop-shadow-xs"
          draggable={false}
        />
      </span>
    ) : null);

  return (
    <TabsPrimitive.Root value={active.value} onValueChange={selectTab} dir="rtl" className="min-w-0 max-w-full space-y-2.5 overflow-x-clip">
      <div
        data-slot="page-tabs-bar"
        className="flex flex-nowrap items-center gap-1.5 rounded-2xl border border-border/80 bg-muted/65 p-1 backdrop-blur-xl shadow-[inset_0_1px_2px_rgba(15,23,42,0.05),0_1px_2px_rgba(15,23,42,0.03)] dark:bg-[#0e141f]/88 dark:shadow-[inset_0_1px_3px_rgba(0,0,0,0.48),0_1px_0_rgba(255,255,255,0.05)]"
      >
        {effectiveHeader && (
          <>
            <div className="flex shrink-0 items-center gap-2 px-1">{effectiveHeader}</div>
            <div className="hidden h-4 w-px bg-border/80 sm:block" aria-hidden />
          </>
        )}
        {scrollState.canStart && (
          <button
            type="button"
            aria-label="تمرير التبويبات للبداية"
            title="تمرير للبداية"
            onClick={() => scrollTabs("start")}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card/90 text-foreground shadow-xs hover:bg-accent transition-colors"
          >
            <ChevronRight className="size-4" aria-hidden />
          </button>
        )}
        <TabsPrimitive.List
          ref={tabListRef}
          aria-label={ariaLabel}
          className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto scroll-px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {visible.map((t) => {
            const isActive = t.value === active.value;
            return (
              <TabsPrimitive.Trigger
                key={t.value}
                ref={isActive ? activeTriggerRef : undefined}
                value={t.value}
                className={tabClass}
              >
                {isActive && (
                  <motion.span
                    layoutId={reduceMotion ? undefined : `macos-tab-pill-${pillId}`}
                    transition={{ type: "spring", stiffness: 440, damping: 35, mass: 0.85 }}
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-[10px] border border-black/[0.08] bg-card shadow-[0_2px_6px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.92)] dark:border-[#0a84ff]/32 dark:bg-[#1a2436] dark:shadow-[0_3px_10px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)]"
                  />
                )}
                <span className="relative z-10">{t.label}</span>
              </TabsPrimitive.Trigger>
            );
          })}
        </TabsPrimitive.List>
        {scrollState.canEnd && (
          <button
            type="button"
            aria-label="تمرير التبويبات للمزيد"
            title="المزيد من التبويبات"
            onClick={() => scrollTabs("end")}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card/90 text-foreground shadow-xs hover:bg-accent transition-colors"
          >
            <ChevronLeft className="size-4" aria-hidden />
          </button>
        )}
        {actions && <div className="shrink-0 ms-auto flex items-center gap-1.5 pe-1">{actions}</div>}
      </div>
      {visible.map((t) => {
        const Active = t.Component;
        return (
          <TabsPrimitive.Content key={t.value} value={t.value} className="outline-none">
            <EmbeddedPageHeaderProvider>
              <Suspense fallback={<TabFallback />}>
                <Active />
              </Suspense>
            </EmbeddedPageHeaderProvider>
          </TabsPrimitive.Content>
        );
      })}
    </TabsPrimitive.Root>
  );
}
