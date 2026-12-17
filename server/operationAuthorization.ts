import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  canSeeCost,
  resolvePermissions,
  type AccessLevel,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import {
  PURCHASE_OR_REDACTED_ROLE_GATED_PATHS,
  getOperationPermission,
  canViewOperationData,
  hasOperationPolicy,
  operationDecision,
  type OperationUser,
} from "@shared/operationPermissions";

/**
 * RBAC-COST: حارس رؤية التكلفة والربح الموحّد خادمياً — يفشل مغلقاً عند غياب المستخدم،
 * ويحترم `operationPolicy` وتقييد الأدوار المخصّصة التي لا تحمل `operationPolicy` صريحة.
 */
export function canSeeCostForUser(user: OperationUser | null | undefined): boolean {
  if (!user) return false;
  if (user.isOwner === true) return true;
  if (hasOperationPolicy(user)) {
    return (
      canViewOperationData(user, "purchaseCost") &&
      canViewOperationData(user, "profitMargin")
    );
  }
  const customHolder = user as {
    customRoleId?: number | null;
    customRoleKey?: string | null;
  };
  if (
    (typeof customHolder.customRoleId === "number" && customHolder.customRoleId > 0) ||
    Boolean(customHolder.customRoleKey)
  ) {
    return false;
  }
  if (!canSeeCost(user.role)) return false;
  const override = user.permissionsOverride as Record<string, AccessLevel> | null | undefined;
  if (!override) return true;
  const map = resolvePermissions(user.role as RoleKey, override as PermissionMap);
  return (map.reports ?? "NONE") !== "NONE";
}

/** يرمي FORBIDDEN موحّداً إن لم يكن الحساب مخوّلاً برؤية التكلفة والربح. */
export function assertCostAuthorized(user: OperationUser | null | undefined): void {
  if (canSeeCostForUser(user)) return;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: "تعذّر عرض بيانات العملية",
      why: "هذه القراءة تتضمن تكلفة أو ربحًا لم تفوض الإدارة حسابك بعرضهما",
      doThis: "اطلب تفويض عرض التكلفة والربح مع هذه العملية من إدارة الصلاحيات",
    }),
  });
}

/** Only a saved canonical policy can replace an obsolete role/module gate. */
export function canonicalOperationAllowed(user: OperationUser, path: string): boolean {
  return hasOperationPolicy(user) && getOperationPermission(path)?.delegable === true
    && operationDecision(user, path).allowed;
}

function isNativeAuditorAuditPath(
  user: OperationUser,
  path: string,
  isCustomRole: boolean,
): boolean {
  return (
    !isCustomRole &&
    user.role === "auditor" &&
    (path === "audit.list" || path === "audit.facets")
  );
}

/** Reserved authorities keep their own guard; a new unclassified path fails closed. */
export function assertOperationAuthorized(user: OperationUser | null | undefined, path: string): void {
  if (!user || user.isOwner === true) return;
  const operation = getOperationPermission(path);
  const customHolder = user as {
    customRoleId?: number | null;
    customRoleKey?: string | null;
  };
  const isCustomRole =
    (typeof customHolder.customRoleId === "number" && customHolder.customRoleId > 0) ||
    Boolean(customHolder.customRoleKey);
  if (!hasOperationPolicy(user)) {
    if (
      operation?.requiresCostVisibility &&
      (isCustomRole ||
        (!PURCHASE_OR_REDACTED_ROLE_GATED_PATHS.has(path) &&
          !isNativeAuditorAuditPath(user, path, isCustomRole)))
    ) {
      assertCostAuthorized(user);
    }
    return;
  }
  if (operation && !operation.delegable && operation.reservedKind !== "UNSUPPORTED" && !operation.requiresLegacyReview) return;
  const decision = operationDecision(user, path);
  if (!decision.allowed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ العملية",
        why: decision.reason,
        doThis: "اطلب من الإدارة تفويض هذه العملية لحسابك أو دورك ثم أعد المحاولة",
      }),
    });
  }
  if (
    operation?.requiresCostVisibility &&
    !PURCHASE_OR_REDACTED_ROLE_GATED_PATHS.has(path) &&
    !isNativeAuditorAuditPath(user, path, isCustomRole)
  ) {
    assertCostAuthorized(user);
  }
}
