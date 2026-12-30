import {
  PASSWORD_MIN_LEN,
  PASSWORD_POLICY_MSG,
  USERNAME_MAX_LEN,
  USERNAME_MIN_LEN,
  USERNAME_POLICY_MSG,
  isStrongPassword,
  isValidUsername,
  normalizeUsername,
} from "@shared/const";
import {
  ALL_PERMISSION_MODULE_KEYS,
  ALL_ROLES,
  PERMISSION_MODULES,
  ROLE_TEMPLATES,
  applyPermissionOverrides,
  diffFromTemplate,
  resolvePermissions,
  type AccessLevel,
  type EffectiveAccessSummary,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import {
  type AtomicPermissionsMap,
  type OperationalCaps,
} from "@shared/atomicPermissions";
import {
  buildOperationPolicyFromLegacy,
  deriveOperationAccess,
  resolveOperationPolicy,
  summarizeOperationModules,
  type OperationPolicy,
} from "@shared/operationPermissions";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, gt, gte, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import { randomInt } from "node:crypto";
import { nanoid } from "nanoid";
import {
  generateHighEntropyBadgeCode,
  hashBadgeBarcode,
  matchesStoredBadgeBarcode,
} from "../lib/badgeBarcodeCrypto";
import {
  isAccountAuthenticationLocked,
  recordAccountAuthenticationFailure,
} from "./accountAuthenticationLockout";
import {
  auditLogs,
  branches,
  cashTransfers,
  deliveryConsignments,
  deliveryParties,
  deliveryPartyMembers,
  employees,
  passwordResetTokens,
  productPhotographyLocks,
  receipts,
  roles,
  shifts,
  userRecoveryCodes,
  userSessions,
  users,
  type UserSession,
} from "../../drizzle/schema";
import { computeDrawerCashBalance } from "./cash/cashAvailability";
import { money, round2, toDbMoney } from "./money";
import { getDb, type Tx } from "../db";
import { hashPassword, verifyPassword } from "../auth/password";
import { invalidateAuthSessionCache } from "../auth/sessionCacheHooks";
import { escapeLike } from "../lib/sqlLike";
import { enqueuePostCommit, withTx, type Actor, type MaybeScopedActor } from "./tx";
import { extractInsertId } from "../lib/insertId";
import { getUserUsage, isFkBlocked, usageBlockMessage } from "./entityUsage";
import { logAuditTx } from "./auditService";
import { assertCanAdministerUser } from "./userAdminPolicy";
import { evictUserRealtimeStreams } from "../realtime";
import { notifyAdminsOfSessionEvent } from "./sessionEventNotifier";
import {
  resolveCustomRole,
  normalizeOwnerAuthority,
  type AuthUser,
} from "../context";
import {
  assertOperationPolicyRevision,
  auditOperationPolicyTx,
  lockIdentityAdministrationTx,
  normalizeOperationPolicy,
  sameOperationPolicy,
  type PolicyChange,
} from "./operationPolicyStorage";

export type Role = typeof ALL_ROLES[number];

/** تحقق مركزي من وجود الفرع ومن سياسة النطاق قبل إنشاء/تعديل الحساب. */
async function assertUserBranchAssignmentTx(
  tx: Tx,
  branchId: number | null | undefined,
  role: Role,
): Promise<void> {
  if (branchId == null) {
    if (role !== "admin") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "الحساب غير الإداري يجب أن يرتبط بفرع." });
    }
    return;
  }
  if (!Number.isSafeInteger(branchId) || branchId <= 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "معرّف الفرع غير صالح." });
  }
  const [branch] = await tx
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  if (!branch || branch.isActive === false) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الفرع غير موجود أو معطّل." });
  }
}

export interface CreateUserInput {
  /** البريد أو اسم المستخدم — يجب توفّر أحدهما على الأقل (معرّف الدخول). */
  email?: string | null;
  username?: string | null;
  password: string;
  name: string;
  role?: Role;
  /** دور مخصّص (من جدول roles) — إن وُجد يَجبّ `role` ويصبح الـoverride فرقاً فردياً فوقه. */
  customRoleId?: number | null;
  branchId?: number | null;
  phone?: string | null;
  jobTitle?: string | null;
  hiredAt?: string | null;
  permissionsOverride?: Record<string, "FULL" | "READ" | "NONE"> | null;
  atomicPermissions?: AtomicPermissionsMap | null;
  operationalCaps?: OperationalCaps | null;
  operationPolicy?: OperationPolicy | null;
  mustChangePassword?: boolean;
  accessExpiryDate?: string | null;
  linkEmployeeId?: number | null;
}

export interface UpdateUserInput {
  userId: number;
  name?: string;
  /** null/"" ⇒ مسح المعرّف (ممنوع إن كان آخر معرّف دخول متبقٍّ). */
  email?: string | null;
  username?: string | null;
  role?: Role;
  /** رقم ⇒ إسناد دور مخصّص؛ null ⇒ مسحه (العودة لدور مبني عبر `role`)؛ undefined ⇒ بلا تغيير. */
  customRoleId?: number | null;
  branchId?: number | null;
  phone?: string | null;
  jobTitle?: string | null;
  hiredAt?: string | null;
  isOwner?: boolean;
  permissionsOverride?: Record<string, "FULL" | "READ" | "NONE"> | null;
  atomicPermissions?: AtomicPermissionsMap | null;
  operationalCaps?: OperationalCaps | null;
  operationPolicy?: OperationPolicy | null;
  expectedOperationPolicyRevision?: number;
  accessExpiryDate?: string | null;
  linkEmployeeId?: number | null;
}

export interface ListUsersInput {
  q?: string;
  role?: string;
  branchId?: number;
  /** فلترة بدور مخصّص بعينه (شاشة الأدوار ← «مَن على هذا الدور؟»). */
  customRoleId?: number;
  includeInactive?: boolean;
  limit?: number;
  offset?: number;
}

const SAFE_COLUMNS = {
  id: users.id,
  name: users.name,
  email: users.email,
  username: users.username,
  phone: users.phone,
  role: users.role,
  customRoleId: users.customRoleId,
  branchId: users.branchId,
  isActive: users.isActive,
  isOwner: users.isOwner,
  jobTitle: users.jobTitle,
  hiredAt: users.hiredAt,
  permissionsOverride: users.permissionsOverride,
  atomicPermissions: users.atomicPermissions,
  operationalCaps: users.operationalCaps,
  operationPolicy: users.operationPolicy,
  operationPolicyRevision: users.operationPolicyRevision,
  mustChangePassword: users.mustChangePassword,
  lastSignedIn: users.lastSignedIn,
  createdAt: users.createdAt,
  hasBadgeBarcode: sql<boolean>`CASE WHEN ${users.badgeBarcode} IS NOT NULL THEN TRUE ELSE FALSE END`,
  hasPin: sql<boolean>`CASE WHEN ${users.pinHash} IS NOT NULL THEN TRUE ELSE FALSE END`,
  isTemporarilyLocked: sql<boolean>`CASE WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} > NOW() THEN TRUE ELSE FALSE END`,
  isTempPasswordExpired: sql<boolean>`CASE WHEN ${users.mustChangePassword} = TRUE AND ${users.tempPasswordExpiresAt} IS NOT NULL AND ${users.tempPasswordExpiresAt} <= NOW() THEN TRUE ELSE FALSE END`,
  isAccessExpired: sql<boolean>`CASE WHEN ${users.accessExpiresAt} IS NOT NULL AND ${users.accessExpiresAt} <= NOW() THEN TRUE ELSE FALSE END`,
  accessExpiryDate: sql<string | null>`CASE WHEN ${users.accessExpiresAt} IS NOT NULL THEN DATE_FORMAT(${users.accessExpiresAt}, '%Y-%m-%d') ELSE NULL END`,
  hasOpenShift: sql<boolean>`EXISTS (SELECT 1 FROM ${shifts} sh_open WHERE sh_open.userId = ${users.id} AND sh_open.shiftStatus = 'OPEN')`,
  linkedEmployeeId: sql<number | null>`(SELECT emp_l.id FROM ${employees} emp_l WHERE emp_l.userId = ${users.id} LIMIT 1)`,
  linkedEmployeeName: sql<string | null>`(SELECT TRIM(CONCAT_WS(' ', emp_l.firstName, emp_l.fatherName, emp_l.grandfatherName, emp_l.lastName)) FROM ${employees} emp_l WHERE emp_l.userId = ${users.id} LIMIT 1)`,
} as const;

function normEmail(s: string | null | undefined): string {
  return (s ?? "").trim().toLowerCase();
}

/** يطبّع اسم المستخدم ويتحقّق من صحّته. "" ⇒ غير موجود (null). يرمي عند صيغة غير صالحة. */
function normUsernameOrThrow(s: string | null | undefined): string | null {
  const v = normalizeUsername(s);
  if (!v) return null;
  if (!isValidUsername(v)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: USERNAME_POLICY_MSG });
  }
  return v;
}

function assertPasswordPolicy(pw: string) {
  if (!isStrongPassword(pw)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: PASSWORD_POLICY_MSG });
  }
}

/**
 * لا نقبل في استثناء المستخدم إلا مفاتيح وحدات النظام المعروفة. هذا يمنع تخزين مفاتيح
 * صامتة لا يقرأها الإنفاذ، ويحافظ على توافق `customers` و`tasks` القديمين.
 */
function normalizePermissionOverride(
  override: Record<string, "FULL" | "READ" | "NONE"> | null | undefined,
): PermissionMap | null {
  if (!override) return null;
  const allowed = new Set<string>(ALL_PERMISSION_MODULE_KEYS);
  const normalized: PermissionMap = {};
  for (const [key, level] of Object.entries(override)) {
    if (!allowed.has(key)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `وحدة صلاحيات غير معروفة: ${key}` });
    }
    normalized[key] = level;
  }
  return Object.keys(normalized).length ? normalized : null;
}

function samePermissionOverride(a: PermissionMap | null | undefined, b: PermissionMap | null | undefined): boolean {
  const aEntries = Object.entries(a ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const bEntries = Object.entries(b ?? {}).sort(([x], [y]) => x.localeCompare(y));
  return aEntries.length === bEntries.length && aEntries.every(([key, level], index) => {
    const other = bEntries[index];
    return other?.[0] === key && other[1] === level;
  });
}

function sameAtomicPermissions(a: AtomicPermissionsMap | null | undefined, b: AtomicPermissionsMap | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const aEntries = Object.entries(a).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y));
  const bEntries = Object.entries(b).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y));
  return aEntries.length === bEntries.length && aEntries.every(([k, v], idx) => {
    const other = bEntries[idx];
    return other?.[0] === k && other[1] === v;
  });
}

function sameOperationalCaps(a: OperationalCaps | null | undefined, b: OperationalCaps | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const aEntries = Object.entries(a).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y));
  const bEntries = Object.entries(b).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y));
  return aEntries.length === bEntries.length && aEntries.every(([k, v], idx) => {
    const other = bEntries[idx];
    return other?.[0] === k && String(other[1]) === String(v);
  });
}

export async function assertNotLastActiveAdmin(tx: any, excludeUserId: number) {
  const now = new Date();
  const other = (
    await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.role, "admin"),
          eq(users.isActive, true),
          or(isNull(users.accessExpiresAt), gt(users.accessExpiresAt, now)),
          ne(users.id, excludeUserId),
        ),
      )
      // قفلُ المدير البديل يمنع سباق معاملتين ترى كلٌّ منهما الأخرى ثم تعطّلان المديرين معاً.
      // إن تعارضتا، تتراجع إحداهما/تنتظر ثم تعيد الفحص على الحالة الملتزمة، فيبقى مدير نشط.
      .for("update")
      .limit(1)
  )[0];
  if (!other) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يمكن تعطيل/تخفيض آخر مدير نشط في النظام — عيّن مديراً آخر أولاً.",
    });
  }
}

