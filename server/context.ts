import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import {
  applyPermissionOverrides,
  diffFromTemplate,
  resolvePermissions,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import {
  resolveAtomicPermissions,
  operationalCapsSchema,
  resolveOperationalCaps,
  type AtomicPermissionsMap,
  type OperationalCaps,
} from "@shared/atomicPermissions";
import type { User } from "../drizzle/schema";
import { getSessionContext } from "./auth/session";
import {
  isAuthSessionCacheEnabled,
  onAuthSessionCacheInvalidate,
  onRolePolicyCacheInvalidate,
} from "./auth/sessionCacheHooks";
import { TWO_FACTOR_REQUIRED_ROLES } from "@shared/const";
import { loadActiveCustomRole } from "./services/roleService";
import { isCryptoReady } from "./services/cryptoService";

const sessionCacheHooks = {
  isAuthSessionCacheEnabled,
  onAuthSessionCacheInvalidate,
};
const roleCacheHooks = {
  onRolePolicyCacheInvalidate,
};
import {
  OPERATION_PERMISSIONS,
  buildOperationPolicyFromLegacy,
  storedOperationPolicySchema,
  resolveOperationPolicy,
  summarizeOperationModules,
  type OperationPolicy,
} from "@shared/operationPermissions";
import {
  buildDefaultRoleOperationPolicy,
  hasRoleOperationPreset,
} from "@shared/roleOperationPresets";

/** المستخدم المُحلّل: صفّ users + (للأدوار المخصّصة) تسمية/مفتاح الدور للعرض + الصلاحيات والسقوف المحلولة. */
export type AuthUser = User & {
  operationPolicy: OperationPolicy | null;
  customRoleLabel?: string | null;
  customRoleKey?: string | null;
  customRoleAtomicPermissions?: AtomicPermissionsMap | null;
  persistedPermissionsOverride?: PermissionMap | null;
  /** ش٢: دورٌ مخصّص مُسنَد لكنه معطَّل/محذوف ⇒ هبط الحساب فشلاً مغلقاً إلى «user» (لا الفئة الكاملة). */
  roleLockedByInactiveCustomRole?: boolean;
  resolvedAtomicPermissions?: AtomicPermissionsMap;
  resolvedOperationalCaps?: Required<OperationalCaps>;
  operationPolicyEnabled?: boolean;
  resolvedOperationPolicy?: OperationPolicy;
  inheritedOperationPolicy?: OperationPolicy;
  inheritedOperationPolicyRevision?: number;
  roleOperationPolicy?: OperationPolicy | null;
  /** Default courier profile keeps the historical one-screen delivery shell. */
  courierShellOnly?: boolean;
  /** Focused photographer shell: user only has Product Studio navigable access (+ /account). */
  studioShellOnly?: boolean;
  /** جلسة مقيدة بتفعيل المصادقة الثنائية فقط لحين استكمال الإعداد الأولي للأدوار الملزمة. */
  twoFactorSetupRequired?: boolean;
};

export type TrpcContext = {
  req: CreateExpressContextOptions["req"];
  res: CreateExpressContextOptions["res"];
  user: AuthUser | null;
  /** معرّف سطر الجلسة الفردية الحالية (userSessions.id) — null لتوكنات legacy بلا sid
   *  أو حين لا مستخدم. يُستعمل لتمييز «الجلسة الحالية» في شاشة عرض الجلسات ولإبطالها. */
  sessionId: number | null;
};

const cachedBasePermissionsByRole = new Map<RoleKey, PermissionMap>();
const cachedBuiltInInheritedPolicyByRole = new Map<RoleKey, OperationPolicy>();
const cachedDefaultBuiltInResolvedPolicyByRole = new Map<RoleKey, OperationPolicy>();
let cachedAdminOwnerLegacyPolicy: OperationPolicy | null = null;

function getCachedBasePermissions(role: RoleKey): PermissionMap {
  let cached = cachedBasePermissionsByRole.get(role);
  if (!cached) {
    cached = resolvePermissions(role, null);
    cachedBasePermissionsByRole.set(role, cached);
  }
  return cached;
}

function getCachedBuiltInInheritedPolicy(role: RoleKey): OperationPolicy {
  let cached = cachedBuiltInInheritedPolicyByRole.get(role);
  if (!cached) {
    const baseModules = getCachedBasePermissions(role);
    cached = hasRoleOperationPreset(role)
      ? buildDefaultRoleOperationPolicy(role, role, baseModules)
      : buildOperationPolicyFromLegacy(role, baseModules);
    cachedBuiltInInheritedPolicyByRole.set(role, cached);
  }
  return cached;
}

function getCachedDefaultBuiltInResolvedPolicy(role: RoleKey): OperationPolicy {
  let cached = cachedDefaultBuiltInResolvedPolicyByRole.get(role);
  if (!cached) {
    const baseModules = getCachedBasePermissions(role);
    const inherited = getCachedBuiltInInheritedPolicy(role);
    cached = hasRoleOperationPreset(role)
      ? resolveOperationPolicy(role, baseModules, inherited, null, null, {
          permissionsOverride: null,
          atomicPermissions: null,
          inheritedModules: baseModules,
        })
      : inherited;
    cachedDefaultBuiltInResolvedPolicyByRole.set(role, cached);
  }
  return cached;
}

function getCachedAdminOwnerPolicy(): OperationPolicy {
  if (!cachedAdminOwnerLegacyPolicy) {
    cachedAdminOwnerLegacyPolicy = buildOperationPolicyFromLegacy(
      "admin",
      getCachedBasePermissions("admin"),
    );
  }
  return cachedAdminOwnerLegacyPolicy;
}

/** Normalize the one persisted company owner to the effective admin contract. */
export function normalizeOwnerAuthority(user: AuthUser): AuthUser {
  if (!user.isOwner) return user;
  user.role = "admin" as User["role"];
  user.permissionsOverride = null;
  user.persistedPermissionsOverride = null;
  user.operationPolicy = null;
  user.customRoleLabel = null;
  user.customRoleKey = null;
  user.roleLockedByInactiveCustomRole = false;
  user.resolvedAtomicPermissions = resolveAtomicPermissions("admin");
  user.resolvedOperationalCaps = resolveOperationalCaps("admin");
  const ownerCaps = operationalCapsSchema.safeParse(user.operationalCaps);
  user.resolvedOperationalCaps.maxServiceChargeAmountIqd =
    resolveOperationalCaps(
      "admin",
      null,
      ownerCaps.success ? ownerCaps.data : undefined,
    ).maxServiceChargeAmountIqd;
  user.operationPolicyEnabled = false;
  user.roleOperationPolicy = null;
  user.courierShellOnly = false;
  user.studioShellOnly = false;
  user.resolvedOperationPolicy = getCachedAdminOwnerPolicy();
  user.inheritedOperationPolicy = user.resolvedOperationPolicy;
  user.inheritedOperationPolicyRevision = 0;
  return user;
}

const AUTH_POLICY_CACHE_TTL_MS = 2_500;
const AUTH_POLICY_CACHE_MAX_ENTRIES = 512;

type ResolvedAuthPolicySnapshot = Pick<
  AuthUser,
  | "role"
  | "permissionsOverride"
  | "persistedPermissionsOverride"
  | "customRoleLabel"
  | "customRoleKey"
  | "customRoleAtomicPermissions"
  | "roleLockedByInactiveCustomRole"
  | "resolvedAtomicPermissions"
  | "resolvedOperationalCaps"
  | "operationPolicyEnabled"
  | "roleOperationPolicy"
  | "inheritedOperationPolicy"
  | "inheritedOperationPolicyRevision"
  | "resolvedOperationPolicy"
  | "courierShellOnly"
  | "studioShellOnly"
>;

function deriveStudioShellOnly(user: AuthUser): boolean {
  if (
    user.isOwner ||
    user.role === "admin" ||
    user.courierShellOnly ||
    user.roleLockedByInactiveCustomRole
  ) {
    return false;
  }
  if (typeof user.openId === "string" && user.openId.startsWith("studio-temp:")) {
    return true;
  }
  if (!user.resolvedOperationPolicy) return false;
  const summary = summarizeOperationModules(user.resolvedOperationPolicy);
  if (summary.productStudio === "NONE") return false;
  for (const [mod, lvl] of Object.entries(summary)) {
    if (mod === "productStudio" || mod === "tasks") continue;
    if (lvl !== "NONE") {
      if (mod === "products") {
        const hasNonCategoryProductOp = OPERATION_PERMISSIONS.some(
          (op) =>
            op.delegable &&
            (op.navigationModule ?? op.module)?.split("|").includes("products") &&
            op.path !== "catalog.categories" &&
            user.resolvedOperationPolicy?.grants[op.key] === true,
        );
        if (!hasNonCategoryProductOp) continue;
      }
      return false;
    }
  }
  return true;
}

type CachedResolvedAuthPolicy = {
  at: number;
  userId: number;
  customRoleId: number | null;
  snapshot: ResolvedAuthPolicySnapshot;
};

const resolvedAuthPolicyCache = new Map<string, CachedResolvedAuthPolicy>();
let resolvedAuthPolicyEpoch = 0;

const subscribeSessionInvalidate =
  sessionCacheHooks["onAuthSessionCacheInvalidate"];
subscribeSessionInvalidate?.((userId) => {
  resolvedAuthPolicyEpoch += 1;
  if (userId == null) {
    resolvedAuthPolicyCache.clear();
    return;
  }
  for (const [key, entry] of Array.from(resolvedAuthPolicyCache.entries())) {
    if (entry.userId === userId) resolvedAuthPolicyCache.delete(key);
  }
});

const subscribeRoleInvalidate = roleCacheHooks["onRolePolicyCacheInvalidate"];
subscribeRoleInvalidate?.((roleId) => {
  resolvedAuthPolicyEpoch += 1;
  if (roleId == null) {
    resolvedAuthPolicyCache.clear();
    return;
  }
  for (const [key, entry] of Array.from(resolvedAuthPolicyCache.entries())) {
    if (entry.customRoleId === roleId) resolvedAuthPolicyCache.delete(key);
  }
});

function captureResolvedAuthPolicySnapshot(
  user: AuthUser,
): ResolvedAuthPolicySnapshot {
  return {
    role: user.role,
    permissionsOverride: user.permissionsOverride
      ? { ...(user.permissionsOverride as PermissionMap) }
      : null,
    persistedPermissionsOverride: user.persistedPermissionsOverride
      ? { ...user.persistedPermissionsOverride }
      : null,
    customRoleLabel: user.customRoleLabel,
    customRoleKey: user.customRoleKey,
    customRoleAtomicPermissions: user.customRoleAtomicPermissions
      ? { ...user.customRoleAtomicPermissions }
      : user.customRoleAtomicPermissions,
    roleLockedByInactiveCustomRole: user.roleLockedByInactiveCustomRole,
    resolvedAtomicPermissions: user.resolvedAtomicPermissions
      ? { ...user.resolvedAtomicPermissions }
      : undefined,
    resolvedOperationalCaps: user.resolvedOperationalCaps
      ? { ...user.resolvedOperationalCaps }
      : undefined,
    operationPolicyEnabled: user.operationPolicyEnabled,
    roleOperationPolicy: user.roleOperationPolicy,
    inheritedOperationPolicy: user.inheritedOperationPolicy,
    inheritedOperationPolicyRevision: user.inheritedOperationPolicyRevision,
    resolvedOperationPolicy: user.resolvedOperationPolicy,
    courierShellOnly: user.courierShellOnly,
    studioShellOnly: user.studioShellOnly,
  };
}

function applyResolvedAuthPolicySnapshot(
  user: AuthUser,
  snapshot: ResolvedAuthPolicySnapshot,
): void {
  user.role = snapshot.role;
  user.permissionsOverride = snapshot.permissionsOverride
    ? { ...(snapshot.permissionsOverride as PermissionMap) }
    : null;
  user.persistedPermissionsOverride = snapshot.persistedPermissionsOverride
    ? { ...snapshot.persistedPermissionsOverride }
    : null;
  user.customRoleLabel = snapshot.customRoleLabel;
  user.customRoleKey = snapshot.customRoleKey;
  user.customRoleAtomicPermissions = snapshot.customRoleAtomicPermissions
    ? { ...snapshot.customRoleAtomicPermissions }
    : snapshot.customRoleAtomicPermissions;
  user.roleLockedByInactiveCustomRole = snapshot.roleLockedByInactiveCustomRole;
  user.resolvedAtomicPermissions = snapshot.resolvedAtomicPermissions
    ? { ...snapshot.resolvedAtomicPermissions }
    : undefined;
  user.resolvedOperationalCaps = snapshot.resolvedOperationalCaps
    ? { ...snapshot.resolvedOperationalCaps }
    : undefined;
  user.operationPolicyEnabled = snapshot.operationPolicyEnabled;
  user.roleOperationPolicy = snapshot.roleOperationPolicy;
  user.inheritedOperationPolicy = snapshot.inheritedOperationPolicy;
  user.inheritedOperationPolicyRevision =
    snapshot.inheritedOperationPolicyRevision;
  user.resolvedOperationPolicy = snapshot.resolvedOperationPolicy;
  user.courierShellOnly = snapshot.courierShellOnly;
  user.studioShellOnly = snapshot.studioShellOnly;
}

/**
 * يحلّ الدور المخصّص (إن وُجد) إلى آلية الصلاحيات القائمة:
 *  role ← baseRole (للبوّابات الخشنة + قاعدة requireModule)،
 *  permissionsOverride ← خريطة الدور المخصّص، ثم استثناء المستخدم الفردي إن وُجد.
 * هكذا تعمل كل البوّابات (requireRole/requireModule/canSeeCost) بلا أي تغيير، وتنتشر تعديلات
 * الدور لحظياً (يُقرأ الدور طازجاً كل طلب). إن عُطِّل الدور/حُذف ⇒ نرجع للدور المخزَّن (baseRole) بأمان.
 * كما يحلّ الصلاحيات الذرية والسقوف الرقمية للمستخدم (أدوار افتراضية ومخصصة واستثناءات).
 */
export async function resolveCustomRole(user: AuthUser): Promise<void> {
  if (!user || typeof user !== "object") return;
  const checkEnabled = sessionCacheHooks["isAuthSessionCacheEnabled"];
  const canCache =
    Boolean(checkEnabled?.()) &&
    Number.isSafeInteger(user.id) &&
    user.id > 0;
  const preloadedRole = user.customRoleId
    ? await loadActiveCustomRole(user.customRoleId)
    : undefined;
  const cacheKey = canCache
    ? JSON.stringify([
        user.id,
        user.role ?? "",
        user.customRoleId ?? null,
        user.operationPolicyRevision ?? 0,
        user.operationPolicy ?? null,
        user.permissionsOverride ?? null,
        user.atomicPermissions ?? null,
        user.operationalCaps ?? null,
        preloadedRole
          ? [
              preloadedRole.id,
              preloadedRole.baseRole,
              preloadedRole.operationPolicyRevision ?? 0,
              preloadedRole.operationPolicy ?? null,
              preloadedRole.permissions ?? null,
              preloadedRole.atomicPermissions ?? null,
              preloadedRole.operationalCaps ?? null,
            ]
          : null,
      ])
    : "";
  if (canCache) {
    const cached = resolvedAuthPolicyCache.get(cacheKey);
    if (cached && Date.now() - cached.at <= AUTH_POLICY_CACHE_TTL_MS) {
      resolvedAuthPolicyCache.delete(cacheKey);
      resolvedAuthPolicyCache.set(cacheKey, cached);
      applyResolvedAuthPolicySnapshot(user, cached.snapshot);
      return;
    }
  }
  const startEpoch = resolvedAuthPolicyEpoch;
  await resolveCustomRoleUncached(user, preloadedRole);
  if (canCache && resolvedAuthPolicyEpoch === startEpoch) {
    resolvedAuthPolicyCache.delete(cacheKey);
    resolvedAuthPolicyCache.set(cacheKey, {
      at: Date.now(),
      userId: user.id,
      customRoleId: user.customRoleId ?? null,
      snapshot: captureResolvedAuthPolicySnapshot(user),
    });
    if (resolvedAuthPolicyCache.size > AUTH_POLICY_CACHE_MAX_ENTRIES) {
      const oldest = resolvedAuthPolicyCache.keys().next().value;
      if (oldest !== undefined) resolvedAuthPolicyCache.delete(oldest);
    }
  }
}

async function resolveCustomRoleUncached(
  user: AuthUser,
  preloadedRole?: Awaited<ReturnType<typeof loadActiveCustomRole>>,
): Promise<void> {
  const legacyIndividual = {
    permissionsOverride: user.permissionsOverride as PermissionMap | null,
    atomicPermissions: user.atomicPermissions as AtomicPermissionsMap | null,
  };
  if (!user.customRoleId) {
    const baseRole = user.role ?? "user";
    const modules = resolvePermissions(
      baseRole,
      user.permissionsOverride as PermissionMap | null,
    );
    const effectiveCapsRole =
      baseRole === "print_operator" || baseRole === "user"
        ? modules.workorders === "FULL"
          ? "reception_clerk"
          : modules.pos === "FULL" || modules.sales === "FULL"
            ? "cashier"
            : baseRole
        : baseRole;
    const effectiveAtomicRole =
      baseRole === "print_operator" || baseRole === "user"
        ? modules.workorders === "FULL" ||
          modules.pos === "FULL" ||
          modules.sales === "FULL"
          ? "cashier"
          : baseRole
        : baseRole;
    user.resolvedAtomicPermissions = resolveAtomicPermissions(
      effectiveAtomicRole,
      null,
      user.atomicPermissions as AtomicPermissionsMap | null,
    );
    user.resolvedOperationalCaps = resolveOperationalCaps(
      effectiveCapsRole,
      null,
      user.operationalCaps as OperationalCaps | null,
    );
    const individualPolicy =
      user.operationPolicy == null
        ? null
        : storedOperationPolicySchema.parse(user.operationPolicy);
    user.courierShellOnly = baseRole === "courier" && individualPolicy == null;
    const hasPreset = hasRoleOperationPreset(baseRole);
    const inherited = getCachedBuiltInInheritedPolicy(baseRole);
    user.operationPolicyEnabled = individualPolicy != null || hasPreset;
    user.roleOperationPolicy = hasPreset ? inherited : null;
    user.inheritedOperationPolicy = inherited;
    user.inheritedOperationPolicyRevision = 0;
    const hasNoIndividualPermissionDiffs =
      individualPolicy == null &&
      user.permissionsOverride == null &&
      user.atomicPermissions == null;
    user.resolvedOperationPolicy = hasNoIndividualPermissionDiffs
      ? getCachedDefaultBuiltInResolvedPolicy(baseRole)
      : user.operationPolicyEnabled
        ? resolveOperationPolicy(
            baseRole,
            modules,
            inherited,
            individualPolicy,
            user.permissionsOverride as PermissionMap | null,
            {
              ...legacyIndividual,
              inheritedModules: getCachedBasePermissions(baseRole),
            },
          )
        : buildOperationPolicyFromLegacy(
            baseRole,
            modules,
            user.atomicPermissions as AtomicPermissionsMap | null,
            user.permissionsOverride as PermissionMap | null,
          );
    // القالب التشغيلي الافتراضي يفعّل التفويض الدقيق، لكنه لا يعيد كتابة
    // إعدادات الوحدات المحفوظة لحساب قديم. لا نشتقّ خريطة توافق جديدة إلا
    // عندما حفظت الإدارة سياسة فردية صريحة للمستخدم نفسه.
    user.persistedPermissionsOverride = (user.permissionsOverride ??
      null) as PermissionMap | null;
    if (individualPolicy != null)
      user.permissionsOverride = diffFromTemplate(
        baseRole,
        summarizeOperationModules(user.resolvedOperationPolicy),
      );
    user.studioShellOnly = deriveStudioShellOnly(user);
    return;
  }
  const role =
    preloadedRole !== undefined
      ? preloadedRole
      : await loadActiveCustomRole(user.customRoleId);
  if (!role) {
    // ش٢ — إغلاق الفشل المفتوح: كان دورٌ مخصّص معطَّل/محذوف يُبقي baseRole المخزَّن (users.role)
    // ساري المفعول — وقد يكون «cashier» الكامل ⇒ الحساب يستعيد الأقسام الثلاثة صامتاً (تسريب
    // الفصل). نهبط الآن **فشلاً مغلقاً** إلى أضيق دور «user» (قراءة محدودة) ونصفّر الأوفررايد
    // ونوسم الحالة كي تظهر للمالك ويُصحَّح الإسناد. (الحرّاس القائمة تمنع تعطيل/حذف دورٍ عليه
    // مستخدمون، فهذا المسار دفاعٌ في العمق نادر البلوغ — لكنه يفشل بأمان لا باتّساع.)
    user.role = "user" as User["role"];
    user.permissionsOverride = null;
    user.persistedPermissionsOverride = null;
    user.customRoleLabel = null;
    user.customRoleKey = null;
    user.customRoleAtomicPermissions = null;
    user.roleLockedByInactiveCustomRole = true;
    user.resolvedAtomicPermissions = resolveAtomicPermissions("user");
    user.resolvedOperationalCaps = resolveOperationalCaps("user");
    user.operationPolicyEnabled = true;
    user.roleOperationPolicy = { version: 1, grants: {} };
    user.courierShellOnly = false;
    user.studioShellOnly = false;
    user.resolvedOperationPolicy = resolveOperationPolicy(
      "user",
      {},
      user.roleOperationPolicy,
      null,
    );
    user.inheritedOperationPolicy = user.resolvedOperationPolicy;
    user.inheritedOperationPolicyRevision = 0;
    return;
  }
  user.role = role.baseRole as RoleKey as User["role"];
  const baseRole = role.baseRole as RoleKey;
  // الدور المخصّص هو الأساس، وعمود المستخدم يحمل فقط الفروق الفردية عنه. نعيد تحويل
  // النتيجة إلى فرق عن قالب baseRole كي تبقى كل بوابات النظام الحالية كما هي.
  const customPermissions = resolvePermissions(
    baseRole,
    diffFromTemplate(baseRole, role.permissions as PermissionMap),
  );
  const effectivePermissions = applyPermissionOverrides(
    customPermissions,
    user.permissionsOverride as PermissionMap | null,
  );
  user.permissionsOverride = diffFromTemplate(baseRole, effectivePermissions);
  user.persistedPermissionsOverride =
    user.permissionsOverride as PermissionMap | null;
  user.customRoleLabel = role.label;
  user.customRoleKey = role.key;
  user.customRoleAtomicPermissions =
    (role.atomicPermissions as AtomicPermissionsMap | null) ?? null;
  const effectiveCustomAtomicRole: RoleKey =
    baseRole === "print_operator" || baseRole === "user"
      ? effectivePermissions.workorders === "FULL" ||
        effectivePermissions.pos === "FULL" ||
        effectivePermissions.sales === "FULL"
        ? "cashier"
        : baseRole
      : baseRole;
  const customFallbackCapRole =
    effectivePermissions.workorders === "FULL" &&
    effectivePermissions.sales !== "FULL" &&
    (baseRole === "cashier" ||
      baseRole === "print_operator" ||
      baseRole === "user")
      ? "reception_clerk"
      : baseRole === "print_operator" || baseRole === "user"
        ? effectivePermissions.pos === "FULL" ||
          effectivePermissions.sales === "FULL"
          ? "cashier"
          : baseRole
        : baseRole;
  user.resolvedAtomicPermissions = resolveAtomicPermissions(
    effectiveCustomAtomicRole,
    role.atomicPermissions as AtomicPermissionsMap | null,
    user.atomicPermissions as AtomicPermissionsMap | null,
  );
  user.resolvedOperationalCaps = resolveOperationalCaps(
    role.key,
    role.operationalCaps as OperationalCaps | null,
    user.operationalCaps as OperationalCaps | null,
    customFallbackCapRole,
  );
  const rolePolicy =
    role.operationPolicy == null
      ? hasRoleOperationPreset(role.key)
        ? buildDefaultRoleOperationPolicy(role.key, baseRole, customPermissions)
        : null
      : storedOperationPolicySchema.parse(role.operationPolicy);
  const individualPolicy =
    user.operationPolicy == null
      ? null
      : storedOperationPolicySchema.parse(user.operationPolicy);
  user.courierShellOnly =
    baseRole === "courier" &&
    role.operationPolicy == null &&
    individualPolicy == null;
  const legacyCustomInherited =
    rolePolicy == null
      ? {
          ...buildOperationPolicyFromLegacy(
            baseRole,
            customPermissions,
            role.atomicPermissions as AtomicPermissionsMap | null,
            diffFromTemplate(baseRole, customPermissions),
          ),
          dataVisibility: {
            purchaseCost: false,
            profitMargin: false,
          },
        }
      : null;
  const inherited = rolePolicy ?? legacyCustomInherited!;
  user.roleOperationPolicy = rolePolicy;
  user.operationPolicyEnabled =
    rolePolicy != null || user.operationPolicy != null;
  user.inheritedOperationPolicy = inherited;
  user.inheritedOperationPolicyRevision = role.operationPolicyRevision;
  user.resolvedOperationPolicy = user.operationPolicyEnabled
    ? resolveOperationPolicy(
        baseRole,
        effectivePermissions,
        inherited,
        individualPolicy,
        user.permissionsOverride as PermissionMap | null,
        {
          ...legacyIndividual,
          inheritedModules: customPermissions,
        },
      )
    : {
        ...buildOperationPolicyFromLegacy(
          baseRole,
          effectivePermissions,
          {
            ...(role.atomicPermissions as AtomicPermissionsMap | null),
            ...(user.atomicPermissions as AtomicPermissionsMap | null),
          },
          user.permissionsOverride as PermissionMap | null,
        ),
        dataVisibility: {
          purchaseCost: false,
          profitMargin: false,
          ...individualPolicy?.dataVisibility,
        },
      };
  if (user.operationPolicyEnabled)
    user.permissionsOverride = diffFromTemplate(
      baseRole,
      summarizeOperationModules(user.resolvedOperationPolicy),
    );
  user.studioShellOnly = deriveStudioShellOnly(user);
}

export async function createContext(
  opts: Pick<CreateExpressContextOptions, "req" | "res">,
): Promise<TrpcContext> {
  let user: AuthUser | null = null;
  let sessionId: number | null = null;
  try {
    const sessionCtx = await getSessionContext(opts.req);
    user = sessionCtx.user as AuthUser | null;
    sessionId = sessionCtx.sessionId;
    if (user?.isOwner) {
      // The persisted owner flag is the system authority invariant. Normalize
      // the request context before any router/middleware sees it so a stale
      // base/custom role or restrictive override cannot split owner access.
      normalizeOwnerAuthority(user);
    } else if (user) {
      await resolveCustomRole(user);
    }
    if (user) {
      const rawEnf = process.env.TWO_FACTOR_ENFORCEMENT?.trim().toLowerCase();
      const enforced =
        rawEnf === "off" || rawEnf === "0" || rawEnf === "false"
          ? false
          : rawEnf === "on" || rawEnf === "1" || rawEnf === "true"
            ? true
            : isCryptoReady();
      user.twoFactorSetupRequired =
        enforced &&
        TWO_FACTOR_REQUIRED_ROLES.includes(user.role) &&
        (!isCryptoReady() || !user.totpEnabledAt);
    }
  } catch {
    user = null;
    sessionId = null;
  }
  return {
    req: opts.req,
    res: opts.res,
    user,
    sessionId,
  };
}
