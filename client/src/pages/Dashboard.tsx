import { trpc } from "@/lib/trpc";
import { fmtAr } from "@/lib/money";
import { Link } from "wouter";
import { useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { dashboardActionBranchId } from "@/lib/dashboardActionScope";
import { visibleApplicationModules } from "@/lib/moduleRegistry";
import type { OperationPolicy, OperationUser } from "@shared/operationPermissions";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { resolveWorkspaceProfile, type WorkspaceNavItem } from "@/lib/workspaceProfiles";
import { ROLE_LABEL } from "@/lib/roles";
import { hasModuleAccess, moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { CalendarDays, MapPin, RefreshCw } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { motion } from "framer-motion";
import { CashierHome } from "@/components/dashboard/CashierHome";
import { ErrorState, LoadingState } from "@/components/PageState";
import { SystemModulesGrid } from "@/components/dashboard/SystemModulesGrid";
import { MacCommandDock, type QueueRadarItem } from "@/components/dashboard/MacCommandDock";

/* ═══════════ THEME — CSS variables in tokens.css ═══════════ */

const T = {
  bg:       "var(--dash-bg)",
  cardBg:   "var(--dash-card-bg)",
  cardBord: "var(--dash-card-bord)",
  text:     "var(--dash-text)",
  sub:      "var(--dash-sub)",
  muted:    "var(--dash-muted)",
} as const;

/* ═══════════ CONTEXT HEADER ═══════════
   رأسٌ هادئ ونظيف: التحية، التاريخ، الدور، ومنتقي النطاق للإدارة فقط. */

function DashboardHeader({
  branchScope,
  isAdmin,
  onBranchScopeChange,
}: {
  branchScope: number | undefined;
  isAdmin: boolean;
  onBranchScopeChange: (branchId: number | undefined) => void;
}) {
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: Boolean(me.data) });
  const selectedBranch = branches.data?.find((branch) => branch.id === branchScope);
  const branchLabel = branchScope == null ? "كل الفروع" : (selectedBranch?.name ?? "الفرع المعيّن");
  const roleLabel = me.data?.isOwner
    ? "مالك النظام"
    : (me.data?.customRoleLabel ?? (role ? ROLE_LABEL[role] : undefined) ?? "مستخدم النظام");
  const dateLabel = new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());

  return (
    <header
      style={{
        background: "transparent",
        padding: "8px 18px 2px",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          maxWidth: 1600,
          margin: "0 auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "baseline",
            gap: 10,
            flexWrap: "wrap",
            minWidth: 0,
          }}
        >
          <h1
            style={{
              margin: 0,
              fontSize: "1.0625rem",
              lineHeight: 1.25,
              fontWeight: 900,
              color: T.text,
            }}
          >
            أهلاً {me.data?.name ?? "بك"}
          </h1>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              flexWrap: "wrap",
              color: T.sub,
              fontSize: "0.75rem",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <CalendarDays aria-hidden size={12} />
              {dateLabel}
            </span>
            <span aria-hidden style={{ color: T.cardBord }}>
              •
            </span>
            <span style={{ fontWeight: 700 }}>{roleLabel}</span>
            {!isAdmin && (
              <>
                <span aria-hidden style={{ color: T.cardBord }}>
                  •
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <MapPin aria-hidden size={12} />
                  {branchLabel}
                </span>
              </>
            )}
          </div>
        </div>

        {isAdmin && (
          <div className="w-full sm:w-40">
            <AppSelect
              aria-label="نطاق فرع الشاشة الرئيسية"
              className="h-8 bg-card/85 backdrop-blur-md border-border/80 text-xs font-bold rounded-xl"
              value={branchScope == null ? "all" : String(branchScope)}
              onValueChange={(value) =>
                onBranchScopeChange(value === "all" ? undefined : Number(value))
              }
            >
              <option value="all">كل الفروع</option>
              {(branches.data ?? []).map((branch) => (
                <option key={branch.id} value={String(branch.id)}>
                  {branch.name}
                </option>
              ))}
            </AppSelect>
          </div>
        )}
      </div>
    </header>
  );
}

function profileActionHref(
  primaryNav: readonly WorkspaceNavItem[],
  actionId: string,
): string | undefined {
  return primaryNav.find((item) => item.id === actionId)?.href;
}

/** حساب بنود برنامج اليوم القابلة للتنفيذ لدمجها في كبسولة رادار المتابعة السفلية */
function resolveAuthorizedBriefScope(
  canViewWorkOrders: boolean,
  canViewReceivableBrief: boolean,
  branchScope: number | undefined,
) {
  const canViewBrief = canViewWorkOrders || canViewReceivableBrief;
  if (!canViewBrief) return null;
  return { enabled: canViewBrief && branchScope !== undefined };
}

