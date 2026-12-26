import { fmtAr } from "@/lib/money";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import type { WorkspaceNavItem } from "@/lib/workspaceProfiles";
import { hasModuleAccess, moduleAccessAllowed, type PermissionMap } from "@shared/permissions";
import type { OperationUser } from "@shared/operationPermissions";
import type { QueueRadarItem } from "./MacCommandDock";

function profileActionHref(
  primaryNav: readonly WorkspaceNavItem[],
  actionId: string,
): string | undefined {
  return primaryNav.find((item) => item.id === actionId)?.href;
}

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
    Boolean(role) &&
    Boolean(workOrdersHref) &&
    canQueryDashboardMetrics &&
    hasModuleAccess(role, override, "workorders", "READ");
  const canViewReceivableBrief =
    Boolean(role) &&
    Boolean(profileActionHref(primaryNav, "reports")) &&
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
