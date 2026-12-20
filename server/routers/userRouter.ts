import { PASSWORD_MIN_LEN, PASSWORD_POLICY_MSG, PASSWORD_REGEX, USERNAME_MAX_LEN } from "@shared/const";
import { ALL_ROLES, ALL_PERMISSION_MODULE_KEYS, type RoleKey } from "@shared/permissions";
import { atomicPermissionsMapSchema, operationalCapsSchema } from "@shared/atomicPermissions";
import { operationPolicySchema } from "@shared/operationPermissions";
import { z } from "zod";
import { logAudit } from "../services/auditService";
import {
  checkEmailAvailable,
  checkUsernameAvailable,
  createUser,
  deleteUser,
  generateStrongPassword,
  getEffectivePermissions,
  getUser,
  listUserSessions,
  listUsers,
  resetUserPassword,
  resetUserTwoFactor,
  revokeUserSessionRow,
  revokeUserSessions,
  setUserActive,
  suggestUsername,
  updateUser,
  setUserPin,
  clearUserPin,
  generateUserBadgeBarcode,
  clearUserBadgeBarcode,
  changeMyPin,
  generateMyBadgeBarcode,
  clearMyBadgeBarcode,
  listUnlinkedEmployeesForUserAccount,
  setUserPasswordDirect,
  unlockTemporarilyLockedUser,
  extendUserTempPasswordExpiry,
  listUserPermissionAuditHistory,
} from "../services/userService";
import { getUserUsage } from "../services/entityUsage";
import { issueInPersonResumeCode, issuePasswordResetToken } from "../services/passwordResetService";
import { adminProcedure, protectedProcedure, router, selfServiceProcedure, usersAdminProcedure } from "../trpc";

// تحفظ tuple الـenum أنواع RoleKey الحرفية ⇒ z.infer ينتج RoleKey لا string ⇒ يُغني عن as any.
const ROLE = z.enum(ALL_ROLES as [RoleKey, ...RoleKey[]]);
export const VALID_MODULE_KEYS = new Set<string>(ALL_PERMISSION_MODULE_KEYS);
export const ACCESS = z.enum(["FULL", "READ", "NONE"]);
export const PERM_OVERRIDE = z
  .record(z.string(), ACCESS)
  .superRefine((val, ctx) => {
    if (!val) return;
    for (const key of Object.keys(val)) {
      if (!VALID_MODULE_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `مفتاح وحدة غير مصرّح به في permissionsOverride: ${key}`,
          path: [key],
        });
      }
    }
  })
  .nullish();

export const permOverrideSchema = PERM_OVERRIDE;

// معرّفا الدخول. عند الإنشاء: الواجهة ترسل undefined للحقل الفارغ (مع اشتراط أحدهما عبر refine).
// عند التعديل: "" ⇒ مسح المعرّف صراحةً (الخدمة تضمن بقاء معرّف واحد على الأقل)، وغيابه ⇒ بلا تغيير.
// صيغة اسم المستخدم تُفحَص في الخدمة (رسالة عربية واضحة) — هنا الطول والاختيارية فقط.
const emailCreate = z.string().email().max(320).optional();
const usernameCreate = z.string().max(USERNAME_MAX_LEN).optional();
const emailUpdate = z.union([z.string().email().max(320), z.literal("")]).optional();
const usernameUpdate = z.union([z.string().max(USERNAME_MAX_LEN), z.literal("")]).optional();
const NEED_IDENTIFIER = "أدخل بريداً إلكترونياً أو اسم مستخدم على الأقل.";

