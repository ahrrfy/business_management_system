import * as React from "react";
import * as wouter from "wouter";
import { ArrowRight, ChevronRight, Home, Info } from "lucide-react";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { resolveModuleIconSrc } from "@/lib/moduleRegistry";
import { cn } from "@/lib/utils";
import { WorkspaceBar } from "@/components/workspace/OperationalWorkspace";

const Link = wouter.Link;
const useSafePathname: () => string = (() => {
  try {
    if ("useLocation" in wouter && typeof wouter.useLocation === "function") {
      const useWouterLocation = wouter.useLocation;
      return () => useWouterLocation()[0];
    }
  } catch {
    // اختبارات تعزل wouter جزئياً بـ Link فقط.
  }
  return () => (typeof window !== "undefined" ? window.location.pathname : "/");
})();

/** عنصر مسار تنقّل — رابط للأصل (href) أو الصفحة الحالية (بلا href). */
export type Crumb = { label: string; href?: string };

export const EmbeddedPageHeaderContext = React.createContext<boolean>(false);

/** مزوّد سياق تضمين الترويسة — يكتم العنوان المكرر للتبويبات الداخلية داخل المحاور (Hubs) مع الإبقاء على أزرار الإجراءات. */
export function EmbeddedPageHeaderProvider({
  value = true,
  children,
}: {
  value?: boolean;
  children: React.ReactNode;
}) {
  return (
    <EmbeddedPageHeaderContext.Provider value={value}>
      {children}
    </EmbeddedPageHeaderContext.Provider>
  );
}

type PageHeaderProps = {
  title: React.ReactNode;
  /** وصف موجز تحت العنوان — سياق/إرشاد للمستخدم. */
  description?: React.ReactNode;
  /** أزرار الإجراءات (CTA الصفحة) — تظهر في بداية السطر المقابلة للعنوان. */
  actions?: React.ReactNode;
  /**
   * فئات إضافيّة لحاوية `actions` — لتجاوز الافتراضيّ `sm:w-auto sm:shrink-0` حين يكون
   * عدد الأزرار كبيراً (٧+) بحيث لا تسع سطراً واحداً على تابلت/شاشة ضيّقة.
   * مثال: `actionsClassName="sm:w-full"` يُلغي `shrink-0` ويسمح للأزرار بأخذ سطرها الخاصّ
   * تحت العنوان مع flex-wrap طبيعيّ.
   */
  actionsClassName?: string;
  /** أيقونة اختيارية بجانب العنوان. */
  icon?: React.ReactNode;
  /**
   * مسار التنقّل فوق العنوان (توجيه «أين أنا / الرجوع للأصل») — للشاشات التفصيلية/المتفرّعة.
   * آخر عنصر = الصفحة الحالية (بلا href). مثال: `[{label:"العملاء", href:"/customers"}, {label:"كشف حساب"}]`.
   */
  breadcrumbs?: Crumb[];
  /** رابط رجوع صغير أعلى العنوان (نمط «← مركز التقارير») — بديلٌ خفيف عن breadcrumbs لشاشةٍ ذات أصلٍ واحد. */
  backHref?: string;
  /** نصّ رابط الرجوع (افتراضي «رجوع»). */
  backLabel?: React.ReactNode;
  /** وجهةُ «الرئيسية» — الافتراضي `/`. مرّر `null` لإخفائها (شاشةٌ هي الرئيسية نفسها). */
  homeHref?: string | null;
  /** رأس مدمج لشاشات البيانات والتقارير؛ يبقي العنوان والإجراءات في شريط 40px واحد. */
  variant?: "default" | "workspace";
  /** عند تضمين الصفحة داخل مركز موحّد (Hub) يملك ترويسة وتبويبات: يكتم العنوان المكرر ويبقي الإجراءات فقط إن وُجدت. */
  embedded?: boolean;
  className?: string;
};