export function resolveMorningBriefRadarItems({
  role,
  override,
  user,
  primaryNav,
  branchScope,
  brief,
}: {
  role: string;
  override: PermissionMap | null;
  user: OperationUser;
  primaryNav: readonly WorkspaceNavItem[];
  branchScope: number | undefined;
  brief?: {
    promisedToday: number;
    arRemindersDue: number;
    overdueWorkOrders: number;
    myOpenTasks?: number;
    overdueTasks?: number;
  } | null;
}): QueueRadarItem[] {
  const workOrdersHref = profileActionHref(primaryNav, "work_orders");
  const canQueryDashboardMetrics = canLifecycleOperation(
    user,
    "reports.dashboardMetrics",
    true,
  );
  const canViewWorkOrders =
    !!role &&
    !!workOrdersHref &&
    canQueryDashboardMetrics &&
    hasModuleAccess(role, override, "workorders", "READ");
  const canViewReceivableBrief =
    !!role &&
    !!profileActionHref(primaryNav, "reports") &&
    canQueryDashboardMetrics &&
    moduleAccessAllowed(role, override, "reports", "READ", [
      "manager",
      "accountant",
      "auditor",
    ]) &&
    moduleAccessAllowed(role, override, "collections", "FULL", [
      "manager",
      "accountant",
    ]);

  const briefScope = resolveAuthorizedBriefScope(
    canViewWorkOrders,
    canViewReceivableBrief,
    branchScope,
  );
  if (!briefScope || !brief) return [];

  const total =
    (canViewReceivableBrief ? brief.arRemindersDue : 0) +
    (canViewWorkOrders ? brief.overdueWorkOrders : 0) +
    (brief.myOpenTasks ?? 0);
  if (total === 0 && brief.promisedToday === 0) return [];

  const items: QueueRadarItem[] = [];
  const receivableHref = canViewReceivableBrief
    ? briefScope.enabled
      ? `/reports/ar-reminders?branch=${branchScope}`
      : "/crm?wing=finance&tab=aging"
    : undefined;

  if (canViewWorkOrders && brief.overdueWorkOrders > 0 && workOrdersHref) {
    items.push({
      id: "overdue-wo",
      label: "أوامر شغل متأخّرة",
      countText: fmtAr(brief.overdueWorkOrders),
      subText: "تجاوزت موعد التسليم",
      href:
        branchScope !== undefined
          ? `${workOrdersHref}?branch=${branchScope}`
          : workOrdersHref,
      iconSrc: "/icons/home/workOrders.webp",
      tone: "neg",
    });
  }
  if (receivableHref && brief.promisedToday > 0) {
    items.push({
      id: "promised-today",
      label: "وعود تحصيل اليوم",
      countText: fmtAr(brief.promisedToday),
      subText: "عملاء موعودون اليوم",
      href: receivableHref,
      iconSrc: "/icons/home/crm.webp",
      tone: "warn",
    });
  }
  if (receivableHref && brief.arRemindersDue > 0) {
    items.push({
      id: "ar-reminders",
      label: "تذكيرات ذمم مستحقّة",
      countText: fmtAr(brief.arRemindersDue),
      href: receivableHref,
      iconSrc: "/icons/home/crm.webp",
      tone: "info",
    });
  }
  return items;
}