function rethrowDup(e: any): never {
  const code = e?.code ?? e?.cause?.code ?? e?.cause?.cause?.code;
  if (code === "ER_DUP_ENTRY") {
    // رسالة MySQL تحمل اسم المفتاح المنتهَك ⇒ نميّز البريد عن اسم المستخدم لرسالة دقيقة.
    const msg = String(e?.sqlMessage ?? e?.cause?.sqlMessage ?? e?.message ?? "");
    if (/username/i.test(msg)) {
      throw new TRPCError({ code: "CONFLICT", message: "اسم المستخدم مستخدم مسبقاً." });
    }
    throw new TRPCError({ code: "CONFLICT", message: "البريد الإلكتروني مستخدم مسبقاً." });
  }
  throw e;
}

/**
 * توليد كلمة مرور قوية عشوائية (للاستخدام الخادمي عند إعادة التعيين/الإنشاء).
 * ⚠️ مبسّطة عمداً (قرار المالك ٢٨/٧): حرف كبير + ٣ أحرف صغيرة + ٤-٥ أرقام — بلا رموز
 * خاصة ولا خلط عشوائي للترتيب، لتسهيل كتابتها يدوياً في أول دخول. الحساب يُلزَم بتغييرها
 * خلال ٧٢ ساعة (mustChangePassword) فلا حاجة لتعقيدٍ أكبر هنا.
 */
export function generateStrongPassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghjkmnpqrstuvwxyz";
  const digits = "23456789";
  // أمان (تدقيق ٣/٨): `crypto.randomInt` (CSPRNG) بدل `Math.random` (xorshift128+ قابل للتنبؤ
  // باستعادة الحالة) — القيمة كلمةُ مرورٍ لبيانات اعتماد (كلمة المدير المقترحة + مدير الشركة
  // الأول عند التوفير)، فلا يجوز مولّدٌ غير مشفَّر. البنية كما هي (قرار المالك ٢٨/٧، mustChange ٧٢س).
  const pick = (s: string) => s[randomInt(s.length)];
  const digitCount = randomInt(2) === 0 ? 4 : 5;
  const letters = pick(upper) + Array.from({ length: 3 }, () => pick(lower)).join("");
  const numbers = Array.from({ length: digitCount }, () => pick(digits)).join("");
  return letters + numbers;
}

/** إنشاء مستخدم جديد (غلاف ذرّي مستقلّ). */
export async function createUser(input: CreateUserInput, actor: MaybeScopedActor) {
  return withTx((tx) => createUserTx(tx, input, actor));
}

/**
 * إنشاء مستخدم داخل معاملة قائمة (tx مُمرَّر) — يسمح بتركيب الإنشاء مع عمليات أخرى
 * في معاملة ذرّية واحدة (مثل «أضف موظفاً + أنشئ حسابه» معاً ⇒ أي فشل يُرجِع الكل).
 * نفس منطق createUser تماماً لكن بلا withTx خاص.
 */
export async function createUserTx(
  tx: Tx,
  input: CreateUserInput,
  _actor: MaybeScopedActor,
) {
  {
    const locked = await lockIdentityAdministrationTx(tx, _actor, {
      roleIds: input.customRoleId == null ? [] : [input.customRoleId],
    });
    const actor = locked.actor;
    const name = input.name?.trim();
    if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "الاسم مطلوب", why: "لم يُدخل اسم المستخدم المراد إنشاؤه", doThis: "اكتب اسم المستخدم في البيانات الأساسية ثم احفظ الحساب" }) });
    if (name.length > 255) throw new TRPCError({ code: "BAD_REQUEST", message: "الاسم طويل جداً" });
    const email = normEmail(input.email);
    const username = normUsernameOrThrow(input.username);
    // معرّف دخول واحد على الأقل (طلب المالك: «اما بريد او اسم مستخدم»).
    if (!email && !username) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "أدخل بريداً إلكترونياً أو اسم مستخدم على الأقل." });
    }
    assertPasswordPolicy(input.password);
    const mustChange = input.mustChangePassword ?? false;
    const expiresAt = mustChange ? new Date(Date.now() + 72 * 60 * 60 * 1000) : null;
    // إسناد الدور: الدور المخصّص أساس الصلاحيات، وoverride اختياريّ لفروق هذا الشخص فقط.
    let roleValue: Role = input.role ?? "cashier";
    let customRoleId: number | null = null;
    let permsOverride = normalizePermissionOverride(input.permissionsOverride);
    if (input.customRoleId != null) {
      const r = locked.roles.get(input.customRoleId);
      if (!r?.isActive) throw new TRPCError({ code: "BAD_REQUEST", message: "الدور المخصّص غير موجود أو معطّل." });
      roleValue = r.baseRole as Role;
      customRoleId = Number(r.id);
    }
    if (roleValue === "admin" && actor.isOwner !== true) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يحق إلا لمالك النظام إنشاء حساب بصلاحية مدير عام",
          why: "صلاحية المدير العام تمنح وصولاً شاملاً للنظام ومحصورة حصراً بمالك المنشأة",
          doThis: "اختر دوراً إشرافياً أو تشغيلياً مناسباً، أو اطلب من مالك النظام إنشاء الحساب",
        }),
      });
    }
    // عند غياب branchId صراحةً، يرث الحساب فرع الفاعل الموثق؛ الفاعل العالمي لا يمنح فرعاً ضمنياً.
    const assignedBranchId = input.branchId ?? actor.branchId ?? null;
    await assertUserBranchAssignmentTx(tx, assignedBranchId, roleValue);
    const operationPolicy = normalizeOperationPolicy(input.operationPolicy);
    try {
      const passwordHash = await hashPassword(input.password);
      locked.assertAuthority();
      const res = await tx.insert(users).values({
        openId: `local_${nanoid()}`,
        email: email || null,
        username,
        name,
        passwordHash,
        role: roleValue,
        customRoleId,
        loginMethod: "local",
        branchId: assignedBranchId,
        isActive: true,
        phone: input.phone?.trim() || null,
        jobTitle: input.jobTitle?.trim() || null,
        hiredAt: input.hiredAt ? new Date(input.hiredAt) : null,
        permissionsOverride: permsOverride,
        atomicPermissions: input.atomicPermissions ?? null,
        operationalCaps: input.operationalCaps ?? null,
        operationPolicy,
        operationPolicyRevision: operationPolicy ? 1 : 0,
        mustChangePassword: mustChange,
        tempPasswordExpiresAt: expiresAt,
        accessExpiresAt: parseAccessExpiryEndOfDay(input.accessExpiryDate),
        // AUTH-02: حدّ الإبطال أقدم بثانيتين من الإنشاء كي لا تُرفَض أوّل جلسةٍ يُصدرها دخولٌ
        // يقع في نفس ثانية الإنشاء (الإبطال يرفض iat <= validFromSec). نطرح ٢٠٠٠ms (لا ١٠٠٠)
        // لأنّ عمود TIMESTAMP يُقرِّب لأقرب ثانية ⇒ قد يستردّ التقريب ~٥٠٠ms؛ ثانيتان تضمنان
        // بقاء الحدّ المخزَّن أصغرَ تماماً من ثانية الدخول اللاحق.
        sessionsValidFrom: new Date(Date.now() - 2000),
      });
      const userId = extractInsertId(res);
      if (input.linkEmployeeId != null) {
        await bindEmployeeToUserTx(tx, userId, input.linkEmployeeId, assignedBranchId);
      }
      if (operationPolicy)
        await auditOperationPolicyTx(
          tx,
          actor,
          "user",
          userId,
          null,
          operationPolicy,
          0,
          1,
        );
      invalidateAuthSessionCache(userId);
      enqueuePostCommit(tx, () => {
        invalidateAuthSessionCache(userId);
      });
      return { userId, operationPolicyRevision: operationPolicy ? 1 : 0 };
    } catch (e) { rethrowDup(e); }
  }
}

