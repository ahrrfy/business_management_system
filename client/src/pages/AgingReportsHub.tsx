// مجمّع تقارير أعمار الذمم — يوحّد ٣ صفحات (AR ملخّص، AP ملخّص، AR/AP تفصيلي)
// في تبويبين (مدينة | دائنة) × معرض ملخّص/تفصيل. السبب: تدقيق UX/IA كشف أن
// الـ٣ تفصّل نفس البيانات بزوايا مختلفة ⇒ مكان واحد أسهل اكتشافاً للمستخدم.

import { lazy, Suspense, useState } from "react";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { PageHeader, EmbeddedPageHeaderProvider } from "@/components/PageHeader";
import { ACTION_LABELS } from "@shared/actionLabels";

const ARAging = lazy(() => import("./ARAging"));
const APAging = lazy(() => import("./APAging"));
const ArApAgingDetail = lazy(() => import("./ArApAgingDetail"));

function TabFallback() {
  return <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
}

export default function AgingReportsHub() {
  // ملخّص = AR/AP الملخّصة المنفصلة (منظور تجاري سريع).
  // تفصيلي = ArApAgingDetail الذي يعرض المدينة والدائنة فاتورة-بفاتورة في صفحة واحدة.
  const [view, setView] = useState<"summary" | "detailed">("summary");
  return (
    <div className="p-3 max-w-7xl space-y-2.5">
      <PageHeader
        title="أعمار الذمم"
        description="توزيع المستحقات حسب العمر الزمني للذمم المدينة والدائنة."
        actions={
          <div
            role="tablist"
            aria-label="نمط عرض أعمار الذمم"
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                e.preventDefault();
                const next = e.key === "Home" ? "summary" : e.key === "End" ? "detailed" : view === "summary" ? "detailed" : "summary";
                setView(next);
                const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                btns[next === "summary" ? 0 : 1]?.focus();
              }
            }}
            className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <button
              type="button"
              role="tab"
              tabIndex={view === "summary" ? 0 : -1}
              aria-selected={view === "summary"}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => setView("summary")}
              className={
                view === "summary"
                  ? "shrink-0 whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-3 py-1 text-xs font-bold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                  : "shrink-0 whitespace-nowrap rounded-lg border border-transparent px-3 py-1 text-xs text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              }
            >ملخّص</button>
            <button
              type="button"
              role="tab"
              tabIndex={view === "detailed" ? 0 : -1}
              aria-selected={view === "detailed"}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => setView("detailed")}
              className={
                view === "detailed"
                  ? "shrink-0 whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-3 py-1 text-xs font-bold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                  : "shrink-0 whitespace-nowrap rounded-lg border border-transparent px-3 py-1 text-xs text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              }
            >تفصيلي</button>
          </div>
        }
      />

      <EmbeddedPageHeaderProvider>
        {view === "summary" ? (
          <Tabs defaultValue="ar" className="w-full">
            <TabsList aria-label="نوع الذمم">
              <TabsTrigger value="ar">مدينة (عملاء)</TabsTrigger>
              <TabsTrigger value="ap">دائنة (موردون)</TabsTrigger>
            </TabsList>
            <TabsContent value="ar" className="mt-2">
              <Suspense fallback={<TabFallback />}><ARAging /></Suspense>
            </TabsContent>
            <TabsContent value="ap" className="mt-2">
              <Suspense fallback={<TabFallback />}><APAging /></Suspense>
            </TabsContent>
          </Tabs>
        ) : (
          // التفصيل المتداخل (AR+AP في صفحة واحدة بنداً-بنداً) — يستعمل ArApAgingDetail
          // الذي لديه فلتر دور (مدينة/دائنة) داخلياً.
          <div className="mt-2">
            <Suspense fallback={<TabFallback />}><ArApAgingDetail /></Suspense>
          </div>
        )}
      </EmbeddedPageHeaderProvider>
    </div>
  );
}
