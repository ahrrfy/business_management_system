import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { ApplicationModule } from "@/lib/moduleRegistry";
import {
  findSidebarModule,
  groupSidebarModules,
  isSidebarHrefActive,
} from "@/lib/sidebarNavigation";
import {
  NAV_FAVORITES_LIMIT,
  type NavWorkspace,
} from "@/lib/navWorkspace";
import type { WorkspaceNavItem } from "@/lib/workspaceProfiles";
import {
  ChevronDown,
  ClipboardCheck,
  HeartHandshake,
  History,
  Home,
  LayoutDashboard,
  Megaphone,
  Menu,
  Star,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "wouter";

export const CRM_WINGS = [
  {
    id: "overview",
    href: "/crm?wing=overview",
    label: "نظرة عامة",
    description: "لوحة المتابعة العامة",
    icon: LayoutDashboard,
  },
  {
    id: "care",
    href: "/crm?wing=care",
    label: "خدمة ورعاية الزبائن",
    description: "الزبائن والشكاوى والمتابعات",
    icon: HeartHandshake,
  },
  {
    id: "sales",
    href: "/crm?wing=sales",
    label: "المبيعات وعروض الأسعار",
    description: "عروض الأسعار والصفقات والعقود",
    icon: TrendingUp,
  },
  {
    id: "marketing",
    href: "/crm?wing=marketing",
    label: "التسويق والكوبونات والولاء",
    description: "الحملات والرسائل والكوبونات",
    icon: Megaphone,
  },
  {
    id: "finance",
    href: "/crm?wing=finance",
    label: "الحسابات والديون والتحصيل",
    description: "كشوفات الحساب والتحصيل والأقساط",
    icon: Wallet,
  },
] as const;

export function isCrmWingActive(
  currentPath: string,
  currentSearch: string,
  wingId: string,
): boolean {
  if (currentPath !== "/crm" && !currentPath.startsWith("/crm/")) return false;
  const search = new URLSearchParams(
    currentSearch.startsWith("?") ? currentSearch.slice(1) : currentSearch,
  );
  const tab = search.get("tab");
  const wing = search.get("wing");

  if (tab) {
    let tabWing: string | null = null;
    if (["customers", "complaints", "followups", "contacts", "inbox"].includes(tab)) {
      tabWing = "care";
    } else if (["quotations", "pipeline", "contracts"].includes(tab)) {
      tabWing = "sales";
    } else if (["campaigns", "broadcasts", "offers", "coupons"].includes(tab)) {
      tabWing = "marketing";
    } else if (["statement", "collections", "aging", "installments"].includes(tab)) {
      tabWing = "finance";
    } else if (tab === "overview") {
      tabWing = "overview";
    }
    if (tabWing) {
      return wingId === tabWing;
    }
  }

  if (wing) {
    return wing === wingId;
  }

  return wingId === "overview";
}


type HybridSidebarNavProps = Readonly<{
  currentPath: string;
  currentSearch: string;
  showDashboard: boolean;
  hasMyStocktake: boolean;
  primaryNav: readonly WorkspaceNavItem[];
  visibleModules: readonly ApplicationModule[];
  workspace: NavWorkspace;
  onToggleFavorite: (path: string) => void;
  workOrderReadyCount: number;
  deliveryReadyCount: number;
  storeOrdersPendingCount?: number;
}>;

function routeBadge(
  href: string,
  workOrderReadyCount: number,
  deliveryReadyCount: number,
  storeOrdersPendingCount?: number,
): number {
  if (href === "/work-orders") return workOrderReadyCount;
  if (href === "/delivery") return deliveryReadyCount;
  if (href === "/store-admin") return storeOrdersPendingCount ?? 0;
  return 0;
}

function NavBadge({ href, count }: { href: string; count: number }) {
  if (count <= 0) return null;
  const isDelivery = href === "/delivery";
  const isStore = href === "/store-admin";
  const label = isDelivery
    ? `${count} إرسالية جاهزة`
    : isStore
      ? `${count} طلب متجر بانتظار التجهيز`
      : `${count} أمر جاهز`;
  const title = isDelivery
    ? `${count} إرسالية جاهزة للتوصيل`
    : isStore
      ? `${count} طلب متجر جديد أو قيد التجهيز`
      : `${count} أمر شغل جاهز للتسليم`;
  return (
    <span
      aria-label={label}
      title={title}
      className="ms-auto inline-flex min-w-[1.5rem] items-center justify-center rounded-full bg-[var(--sem-warn)] px-1.5 py-0.5 text-[10px] font-black text-background tabular-nums"
    >
      {count > 99 ? "99+" : String(count)}
    </span>
  );
}

export function HybridSidebarNav({
  currentPath,
  currentSearch,
  showDashboard,
  hasMyStocktake,
  primaryNav,
  visibleModules,
  workspace,
  onToggleFavorite,
  workOrderReadyCount,
  deliveryReadyCount,
  storeOrdersPendingCount,
}: HybridSidebarNavProps) {
  const [allModulesOpen, setAllModulesOpen] = useState(false);
  const groupedNav = groupSidebarModules(visibleModules);
  const primaryHasMyStocktake = primaryNav.some(
    (item) => item.activePath === "/my-stocktake",
  );
  const primaryRouteActive = primaryNav.some((item) =>
    isSidebarHrefActive(currentPath, currentSearch, item.href),
  );
  const secondaryRouteActive = visibleModules.some((item) =>
    isSidebarHrefActive(currentPath, currentSearch, item.href),
  );

  const isCrmRouteActive =
    currentPath === "/crm" || currentPath.startsWith("/crm/");
  const [crmOpen, setCrmOpen] = useState(isCrmRouteActive);

  useEffect(() => {
    if (secondaryRouteActive && !primaryRouteActive) setAllModulesOpen(true);
  }, [primaryRouteActive, secondaryRouteActive]);

  useEffect(() => {
    if (isCrmRouteActive) setCrmOpen(true);
  }, [isCrmRouteActive]);

  const navByPath = new Map(
    visibleModules.map((item) => [item.href, item] as const),
  );
  const favoriteLinks = workspace.favorites.flatMap((path) => {
    const item = navByPath.get(path);
    return item ? [item] : [];
  });
  const favoritePaths = new Set(workspace.favorites);
  const primaryPaths = new Set(
    primaryNav.flatMap((item) => [item.href, item.activePath]),
  );
  const recentLinks = workspace.recent
    .flatMap((path) => {
      const item = navByPath.get(path);
      return item && !favoritePaths.has(path) && !primaryPaths.has(path) ? [item] : [];
    })
    .slice(0, 3);
  const favoritesFull = workspace.favorites.length >= NAV_FAVORITES_LIMIT;
  const shortcutActive = [...favoriteLinks, ...recentLinks].some((item) =>
    isSidebarHrefActive(currentPath, currentSearch, item.href),
  );

  const renderModuleThumb = (
    moduleId: string | undefined,
    FallbackIcon: React.ComponentType<{ className?: string }>,
    sizeClass = "size-[19px]",
  ) => {
    if (moduleId) {
      return (
        <img
          src={`/icons/home/${moduleId}.webp`}
          alt=""
          aria-hidden
          draggable={false}
          className={cn(sizeClass, "shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.22)]")}
        />
      );
    }
    return <FallbackIcon className="size-4 shrink-0" aria-hidden />;
  };

  return (
    <nav className="sb-scroll flex-1 overflow-y-auto py-1" aria-label="التنقل الرئيسي">
      {showDashboard && (
        <>
          <Link
            href="/"
            aria-current={currentPath === "/" ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 px-2.5 py-1.5 min-h-[33px] text-[13px] transition",
              currentPath === "/" ? "sb-active font-semibold" : "sb-item rounded-md mx-2",
            )}
          >
            <Home className="size-4 shrink-0" aria-hidden />
            <span className="truncate">لوحة التحكم</span>
          </Link>
          <div className="my-1 mx-2 sb-divider" />
        </>
      )}

      {primaryNav.length > 0 && (
        <section aria-label="عملي" className="mb-1">
          <div className="px-3 pb-0.5 pt-0.5 text-[10px] font-semibold sb-sub">عملي</div>
          {primaryNav.map((item) => {
            const module = findSidebarModule(item.href, visibleModules);
            const Icon = module?.icon ?? ClipboardCheck;
            const active = isSidebarHrefActive(currentPath, currentSearch, item.href);
            const badge = routeBadge(
              item.activePath,
              workOrderReadyCount,
              deliveryReadyCount,
              storeOrdersPendingCount,
            );
            return (
              <Link
                key={item.id}
                href={item.href}
                title={item.label}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-h-[33px] items-center gap-2 px-2.5 py-1.5 text-[13px] transition",
                  active ? "sb-active font-semibold" : "sb-item mx-2 rounded-md",
                )}
              >
                {renderModuleThumb(module?.id, Icon)}
                <span className="truncate">{item.label}</span>
                <NavBadge href={item.activePath} count={badge} />
              </Link>
            );
          })}
          <div className="my-1 mx-2 sb-divider" />
        </section>
      )}

      {hasMyStocktake && !primaryHasMyStocktake && (
        <>
          <Link
            href="/my-stocktake"
            aria-current={isSidebarHrefActive(currentPath, currentSearch, "/my-stocktake") ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 mb-0.5 px-2.5 py-1.5 min-h-[33px] text-[13px] transition",
              isSidebarHrefActive(currentPath, currentSearch, "/my-stocktake")
                ? "sb-active font-semibold"
                : "sb-item rounded-md mx-2",
            )}
          >
            <ClipboardCheck className="size-4 shrink-0" aria-hidden />
            <span className="truncate">جردي</span>
          </Link>
          <div className="my-1 mx-2 sb-divider" />
        </>
      )}

      {(favoriteLinks.length > 0 || recentLinks.length > 0) && (
        <Collapsible
          defaultOpen={[...favoriteLinks, ...recentLinks].some((item) =>
            isSidebarHrefActive(currentPath, currentSearch, item.href),
          )}
          className="mb-1"
        >
          <CollapsibleTrigger className="group mx-2 flex min-h-[32px] w-[calc(100%-1rem)] items-center gap-2 rounded-md px-2 text-xs font-medium sb-item">
            <Star className="size-3.5 shrink-0" aria-hidden />
            <span className="flex-1 text-start">اختصاراتي</span>
            <ChevronDown className="size-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden />
          </CollapsibleTrigger>
          <CollapsibleContent>
            {favoriteLinks.map((item) => {
              const active = !primaryRouteActive && isSidebarHrefActive(currentPath, currentSearch, item.href);
              return (
                <Link
                  key={`favorite:${item.href}`}
                  href={item.href}
                  title={`مفضلة: ${item.label}`}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-[32px] items-center gap-2 px-2.5 py-1 text-[13px] transition",
                    active ? "sb-active font-semibold" : "sb-item mx-2 rounded-md",
                  )}
                >
                  {renderModuleThumb(item.id, item.icon, "size-[18px]")}
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            })}
            {recentLinks.map((item) => {
              const active = !primaryRouteActive && isSidebarHrefActive(currentPath, currentSearch, item.href);
              return (
                <Link
                  key={`recent:${item.href}`}
                  href={item.href}
                  title={`حديثا: ${item.label}`}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-[32px] items-center gap-2 px-2.5 py-1 text-[13px] transition",
                    active ? "sb-active font-semibold" : "sb-item mx-2 rounded-md",
                  )}
                >
                  {renderModuleThumb(item.id, History, "size-[18px]")}
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            })}
          </CollapsibleContent>
          <div className="my-1 mx-2 sb-divider" />
        </Collapsible>
      )}

      {visibleModules.length > 0 && (
        <Collapsible open={allModulesOpen} onOpenChange={setAllModulesOpen}>
          <CollapsibleTrigger className="group mx-2 flex min-h-[33px] w-[calc(100%-1rem)] items-center gap-2 rounded-md px-2 text-[13px] font-medium sb-item">
            <Menu className="size-4 shrink-0" aria-hidden />
            <span className="flex-1 text-start">كل الوحدات</span>
            <span className="text-[10px] tabular-nums opacity-60">{visibleModules.length}</span>
            <ChevronDown className="size-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden />
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-0.5">
            {groupedNav.map((group) => (
              <section key={group.id} aria-label={group.label} className="pb-0.5">
                <div className="px-3 pb-0.5 pt-1 text-[10px] font-medium sb-sub">{group.label}</div>
                {group.modules.map((module) => {
                  const rawActive = isSidebarHrefActive(currentPath, currentSearch, module.href);
                  const active = rawActive && !primaryRouteActive && !shortcutActive;
                  const crmVisuallyActive = isCrmRouteActive && !primaryRouteActive && !shortcutActive;
                  const favorite = favoritePaths.has(module.href);
                  const Icon = module.icon;
                  const badge = routeBadge(
                    module.href,
                    workOrderReadyCount,
                    deliveryReadyCount,
                    storeOrdersPendingCount,
                  );
                  if (module.id === "crm") {
                    return (
                      <Collapsible
                        key={module.href}
                        open={crmOpen}
                        onOpenChange={setCrmOpen}
                        className="mb-1"
                      >
                        <div className="group relative flex items-center">
                          <Link
                            href={module.href}
                            title={module.label}
                            aria-current={crmVisuallyActive ? "page" : undefined}
                            className={cn(
                              "flex flex-1 items-center gap-2 mb-0.5 px-3 pe-20 py-1.5 min-h-[36px] text-[13px] transition",
                              crmVisuallyActive ? "sb-active font-semibold" : "sb-item rounded-md mx-2",
                            )}
                          >
                            {renderModuleThumb(module.id, Icon)}
                            <span className="truncate">{module.label}</span>
                            <NavBadge href={module.href} count={badge} />
                          </Link>
                          <div className="absolute left-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
                            <CollapsibleTrigger
                              className="flex size-7 items-center justify-center rounded-md opacity-70 transition hover:bg-accent hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={
                                crmOpen
                                  ? "طي أجنحة العملاء والعمليات"
                                  : "توسيع أجنحة العملاء والعمليات"
                              }
                              title={crmOpen ? "طي الأجنحة" : "توسيع الأجنحة"}
                            >
                              <ChevronDown
                                className={cn(
                                  "size-3.5 transition-transform duration-200",
                                  crmOpen && "rotate-180",
                                )}
                                aria-hidden
                              />
                            </CollapsibleTrigger>
                            <button
                              type="button"
                              onClick={() => onToggleFavorite(module.href)}
                              aria-disabled={!favorite && favoritesFull ? true : undefined}
                              aria-pressed={favorite}
                              aria-label={
                                favorite
                                  ? `إزالة ${module.label} من المفضلة`
                                  : favoritesFull
                                    ? `لا يمكن إضافة ${module.label} إلى المفضلة؛ بلغت الحد الأقصى`
                                    : `إضافة ${module.label} إلى المفضلة`
                              }
                              title={
                                favorite
                                  ? "إزالة من المفضلة"
                                  : favoritesFull
                                    ? `بلغت الحد (${NAV_FAVORITES_LIMIT})`
                                    : "إضافة إلى المفضلة"
                              }
                              className={cn(
                                "flex size-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                favorite ? "text-primary" : "opacity-55 hover:bg-accent hover:opacity-100",
                                !favorite && favoritesFull && "cursor-not-allowed opacity-30 hover:bg-transparent hover:opacity-30",
                              )}
                            >
                              <Star className={cn("size-3.5", favorite && "fill-current")} aria-hidden />
                            </button>
                          </div>
                        </div>
                        <CollapsibleContent className="space-y-0.5 ps-5 pe-2 pt-0.5">
                          {CRM_WINGS.map((wing) => {
                            const WingIcon = wing.icon;
                            const wingActive =
                              crmVisuallyActive &&
                              isCrmWingActive(
                                currentPath,
                                currentSearch,
                                wing.id,
                              );
                            return (
                              <Link
                                key={wing.id}
                                href={wing.href}
                                title={`${wing.label} — ${wing.description}`}
                                aria-current={wingActive ? "page" : undefined}
                                className={cn(
                                  "flex min-h-[34px] items-center gap-2 rounded-md px-2.5 py-1 text-xs transition",
                                  wingActive
                                    ? "sb-active font-semibold shadow-xs"
                                    : "sb-item opacity-85 hover:opacity-100",
                                )}
                              >
                                <WingIcon className="size-3.5 shrink-0" aria-hidden />
                                <span className="truncate">{wing.label}</span>
                              </Link>
                            );
                          })}
                        </CollapsibleContent>
                      </Collapsible>
                    );
                  }
                  return (
                    <div key={module.href} className="group relative">
                      <Link
                        href={module.href}
                        title={module.label}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex items-center gap-2 mb-0.5 px-3 pe-11 py-1.5 min-h-[36px] text-[13px] transition",
                          active ? "sb-active font-semibold" : "sb-item rounded-md mx-2",
                        )}
                      >
                        {renderModuleThumb(module.id, Icon)}
                        <span className="truncate">{module.label}</span>
                        <NavBadge href={module.href} count={badge} />
                      </Link>
                      <button
                        type="button"
                        onClick={() => onToggleFavorite(module.href)}
                        aria-disabled={!favorite && favoritesFull ? true : undefined}
                        aria-pressed={favorite}
                        aria-label={favorite
                          ? `إزالة ${module.label} من المفضلة`
                          : favoritesFull
                            ? `لا يمكن إضافة ${module.label} إلى المفضلة؛ بلغت الحد الأقصى`
                            : `إضافة ${module.label} إلى المفضلة`}
                        title={favorite
                          ? "إزالة من المفضلة"
                          : favoritesFull
                            ? `بلغت الحد (${NAV_FAVORITES_LIMIT})`
                            : "إضافة إلى المفضلة"}
                        className={cn(
                          "absolute left-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          favorite ? "text-primary" : "opacity-55 hover:bg-accent hover:opacity-100",
                          !favorite && favoritesFull && "cursor-not-allowed opacity-30 hover:bg-transparent hover:opacity-30",
                        )}
                      >
                        <Star className={cn("size-3.5", favorite && "fill-current")} aria-hidden />
                      </button>
                    </div>
                  );
                })}
              </section>
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </nav>
  );
}