/** تعديل مستخدم. */
export async function updateUser(
  input: UpdateUserInput,
  requestActor: MaybeScopedActor,
) {
  return withTx(async (tx) => {
    const locked = await lockIdentityAdministrationTx(tx, requestActor, {
      userIds: [input.userId],
      roleIds: input.customRoleId == null ? [] : [input.customRoleId],
      includeActiveAdmins:
        input.role !== undefined ||
        input.customRoleId !== undefined ||
        input.accessExpiryDate !== undefined,
    });
    const actor = locked.actor;
    const existing = locked.users.get(input.userId);
    if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    assertCanAdministerUser(actor as Actor, existing);

    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم المستخدم مطلوب" });
      if (name.length > 255) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم المستخدم طويل جداً" });
      patch.name = name;
    }
    // معرّفا الدخول (بريد/اسم مستخدم): يُسمح بمسح أحدهما ما دام الآخر باقياً — لا يجوز ترك المستخدم
    // بلا أيّ معرّف دخول. نحسب القيمة النهائية لكلٍّ (التعديل إن وُرِد، وإلا القائمة) ثم نتحقّق.
    let finalEmail = existing.email ?? "";
    let finalUsername: string | null = existing.username ?? null;
    if (input.email !== undefined) {
      finalEmail = normEmail(input.email);
      patch.email = finalEmail || null;
    }
    if (input.username !== undefined) {
      finalUsername = normUsernameOrThrow(input.username);
      patch.username = finalUsername;
    }
    if (!finalEmail && !finalUsername) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "يجب إبقاء بريد إلكتروني أو اسم مستخدم واحد على الأقل." });
    }

    if (input.phone !== undefined) patch.phone = input.phone?.trim() || null;
    if (input.jobTitle !== undefined) patch.jobTitle = input.jobTitle?.trim() || null;
    if (input.hiredAt !== undefined) patch.hiredAt = input.hiredAt ? new Date(input.hiredAt) : null;
    if (input.accessExpiryDate !== undefined) {
      const nextExpiry = parseAccessExpiryEndOfDay(input.accessExpiryDate);
      const prevExpiryMs = existing.accessExpiresAt ? new Date(existing.accessExpiresAt).getTime() : null;
      const nextExpiryMs = nextExpiry ? nextExpiry.getTime() : null;
      if (input.userId === actor.userId && actor.isOwner !== true && prevExpiryMs !== nextExpiryMs) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكنك تعديل تاريخ انتهاء صلاحية حسابك بنفسك",
            why: "تمديد أو إلغاء تاريخ الانتهاء الذاتي يجاوز ضوابط الحسابات المؤقتة",
            doThis: "اطلب من مالك النظام تعديل مدة صلاحية حسابك",
          }),
        });
      }
      const willBeOwner =
        input.isOwner !== undefined
          ? Boolean(input.isOwner)
          : Boolean((existing as { isOwner?: boolean }).isOwner);
      if (nextExpiry instanceof Date && willBeOwner) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن تحديد تاريخ انتهاء لحساب مالك المنشأة",
            why: "حساب مالك المنشأة هو المرجع الإداري الأعلى ولا يجوز تعريضه للإيقاف التلقائي",
            doThis: "اترك حقل تاريخ الانتهاء فارغاً لحساب المالك",
          }),
        });
      }
      if (nextExpiry instanceof Date && existing.role === "admin") {
        const hasNonExpiringReplacementAdmin = Array.from(locked.users.values()).some(
          (user) =>
            user.id !== input.userId &&
            user.role === "admin" &&
            user.isActive &&
            user.accessExpiresAt == null,
        );
        if (!hasNonExpiringReplacementAdmin) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا يمكن وضع تاريخ انتهاء لآخر مدير نظام دائم",
              why: "تحديد تاريخ انتهاء دون وجود مدير نظام آخر نشط وغير محدد المدة سيؤدي إلى قفل الإدارة بالكامل",
              doThis: "عيّن مدير نظام آخر دائم النشاط بلا تاريخ انتهاء أولاً",
            }),
          });
        }
      }
      patch.accessExpiresAt = nextExpiry;
      if (nextExpiry instanceof Date && nextExpiry <= new Date()) {
        patch.sessionsValidFrom = new Date();
      }
    }

    // مالك النظام (isOwner): حارسان أمنيان لمنع تصعيد الصلاحيات وقفل الحساب:
    //  1) فقط مالك حالي يمنح/يسحب الصفة (وإلا لأمكن لأدمن عادي أن يرفع نفسه لمالك).
    //  2) لا تسحب الصفة عن نفسك (يمنع فقدان مالك النظام صفته بالخطأ ⇒ قفل الاعتماد على السندات).
    if (input.isOwner !== undefined && !!input.isOwner !== !!(existing as { isOwner?: boolean }).isOwner) {
      if (!actor.isOwner) {
        throw new TRPCError({ code: "FORBIDDEN", message: "فقط مالك النظام يمكنه منح/سحب صفة المالك." });
      }
      if (input.userId === actor.userId && !input.isOwner) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكنك سحب صفة المالك عن نفسك." });
      }
      patch.isOwner = !!input.isOwner;
      patch.sessionsValidFrom = new Date();
    }

    // إسناد الدور (مبني أو مخصّص). نحسب الوجهة ثم نطبّق الحُرّاس إن تغيّر فعلاً.
    let nextRole: Role | undefined;
    let nextCustomRoleId: number | null | undefined;
    if (input.customRoleId != null) {
      const r = locked.roles.get(input.customRoleId);
      if (!r?.isActive) throw new TRPCError({ code: "BAD_REQUEST", message: "الدور المخصّص غير موجود أو معطّل." });
      nextRole = r.baseRole as Role;
      nextCustomRoleId = Number(r.id);
    } else if (input.role !== undefined) {
      nextRole = input.role;              // اختيار دور مبني يمسح الدور المخصّص
      nextCustomRoleId = null;
    } else if (input.customRoleId === null) {
      nextRole = existing.role as Role;   // مسح الدور المخصّص مع إبقاء baseRole المخزَّن
      nextCustomRoleId = null;
    }
    if (nextRole !== undefined) {
      const roleChanged = nextRole !== existing.role;
      const customChanged = (nextCustomRoleId ?? null) !== (existing.customRoleId ?? null);
      if (roleChanged || customChanged) {
        if (input.userId === actor.userId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكنك تغيير دور حسابك بنفسك." });
        }
        if (nextRole === "admin" && existing.role !== "admin" && actor.isOwner !== true) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا يحق إلا لمالك النظام ترقية حساب إلى مدير عام",
              why: "ترقية الحساب إلى مدير عام تمنح صلاحية شاملة ومحصورة حصراً بمالك المنشأة",
              doThis: "اختر دوراً إشرافياً أو مخصّصاً أقل، أو اطلب من مالك النظام تنفيذ الترقية",
            }),
          });
        }
        if (existing.role === "admin" && nextRole !== "admin" &&
          !Array.from(locked.users.values()).some((user) => user.id !== input.userId && user.role === "admin" && user.isActive && user.accessExpiresAt == null)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "لا يمكن تعطيل/تخفيض آخر مدير نشط في النظام — عيّن مديراً آخر أولاً.",
          });
        }
        patch.role = nextRole;
        patch.customRoleId = nextCustomRoleId ?? null;
        // تغيير الدور يُبطل الجلسات (يُعاد تحميل السياق/الصلاحيات).
        patch.sessionsValidFrom = new Date();
        // تجريد بيانات اعتماد المدير (الباركود والـ PIN) إذا سُحب دور المدير/الأدمن:
        if (nextRole !== "manager" && nextRole !== "admin" && !existing.isOwner) {
          patch.badgeBarcode = null;
          patch.pinHash = null;
        }
      }
    }
    if (input.branchId !== undefined || nextRole !== undefined) {
      // تغيير الدور إلى غير إداري لا يجوز أن يترك الحساب بلا فرع؛ نتحقق من الفرع الفعلي النهائي.
      const assignedBranchId = input.branchId !== undefined ? input.branchId : existing.branchId;
      await assertUserBranchAssignmentTx(tx, assignedBranchId, (nextRole ?? existing.role) as Role);
      const branchChanged =
        input.branchId !== undefined &&
        Number(input.branchId ?? 0) !== Number(existing.branchId ?? 0);
      const roleOrCustomChanged =
        nextRole !== undefined &&
        (nextRole !== existing.role || (nextCustomRoleId ?? null) !== (existing.customRoleId ?? null));
      if (
        (branchChanged || roleOrCustomChanged) &&
        typeof (tx as { insert?: unknown }).insert === "function"
      ) {
        await assertUserDeactivationCustodyClearTx(
          tx,
          input.userId,
          existing.name ?? `#${input.userId}`,
        );
      }
      if (input.branchId !== undefined) {
        const nextBranchId = input.branchId ?? null;
        const prevBranchId = existing.branchId == null ? null : Number(existing.branchId);
        patch.branchId = nextBranchId;
        if (nextBranchId !== prevBranchId) {
          patch.sessionsValidFrom = new Date();
        }
      }
    }
    const requestedOverride = input.permissionsOverride === undefined
      ? undefined
      : normalizePermissionOverride(input.permissionsOverride);
    const requestedPolicyNormalized = input.operationPolicy === undefined
      ? undefined
      : normalizeOperationPolicy(input.operationPolicy);
    if (input.userId === actor.userId && actor.isOwner !== true) {
      const selfOverrideChanged =
        requestedOverride !== undefined &&
        !samePermissionOverride(
          existing.permissionsOverride as PermissionMap | null,
          requestedOverride,
        );
      const selfAtomicChanged =
        input.atomicPermissions !== undefined &&
        !sameAtomicPermissions(
          existing.atomicPermissions as AtomicPermissionsMap | null,
          input.atomicPermissions,
        );
      const selfCapsChanged =
        input.operationalCaps !== undefined &&
        !sameOperationalCaps(
          existing.operationalCaps as OperationalCaps | null,
          input.operationalCaps,
        );
      const selfPolicyChanged =
        requestedPolicyNormalized !== undefined &&
        !sameOperationPolicy(
          existing.operationPolicy,
          requestedPolicyNormalized,
        );
      const isPureLegacySelfDenial =
        existing.operationPolicy == null &&
        requestedPolicyNormalized != null &&
        Object.values(requestedPolicyNormalized.grants).every(
          (grant) => grant === false,
        );
      const selfPolicyEscalated =
        selfPolicyChanged && !isPureLegacySelfDenial;
      if (
        selfOverrideChanged ||
        selfAtomicChanged ||
        selfCapsChanged ||
        selfPolicyEscalated
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكنك تعديل صلاحيات أو حدود حسابك بنفسك",
            why: "فصل المهام يمنع أي مستخدم غير المالك من رفع سقف صلاحياته أو تفويضاته ذاتياً",
            doThis: "اطلب من مالك النظام مراجعة صلاحيات حسابك واعتماد التعديل المطلوب",
          }),
        });
      }
    }
    // الاستثناء الفردي يُطبّق فوق الدور المخصّص. إذا تبدّل الدور المخصّص من دون خريطة صريحة
    // نمسح فروق الدور السابق كي لا تنتقل بصمت إلى دور جديد مختلف.
    {
      const effectiveCustomRoleId = nextCustomRoleId !== undefined ? nextCustomRoleId : (existing.customRoleId ?? null);
      const customChanged = nextCustomRoleId !== undefined && (nextCustomRoleId ?? null) !== (existing.customRoleId ?? null);
      if (requestedOverride !== undefined) {
        if (!samePermissionOverride(existing.permissionsOverride as PermissionMap | null, requestedOverride)) {
          patch.permissionsOverride = requestedOverride;
          // مثل تغيير الدور: لا نُبقي جلسةً/واجهةً قديمة بعد منح أو سحب صلاحية.
          patch.sessionsValidFrom = new Date();
        }
      } else if (effectiveCustomRoleId != null && customChanged) {
        patch.permissionsOverride = null;
      } else if (
        effectiveCustomRoleId == null &&
        existing.customRoleId != null &&
        input.permissionsOverride === undefined
      ) {
        // مسح الدور المخصّص بلا override صريح في الطلب ⇒ هبوطٌ على قالب الدور **النظيف** — لا
        // على بقايا override قديمة خُزّنت قبل هذا الحارس فتستيقظ بقيم لا يذكرها أحد.
        patch.permissionsOverride = null;
      }
    }

    if (input.atomicPermissions !== undefined) {
      if (!sameAtomicPermissions(existing.atomicPermissions as AtomicPermissionsMap | null, input.atomicPermissions)) {
        patch.atomicPermissions = input.atomicPermissions;
        patch.sessionsValidFrom = new Date();
      }
    }
    if (input.operationalCaps !== undefined) {
      if (!sameOperationalCaps(existing.operationalCaps as OperationalCaps | null, input.operationalCaps)) {
        patch.operationalCaps = input.operationalCaps;
        patch.sessionsValidFrom = new Date();
      }
    }

    let operationPolicyRevision = existing.operationPolicyRevision;
    let nextOperationPolicy =
      existing.operationPolicy as OperationPolicy | null;
    let policyChanged = false;
    const clearedLegacyChanges: PolicyChange[] = [];
    if (input.operationPolicy !== undefined) {
      nextOperationPolicy = normalizeOperationPolicy(input.operationPolicy);
      if (nextOperationPolicy && (existing.isOwner || input.isOwner === true)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تخصيص تفويض المالك",
            why: "صفة المالك سلطة نظام محمية ولا تتبع مصفوفة التفويض",
            doThis: "استخدم حساب موظف أو دور مخصّص لتحديد تفويض العمليات",
          }),
        });
      }
      policyChanged = !sameOperationPolicy(
        existing.operationPolicy,
        nextOperationPolicy,
      );
      if (
        policyChanged ||
        existing.atomicPermissions != null ||
        existing.permissionsOverride != null
      ) {
        // The hierarchy guard reads only userId/role/isOwner; its branch is irrelevant here.
        assertCanAdministerUser(actor as Actor, existing);
        assertOperationPolicyRevision(
          operationPolicyRevision,
          input.expectedOperationPolicyRevision,
        );
        patch.operationPolicy = nextOperationPolicy;
        patch.operationPolicyRevision = ++operationPolicyRevision;
        patch.sessionsValidFrom = new Date();
        policyChanged = true;
      }
      // Saving the individual operation matrix replaces both older individual maps.
      patch.permissionsOverride = null;
      for (const [key, before] of Object.entries(
        (existing.permissionsOverride as PermissionMap) ?? {},
      ))
        clearedLegacyChanges.push({
          field: `legacy.permissionsOverride.${key}`,
          before,
          after: null,
        });
      patch.atomicPermissions = null;
      for (const [key, before] of Object.entries(
        (existing.atomicPermissions as AtomicPermissionsMap) ?? {},
      ))
        clearedLegacyChanges.push({
          field: `legacy.atomicPermissions.${key}`,
          before,
          after: null,
        });
    }

    const employeeLinkRequested = input.linkEmployeeId !== undefined;
    if (Object.keys(patch).length === 0 && !employeeLinkRequested)
      return { userId: input.userId, changed: false, operationPolicyRevision };
    try {
      locked.assertAuthority();
      if (patch.sessionsValidFrom instanceof Date) {
        await tx
          .update(userSessions)
          .set({ revokedAt: patch.sessionsValidFrom })
          .where(and(eq(userSessions.userId, input.userId), isNull(userSessions.revokedAt)));
      }
      if (Object.keys(patch).length > 0) {
        await tx.update(users).set(patch).where(eq(users.id, input.userId));
      }
      const effectiveBranchId =
        input.branchId !== undefined ? (input.branchId ?? null) : (existing.branchId ?? null);
      if (employeeLinkRequested) {
        await bindEmployeeToUserTx(tx, input.userId, input.linkEmployeeId ?? null, effectiveBranchId);
      } else if (
        input.branchId !== undefined &&
        effectiveBranchId != null &&
        typeof (tx as { insert?: unknown }).insert === "function"
      ) {
        await tx
          .update(employees)
          .set({ branchId: effectiveBranchId })
          .where(eq(employees.userId, input.userId));
      }
    } catch (e) { rethrowDup(e); }
    if (policyChanged)
      await auditOperationPolicyTx(
        tx,
        actor,
        "user",
        input.userId,
        existing.operationPolicy as OperationPolicy | null,
        nextOperationPolicy,
        existing.operationPolicyRevision,
        operationPolicyRevision,
        clearedLegacyChanges,
      );
    invalidateAuthSessionCache(input.userId);
    enqueuePostCommit(tx, () => {
      invalidateAuthSessionCache(input.userId);
    });
    if (patch.sessionsValidFrom instanceof Date) {
      evictUserRealtimeStreams(input.userId);
    }
    return { userId: input.userId, changed: true, operationPolicyRevision };
  });
}

