import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { LayoutGrid } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { fmtAr } from "@/lib/money";
import { dashboardActionBranchId } from "@/lib/dashboardActionScope";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { resolveModuleIdForPath, visibleApplicationModules } from "@/lib/moduleRegistry";
import { hasModuleAccess, moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import type { OperationPolicy, OperationUser } from "@shared/operationPermissions";
import { resolveWorkspaceProfile } from "@/lib/workspaceProfiles";
import { resolveMorningBriefRadarItems } from "./dockQueueModel";
import { MacCommandDock, type QueueRadarItem } from "./MacCommandDock";

const PINNED_DOCK_MODULE_IDS = [
  "pos",
  "sales",
  "inventory",
  "purchases",
  "treasury",
  "workOrders",
] as const;

const DOCK_SPRING = {
  type: "spring" as const,
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

export function InternalMacAutoDock({
  user,
  role,
  permissionsOverride,
  operationPolicy,
  localScannerActive = false,
}: {
  user: OperationUser & { branchId?: number | null };
  role: RoleKey;
  permissionsOverride: PermissionMap | null;
  operationPolicy: OperationPolicy | null;
  localScannerActive?: boolean;
}) {
  const [loc] = useLocation();
  const reduceMotion = Boolean(useReducedMotion());
  const [revealed, setRevealed] = useState(false);
  const [hasOpenedOnce, setHasOpenedOnce] = useState(false);
  const [dockBusy, setDockBusy] = useState(false);
  const [hasSaveBar, setHasSaveBar] = useState(false);
  const hideTimerRef = useRef<number | null>(null);

  // عند الانتقال إلى شاشة جديدة عبر نقرة داخل الشريط، يُطوى الشريط بنعومة ليترك الشاشة كاملةً للعمل
  useEffect(() => {
    setDockBusy(false);
    setRevealed(false);
    if (typeof document === "undefined") return;
    const check = () => setHasSaveBar(Boolean(document.querySelector('[data-slot="save-bar"]')));
    check();
    const t = window.setTimeout(check, 250);
    const obs =
      typeof MutationObserver !== "undefined" && document.body
        ? new MutationObserver(check)
        : null;
    obs?.observe(document.body, { childList: true, subtree: true });
    return () => {
      window.clearTimeout(t);
      obs?.disconnect();
    };
  }, [loc]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  const revealDock = () => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (!hasOpenedOnce) setHasOpenedOnce(true);
    setRevealed(true);
  };

  const scheduleHideDock = () => {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      setRevealed((curr) => (dockBusy ? curr : false));
    }, 320);
  };

  const visibleModules = useMemo(
    () => visibleApplicationModules(role, permissionsOverride, operationPolicy),
    [role, permissionsOverride, operationPolicy],
  );
  const visibleIds = useMemo(() => new Set(visibleModules.map((m) => m.id)), [visibleModules]);
  const pinnedModules = useMemo(
    () =>
      PINNED_DOCK_MODULE_IDS.map((id) => visibleModules.find((m) => m.id === id)).filter(
        (m): m is NonNullable<typeof m> => Boolean(m),
      ),
    [visibleModules],
  );

  const activeModuleId = resolveModuleIdForPath(loc);
  const branchScope = role === "admin" ? undefined : dashboardActionBranchId(user.branchId);
  const scopeReady = role === "admin" || branchScope !== undefined;

  const canViewReports =
    Boolean(role) &&
    moduleAccessAllowed(role, permissionsOverride, "reports", "READ", [
      "manager",
      "accountant",
      "auditor",
    ]);
  const canViewTreasury =
    Boolean(role) &&
    hasModuleAccess(role, permissionsOverride, "treasury", "READ") &&
    canLifecycleOperation(user, "shifts.current", true);
  const canViewInventory = Boolean(role) && hasModuleAccess(role, permissionsOverride, "inventory", "READ");
  const canViewCollections = Boolean(role) && hasModuleAccess(role, permissionsOverride, "collections", "READ");
  const canViewBriefProbe =
    hasModuleAccess(role, permissionsOverride, "workorders", "READ") || canViewCollections;

  const canReadDashboardMetrics =
    (canViewReports || canViewInventory || canViewBriefProbe) &&
    canLifecycleOperation(user, "reports.dashboardMetrics", true);
  const canSeeStocktakes =
    Boolean(role) &&
    moduleAccessAllowed(role, permissionsOverride, "inventory", "FULL", ["manager", "warehouse"]) &&
    canLifecycleOperation(user, "stocktakes.stats", true);
  const workspaceProfile = useMemo(
    () => resolveWorkspaceProfile({ role, permissionsOverride, operationPolicy }),
    [role, permissionsOverride, operationPolicy],
  );
  const primaryNav = workspaceProfile.primaryNav;

  const shift = trpc.shifts.current.useQuery(
    { branchId: branchScope ?? -1 },
    {
      enabled: hasOpenedOnce && canViewTreasury && branchScope !== undefined,
      staleTime: 25_000,
    },
  );

  const metrics = trpc.reports.dashboardMetrics.useQuery(
    { branchId: branchScope, includeTodaySales: true },
    {
      enabled: hasOpenedOnce && canReadDashboardMetrics && scopeReady,
      staleTime: 25_000,
    },
  );
  const stk = trpc.stocktakes.stats.useQuery(undefined, {
    enabled: hasOpenedOnce && canSeeStocktakes,
    staleTime: 25_000,
  });

  const sourceErrors = metrics.data?.health.sourceErrors ?? [];
  const todaySalesUnavailable = metrics.isError || sourceErrors.includes("todaySales");
  const todaySales = metrics.data?.todaySales;
  const todaySalesValue = metrics.isLoading
    ? "—"
    : todaySalesUnavailable
      ? "غير متاح"
      : fmtAr(todaySales?.total ?? 0);
  const todayInvoicesValue = metrics.isLoading
    ? "—"
    : todaySalesUnavailable
      ? "غير متاح"
      : fmtAr(todaySales?.invoiceCount ?? 0);

  const queueItems = useMemo<QueueRadarItem[]>(() => {
    const list: QueueRadarItem[] = [];
    if ((metrics.data?.morningBrief?.myOpenTasks ?? 0) > 0) {
      list.push({
        id: "my-work",
        label: "مطلوب منّي الآن",
        countText: fmtAr(metrics.data!.morningBrief.myOpenTasks),
        subText:
          (metrics.data!.morningBrief.overdueTasks ?? 0) > 0
            ? `منها ${fmtAr(metrics.data!.morningBrief.overdueTasks)} متأخرة`
            : "قرارات ومهام معلّقة",
        href: "/my-work",
        iconSrc: "/icons/home/myWork.webp",
        tone: "info",
      });
    }
    list.push(
      ...resolveMorningBriefRadarItems({
        role,
        override: permissionsOverride,
        user,
        primaryNav,
        branchScope,
        brief: metrics.data?.morningBrief ?? null,
      }),
    );
    if (canViewReports && (metrics.data?.overdueAR?.count ?? 0) > 0) {
      list.push({
        id: "overdue-ar",
        label: "ذمم متأخّرة",
        countText: fmtAr(metrics.data!.overdueAR.count),
        subText: `${fmtAr(Number(metrics.data!.overdueAR.total))} د.ع`,
        href: canViewCollections ? "/crm?wing=finance&tab=aging" : undefined,
        iconSrc: "/icons/home/sales.webp",
        tone: "neg",
      });
    }
    if (canViewInventory && (metrics.data?.lowStockCount ?? 0) > 0) {
      list.push({
        id: "low-stock",
        label: "مخزون منخفض",
        countText: fmtAr(metrics.data!.lowStockCount),
        subText: "أصناف بلغت حدّ الطلب",
        href: "/inventory",
        iconSrc: "/icons/home/inventory.webp",
        tone: "warn",
      });
    }
    if (canSeeStocktakes && ((stk.data?.review ?? 0) > 0 || (stk.data?.counting ?? 0) > 0)) {
      const rev = stk.data?.review ?? 0;
      const cnt = stk.data?.counting ?? 0;
      list.push({
        id: "stocktakes",
        label: rev > 0 ? "جرد بانتظار المراجعة" : "جلسات جرد قيد العدّ",
        countText: fmtAr(rev > 0 ? rev : cnt),
        href: "/inventory?tab=stocktakes",
        iconSrc: "/icons/home/inventory.webp",
        tone: rev > 0 ? "warn" : "info",
      });
    }
    return list;
  }, [
    metrics.data,
    role,
    permissionsOverride,
    user,
    primaryNav,
    branchScope,
    canViewReports,
    canViewCollections,
    canViewInventory,
    canSeeStocktakes,
    stk.data,
  ]);

  const isVisible = revealed || dockBusy;

  const leadingLauncher = (
    <div className="flex items-center gap-1 px-0.5">
      <Link
        href="/"
        title="شبكة التطبيقات (الرئيسية)"
        aria-label="شبكة التطبيقات (الرئيسية)"
        className="group relative flex size-10 items-center justify-center rounded-2xl border border-black/[0.08] bg-gradient-to-b from-white to-[#EFECE4] text-[#0A6B53] shadow-[0_2px_6px_rgba(15,23,42,0.10),inset_0_1px_0_rgba(255,255,255,0.95)] transition-transform duration-200 ease-out hover:-translate-y-1.5 hover:scale-110 active:scale-95 dark:border-white/[0.12] dark:from-[#1E293B] dark:to-[#131B28] dark:text-[#34D399] dark:shadow-[0_4px_10px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.14)]"
      >
        <LayoutGrid className="size-4.5" aria-hidden />
      </Link>

      {pinnedModules.map((mod) => {
        const isCurrent = activeModuleId === mod.id;
        return (
          <Link
            key={mod.id}
            href={mod.href}
            title={mod.label}
            aria-label={mod.label}
            className="group relative flex size-10 shrink-0 items-center justify-center rounded-2xl transition-transform duration-200 ease-out hover:-translate-y-1.5 hover:scale-112 active:scale-95"
          >
            <img
              src={`/icons/home/${mod.id}.webp`}
              alt=""
              aria-hidden
              width={32}
              height={32}
              decoding="async"
              draggable={false}
              className="size-8 object-contain drop-shadow-[0_3px_6px_rgba(15,23,42,0.20)]"
            />
            {isCurrent && (
              <span
                aria-hidden
                className="absolute -bottom-0.5 left-1/2 size-1 -translate-x-1/2 rounded-full bg-[#007AFF] shadow-[0_0_6px_#007AFF] dark:bg-[#0A84FF] dark:shadow-[0_0_6px_#0A84FF]"
              />
            )}
          </Link>
        );
      })}
    </div>
  );

  if (hasSaveBar) return null;

  return (
    <div className="hidden md:block" data-macos-autohide-dock>
      {/* شريط استشعار مركزي غير متداخل مع أزرار الحفظ الجانبية، مع دعم اللمس للفتح والإغلاق */}
      <button
        type="button"
        onMouseEnter={revealDock}
        onFocus={revealDock}
        onClick={() => (isVisible ? setRevealed(false) : revealDock())}
        aria-expanded={isVisible}
        aria-label={isVisible ? "إخفاء شريط مهام ماك" : "إظهار شريط مهام ماك"}
        title="حرّك المؤشر أو انقر هنا لإظهار شريط ماك"
        className="fixed bottom-0 left-1/2 z-40 flex h-3 w-44 -translate-x-1/2 cursor-pointer items-end justify-center border-0 bg-transparent pb-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className={`h-1 rounded-full transition-all duration-200 ${
            isVisible
              ? "w-0 opacity-0"
              : "w-16 bg-foreground/15 opacity-75 hover:w-24 hover:bg-[#007AFF]/65 dark:bg-white/20 dark:hover:bg-[#0A84FF]/75"
          }`}
        />
      </button>

      <AnimatePresence>
        {isVisible && (
          <motion.div
            key="internal-macos-dock"
            onMouseEnter={revealDock}
            onMouseLeave={scheduleHideDock}
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 56, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 52, scale: 0.97 }}
            transition={DOCK_SPRING}
            className="pointer-events-none fixed inset-x-0 bottom-1.5 z-50 flex justify-center"
          >
            <div className="pointer-events-auto">
              <MacCommandDock
                branchScope={branchScope}
                canViewReports={canViewReports}
                canViewTreasury={canViewTreasury}
                scopeReady={scopeReady}
                todaySalesValue={todaySalesValue}
                todaySalesRawTotal={todaySales?.total ?? 0}
                todayInvoicesValue={todayInvoicesValue}
                todaySalesUnavailable={todaySalesUnavailable}
                metricsLoading={metrics.isLoading}
                pulse={metrics.data?.salesPulse ?? null}
                shiftData={shift.data ?? null}
                queueItems={queueItems}
                canUsePos={visibleIds.has("pos")}
                canUsePrint={visibleIds.has("workOrders")}
                canUseStudio={visibleIds.has("productStudio")}
                canViewInventory={visibleIds.has("inventory")}
                posStationHref={
                  workspaceProfile.stations[0] === "PRINT_SERVICES"
                    ? "/pos?mode=PRINT_SERVICES"
                    : workspaceProfile.stations[0] === "RECEPTION"
                      ? "/pos?mode=RECEPTION"
                      : "/pos"
                }
                scannerEnabled={isVisible && !localScannerActive}
                leadingSlot={leadingLauncher}
                onActivityChange={setDockBusy}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