/**
 * رأس صفحة قانوني موحّد — مسار تنقّل اختياري + العنوان (h1) + وصف + منطقة إجراءات.
 *
 * يوحّد ما كان متفاوتاً عبر الشاشات: عناوين h1 بأنماط مختلفة، أو صفحات بلا h1،
 * أو padding/تباعد متباين. ضعه أعلى كل صفحة قائمة/لوحة داخل حاوية `space-y-3`.
 */
export function PageHeader({ title, description, actions, actionsClassName, icon, breadcrumbs, backHref, backLabel, homeHref = null, variant = "workspace", embedded = false, className }: PageHeaderProps) {
  const contextEmbedded = React.useContext(EmbeddedPageHeaderContext);
  const pathname = useSafePathname();
  const isEmbedded = embedded || contextEmbedded;
  if (isEmbedded) {
    if (!actions) return <h1 className="sr-only">{title}</h1>;
    return (
      <div data-page-header-actions className={cn("flex min-w-0 flex-wrap items-center justify-end gap-1.5", actionsClassName, className)}>
        <h1 className="sr-only">{title}</h1>
        {actions}
      </div>
    );
  }

  const resolvedModuleIconSrc = resolveModuleIconSrc(pathname);
  const isCustomImageIcon = React.isValidElement(icon) && icon.type === "img";
  const resolvedIcon =
    resolvedModuleIconSrc && !isCustomImageIcon ? (
      <span className="inline-flex size-7.5 shrink-0 items-center justify-center rounded-[9px] border border-black/[0.07] bg-gradient-to-b from-white to-muted/70 shadow-[0_1px_3px_rgba(15,23,42,0.08),inset_0_1px_0_rgba(255,255,255,0.9)] transition-transform duration-200 ease-out hover:-translate-y-0.5 hover:scale-105 dark:border-white/[0.11] dark:from-white/[0.11] dark:to-white/[0.03] dark:shadow-[0_2px_6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.12)]">
        <img
          src={resolvedModuleIconSrc}
          alt=""
          aria-hidden
          width={24}
          height={24}
          decoding="async"
          className="size-5.5 shrink-0 object-contain drop-shadow-xs"
          draggable={false}
        />
      </span>
    ) : (
      icon
    );

  const breadcrumbEl =
    breadcrumbs && breadcrumbs.length > 0 ? (
      <Breadcrumb className="hidden sm:block px-1">
        <BreadcrumbList className="text-2xs">
          {breadcrumbs.map((c, i) => {
            const isLast = i === breadcrumbs.length - 1;
            return (
              <React.Fragment key={i}>
                <BreadcrumbItem>
                  {isLast || !c.href ? (
                    <BreadcrumbPage className="text-2xs font-semibold">{c.label}</BreadcrumbPage>
                  ) : (
                    <BreadcrumbLink asChild>
                      <Link href={c.href}>{c.label}</Link>
                    </BreadcrumbLink>
                  )}
                </BreadcrumbItem>
                {!isLast && (
                  <BreadcrumbSeparator>
                    <ChevronRight className="size-3 rtl:rotate-180" />
                  </BreadcrumbSeparator>
                )}
              </React.Fragment>
            );
          })}
        </BreadcrumbList>
      </Breadcrumb>
    ) : null;

  if (variant === "workspace") {
    const bar = (
      <WorkspaceBar variant="command" label="أوامر الصفحة" className={cn("justify-between overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden", className)}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {(backHref || homeHref !== null) && (
            <div className="flex shrink-0 items-center gap-1">
              {backHref && (
                <Link
                  href={backHref}
                  className="grid size-7 place-items-center rounded-[var(--ui-radius-control)] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  title={String(backLabel ?? "رجوع")}
                  aria-label={String(backLabel ?? "رجوع")}
                >
                  <ArrowRight aria-hidden className="size-3.5" />
                </Link>
              )}
              {homeHref !== null && (
                <Link
                  href={homeHref ?? "/"}
                  className="grid size-7 place-items-center rounded-[var(--ui-radius-control)] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  title="الصفحة الرئيسية"
                  aria-label="الصفحة الرئيسية"
                >
                  <Home aria-hidden className="size-3.5" />
                </Link>
              )}
            </div>
          )}
          <h1 className="flex min-w-0 shrink-0 items-center gap-1.5 py-0.5 text-base font-extrabold leading-snug">
            {resolvedIcon}
            <span className="truncate">{title}</span>
          </h1>
          {description && (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  title={typeof description === "string" ? description : "معلومات الشاشة"}
                  aria-label="معلومات الشاشة"
                >
                  <Info aria-hidden className="size-3.5" />
                  <span className="sr-only">{description}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-80 p-3 text-xs leading-relaxed text-muted-foreground">
                {description}
              </PopoverContent>
            </Popover>
          )}
        </div>
        {actions && (
          <div data-page-header-actions className={cn("flex min-w-max shrink-0 items-center gap-1.5 whitespace-nowrap [&>*]:shrink-0", actionsClassName)}>
            {actions}
          </div>
        )}
      </WorkspaceBar>
    );
    return breadcrumbEl ? <div className="space-y-1">{breadcrumbEl}{bar}</div> : bar;
  }

  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-card/86 backdrop-blur-xl px-3.5 py-2 shadow-[0_2px_10px_-3px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.82)] dark:bg-[#131b28]/88 dark:shadow-[0_8px_22px_-8px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(255,255,255,0.08)]", className)}>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {(backHref || homeHref !== null) && (
          <div className="flex shrink-0 items-center gap-1">
            {backHref && (
              <Link
                href={backHref}
                className="inline-flex h-7 items-center gap-1 rounded-[var(--ui-radius-control)] border border-border/60 bg-card px-2 text-2xs font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title={typeof backLabel === "string" ? backLabel : "رجوع"}
              >
                <ArrowRight aria-hidden className="size-3" />
                <span>{backLabel ?? "رجوع"}</span>
              </Link>
            )}
            {homeHref !== null && (
              <Link
                href={homeHref ?? "/"}
                className="inline-flex size-7 items-center justify-center rounded-[var(--ui-radius-control)] border border-border/60 bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title="الصفحة الرئيسية"
                aria-label="الصفحة الرئيسية"
              >
                <Home aria-hidden className="size-3.5" />
              </Link>
            )}
          </div>
        )}

        {breadcrumbs && breadcrumbs.length > 0 && (
          <Breadcrumb className="hidden sm:block">
            <BreadcrumbList className="text-2xs">
              {breadcrumbs.map((c, i) => {
                const isLast = i === breadcrumbs.length - 1;
                return (
                  <React.Fragment key={i}>
                    <BreadcrumbItem>
                      {isLast || !c.href ? (
                        <BreadcrumbPage className="text-2xs font-semibold">{c.label}</BreadcrumbPage>
                      ) : (
                        <BreadcrumbLink asChild>
                          <Link href={c.href}>{c.label}</Link>
                        </BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                    {!isLast && (
                      <BreadcrumbSeparator>
                        <ChevronRight className="size-3 rtl:rotate-180" />
                      </BreadcrumbSeparator>
                    )}
                  </React.Fragment>
                );
              })}
            </BreadcrumbList>
          </Breadcrumb>
        )}

        <h1 className="flex min-w-0 items-center gap-1.5 py-0.5 text-lg font-extrabold leading-snug">
          {resolvedIcon}
          <span className="truncate">{title}</span>
        </h1>

        {description && (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title={typeof description === "string" ? description : "معلومات الشاشة"}
                aria-label="معلومات الشاشة"
              >
                <Info aria-hidden className="size-3.5" />
                <span className="sr-only">{description}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-3 text-xs leading-relaxed text-muted-foreground">
              {description}
            </PopoverContent>
          </Popover>
        )}
      </div>

      {actions && (
        <div data-page-header-actions className={cn("flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0", actionsClassName)}>
          {actions}
        </div>
      )}
    </div>
  );
}