/**
 * حذف مستخدم نهائياً — مسموح فقط للحساب «النظيف» (لا إشارة في أيّ جدول أعمال/ربط/تدقيق).
 * الحُرّاس: لا حذف للذات، ولا حذف لآخر مدير نشط، وفحص النظافة، وقيد FK كحارس نهائي.
 */
export async function deleteUser(userId: number, actor: Actor) {
  if (userId === actor.userId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكنك حذف حسابك بنفسك." });
  }
  return withTx(async (tx) => {
    const u = (await tx.select().from(users).where(eq(users.id, userId)).for("update").limit(1))[0];
    if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    if (u.role === "admin") await assertNotLastActiveAdmin(tx, userId);
    assertCanAdministerUser(actor, u);
    const usage = await getUserUsage(userId, tx);
    if (!usage.clean) {
      throw new TRPCError({ code: "BAD_REQUEST", message: usageBlockMessage("هذا المستخدم", usage) });
    }
    try {
      await tx.delete(users).where(eq(users.id, userId));
    } catch (e) {
      if (isFkBlocked(e)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "تعذّر الحذف: المستخدم مرتبط بسجلّات في النظام — عطّله بدل حذفه.",
        });
      }
      throw e;
    }
    invalidateAuthSessionCache(userId);
    enqueuePostCommit(tx, () => {
      invalidateAuthSessionCache(userId);
    });
    return { userId, deleted: true };
  });
}

/** تفعيل/تعطيل مستخدم. */
export async function setUserActive(userId: number, isActive: boolean, actor: Actor) {
  const result = await withTx(async (tx) => {
    const u = (await tx.select().from(users).where(eq(users.id, userId)).for("update").limit(1))[0];
    if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    if (!!u.isActive === isActive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: isActive ? "المستخدم مفعّل بالفعل" : "المستخدم معطّل بالفعل" });
    }
    if (!isActive) {
      if (userId === actor.userId) throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكنك تعطيل حسابك بنفسك." });
      if (u.role === "admin") await assertNotLastActiveAdmin(tx, userId);
      assertCanAdministerUser(actor, u);
      await assertUserDeactivationCustodyClearTx(tx, userId, u.name ?? `#${userId}`);
      const now = new Date();
      await tx.update(users).set({ isActive: false, sessionsValidFrom: now }).where(eq(users.id, userId));
      await tx
        .update(userSessions)
        .set({ revokedAt: now })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
      await tx
        .update(passwordResetTokens)
        .set({ invalidatedAt: now })
        .where(
          and(
            eq(passwordResetTokens.userId, userId),
            isNull(passwordResetTokens.consumedAt),
            isNull(passwordResetTokens.invalidatedAt),
          ),
        );
      await tx
        .delete(productPhotographyLocks)
        .where(eq(productPhotographyLocks.userId, userId));
      return { userId, isActive: false };
    }
    assertCanAdministerUser(actor, u);
    // حارس التوسيع الصامت (مراجعة عدائية ٢٤/٧): مستخدم دوره المخصّص مُعطَّل يسقط تشغيلياً لقالب
    // فئته الأساس **الكامل** (resolveCustomRole يتجاهل الدور المعطَّل وoverride الفردي مُصفَّر) —
    // إعادة تفعيله بلا حسم = «كاشير طباعة» يستيقظ كاشيراً كامل الأقسام بلا قرار واعٍ من أحد.
    if (u.customRoleId != null) {
      const activeRole = (
        await tx.select({ id: roles.id }).from(roles)
          .where(and(eq(roles.id, u.customRoleId), eq(roles.isActive, true))).limit(1)
      )[0];
      if (!activeRole) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "دور هذا المستخدم المخصّص مُعطَّل — فعِّل الدور أو أسنِد له دوراً آخر قبل تفعيل الحساب (وإلا عمل بصلاحيات فئته الأساس كاملةً).",
        });
      }
    }
    await tx.update(users).set({ isActive: true }).where(eq(users.id, userId));
    return { userId, isActive: true };
  });
  invalidateAuthSessionCache(userId);
  if (!result.isActive) {
    evictUserRealtimeStreams(userId);
  }
  return result;
}

async function assertUserDeactivationCustodyClearTx(
  tx: Tx,
  userId: number,
  userName: string,
): Promise<void> {
  const openItems: string[] = [];

  // 1) الورديات المفتوحة للمستخدم + عهدة النقد الحيّة في الدرج
  const openShifts = await tx
    .select({
      id: shifts.id,
      branchId: shifts.branchId,
      openingBalance: shifts.openingBalance,
    })
    .from(shifts)
    .where(and(eq(shifts.userId, userId), eq(shifts.status, "OPEN")))
    .for("share");

  if (openShifts.length > 0) {
    let totalDrawerCustody = money(0);
    for (const s of openShifts) {
      const bal = await computeDrawerCashBalance(
        tx,
        Number(s.id),
        s.openingBalance,
      );
      if (!bal.isZero()) {
        totalDrawerCustody = round2(totalDrawerCustody.plus(bal));
      }
    }
    const shiftIdsLabel = openShifts
      .slice(0, 3)
      .map((s) => `#${s.id}`)
      .join("، ");
    if (!totalDrawerCustody.isZero()) {
      openItems.push(
        `وردية مفتوحة (${openShifts.length}: ${shiftIdsLabel}) بعهدة درج نقدية قائمة قدرها ${toDbMoney(totalDrawerCustody)} د.ع`,
      );
    } else {
      openItems.push(`وردية كاشير مفتوحة (${openShifts.length}: ${shiftIdsLabel})`);
    }
  }

  // 2) تحويلات النقد بين الفروع قيد الطريق (IN_TRANSIT) المرسلة بواسطة المستخدم
  const inTransitTransfers = await tx
    .select({
      id: cashTransfers.id,
      transferNumber: cashTransfers.transferNumber,
      amount: cashTransfers.amount,
    })
    .from(cashTransfers)
    .where(
      and(
        eq(cashTransfers.status, "IN_TRANSIT"),
        eq(cashTransfers.sentBy, userId),
      ),
    )
    .for("share");

  if (inTransitTransfers.length > 0) {
    const totalTransit = round2(
      inTransitTransfers.reduce((sum, t) => sum.plus(money(t.amount)), money(0)),
    );
    const nums = inTransitTransfers
      .slice(0, 3)
      .map((t) => t.transferNumber)
      .join("، ");
    openItems.push(
      `تحويلات نقدية مرسلة قيد الطريق IN_TRANSIT (${inTransitTransfers.length}: ${nums} بإجمالي ${toDbMoney(totalTransit)} د.ع)`,
    );
  }

  // 3) سحوبات نقدية معلّقة إلى الخزينة (CD-*) مرتبطة بالمستخدم ولم تُقبل أو تُلغَ بعد
  const pendingDrops = await tx
    .select({
      id: receipts.id,
      referenceNumber: receipts.referenceNumber,
      amount: receipts.amount,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.direction, "IN"),
        eq(receipts.cashBucket, "TREASURY"),
        eq(receipts.status, "PENDING"),
        sql`${receipts.referenceNumber} LIKE 'CD-%'`,
        or(
          eq(receipts.createdBy, userId),
          sql`EXISTS (
            SELECT 1 FROM \`receipts\` ro
            WHERE ro.\`branchId\` = ${receipts.branchId}
              AND ro.\`referenceNumber\` = ${receipts.referenceNumber}
              AND ro.\`direction\` = 'OUT'
              AND ro.\`cashBucket\` = 'DRAWER'
              AND ro.\`createdBy\` = ${userId}
          )`,
        ),
      ),
    )
    .for("share");

  if (pendingDrops.length > 0) {
    const totalDrops = round2(
      pendingDrops.reduce((sum, r) => sum.plus(money(r.amount)), money(0)),
    );
    const refs = pendingDrops
      .slice(0, 3)
      .map((r) => r.referenceNumber ?? `#${r.id}`)
      .join("، ");
    openItems.push(
      `سحوبات نقدية معلّقة إلى الخزينة (${pendingDrops.length}: ${refs} بإجمالي ${toDbMoney(totalDrops)} د.ع)`,
    );
  }

  // 4) عهد تحصيل المندوب الفردي (COD) والطرود المفتوحة المسندة للمستخدم
  const [memberParties, directParties] = await Promise.all([
    tx
      .select({
        partyId: deliveryParties.id,
        partyType: deliveryParties.partyType,
        partyName: deliveryParties.name,
        currentBalance: deliveryParties.currentBalance,
      })
      .from(deliveryPartyMembers)
      .innerJoin(deliveryParties, eq(deliveryParties.id, deliveryPartyMembers.partyId))
      .where(eq(deliveryPartyMembers.userId, userId))
      .for("share"),
    tx
      .select({
        partyId: deliveryParties.id,
        partyType: deliveryParties.partyType,
        partyName: deliveryParties.name,
        currentBalance: deliveryParties.currentBalance,
      })
      .from(deliveryParties)
      .where(eq(deliveryParties.userId, userId))
      .for("share"),
  ]);

  const individualPartiesById = new Map<
    number,
    { id: number; name: string; currentBalance: string }
  >();
  for (const p of [...memberParties, ...directParties]) {
    if (p.partyType !== "INDIVIDUAL") continue;
    individualPartiesById.set(Number(p.partyId), {
      id: Number(p.partyId),
      name: p.partyName,
      currentBalance: p.currentBalance,
    });
  }

  const codParties = Array.from(individualPartiesById.values()).filter((p) =>
    money(p.currentBalance).gt(0),
  );
  if (codParties.length > 0) {
    const totalCod = round2(
      codParties.reduce((sum, p) => sum.plus(money(p.currentBalance)), money(0)),
    );
    const names = codParties.map((p) => p.name).join("، ");
    openItems.push(
      `عهدة تحصيل توصيل (COD) غير مورّدة (${names}: ${toDbMoney(totalCod)} د.ع)`,
    );
  }

  const individualPartyIds = Array.from(individualPartiesById.keys());
  const parcelOwnerPredicate =
    individualPartyIds.length > 0
      ? or(
          eq(deliveryConsignments.assignedUserId, userId),
          inArray(deliveryConsignments.partyId, individualPartyIds),
        )
      : eq(deliveryConsignments.assignedUserId, userId);

  const openParcels = await tx
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
    })
    .from(deliveryConsignments)
    .where(
      and(
        parcelOwnerPredicate,
        or(
          inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
          inArray(deliveryConsignments.moneyStatus, ["UNSETTLED", "PARTIAL"]),
        ),
        sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED', 'WRITTEN_OFF')`,
      ),
    )
    .for("share");

  if (openParcels.length > 0) {
    const nums = openParcels
      .slice(0, 3)
      .map((c) => c.consignmentNumber)
      .join("، ");
    openItems.push(
      `طرود وإرساليات توصيل مفتوحة غير مسوّاة (${openParcels.length}: ${nums})`,
    );
  }

  if (openItems.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `لا يمكن تعطيل حساب المستخدم «${userName}» لوجود ذمم وعهد مالية مفتوحة`,
        why: `يوجد على حساب المستخدم حالياً: ${openItems.join("؛ ")}`,
        doThis:
          "أغلق الوردية المفتوحة وسلّم عهدة الدرج، واستكمل استلام التحويلات والسحوبات المعلقة، وسوِّ عهدة التوصيل والطرود قبل تعطيل الحساب",
      }),
    });
  }
}

