import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  resolveOperationalCaps,
  operationalCapsSchema,
  type OperationalCaps,
} from "@shared/atomicPermissions";
import {
  applyPermissionOverrides,
  ROLE_TEMPLATES,
  resolvePermissions,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import { roles, users } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { eq } from "drizzle-orm";

export interface CurrentOperationalAuthority {
  branchId: number | null;
  caps: Required<OperationalCaps>;
  /** Caps explicitly persisted on the custom role or user record (excluding static role defaults). */
  explicitCaps?: OperationalCaps;
  isOwner: boolean;
  role: string;
}

function mergeExplicitOperationalCaps(
  roleRaw: unknown,
  userRaw: unknown,
): OperationalCaps {
  const roleParsed = roleRaw != null ? operationalCapsSchema.safeParse(roleRaw) : null;
  const userParsed = userRaw != null ? operationalCapsSchema.safeParse(userRaw) : null;
  const out: OperationalCaps = {};
  if (roleParsed?.success && roleParsed.data) {
    Object.assign(out, roleParsed.data);
  }
  if (userParsed?.success && userParsed.data) {
    for (const [k, v] of Object.entries(userParsed.data)) {
      if (v !== undefined) (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

/**
 * Re-read the actor's execution limits inside the financial transaction.
 *
 * The request context is only a snapshot. Role/user caps may be lowered while
 * a request is waiting on domain locks, so money writers must not authorize a
 * refund from that stale snapshot. The shared-lock order mirrors role/user
 * administration and the direct-return path: roles -> users.
 */
export async function loadCurrentOperationalAuthorityTx(
  tx: Tx,
  userId: number,
): Promise<CurrentOperationalAuthority> {
  const [probe] = await tx
    .select({ customRoleId: users.customRoleId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  let customRole: {
    baseRole: string;
    isActive: boolean;
    key: string;
    operationalCaps: unknown;
    permissions: unknown;
  } | null = null;
  if (probe?.customRoleId != null) {
    const [row] = await tx
      .select({
        baseRole: roles.baseRole,
        isActive: roles.isActive,
        key: roles.key,
        operationalCaps: roles.operationalCaps,
        permissions: roles.permissions,
      })
      .from(roles)
      .where(eq(roles.id, probe.customRoleId))
      .for("share")
      .limit(1);
    if (row) customRole = { ...row, isActive: Boolean(row.isActive) };
  }

  const [user] = await tx
    .select({
      branchId: users.branchId,
      accessExpiresAt: users.accessExpiresAt,
      customRoleId: users.customRoleId,
      isActive: users.isActive,
      isOwner: users.isOwner,
      operationalCaps: users.operationalCaps,
      permissionsOverride: users.permissionsOverride,
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for("share")
    .limit(1);

  if (
    !user ||
    !user.isActive ||
    (user.accessExpiresAt != null &&
      user.accessExpiresAt.getTime() <= Date.now())
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تثبيت تفويض العملية",
        why: user
          ? user.accessExpiresAt != null &&
            user.accessExpiresAt.getTime() <= Date.now()
            ? "انتهت صلاحية الوصول الزمنية لحساب منفذ العملية"
            : "حساب منفذ العملية معطل حالياً"
          : "حساب منفذ العملية غير موجود في سجل المستخدمين",
        doThis:
          "تحقق من تفعيل الحساب وإسناد دوره لدى مسؤول النظام ثم أعد المحاولة",
      }),
    });
  }
  if (user.customRoleId !== probe?.customRoleId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذر تثبيت تفويض العملية",
        why: "تغير إسناد دور الحساب أثناء تنفيذ الطلب",
        doThis: "حدث الصفحة وأعد تنفيذ العملية بصلاحيات الدور الحالية",
      }),
    });
  }

  const isOwner = Boolean(user.isOwner);
  if (isOwner) {
    const ownerCaps = operationalCapsSchema.safeParse(user.operationalCaps);
    return {
      branchId: user.branchId == null ? null : Number(user.branchId),
      caps: {
        ...resolveOperationalCaps("admin"),
        // SERVICE remains an explicit opt-in cap, including the owner; other owner limits retain their existing rules.
        maxServiceChargeAmountIqd: resolveOperationalCaps(
          "admin",
          null,
          ownerCaps.success ? ownerCaps.data : undefined,
        ).maxServiceChargeAmountIqd,
      },
      explicitCaps: {},
      isOwner: true,
      role: "admin",
    };
  }

  if (user.customRoleId != null) {
    // Match resolveCustomRole's fail-closed behavior for a missing/inactive role.
    if (!customRole?.isActive) {
      return {
        branchId: user.branchId == null ? null : Number(user.branchId),
        caps: resolveOperationalCaps("user"),
        explicitCaps: {},
        isOwner: false,
        role: "user",
      };
    }
    const customBasePermissions =
      ROLE_TEMPLATES[customRole.baseRole as RoleKey] ?? ROLE_TEMPLATES.user;
    const customRolePermissions = applyPermissionOverrides(
      customBasePermissions,
      customRole.permissions as PermissionMap | null,
    );
    const effectiveCustomModules = applyPermissionOverrides(
      customRolePermissions,
      user.permissionsOverride as PermissionMap | null,
    );
    const customFallbackCapRole =
      effectiveCustomModules.workorders === "FULL" &&
      effectiveCustomModules.sales !== "FULL" &&
      (customRole.baseRole === "cashier" ||
        customRole.baseRole === "print_operator" ||
        customRole.baseRole === "user")
        ? "reception_clerk"
        : customRole.baseRole === "print_operator" || customRole.baseRole === "user"
          ? effectiveCustomModules.pos === "FULL" ||
              effectiveCustomModules.sales === "FULL"
            ? "cashier"
            : customRole.baseRole
          : customRole.baseRole;
    return {
      branchId: user.branchId == null ? null : Number(user.branchId),
      caps: resolveOperationalCaps(
        customRole.key,
        customRole.operationalCaps as OperationalCaps | null,
        user.operationalCaps as OperationalCaps | null,
        customFallbackCapRole,
      ),
      explicitCaps: mergeExplicitOperationalCaps(
        customRole.operationalCaps,
        user.operationalCaps,
      ),
      isOwner: false,
      role: customRole.baseRole,
    };
  }

  const effectiveModules = resolvePermissions(
    (user.role as RoleKey) ?? "user",
    user.permissionsOverride as PermissionMap | null,
  );
  const fallbackCapRole =
    user.role === "print_operator" || user.role === "user"
      ? effectiveModules.workorders === "FULL"
        ? "reception_clerk"
        : effectiveModules.pos === "FULL" || effectiveModules.sales === "FULL"
          ? "cashier"
          : user.role
      : user.role;

  return {
    branchId: user.branchId == null ? null : Number(user.branchId),
    caps: resolveOperationalCaps(
      fallbackCapRole,
      null,
      user.operationalCaps as OperationalCaps | null,
      fallbackCapRole,
    ),
    explicitCaps: mergeExplicitOperationalCaps(null, user.operationalCaps),
    isOwner: false,
    role: user.role,
  };
}