export const userRouter = router({
  list: adminProcedure
    .input(
      z.object({
        q: z.string().optional(),
        role: z.string().optional(),
        // فلترة بدورٍ مخصّص بعينه — مدخل «مَن على هذا الدور؟» من شاشة الأدوار (مراجعة ٢٤/٧).
        customRoleId: z.number().int().positive().optional(),
        // فلتر فرع اختياري (شاشة المستخدمين) — عرضيّ بحت: الإجراء أصلاً adminProcedure بلا عزل
        // فروع، فلا حارس صلاحية هنا (أدمن يرى كل الفروع أساساً).
        branchId: z.number().int().positive().optional(),
        includeInactive: z.boolean().default(false),
        limit: z.number().int().positive().max(500).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional()
    )
    .query(async ({ input }) => {
      // النمط نفسه في auditRouter.ts: بلا الـcast يُضيّق TS نوع الاتحاد `i` إلى `{}` (فارغ من كل
      // الحقول) عند مطابقة الفرع الافتراضي بدل الشكل الكامل الاختياري ⇒ خطأ نوع على كل خاصية أدناه.
      const i = input ?? ({} as NonNullable<typeof input>);
      return listUsers(i);
    }),

  get: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .query(({ input }) => getUser(input.userId)),

  /** الأثر الفعليّ لحساب (طبقة الشفافية ش١): الصلاحيات المحلولة + مصدر كل قيمة + القسم الفعليّ —
   *  يجيب المالك «ماذا سيرى/يفعل هذا الحساب ولماذا؟». قراءة بحتة، adminProcedure. */
  effectivePermissions: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .query(({ input }) => getEffectivePermissions(input.userId)),

  /** فحص توفّر البريد لحظياً (onBlur في الواجهة). */
  checkEmail: adminProcedure
    .input(z.object({ email: z.string().email(), excludeUserId: z.number().int().positive().optional() }))
    .query(({ input }) => checkEmailAvailable(input.email, input.excludeUserId)),

  /** فحص توفّر اسم المستخدم لحظياً (onBlur في الواجهة). */
  checkUsername: adminProcedure
    .input(z.object({ username: z.string().max(USERNAME_MAX_LEN), excludeUserId: z.number().int().positive().optional() }))
    .query(({ input }) => checkUsernameAvailable(input.username, input.excludeUserId)),

  /** يقترح اسم مستخدم متاحاً مشتقّاً من الاسم (يضمن التفرّد خادمياً). */
  suggestUsername: adminProcedure
    .input(z.object({ name: z.string().min(1).max(255) }))
    .query(({ input }) => suggestUsername(input.name).then((username) => ({ username }))),

  /** توليد كلمة مرور قوية من الخادم (أكثر أماناً من العميل). */
  generatePassword: adminProcedure
    .query(() => ({ password: generateStrongPassword() })),

  create: adminProcedure
    .input(
      z
        .object({
          email: emailCreate,
          username: usernameCreate,
          password: z
          .string()
          .min(PASSWORD_MIN_LEN, PASSWORD_POLICY_MSG)
          .max(128)
          .regex(PASSWORD_REGEX, PASSWORD_POLICY_MSG),
          name: z.string().min(1).max(255),
          role: ROLE.default("cashier"),
          customRoleId: z.number().int().positive().nullish(),
          branchId: z.number().int().positive().nullish(),
          phone: z.string().max(20).nullish(),
          jobTitle: z.string().max(120).nullish(),
          hiredAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          permissionsOverride: PERM_OVERRIDE,
          atomicPermissions: atomicPermissionsMapSchema.nullish(),
          operationalCaps: operationalCapsSchema.nullish(),
          operationPolicy: operationPolicySchema.nullish(),
          mustChangePassword: z.boolean().default(true),
          accessExpiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          linkEmployeeId: z.number().int().positive().nullish(),
        })
        .refine((d) => !!(d.email || d.username), { message: NEED_IDENTIFIER, path: ["username"] }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await createUser(input, { userId: ctx.user.id, branchId: ctx.user.branchId, role: ctx.user.role });
      await logAudit(ctx, {
        action: "user.create",
        entityType: "user",
        entityId: res.userId,
        newValue: {
          email: input.email ?? null,
          username: input.username ?? null,
          role: input.role,
          branchId: input.branchId ?? null,
          atomicPermissions: input.atomicPermissions ?? null,
          operationalCaps: input.operationalCaps ?? null,
          operationPolicyRevision: res.operationPolicyRevision,
          mustChangePassword: input.mustChangePassword,
        },
      });
      return res;
    }),

  update: adminProcedure
    .input(
      z.object({
        userId: z.number().int().positive(),
        name: z.string().min(1).max(255).optional(),
        email: emailUpdate,
        username: usernameUpdate,
        role: ROLE.optional(),
        customRoleId: z.number().int().positive().nullable().optional(),
        branchId: z.number().int().positive().nullish(),
        phone: z.string().max(20).nullish(),
        jobTitle: z.string().max(120).nullish(),
        hiredAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        isOwner: z.boolean().optional(),
        permissionsOverride: PERM_OVERRIDE,
        atomicPermissions: atomicPermissionsMapSchema.nullish(),
        operationalCaps: operationalCapsSchema.nullish(),
        operationPolicy: operationPolicySchema.nullish(),
        expectedOperationPolicyRevision: z
          .number()
          .int()
          .nonnegative()
          .optional(),
        accessExpiryDate: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal("")]).nullish(),
        linkEmployeeId: z.number().int().positive().nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // M (تدقيق ٢٣/٦/٢٦): سجلّ user.update كان newValue فقط — بلا oldValue ولا permissionsOverride.
      // ترقية مستخدم لدور أعلى أو منحه FULL على وحدة عبر override يَمرّ بلا أَثَر فروقات. الآن نَلتقط
      // قبل/بعد كاملاً (مع override) ⇒ تَدقيق فعلي للأذونات.
      const before = await getUser(input.userId);
      const res = await updateUser(input, { userId: ctx.user.id, branchId: ctx.user.branchId, role: ctx.user.role, isOwner: !!(ctx.user as any).isOwner });
      await logAudit(ctx, {
        action: "user.update",
        entityType: "user",
        entityId: input.userId,
        oldValue: before
          ? {
              name: before.name,
              email: before.email,
              username: (before as { username?: string | null }).username ?? null,
              role: before.role,
              branchId: before.branchId,
              customRoleId: (before as { customRoleId?: number | null }).customRoleId ?? null,
              isOwner: !!(before as { isOwner?: boolean }).isOwner,
              permissionsOverride: (before as { permissionsOverride?: unknown }).permissionsOverride ?? null,
              atomicPermissions: (before as { atomicPermissions?: unknown }).atomicPermissions ?? null,
              operationalCaps: (before as { operationalCaps?: unknown }).operationalCaps ?? null,
              operationPolicyRevision: before.operationPolicyRevision,
            }
          : null,
        newValue: {
          name: input.name,
          email: input.email,
          username: input.username,
          role: input.role,
          branchId: input.branchId,
          customRoleId: input.customRoleId,
          isOwner: input.isOwner,
          permissionsOverride: input.permissionsOverride,
          atomicPermissions: input.atomicPermissions,
          operationalCaps: input.operationalCaps,
          operationPolicyRevision: res.operationPolicyRevision,
        },
      });
      return res;
    }),

  /** ملخّص ارتباطات المستخدم (لعرض النشاط + سبب منع الحذف + بيانات الكود عند المسح). */
  usage: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .query(({ input }) => getUserUsage(input.userId)),

  /** حذف نهائي — للنظيف فقط (يرمي رسالة عربية مفصّلة إن وُجد ارتباط). */
  delete: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await deleteUser(input.userId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role, isOwner: ctx.user.isOwner === true });
      await logAudit(ctx, { action: "user.delete", entityType: "user", entityId: input.userId });
      return res;
    }),

  setActive: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const res = await setUserActive(input.userId, input.isActive, {
        userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role, isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: input.isActive ? "user.activate" : "user.deactivate",
        entityType: "user",
        entityId: input.userId,
        newValue: { isActive: input.isActive },
      });
      return res;
    }),

  /** قائمة موظفي الموارد البشرية غير المرتبطين بحساب مستخدم (للربط الاختياري عند إنشاء أو تعديل حساب). */
  unlinkedEmployees: usersAdminProcedure
    .input(z.object({ includeEmployeeId: z.number().int().positive().nullish() }).optional())
    .query(({ input }) =>
      listUnlinkedEmployeesForUserAccount({ includeEmployeeId: input?.includeEmployeeId ?? null }),
    ),

  /** تعيين كلمة مرور مباشرة للمستخدم من قبل المالك أو مدير النظام (يُمنع أثناء وجود وردية مفتوحة). */
  setPasswordDirect: usersAdminProcedure
    .input(
      z.object({
        userId: z.number().int().positive(),
        newPassword: z
          .string()
          .min(PASSWORD_MIN_LEN, PASSWORD_POLICY_MSG)
          .max(128)
          .regex(PASSWORD_REGEX, PASSWORD_POLICY_MSG),
        mustChangePassword: z.boolean().default(true),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await setUserPasswordDirect(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.setPasswordDirect",
        entityType: "user",
        entityId: input.userId,
        newValue: { mustChangePassword: input.mustChangePassword },
      });
      return res;
    }),

  /** إصدار رمز استئناف حضوري (6 أرقام - 10 دقائق) لكاشير يحمل وردية مفتوحة ونسي كلمة مروره. */
  issueInPersonResumeCode: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await issueInPersonResumeCode(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.issueInPersonResumeCode",
        entityType: "user",
        entityId: input.userId,
        newValue: { expiresAt: result.expiresAt },
      });
      return result;
    }),

  /** فك القفل المؤقت عن حساب مقفل بسبب تكرار محاولات الدخول الخاطئة بنقرة واحدة. */
  unlockLockout: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await unlockTemporarilyLockedUser(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.unlockLockout",
        entityType: "user",
        entityId: input.userId,
      });
      return res;
    }),

  /** تمديد مهلة كلمة المرور المؤقتة المنتهية لمدة 72 ساعة إضافية بنقرة واحدة. */
  extendTempPassword: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await extendUserTempPasswordExpiry(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.extendTempPassword",
        entityType: "user",
        entityId: input.userId,
        newValue: { expiresAt: res.expiresAt },
      });
      return res;
    }),

  /** سجل تدقيق تغييرات الصلاحيات والأمان لهذا الحساب. */
  permissionAuditHistory: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .query(({ input }) => listUserPermissionAuditHistory(input.userId)),

  /** يصدر رمزاً أحادي الاستخدام يُعرض للأدمن مرّة واحدة؛ الأدمن لا يختار كلمة المستخدم. */
  issuePasswordResetToken: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await issuePasswordResetToken(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.issuePasswordResetToken",
        entityType: "user",
        entityId: input.userId,
        newValue: { expiresAt: result.expiresAt },
      });
      return result;
    }),

  /** مسار إنقاذ 2FA: تصفير المصادقة الثنائية لمستخدم فقد هاتفه ورموز استرداده معاً —
   *  للأدمن فقط، مع إبطال كل جلساته احتياطاً (إن كان الهاتف مسروقاً فجلساته معه). */
  resetTwoFactor: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      return resetUserTwoFactor(
        input.userId,
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role, isOwner: ctx.user.isOwner === true },
        ctx,
      );
    }),

  /** إبطال كل جلسات مستخدم فوراً بلا تغيير كلمة مروره (جهاز مفقود/موظف مطرود). */
  revokeSessions: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await revokeUserSessions(input.userId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role, isOwner: ctx.user.isOwner === true });
      await logAudit(ctx, {
        action: "user.revokeSessions",
        entityType: "user",
        entityId: input.userId,
        newValue: { revokedAt: res.revokedAt },
      });
      return res;
    }),

  /** يسرد جلسات مستخدمٍ الفعّالة (جهاز/IP/آخر نشاط) — تُمكِّن شاشة تعديل المستخدم من
   *  عرض/إبطال جهازٍ واحدٍ بعينه، مكمِّلاً لـrevokeSessions أعلاه (الإبطال الجماعي). */
  sessions: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listUserSessions(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      }),
    ),

  /** يُبطل جهازاً واحداً بعينه من جلسات مستخدمٍ آخر (بدل إبطال كل أجهزته). */
  revokeSession: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), sessionId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      await revokeUserSessionRow(input.sessionId, input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.revokeSession",
        entityType: "userSession",
        entityId: input.sessionId,
        newValue: { userId: input.userId },
      });
      return { success: true };
    }),

  /** تعيين رمز PIN سريع للمدير/المسؤول بواسطة الأدمن */
  setPin: usersAdminProcedure
    .input(
      z.object({
        userId: z.number().int().positive(),
        pin: z.string().regex(/^\d{4,8}$/, "رمز PIN يجب أن يتكون من 4 إلى 8 أرقام"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await setUserPin(input.userId, input.pin, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.setPin",
        entityType: "user",
        entityId: input.userId,
      });
      return res;
    }),

  /** مسح رمز PIN للمستخدم بواسطة الأدمن */
  clearPin: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await clearUserPin(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.clearPin",
        entityType: "user",
        entityId: input.userId,
      });
      return res;
    }),

  /** توليد باركود شارة جديد للمدير/المسؤول بواسطة الأدمن */
  generateBadgeBarcode: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await generateUserBadgeBarcode(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.generateBadgeBarcode",
        entityType: "user",
        entityId: input.userId,
        newValue: { issued: true },
      });
      return res;
    }),

  /** مسح باركود الشارة بواسطة الأدمن */
  clearBadgeBarcode: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await clearUserBadgeBarcode(input.userId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
      await logAudit(ctx, {
        action: "user.clearBadgeBarcode",
        entityType: "user",
        entityId: input.userId,
      });
      return res;
    }),

  /** تغيير رمز PIN بواسطة المستخدم نفسه (من شاشة «حسابي») */
  changeMyPin: selfServiceProcedure
    .input(
      z.object({
        pin: z.string().regex(/^\d{4,8}$/, "رمز PIN يجب أن يتكون من 4 إلى 8 أرقام"),
        currentPassword: z.string().min(1, "كلمة المرور الحالية مطلوبة للتأكيد").max(128),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await changeMyPin(ctx.user.id, input.pin, input.currentPassword);
      await logAudit(ctx, {
        action: "user.changeMyPin",
        entityType: "user",
        entityId: ctx.user.id,
      });
      return res;
    }),

  /** توليد باركود الشارة ذاتياً للمدير/المسؤول (من شاشة «حسابي») */
  generateMyBadgeBarcode: selfServiceProcedure
    .input(z.object({ currentPassword: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const res = await generateMyBadgeBarcode(ctx.user.id, input.currentPassword);
      await logAudit(ctx, {
        action: "user.generateMyBadgeBarcode",
        entityType: "user",
        entityId: ctx.user.id,
        newValue: { issued: true },
      });
      return res;
    }),

  clearMyBadgeBarcode: selfServiceProcedure
    .input(z.object({ currentPassword: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const res = await clearMyBadgeBarcode(ctx.user.id, input.currentPassword);
      await logAudit(ctx, {
        action: "user.clearMyBadgeBarcode",
        entityType: "user",
        entityId: ctx.user.id,
      });
      return res;
    }),
});