/** إعادة تعيين كلمة مرور (بواسطة مدير) — يضبط إلزام التغيير + انتهاء 72 ساعة. */
export async function resetUserPassword(
  userId: number,
  newPassword: string,
  actor: Actor,
  options?: { mustChange?: boolean; rejectIfOpenShift?: boolean }
) {
  const result = await withTx(async (tx) => {
    assertPasswordPolicy(newPassword);
    const u = (await tx.select({ id: users.id, role: users.role, isOwner: users.isOwner }).from(users).where(eq(users.id, userId)).for("update").limit(1))[0];
    if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    if (userId === actor.userId && actor.isOwner !== true) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكن إعادة تعيين كلمة مرور حسابك من شاشة إدارة المستخدمين",
          why: "تغيير كلمة المرور الذاتي يتطلب التحقق بكلمة المرور الحالية عبر شاشة «حسابي»",
          doThis: "استخدم شاشة «حسابي» لتغيير كلمة مرورك الحالية",
        }),
      });
    }
    assertCanAdministerUser(actor, u);
    if (options?.rejectIfOpenShift && typeof (tx as { select?: unknown }).select === "function") {
      const [openShift] = await tx
        .select({ id: shifts.id, shiftType: shifts.shiftType })
        .from(shifts)
        .where(and(eq(shifts.userId, userId), eq(shifts.status, "OPEN")))
        .for("share")
        .limit(1);
      if (openShift) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تغيير كلمة المرور مباشرة أثناء وجود وردية مفتوحة باسم الموظف",
            why: `الموظف يحمل حالياً عهدة وردية مفتوحة (#${openShift.id})، وتغيير كلمته عن بُعد يخلّ بالمسؤولية الفردية عن الصندوق`,
            doThis: "استخدم زر «إصدار رمز استئناف حضوري (6 أرقام - 10 دقائق)» ليدخل الموظف كلمته الجديدة بنفسه أمام شاشة الكاشير، أو أغلق الوردية أولاً",
          }),
        });
      }
    }
    const mustChange = options?.mustChange ?? true;
    const expiresAt = mustChange ? new Date(Date.now() + 72 * 60 * 60 * 1000) : null;
    const now = new Date();
    await tx.update(users).set({
      passwordHash: await hashPassword(newPassword),
      sessionsValidFrom: now,
      mustChangePassword: mustChange,
      tempPasswordExpiresAt: expiresAt,
      // فكّ قفل الحساب عند إعادة التعيين اليدوية من المدير (تدقيق ١٧/٧): إعادة التعيين تحقّق هوية أقوى
      // من انتظار انقضاء القفل، وكان المستخدم المقفل يبقى مرفوضاً ١٥د حتى بكلمة المرور الجديدة الصحيحة.
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastFailedLoginAt: null,
    }).where(eq(users.id, userId));
    await tx
      .update(userSessions)
      .set({ revokedAt: now })
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    await tx
      .update(passwordResetTokens)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          isNull(passwordResetTokens.consumedAt),
          isNull(passwordResetTokens.invalidatedAt),
        ),
      );
    return { userId, success: true };
  });
  invalidateAuthSessionCache(userId);
  evictUserRealtimeStreams(userId);
  return result;
}

/**
 * تغيير كلمة مرور المستخدم بنفسه — يصفّر إلزام التغيير وانتهاء الصلاحية.
 * يُعيد `validFrom` (لحظة إبطال الجلسات) كي يُعيد الراوتر إصدار كوكي صاحب الجلسة
 * بـ`iat` يطابقها مع سطر جلسة حيّ وعلامة إعادة إصدار فلا يُطرَد.
 */
export async function changePassword(userId: number, oldPassword: string, newPassword: string) {
  const result = await withTx(async (tx) => {
    const u = (await tx.select().from(users).where(eq(users.id, userId)).for("update").limit(1))[0];
    if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    if (isAccountAuthenticationLocked(u)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "تعذّر تغيير كلمة المرور حالياً",
          why: "الحساب مقفل مؤقتاً بسبب تكرار المحاولات الخاطئة",
          doThis: "انتظر انتهاء فترة القفل المؤقت أو اطلب من مسؤول النظام فك القفل",
        }),
      });
    }
    if (!(await verifyPassword(oldPassword, u.passwordHash))) {
      return { ok: false as const, userId: u.id };
    }
    assertPasswordPolicy(newPassword);
    if (oldPassword === newPassword) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "كلمة المرور الجديدة يجب أن تختلف عن الحالية." });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const validFrom = new Date(nowSec * 1000);
    await tx.update(users).set({
      passwordHash: await hashPassword(newPassword),
      sessionsValidFrom: validFrom,
      mustChangePassword: false,
      tempPasswordExpiresAt: null,
    }).where(eq(users.id, userId));
    await tx
      .update(userSessions)
      .set({ revokedAt: validFrom })
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    await tx
      .update(passwordResetTokens)
      .set({ invalidatedAt: validFrom })
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          isNull(passwordResetTokens.consumedAt),
          isNull(passwordResetTokens.invalidatedAt),
        ),
      );
    return { ok: true as const, userId, success: true as const, validFrom };
  });
  if (!result.ok) {
    await recordAccountAuthenticationFailure(result.userId);
    invalidateAuthSessionCache(result.userId);
    throw new TRPCError({ code: "UNAUTHORIZED", message: "كلمة المرور الحالية غير صحيحة." });
  }
  invalidateAuthSessionCache(userId);
  return { userId: result.userId, success: result.success, validFrom: result.validFrom };
}

/**
 * إبطال كل جلسات مستخدم فوراً بلا مساس بكلمة مروره (مكمِّل لـresetUserPassword الذي يُبطل
 * الجلسات كأثر جانبي لتغيير الكلمة — هذا الإجراء مستقلّ: إبطال فقط، لا تغيير كلمة مرور).
 * يُستعمَل عند الشكّ بتسريب جلسة (جهاز مفقود/موظف مطرود) بلا الحاجة لتوليد كلمة مرور جديدة.
 */
export async function revokeUserSessions(userId: number, _actor: Actor) {
  const outcome = await withTx(async (tx) => {
    const u = (await tx
      .select({ id: users.id, role: users.role, isOwner: users.isOwner, name: users.name, branchId: users.branchId })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1))[0];
    if (!u) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    assertCanAdministerUser(_actor, u);
    const revokedAt = new Date();
    await tx.update(users).set({ sessionsValidFrom: revokedAt }).where(eq(users.id, userId));
    await tx.update(userSessions).set({ revokedAt }).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    return { userId, revokedAt, subject: u };
  });
  invalidateAuthSessionCache(userId);
  evictUserRealtimeStreams(userId);
  // ن-٢-د (٢٤/٨) — إشعارٌ إداريّ: مديرٌ أنهى جلسة موظّف ⇒ يُخطَر بقيّة الإداريّين. يقع بعد
  // نجاح المعاملة كي لا يُنشأ إشعارٌ لعملٍ لم يحدث. fail-open داخل الخدمة.
  void notifyAdminsOfSessionEvent({
    userId: outcome.subject.id,
    userBranchId: outcome.subject.branchId ?? null,
    userDisplayName: outcome.subject.name ?? "موظّف",
    kind: "SESSION_REVOKED",
    actorUserId: _actor.userId,
    occurredAt: outcome.revokedAt,
  });
  return { userId: outcome.userId, revokedAt: outcome.revokedAt };
}

/** Owner-safe, atomic 2FA break-glass reset with session revocation and audit. */
export async function resetUserTwoFactor(
  userId: number,
  actor: Actor,
  auditCtx: Parameters<typeof logAuditTx>[1],
) {
  const out = await withTx(async (tx) => {
    const target = (await tx
      .select({ id: users.id, role: users.role, isOwner: users.isOwner })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1))[0];
    if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    if (userId === actor.userId && actor.isOwner !== true) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكنك تصفير المصادقة الثنائية لحسابك ذاتياً",
          why: "التصفير الذاتي يتجاوز سياسة إلزام المصادقة الثنائية للمسؤولين",
          doThis: "اطلب من مالك النظام تنفيذ تصفير المصادقة الثنائية عند الحاجة",
        }),
      });
    }
    assertCanAdministerUser(actor, target);
    const now = new Date();
    await tx.update(users).set({
      totpSecretEncrypted: null,
      totpEnabledAt: null,
      totpLastUsedStep: null,
      sessionsValidFrom: now,
    }).where(eq(users.id, userId));
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    await logAuditTx(tx, auditCtx, {
      action: "user.resetTwoFactor",
      entityType: "user",
      entityId: userId,
      newValue: { sessionsRevoked: true },
    });
    return { success: true as const, revokedAt: now };
  });
  invalidateAuthSessionCache(userId);
  evictUserRealtimeStreams(userId);
  return out;
}

/* ============================ الجلسات الفردية (userSessions) ============================ */
// تتبّع سطر لكل تسجيل دخول — مكمِّل لـsessionsValidFrom أعلاه (الإبطال الجماعي). راجع
// تعليق جدول userSessions في drizzle/schema.ts للتصميم الكامل.

export type CreateUserSessionInput = {
  userId: number;
  userAgent: string | null;
  ipAddress: string | null;
  expiresAt: Date;
  /**
   * تجاوز صريح لوقت الإنشاء — **إلزامي** عند إنشاء السطر في نفس طلبٍ يرفع فيه
   * `sessionsValidFrom` (إعادة إصدار تغيير كلمة المرور): عمود TIMESTAMP **يُقرِّب**
   * (لا يُقصّ) أجزاء الثانية عند التخزين ⇒ قراءتا `new Date()` المستقلّتان (بضع مللي
   * ثانية فرقاً) قد تنعكس ترتيبهما بعد التقريب فيسقط `createdAt >= sessionsValidFrom`
   * (نفس علّة AUTH-02 التي عولجت بـ`+2` على iat). مرّر `validFrom.getTime()+2000`
   * لضمان **الأكبرية القطعية** بلا اعتماد على ضبط الساعة.
   */
  createdAt?: Date;
};

/** يُنشئ سطر جلسة فردية عند تسجيل الدخول (أو إعادة إصدار الكوكي عند تغيير كلمة المرور)
 *  ويُعيد معرّفه — يُضمَّن كـ`sid` في الـJWT (راجع authRouter.ts). */
export async function createUserSessionRecord(input: CreateUserSessionInput): Promise<number> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const result = await db.insert(userSessions).values({
    userId: input.userId,
    ...(input.createdAt ? { createdAt: input.createdAt, lastSeenAt: input.createdAt } : {}),
    userAgent: input.userAgent ? input.userAgent.slice(0, 255) : null,
    ipAddress: input.ipAddress ? input.ipAddress.slice(0, 45) : null,
    expiresAt: input.expiresAt,
  });
  return extractInsertId(result);
}

/**
 * يسرد جلسات مستخدمٍ **الفعّالة** فقط: غير مُبطَلة صراحةً، غير منتهية، **و**لاحقة لآخر
 * إبطالٍ جماعي (`createdAt >= users.sessionsValidFrom`) — هذا الشرط الأخير يُخفي تلقائياً
 * أيّ جلسة سبقت تسجيل خروج/تغيير كلمة مرور/إبطالاً جماعياً بلا حاجة لكتابة إضافية على تلك
 * المسارات القائمة (logout/changePassword/revokeUserSessions لا تُعدَّل). الأحدث نشاطاً أولاً.
 */
export async function listUserSessions(userId: number, actor?: Actor): Promise<UserSession[]> {
  const db = getDb();
  if (!db) return [];
  const u = (
    await db
      .select({
        id: users.id,
        role: users.role,
        isOwner: users.isOwner,
        sessionsValidFrom: users.sessionsValidFrom,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  )[0];
  if (actor && actor.userId !== userId) {
    if (!u) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر عرض جلسات المستخدم المطلوب",
          why: "سجل المستخدم غير موجود أو حُذف من النظام",
          doThis: "حدّث قائمة المستخدمين وتحقّق من اختيار حساب قائم",
        }),
      });
    }
    assertCanAdministerUser(actor, u);
  }
  const validFrom = u?.sessionsValidFrom ?? new Date(0);
  return db
    .select()
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, new Date()),
        gte(userSessions.createdAt, validFrom)
      )
    )
    .orderBy(desc(userSessions.lastSeenAt));
}

export async function revokeUserSessionRow(
  sessionId: number,
  expectedUserId: number,
  actor?: Actor,
): Promise<UserSession> {
  const out = await withTx(async (tx) => {
    if (actor && actor.userId !== expectedUserId) {
      const target = (
        await tx
          .select({ id: users.id, role: users.role, isOwner: users.isOwner })
          .from(users)
          .where(eq(users.id, expectedUserId))
          .for("update")
          .limit(1)
      )[0];
      if (!target) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر إبطال الجلسة المطلوبة",
            why: "سجل المستخدم المرتبط بهذه الجلسة غير موجود في النظام",
            doThis: "حدّث شاشة المستخدمين وتحقّق من حالة الحساب قبل المحاولة مجدداً",
          }),
        });
      }
      assertCanAdministerUser(actor, target);
    }
    const row = (
      await tx.select().from(userSessions).where(eq(userSessions.id, sessionId)).for("update").limit(1)
    )[0];
    if (!row || row.userId !== expectedUserId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "الجلسة غير موجودة" });
    }
    const revokedAt = row.revokedAt ?? new Date();
    if (!row.revokedAt) {
      await tx.update(userSessions).set({ revokedAt }).where(eq(userSessions.id, sessionId));
    }
    return { ...row, revokedAt };
  });
  invalidateAuthSessionCache(expectedUserId);
  evictUserRealtimeStreams(expectedUserId);
  return out;
}