function SystemModulesPanel({
  user,
  role,
  permissionsOverride,
  branchScope,
  operationPolicy,
  primaryNav,
}: {
  user: OperationUser;
  role: RoleKey;
  permissionsOverride: PermissionMap | null;
  branchScope?: number;
  operationPolicy?: OperationPolicy | null;
  primaryNav: readonly WorkspaceNavItem[];
}) {
  const override = permissionsOverride;
  const visibleModules = visibleApplicationModules(role, permissionsOverride, operationPolicy);

  const canViewReports =
    !!role &&
    moduleAccessAllowed(role, override, "reports", "READ", [
      "manager",
      "accountant",
      "auditor",
    ]);
  const canViewTreasury =
    !!role &&
    hasModuleAccess(role, override, "treasury", "READ") &&
    canLifecycleOperation(user, "shifts.current", true);
  const canViewInventory = !!role && hasModuleAccess(role, override, "inventory", "READ");
  const canViewCollections = !!role && hasModuleAccess(role, override, "collections", "READ");
  const canViewBriefProbe =
    hasModuleAccess(role, override, "workorders", "READ") || canViewCollections;

  const canReadDashboardMetrics =
    (canViewReports || canViewInventory || canViewBriefProbe) &&
    canLifecycleOperation(user, "reports.dashboardMetrics", true);
  const canSeeStocktakes =
    !!role &&
    moduleAccessAllowed(role, override, "inventory", "FULL", ["manager", "warehouse"]) &&
    canLifecycleOperation(user, "stocktakes.stats", true);

  const scopeReady = role === "admin" || branchScope !== undefined;

  const shift = trpc.shifts.current.useQuery(
    { branchId: branchScope ?? 0 },
    { enabled: canViewTreasury && branchScope !== undefined },
  );
  const metrics = trpc.reports.dashboardMetrics.useQuery(
    { branchId: branchScope, includeTodaySales: true },
    { enabled: canReadDashboardMetrics && scopeReady },
  );
  const stk = trpc.stocktakes.stats.useQuery(undefined, {
    enabled: canSeeStocktakes,
  });

  const telemetrySource = {
    shift: shift.data ?? null,
    lowStockCount: metrics.data?.lowStockCount,
    overdueARCount: metrics.data?.overdueAR?.count,
    todaySalesInvoiceCount: metrics.data?.todaySales?.invoiceCount,
    overdueWorkOrders: metrics.data?.morningBrief?.overdueWorkOrders,
    myOpenTasks: metrics.data?.morningBrief?.myOpenTasks,
    pendingStocktakesCount: stk.data?.review ?? undefined,
  };

  const sourceErrors = metrics.data?.health.sourceErrors ?? [];
  const metricsUnavailable = metrics.isError;
  const todaySalesUnavailable = metricsUnavailable || sourceErrors.includes("todaySales");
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

  // تجميع طابور المتابعة الحيّ في كبسولة الرادار السفلية وفق صلاحيات المستخدم تماماً
  const queueItems: QueueRadarItem[] = [];

  if ((metrics.data?.morningBrief?.myOpenTasks ?? 0) > 0) {
    queueItems.push({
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

  queueItems.push(
    ...resolveMorningBriefRadarItems({
      role,
      override,
      user,
      primaryNav,
      branchScope,
      brief: metrics.data?.morningBrief ?? null,
    }),
  );

  if (canViewReports && (metrics.data?.overdueAR?.count ?? 0) > 0) {
    queueItems.push({
      id: "overdue-ar",
      label: "ذمم متأخّرة",
      countText: fmtAr(metrics.data!.overdueAR.count),
      subText: `${fmtAr(Number(metrics.data!.overdueAR.total))} د.ع`,
      href: canViewCollections ? (profileActionHref(primaryNav, "ar") ?? "/crm?wing=finance&tab=aging") : undefined,
      iconSrc: "/icons/home/sales.webp",
      tone: "neg",
    });
  }

  if (canViewInventory && (metrics.data?.lowStockCount ?? 0) > 0) {
    queueItems.push({
      id: "low-stock",
      label: "مخزون منخفض",
      countText: fmtAr(metrics.data!.lowStockCount),
      subText: "أصناف بلغت حدّ الطلب",
      href: profileActionHref(primaryNav, "inventory") ?? "/inventory",
      iconSrc: "/icons/home/inventory.webp",
      tone: "warn",
    });
  }

  if (canSeeStocktakes && ((stk.data?.review ?? 0) > 0 || (stk.data?.counting ?? 0) > 0)) {
    const rev = stk.data?.review ?? 0;
    const cnt = stk.data?.counting ?? 0;
    queueItems.push({
      id: "stocktakes",
      label: rev > 0 ? "جرد بانتظار المراجعة" : "جلسات جرد قيد العدّ",
      countText: fmtAr(rev > 0 ? rev : cnt),
      href: profileActionHref(primaryNav, "my_stocktakes") ?? "/inventory?tab=stocktakes",
      iconSrc: "/icons/home/inventory.webp",
      tone: rev > 0 ? "warn" : "info",
    });
  }

  const hasRefreshIssue =
    ((canViewReports || canViewInventory) &&
      (metrics.isError || metrics.data?.health.status === "degraded")) ||
    (canViewTreasury && shift.isError) ||
    (canSeeStocktakes && stk.isError);

  const visibleIds = new Set(visibleModules.map((m) => m.id));

  return (
    <>
      {hasRefreshIssue && (
        <div
          role="status"
          style={{
            maxWidth: 1160,
            width: "calc(100% - 32px)",
            margin: "4px auto 0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "6px 12px",
            border: "1px solid var(--sem-warn)",
            borderRadius: 10,
            background: "var(--sem-warn-bg)",
            color: T.text,
            fontSize: "0.75rem",
            flexShrink: 0,
          }}
        >
          <span>تعذّر تحديث بعض المؤشرات؛ القيم المتاحة ما زالت معروضة.</span>
          <button
            type="button"
            onClick={() => {
              if (canReadDashboardMetrics) void metrics.refetch();
              if (canViewTreasury && branchScope !== undefined) void shift.refetch();
              if (canSeeStocktakes) void stk.refetch();
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              border: `1px solid ${T.cardBord}`,
              borderRadius: 7,
              background: T.cardBg,
              color: T.text,
              padding: "4px 8px",
              font: "inherit",
              fontWeight: 800,
              cursor: "pointer",
            }}
          >
            <RefreshCw aria-hidden size={12} />
            إعادة المحاولة
          </button>
        </div>
      )}

      {visibleModules.length > 0 && (
        <section
          aria-label="وحدات النظام"
          style={{
            maxWidth: 1648,
            width: "100%",
            margin: "0 auto",
            padding: "4px 14px",
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            overflowY: "auto",
          }}
        >
          <div style={{ marginBlock: "auto", width: "100%" }}>
            <SystemModulesGrid modules={visibleModules} telemetrySource={telemetrySource} />
          </div>
        </section>
      )}

      <MacCommandDock
        branchScope={branchScope}
        canViewReports={canViewReports}
        canViewTreasury={canViewTreasury}
        canViewInventory={canViewInventory}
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
        posStationHref={(() => {
          const st = resolveWorkspaceProfile({ role, permissionsOverride, operationPolicy }).stations[0];
          return st === "PRINT_SERVICES"
            ? "/pos?mode=PRINT_SERVICES"
            : st === "RECEPTION"
              ? "/pos?mode=RECEPTION"
              : "/pos";
        })()}
      />
    </>
  );
}

/* ═══════════ DASHBOARD ═══════════ */

export default function Dashboard() {
  const me = trpc.auth.me.useQuery();
  const [adminBranchScope, setAdminBranchScope] = useState<number | undefined>(undefined);
  if (me.isLoading) {
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: T.bg,
          margin: "-24px",
        }}
      >
        <LoadingState message={ACTION_LABELS.verifyingPermissions} />
      </div>
    );
  }
  if (me.isError || !me.data) {
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: T.bg,
          margin: "-24px",
        }}
      >
        <ErrorState
          message="تعذّر التحقّق من جلستك. تحقّق من الاتصال ثم أعد المحاولة."
          onRetry={() => void me.refetch()}
        />
      </div>
    );
  }

  const profile = resolveWorkspaceProfile({
    role: me.data.role as RoleKey,
    permissionsOverride: (me.data.permissionsOverride ?? null) as PermissionMap | null,
    operationPolicy:
      me.data.operationPolicyEnabled && !me.data.isOwner
        ? me.data.resolvedOperationPolicy
        : null,
  });
  // ملف العمل يغذّي روابط التنقل الأساسية والإجراءات اليومية المعتمدة (href={item.href})
  const cashierStation =
    profile.defaultAction?.access.kind === "STATION"
      ? profile.defaultAction.access.station
      : undefined;

  if (me.data.role === "cashier" && !me.data.isOwner && cashierStation && profile.defaultAction) {
    return (
      <CashierHome
        station={cashierStation}
        defaultAction={profile.defaultAction}
        primaryNav={profile.primaryNav}
      />
    );
  }

  const isAdmin = me.data.role === "admin";
  if (me.data.role === "cashier" && !me.data.isOwner) {
    return (
      <div className="p-6 space-y-4" dir="rtl">
        <p>
          لم تُحدّد محطة عمل مفوّضة لهذا الحساب. راجع مسؤول النظام لتحديد عمليات محطتك.
        </p>
        <Link href="/my-work" className="text-primary underline">
          مهامي المطلوبة
        </Link>
      </div>
    );
  }

  const operationPolicy =
    me.data.operationPolicyEnabled && !me.data.isOwner
      ? me.data.resolvedOperationPolicy
      : null;
  const allowedModules = operationPolicy
    ? visibleApplicationModules(me.data.role, null, operationPolicy)
    : null;
  const primaryNav = allowedModules
    ? profile.primaryNav.filter((item) =>
        allowedModules.some(
          (module) =>
            item.activePath === module.href ||
            item.activePath.startsWith(`${module.href}/`),
        ),
      )
    : profile.primaryNav;
  const branchScope = isAdmin
    ? adminBranchScope
    : dashboardActionBranchId(me.data.branchId);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.22 }}
      className="min-h-full lg:h-full lg:overflow-hidden flex flex-col justify-between"
      style={{
        background: T.bg,
        direction: "rtl",
        fontFamily: "'Cairo', sans-serif",
      }}
    >
      <DashboardHeader
        branchScope={branchScope}
        isAdmin={isAdmin}
        onBranchScopeChange={setAdminBranchScope}
      />
      <SystemModulesPanel
        user={me.data}
        role={(me.data.isOwner ? "admin" : me.data.role) as RoleKey}
        permissionsOverride={
          (me.data.isOwner ? null : (me.data.permissionsOverride ?? null)) as PermissionMap | null
        }
        operationPolicy={operationPolicy}
        branchScope={branchScope}
        primaryNav={primaryNav}
      />
    </motion.div>
  );
}