/** فحص توفّر البريد الإلكتروني (لحظياً عند الكتابة). */
export async function checkEmailAvailable(email: string, excludeUserId?: number): Promise<boolean> {
  const db = getDb();
  if (!db) return true;
  const norm = normEmail(email);
  if (!norm) return false;
  const conds = excludeUserId
    ? and(eq(users.email, norm), ne(users.id, excludeUserId))
    : eq(users.email, norm);
  const found = await db.select({ id: users.id }).from(users).where(conds).limit(1);
  return found.length === 0;
}

/** فحص توفّر اسم المستخدم (لحظياً عند الكتابة). يعيد false للصيغة غير الصالحة. */
export async function checkUsernameAvailable(username: string, excludeUserId?: number): Promise<boolean> {
  const db = getDb();
  if (!db) return true;
  const norm = normalizeUsername(username);
  if (!norm || !isValidUsername(norm)) return false;
  const conds = excludeUserId
    ? and(eq(users.username, norm), ne(users.id, excludeUserId))
    : eq(users.username, norm);
  const found = await db.select({ id: users.id }).from(users).where(conds).limit(1);
  return found.length === 0;
}

/** خريطة تحويل الأحرف العربية إلى لاتينية لاشتقاق اسم مستخدم/بريد من الاسم. */
const AR_TO_LATIN: Record<string, string> = {
  ا: "a", أ: "a", إ: "a", آ: "a", ب: "b", ت: "t", ث: "th", ج: "j", ح: "h", خ: "kh",
  د: "d", ذ: "z", ر: "r", ز: "z", س: "s", ش: "sh", ص: "s", ض: "d", ط: "t", ظ: "z",
  ع: "a", غ: "g", ف: "f", ق: "q", ك: "k", ل: "l", م: "m", ن: "n", ه: "h", و: "w",
  ي: "y", ى: "a", ة: "a", ء: "", ئ: "y", ؤ: "w",
};

/** يشتقّ جذر اسم مستخدم لاتيني صالح من الاسم (أوّل كلمتين). قد يعيد "" إن تعذّر. */
function deriveUsernameBase(name: string): string {
  const words = (name ?? "").trim().split(/\s+/).slice(0, 2);
  let slug = words
    .map((w) =>
      w.split("").map((c) => AR_TO_LATIN[c] ?? (/[a-z0-9]/i.test(c) ? c.toLowerCase() : "")).join(""),
    )
    .filter(Boolean)
    .join(".");
  // اقتطاع، إزالة فواصل البداية/النهاية، وضمان بداية بحرف (القاعدة: يبدأ بحرف).
  slug = slug.slice(0, USERNAME_MAX_LEN).replace(/^[._-]+|[._-]+$/g, "");
  if (slug && !/^[a-z]/.test(slug)) slug = `u${slug}`.slice(0, USERNAME_MAX_LEN);
  return slug;
}

/**
 * يقترح اسم مستخدم متاحاً مشتقّاً من الاسم: يحوّل العربية إلى لاتينية، ثم يضمن التفرّد
 * بإلحاق رقم (ali.mohammed → ali.mohammed2 …). يعيد "" إن تعذّر الاشتقاق.
 */
export async function suggestUsername(name: string): Promise<string> {
  let base = deriveUsernameBase(name);
  if (base.length < USERNAME_MIN_LEN) base = base ? `${base}.user`.slice(0, USERNAME_MAX_LEN) : "";
  if (!base || !isValidUsername(base)) return "";
  if (await checkUsernameAvailable(base)) return base;
  for (let i = 2; i <= 99; i++) {
    const suffix = String(i);
    const candidate = `${base.slice(0, USERNAME_MAX_LEN - suffix.length)}${suffix}`;
    if (isValidUsername(candidate) && (await checkUsernameAvailable(candidate))) return candidate;
  }
  return "";
}

/**
 * الأعمدة الآمنة + هوية الدور المخصّص للعرض (customRoleLabel من جدول roles عبر LEFT JOIN).
 * سدّ «فجوة صدق الدور» (٢٤/٧): مستخدمٌ على دورٍ مخصّص (مثل «كاشير طباعة») كان يظهر في قائمة
 * المستخدمين وشاشة «حسابي» بتسمية فئته الأساس («كاشير») فقط، بينما سلوكه الفعلي يتبع خريطة
 * الدور المخصّص ⇒ «الحساب كاشير لكن يفتح كاشير الطباعة؟». التسمية الحقيقية تُعاد الآن دائماً.
 */
const SAFE_COLUMNS_WITH_ROLE = { ...SAFE_COLUMNS, customRoleLabel: roles.label } as const;

export async function getUser(userId: number) {
  const db = getDb();
  if (!db) return null;
  const row =
    (
    await db
      .select(SAFE_COLUMNS_WITH_ROLE)
      .from(users)
      // شرط isActive يطابق loadActiveCustomRole حرفياً: دور معطَّل ⇒ الإنفاذ الفعلي يسقط لقالب
      // الفئة الأساس، فيجب أن يسقط العرض معه (وإلا كذبت الشارة في الاتجاه الأخطر — مراجعة عدائية ٢٤/٧).
      .leftJoin(roles, and(eq(users.customRoleId, roles.id), eq(roles.isActive, true)))
      .where(eq(users.id, userId))
      .limit(1)
  )[0] ?? null;
  if (!row) return null;
  // The safe projection contains every authorization column; secrets are deliberately absent.
  const effective = { ...row } as unknown as AuthUser;
  if (effective.isOwner) normalizeOwnerAuthority(effective);
  else await resolveCustomRole(effective);
  return {
    ...row,
    inheritedOperationPolicy: effective.inheritedOperationPolicy,
    inheritedOperationPolicyRevision:
      effective.inheritedOperationPolicyRevision ?? 0,
    operationPolicyEnabled: effective.operationPolicyEnabled ?? false,
    resolvedOperationPolicy: effective.resolvedOperationPolicy,
  };
}

/* ============================ الأثر الفعليّ (طبقة الشفافية — ش١ RBAC) ============================
 * يحسب الصلاحيات الفعّالة لحساب **بنفس منطق السياق** (resolveCustomRole): الدور المخصّص النشط يقود
 * عبر baseRole + diffFromTemplate، والمعطَّل/المفقود يسقط لقالب baseRole المخزَّن، والمبنيّ يستعمل
 * أوفررايده الفرديّ. مصدرٌ واحد للحقيقة يجيب المالك «ماذا سيرى/يفعل هذا الحساب ولماذا؟». قراءة بحتة. */

export interface EffectiveModuleRow {
  key: string;
  label: string;
  level: AccessLevel;
  /** مصدر هذه القيمة: قالب الفئة / دور مخصّص / أوفررايد فرديّ / تجاوز admin. */
  source:
    | "template"
    | "customRole"
    | "individual"
    | "admin"
    | "operationPolicy";
}

export interface EffectivePermissionsResult {
  userId: number;
  /** الفئة الأساس الفعّالة (baseRole للأدوار المخصّصة). */
  effectiveRole: string;
  customRoleLabel: string | null;
  /** الدور المخصّص مُسنَد لكن معطَّل/مفقود ⇒ الحساب يعمل بقالب الفئة الأساس (تحذير للمالك). */
  customRoleInactive: boolean;
  access: EffectiveAccessSummary;
  modules: EffectiveModuleRow[];
  operationPolicyEnabled: boolean;
  operationPolicyRevision: number;
  inheritedOperationPolicyRevision: number;
  inheritedOperationPolicy?: OperationPolicy;
  resolvedOperationPolicy?: OperationPolicy;
}

/** يحلّ (role، override) الفعّالين لحساب — يعكس resolveCustomRole دون تعديل السياق (قراءة). */
async function resolveEffective(
  row: { role: string; customRoleId: number | null; permissionsOverride: unknown },
): Promise<{ role: string; override: PermissionMap | null; label: string | null; inactive: boolean; customPermissions: PermissionMap | null; individualOverride: PermissionMap | null }> {
  if (row.customRoleId != null) {
    const db = getDb();
    const r = db
      ? (await db.select({ baseRole: roles.baseRole, label: roles.label, permissions: roles.permissions })
          .from(roles).where(and(eq(roles.id, row.customRoleId), eq(roles.isActive, true))).limit(1))[0]
      : undefined;
    if (r) {
      const base = r.baseRole as RoleKey;
      const customPermissions = resolvePermissions(base, diffFromTemplate(base, r.permissions as PermissionMap));
      const effectivePermissions = applyPermissionOverrides(customPermissions, row.permissionsOverride as PermissionMap | null);
      return {
        role: base,
        override: diffFromTemplate(base, effectivePermissions),
        label: r.label,
        inactive: false,
        customPermissions,
        individualOverride: (row.permissionsOverride as PermissionMap) ?? null,
      };
    }
    // الدور المخصّص معطَّل/محذوف ⇒ السياق يهبط فشلاً مغلقاً إلى «user» (ش٢) — العرض يطابق الإنفاذ.
    return { role: "user", override: null, label: null, inactive: true, customPermissions: null, individualOverride: null };
  }
  return {
    role: row.role,
    override: (row.permissionsOverride as PermissionMap) ?? null,
    label: null,
    inactive: false,
    customPermissions: null,
    individualOverride: (row.permissionsOverride as PermissionMap) ?? null,
  };
}

export async function getEffectivePermissions(
  userId: number,
): Promise<EffectivePermissionsResult | null> {
  const db = getDb();
  if (!db) return null;
  const row = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!row) return null;
  const eff = await resolveEffective(row);
  const resolved = { ...row } as AuthUser;
  if (resolved.isOwner) normalizeOwnerAuthority(resolved);
  else await resolveCustomRole(resolved);
  const access = deriveOperationAccess(resolved);
  const isAdmin = resolved.role === "admin" && !resolved.operationPolicyEnabled;
  const base = ROLE_TEMPLATES[eff.role as RoleKey] ?? ROLE_TEMPLATES.user;
  const modules: EffectiveModuleRow[] = PERMISSION_MODULES.map((m) => {
    const level = (access.resolved[m.key] ?? "NONE") as AccessLevel;
    let source: EffectiveModuleRow["source"];
    if (resolved.operationPolicyEnabled) source = "operationPolicy";
    else if (isAdmin) source = "admin";
    else if (eff.label) {
      const individual = eff.individualOverride?.[m.key];
      const customLevel = eff.customPermissions?.[m.key] ?? "NONE";
      source = individual && individual !== customLevel
        ? "individual"
        : customLevel !== (base[m.key] ?? "NONE") ? "customRole" : "template";
    } else if (level !== (base[m.key] ?? "NONE")) source = "individual";
    else source = "template";
    return { key: m.key, label: m.label, level, source };
  });
  return {
    userId: Number(row.id),
    effectiveRole: resolved.role,
    customRoleLabel: eff.label,
    customRoleInactive: eff.inactive,
    access,
    modules,
    operationPolicyEnabled: resolved.operationPolicyEnabled ?? false,
    operationPolicyRevision: row.operationPolicyRevision,
    inheritedOperationPolicyRevision:
      resolved.inheritedOperationPolicyRevision ?? 0,
    inheritedOperationPolicy: resolved.inheritedOperationPolicy,
    resolvedOperationPolicy: resolved.resolvedOperationPolicy,
  };
}

/** القسم الفعليّ لصفٍّ في القائمة (تجزئة/طباعة/استقبال/متعدّد/لا قسم) — يعكس منطق السياق مباشرةً. */
function effectiveStationForRow(row: {
  role: string;
  isOwner?: boolean;
  customRoleId: number | null;
  permissionsOverride: unknown;
  atomicPermissions: unknown;
  roleBaseRole: string | null;
  rolePermissions: unknown;
  operationPolicy: unknown;
  roleOperationPolicy: unknown;
  roleAtomicPermissions: unknown;
}): EffectiveAccessSummary["station"] {
  if (row.isOwner) return deriveOperationAccess({ role: "admin", isOwner: true }).station;
  let role = row.role as RoleKey;
  let override: PermissionMap | null = (row.permissionsOverride as PermissionMap) ?? null;
  let inheritedModules = resolvePermissions(role, null);
  // الدور المخصّص النشط (roleBaseRole غير فارغ = الـLEFT JOIN وجد صفّاً نشطاً) يقود بخريطته.
  if (row.customRoleId != null && row.roleBaseRole) {
    const baseRole = row.roleBaseRole as RoleKey;
    role = baseRole;
    const customPermissions = resolvePermissions(baseRole, diffFromTemplate(baseRole, (row.rolePermissions as PermissionMap) ?? {}));
    inheritedModules = customPermissions;
    override = diffFromTemplate(baseRole, applyPermissionOverrides(customPermissions, row.permissionsOverride as PermissionMap | null));
  } else if (row.customRoleId != null) {
    // Same fail-closed contract as context for a missing or inactive custom role.
    return deriveOperationAccess({ role: "user", operationPolicyEnabled: true, resolvedOperationPolicy: { version: 1, grants: {} } }).station;
  }
  if (row.operationPolicy != null || row.roleOperationPolicy != null) {
    const inherited =
      (row.roleOperationPolicy as OperationPolicy | null) ??
      buildOperationPolicyFromLegacy(
        role,
        inheritedModules,
        row.roleAtomicPermissions as AtomicPermissionsMap | null,
      );
    const resolved = resolveOperationPolicy(
      role,
      inheritedModules,
      inherited,
      row.operationPolicy as OperationPolicy | null,
      override,
      {
        permissionsOverride: row.permissionsOverride as PermissionMap | null,
        atomicPermissions: row.atomicPermissions as AtomicPermissionsMap | null,
      },
    );
    return deriveOperationAccess({ role, operationPolicyEnabled: true, resolvedOperationPolicy: resolved }).station;
  }
  return deriveOperationAccess({ role, permissionsOverride: override }).station;
}

export async function listUsers(input: ListUsersInput = {}) {
  const db = getDb();
  if (!db) return { rows: [], total: 0 };
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
  const offset = Math.max(input.offset ?? 0, 0);
  const conds: any[] = [];
  if (!input.includeInactive) conds.push(eq(users.isActive, true));
  if (input.role) conds.push(eq(users.role, input.role as any));
  if (input.branchId != null) conds.push(eq(users.branchId, input.branchId));
  if (input.customRoleId) conds.push(eq(users.customRoleId, input.customRoleId));
  if (input.q?.trim()) {
    const q = `%${escapeLike(input.q.trim())}%`;
    conds.push(or(like(users.name, q), like(users.email, q), like(users.username, q), like(users.phone, q)));
  }
  const where = conds.length ? and(...conds) : undefined;
  // نضمّ خريطة الدور المخصّص النشط لحساب «القسم الفعليّ» لكل صفّ خادمياً (العميل لا يملك خريطة
  // الدور المخصّص، فلو اشتقّ القسم من العمود الخام لكذب على أصحاب الأدوار المخصّصة). لا نُسرّب الخريطة
  // الكاملة للعميل — نحسب القسم ونُسقطها.
  const raw = await db
    .select({
      ...SAFE_COLUMNS_WITH_ROLE,
      _roleBaseRole: roles.baseRole,
      _rolePermissions: roles.permissions,
      _roleOperationPolicy: roles.operationPolicy,
      _roleAtomicPermissions: roles.atomicPermissions,
    })
    .from(users)
    .leftJoin(
      roles,
      and(eq(users.customRoleId, roles.id), eq(roles.isActive, true)),
    )
    .where(where as any)
    .orderBy(asc(users.name), desc(users.id))
    .limit(limit)
    .offset(offset);
  const rows = raw.map(
    ({
      _roleBaseRole,
      _rolePermissions,
      _roleOperationPolicy,
      _roleAtomicPermissions,
      ...r
    }) => ({
      ...r,
      effectiveStation: effectiveStationForRow({
        role: r.role as string,
        isOwner: r.isOwner,
        customRoleId: (r.customRoleId as number | null) ?? null,
        permissionsOverride: r.permissionsOverride,
        atomicPermissions: r.atomicPermissions,
        roleBaseRole: _roleBaseRole,
        rolePermissions: _rolePermissions,
        operationPolicy: r.operationPolicy,
        roleOperationPolicy: _roleOperationPolicy,
        roleAtomicPermissions: _roleAtomicPermissions,
      }),
    }),
  );
  const totalRow = (await db.select({ n: sql<number>`COUNT(*)` }).from(users).where(where as any))[0];
  return { rows, total: Number(totalRow?.n ?? 0) };
}

/**
 * تعيين رمز PIN سريع للمدير / المسؤول (للاعتماد في نقاط البيع والاستقبال).
 */
export async function setUserPin(
  userId: number,
  pin: string,
  actor: Actor,
): Promise<{ success: boolean }> {
  if (!/^\d{4,8}$/.test(pin)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "رمز PIN غير صالح",
        why: "رمز PIN يجب أن يتكون من 4 إلى 8 أرقام عددية",
        doThis: "أدخل رمز PIN مكوّناً من 4 إلى 8 أرقام",
      }),
    });
  }

  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يُعثر على سجل المستخدم المطلوب",
        doThis: "تأكد من اختيار مستخدم صحيح من القائمة",
      }),
    });
  }

  if (userId === actor.userId && actor.isOwner !== true) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يمكن تعيين رمز PIN لحسابك من شاشة إدارة المستخدمين",
        why: "تعديل رمز PIN الذاتي يتطلب تأكيد كلمة المرور الحالية من شاشة «حسابي»",
        doThis: "استخدم شاشة «حسابي» لتعيين أو تغيير رمز PIN الخاص بك",
      }),
    });
  }
  assertCanAdministerUser(actor, target);

  const pinAuthority = await evaluateManagerApprovalAuthority(target);
  if (!pinAuthority.eligible) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعيين رمز PIN",
        why: "رمز PIN مخصص للمديرين والمسؤولين التشغيليين المخولين فقط",
        doThis: "غيّر دور المستخدم إلى مدير تشغيلي أو مسؤول أولاً",
      }),
    });
  }

  const pinHash = await hashPassword(pin);
  await db.update(users).set({ pinHash }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);

  return { success: true };
}

/**
 * مسح رمز PIN للمستخدم.
 */
export async function clearUserPin(
  userId: number,
  actor: Actor,
): Promise<{ success: boolean }> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يُعثر على سجل المستخدم المطلوب",
        doThis: "تأكد من اختيار مستخدم صحيح من القائمة",
      }),
    });
  }

  assertCanAdministerUser(actor, target);

  await db.update(users).set({ pinHash: null }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);
  return { success: true };
}

/**
 * توليد باركود شارة جديد للمدير / المسؤول.
 */
export async function generateUserBadgeBarcode(
  userId: number,
  actor: Actor,
): Promise<{ barcode: string }> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يُعثر على سجل المستخدم المطلوب",
        doThis: "تأكد من اختيار مستخدم صحيح من القائمة",
      }),
    });
  }

  if (userId === actor.userId && actor.isOwner !== true) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يمكن إصدار شارة الاعتماد لحسابك من شاشة إدارة المستخدمين",
        why: "إصدار الشارة الذاتي يتطلب تأكيد كلمة المرور الحالية من شاشة «حسابي»",
        doThis: "استخدم شاشة «حسابي» لإصدار شارة الاعتماد الخاصة بك",
      }),
    });
  }
  assertCanAdministerUser(actor, target);

  const badgeAuthority = await evaluateManagerApprovalAuthority(target);
  if (!badgeAuthority.eligible) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إصدار شارة الاعتماد",
        why: "شارة الاعتماد مخصصة للمديرين والمسؤولين التشغيليين المخولين فقط",
        doThis: "غيّر دور المستخدم إلى مدير تشغيلي أو مسؤول أولاً",
      }),
    });
  }

  let barcode = "";
  let badgeHash = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    barcode = generateHighEntropyBadgeCode(userId);
    badgeHash = hashBadgeBarcode(barcode);
    if (!matchesStoredBadgeBarcode(target.badgeBarcode, barcode)) {
      const existing = (
        await db
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.badgeBarcode, [badgeHash, barcode]))
          .limit(1)
      )[0];
      if (!existing) break;
    }
  }
  await db.update(users).set({ badgeBarcode: badgeHash }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);

  return { barcode };
}

/**
 * مسح باركود الشارة للمستخدم.
 */
export async function clearUserBadgeBarcode(
  userId: number,
  actor: Actor,
): Promise<{ success: boolean }> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يُعثر على سجل المستخدم المطلوب",
        doThis: "تأكد من اختيار مستخدم صحيح من القائمة",
      }),
    });
  }

  assertCanAdministerUser(actor, target);

  await db.update(users).set({ badgeBarcode: null }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);
  return { success: true };
}

/**
 * تغيير رمز PIN ذاتياً من شاشة حسابي.
 */
export async function changeMyPin(
  userId: number,
  pin: string,
  currentPassword: string,
): Promise<{ success: boolean }> {
  if (!/^\d{4,8}$/.test(pin)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "رمز PIN غير صالح",
        why: "رمز PIN يجب أن يتكون من 4 إلى 8 أرقام عددية",
        doThis: "أدخل رمز PIN مكوّناً من 4 إلى 8 أرقام",
      }),
    });
  }
  if (!currentPassword || !currentPassword.trim()) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "تعذّر تغيير رمز PIN",
        why: "كلمة المرور الحالية مطلوبة للتحقق من الهوية",
        doThis: "أدخل كلمة المرور الحالية بدقة ثم أعد المحاولة",
      }),
    });
  }

  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يُعثر على حساب المستخدم الحالي",
        doThis: "سجّل الدخول مجدداً إلى النظام",
      }),
    });
  }

  const pinAuthority = await evaluateManagerApprovalAuthority(target);
  if (!pinAuthority.eligible) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرح بتعيين رمز PIN",
        why:
          pinAuthority.reason === "inactive_custom_role"
            ? "تم تعطيل الدور المخصص المرتبط بهذا الحساب"
            : pinAuthority.reason === "must_change_password" ||
                pinAuthority.reason === "temp_password_expired"
              ? "يلزم تغيير كلمة المرور المؤقتة قبل تفعيل أدوات الاعتماد"
              : "رمز PIN مخصص للمديرين والمسؤولين النشطين فقط",
        doThis: "أكمل متطلبات الحساب أو راجع مسؤول النظام لتفعيل الصلاحية",
      }),
    });
  }

  if (isAccountAuthenticationLocked(target)) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: appErrorMessage({
        what: "تعذّر تغيير رمز PIN",
        why: "الحساب مقفل مؤقتاً بسبب تكرار المحاولات الخاطئة",
        doThis: "انتظر انتهاء فترة القفل المؤقت أو راجع مسؤول النظام",
      }),
    });
  }

  if (!target.passwordHash) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "تعذّر تغيير رمز PIN",
        why: "لا توجد كلمة مرور مفعّلة لهذا الحساب للتحقق من الهوية",
        doThis: "اضبط كلمة مرور للحساب أولاً ثم أعد المحاولة",
      }),
    });
  }

  const valid = await verifyPassword(currentPassword, target.passwordHash);
  if (!valid) {
    await recordAccountAuthenticationFailure(target.id);
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "تعذّر تغيير رمز PIN",
        why: "كلمة المرور الحالية غير صحيحة",
        doThis: "تأكد من كتابة كلمة المرور الحالية بدقة",
      }),
    });
  }

  const pinHash = await hashPassword(pin);
  await db.update(users).set({ pinHash }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);
  return { success: true };
}

const TEMP_PASSWORD_TTL_MS = 72 * 60 * 60 * 1000;

export async function evaluateManagerApprovalAuthority(u: {
  id: number;
  role: string;
  isOwner?: boolean | null;
  isActive?: boolean | null;
  accessExpiresAt?: Date | string | null;
  customRoleId?: number | null;
  mustChangePassword?: boolean | null;
  tempPasswordExpiresAt?: Date | string | null;
  passwordChangedAt?: Date | string | null;
  createdAt?: Date | string | null;
}): Promise<{ eligible: boolean; reason?: string }> {
  if (u.isActive === false) {
    return { eligible: false, reason: "inactive" };
  }
  if (u.accessExpiresAt != null) {
    const expMs = new Date(u.accessExpiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      return { eligible: false, reason: "access_expired" };
    }
  }
  if (u.mustChangePassword) {
    if (u.tempPasswordExpiresAt != null) {
      const tempExpMs = new Date(u.tempPasswordExpiresAt).getTime();
      if (!Number.isFinite(tempExpMs) || tempExpMs <= Date.now()) {
        return { eligible: false, reason: "temp_password_expired" };
      }
    }
    const anchorRaw = u.passwordChangedAt ?? u.createdAt;
    const anchorMs = anchorRaw ? new Date(anchorRaw).getTime() : NaN;
    if (Number.isFinite(anchorMs) && Date.now() - anchorMs > TEMP_PASSWORD_TTL_MS) {
      return { eligible: false, reason: "temp_password_expired" };
    }
    return { eligible: false, reason: "must_change_password" };
  }
  if (u.isOwner === true) {
    return { eligible: true };
  }
  if (u.customRoleId != null) {
    const db = getDb();
    if (!db) return { eligible: false, reason: "db_unavailable" };
    const roleRow = (
      await db.select().from(roles).where(eq(roles.id, u.customRoleId)).limit(1)
    )[0];
    if (!roleRow || !roleRow.isActive) {
      return { eligible: false, reason: "inactive_custom_role" };
    }
    if (roleRow.baseRole === "manager" || roleRow.baseRole === "admin") {
      if (roleRow.key === "hr_specialist") {
        return { eligible: false, reason: "not_manager" };
      }
      const rolePerms = (roleRow.permissions ?? null) as Record<string, string> | null;
      const hasOperationalModule =
        rolePerms == null ||
        rolePerms.sales === "FULL" ||
        rolePerms.pos === "FULL" ||
        rolePerms.workorders === "FULL" ||
        rolePerms.treasury === "FULL" ||
        rolePerms.inventory === "FULL" ||
        rolePerms.purchases === "FULL";
      if (!hasOperationalModule) {
        return { eligible: false, reason: "not_manager" };
      }
      return { eligible: true };
    }
    return { eligible: false, reason: "not_manager" };
  }
  if (u.role === "manager" || u.role === "admin") {
    return { eligible: true };
  }
  return { eligible: false, reason: "not_manager" };
}

async function verifySelfServicePassword(
  target: typeof users.$inferSelect,
  currentPassword: string,
  actionWhat: string,
): Promise<void> {
  if (!currentPassword || !currentPassword.trim()) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: actionWhat,
        why: "كلمة المرور الحالية مطلوبة للتحقق من الهوية",
        doThis: "أدخل كلمة المرور الحالية بدقة ثم أعد المحاولة",
      }),
    });
  }
  if (isAccountAuthenticationLocked(target)) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: appErrorMessage({
        what: actionWhat,
        why: "الحساب مقفل بشكل مؤقت بسبب تكرار المحاولات الخاطئة",
        doThis: "انتظر انتهاء فترة القفل المؤقت أو راجع مسؤول النظام",
      }),
    });
  }
  if (!target.passwordHash) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: actionWhat,
        why: "لا توجد كلمة مرور مفعلة لهذا الحساب للتحقق من الهوية",
        doThis: "اضبط كلمة مرور للحساب قبل المتابعة ثم أعد المحاولة",
      }),
    });
  }
  const valid = await verifyPassword(currentPassword, target.passwordHash);
  if (!valid) {
    await recordAccountAuthenticationFailure(target.id);
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: actionWhat,
        why: "كلمة المرور الحالية غير صحيحة",
        doThis: "تحقق من كتابة كلمة المرور الحالية بدقة",
      }),
    });
  }
}

export async function generateMyBadgeBarcode(
  userId: number,
  currentPassword: string,
): Promise<{ barcode: string }> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يعثر على حساب المستخدم الحالي",
        doThis: "سجل الدخول مرة أخرى إلى النظام",
      }),
    });
  }

  const badgeAuthority = await evaluateManagerApprovalAuthority(target);
  if (!badgeAuthority.eligible) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرح بإصدار شارة الاعتماد",
        why:
          badgeAuthority.reason === "inactive_custom_role"
            ? "تم تعطيل الدور المخصص المرتبط بهذا الحساب"
            : badgeAuthority.reason === "must_change_password" ||
                badgeAuthority.reason === "temp_password_expired"
              ? "يلزم تغيير كلمة المرور المؤقتة قبل إصدار شارة الاعتماد"
              : "شارة الاعتماد مخصصة للمديرين والمسؤولين النشطين فقط",
        doThis: "أكمل متطلبات الحساب أو راجع مسؤول النظام لتفعيل الصلاحية",
      }),
    });
  }

  await verifySelfServicePassword(target, currentPassword, "تعذر إصدار شارة الاعتماد");

  let barcode = "";
  let badgeHash = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    barcode = generateHighEntropyBadgeCode(userId);
    badgeHash = hashBadgeBarcode(barcode);
    if (!matchesStoredBadgeBarcode(target.badgeBarcode, barcode)) {
      const existing = (
        await db
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.badgeBarcode, [badgeHash, barcode]))
          .limit(1)
      )[0];
      if (!existing) break;
    }
  }
  await db.update(users).set({ badgeBarcode: badgeHash }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);
  return { barcode };
}

export async function clearMyBadgeBarcode(
  userId: number,
  currentPassword: string,
): Promise<{ success: boolean }> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const target = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "المستخدم غير موجود",
        why: "لم يعثر على حساب المستخدم الحالي",
        doThis: "سجل الدخول مرة أخرى إلى النظام",
      }),
    });
  }

  await verifySelfServicePassword(target, currentPassword, "تعذر إلغاء شارة الاعتماد");

  await db.update(users).set({ badgeBarcode: null }).where(eq(users.id, userId));
  invalidateAuthSessionCache(userId);
  return { success: true };
}

export const PASSWORD_MIN = PASSWORD_MIN_LEN;

function parseAccessExpiryEndOfDay(raw: string | null | undefined): Date | null {
  if (raw == null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء الحساب غير صالح",
        why: "يجب أن يكون تاريخ الانتهاء بصيغة YYYY-MM-DD",
        doThis: "اختر تاريخ انتهاء صحيحاً من التقويم أو اتركه فارغاً للحساب الدائم",
      }),
    });
  }
  const dt = new Date(`${trimmed}T20:59:59.000Z`); // 23:59:59 توقيت بغداد (+03:00)
  if (Number.isNaN(dt.getTime())) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء الحساب غير صالح",
        why: "تعذّر تفسير التاريخ المدخل",
        doThis: "اختر تاريخاً صالحاً من حقل التاريخ",
      }),
    });
  }
  return dt;
}

async function bindEmployeeToUserTx(
  tx: Tx,
  userId: number,
  employeeId: number | null,
  syncBranchId: number | null,
): Promise<void> {
  await tx.update(employees).set({ userId: null }).where(eq(employees.userId, userId));
  if (employeeId == null) return;
  const [emp] = await tx
    .select({ id: employees.id, userId: employees.userId })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .for("update")
    .limit(1);
  if (!emp) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "ملف الموظف غير موجود",
        why: "لم نعثر على سجل الموظف المحدد في الموارد البشرية",
        doThis: "حدّث قائمة الموظفين واختر موظفاً قائماً غير مرتبط بحساب آخر",
      }),
    });
  }
  if (emp.userId != null && Number(emp.userId) !== userId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "ملف الموظف مرتبط بحساب مستخدم آخر",
        why: "لا يمكن ربط ملف موظف واحد بأكثر من حساب دخول",
        doThis: "اختر موظفاً غير مرتبط أو افكك ارتباط الحساب السابق أولاً",
      }),
    });
  }
  await tx
    .update(employees)
    .set({
      userId,
      ...(syncBranchId != null ? { branchId: syncBranchId } : {}),
    })
    .where(eq(employees.id, employeeId));
}

export async function listUnlinkedEmployeesForUserAccount(opts: {
  includeEmployeeId?: number | null;
} = {}) {
  const db = getDb();
  if (!db) return [];
  const includeId = opts.includeEmployeeId ?? null;
  const cond = includeId
    ? and(
        eq(employees.isActive, true),
        or(isNull(employees.userId), eq(employees.id, includeId)),
      )
    : and(eq(employees.isActive, true), isNull(employees.userId));
  const rows = await db
    .select({
      id: employees.id,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      phone: employees.phone,
      position: employees.position,
      hireDate: employees.hireDate,
      branchId: employees.branchId,
    })
    .from(employees)
    .where(cond)
    .orderBy(asc(employees.firstName), asc(employees.id))
    .limit(200);
  return rows.map((r) => ({
    id: Number(r.id),
    fullName: [r.firstName, r.fatherName, r.grandfatherName, r.lastName]
      .map((s) => (s ?? "").trim())
      .filter(Boolean)
      .join(" "),
    phone: r.phone ?? "",
    position: r.position ?? "",
    hireDate: r.hireDate ? String(r.hireDate).slice(0, 10) : "",
    branchId: r.branchId == null ? null : Number(r.branchId),
  }));
}

export async function setUserPasswordDirect(
  input: { userId: number; newPassword: string; mustChangePassword: boolean },
  actor: Actor,
) {
  return resetUserPassword(input.userId, input.newPassword, actor, {
    mustChange: input.mustChangePassword,
    rejectIfOpenShift: true,
  });
}

export async function unlockTemporarilyLockedUser(userId: number, actor: Actor) {
  const res = await withTx(async (tx) => {
    const [target] = await tx
      .select({ id: users.id, role: users.role, isOwner: users.isOwner })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1);
    if (!target) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المستخدم غير موجود",
          why: "لم نعثر على الحساب المطلوب فك قفله المؤقت",
          doThis: "حدّث قائمة المستخدمين ثم أعد المحاولة",
        }),
      });
    }
    assertCanAdministerUser(actor, target);
    await tx
      .update(users)
      .set({
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastFailedLoginAt: null,
      })
      .where(eq(users.id, userId));
    return { userId, unlocked: true };
  });
  invalidateAuthSessionCache(userId);
  return res;
}

export async function extendUserTempPasswordExpiry(userId: number, actor: Actor) {
  const res = await withTx(async (tx) => {
    const [target] = await tx
      .select({
        id: users.id,
        role: users.role,
        isOwner: users.isOwner,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1);
    if (!target) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المستخدم غير موجود",
          why: "لم نعثر على الحساب المطلوب تمديد مهلة كلمته المؤقتة",
          doThis: "حدّث قائمة المستخدمين ثم أعد المحاولة",
        }),
      });
    }
    assertCanAdministerUser(actor, target);
    const nextExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    await tx
      .update(users)
      .set({
        mustChangePassword: true,
        tempPasswordExpiresAt: nextExpiry,
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastFailedLoginAt: null,
      })
      .where(eq(users.id, userId));
    return { userId, expiresAt: nextExpiry };
  });
  invalidateAuthSessionCache(userId);
  return res;
}

export async function listUserPermissionAuditHistory(userId: number) {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      actorUserId: auditLogs.userId,
      actorName: users.name,
      oldValue: auditLogs.oldValue,
      newValue: auditLogs.newValue,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .where(
      and(
        eq(auditLogs.entityType, "user"),
        eq(auditLogs.entityId, String(userId)),
      ),
    )
    .orderBy(desc(auditLogs.id))
    .limit(25);
  return rows.map((r) => ({
    id: Number(r.id),
    action: r.action,
    actorUserId: r.actorUserId == null ? null : Number(r.actorUserId),
    actorName: r.actorName ?? "النظام",
    oldValue: r.oldValue,
    newValue: r.newValue,
    createdAt: r.createdAt,
  }));
}
