/* ============================================================================
 * موجّه tRPC للموظفين — وحدة الموارد البشرية (server/routers/employeeRouter.ts)
 * القراءة بصلاحية hr/READ والكتابة بـ hr/FULL (requireModule). كل كتابة تُدقَّق.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isSafeAttachmentUrl } from "@shared/attachmentUrl";
import { EMPLOYMENT_STATUS_KEYS, PAY_TYPE_KEYS } from "@shared/hr";
import {
  NOT_ADMIN_ERR_MSG,
  PASSWORD_MIN_LEN,
  PASSWORD_POLICY_MSG,
  PASSWORD_REGEX,
  USERNAME_MAX_LEN,
} from "@shared/const";
import { ALL_ROLES, type RoleKey } from "@shared/permissions";
import { operationPolicySchema } from "@shared/operationPermissions";
import { logAudit } from "../services/auditService";
import { logger } from "../logger";
import * as svc from "../services/employeeService";
import { getEmployeeClearance } from "../services/hr/offboarding";
import type { CreateUserInput } from "../services/userService";
import { getEmployeeUsage } from "../services/entityUsage";
import { adminProcedure, protectedProcedure, requireModule, router, salesOrReceptionCashierProcedure } from "../trpc";
import { isDupEntry, toArabicMessage } from "@shared/errorMap.ar";
import { companyBranchScope, resolveTargetBranch } from "../services/companyBranchScope"; import { assertOperationAuthorized } from "../operationAuthorization"; import { healAndRefoldMonthAttendance } from "../services/attendanceService"; import { baghdadToday } from "../services/businessDay";

const hrRead = protectedProcedure.use(requireModule("hr", "READ"));
const hrWrite = protectedProcedure.use(requireModule("hr", "FULL"));

// —— مخطّطات حساب النظام (مطابقة لمدخل userRouter.create) ——
const ROLE = z.enum(ALL_ROLES as [RoleKey, ...RoleKey[]]);
const ACCESS = z.enum(["FULL", "READ", "NONE"]);
const PERM_OVERRIDE = z.record(z.string(), ACCESS).nullish();

/** حقول إنشاء حساب جديد (يُعاد استخدامها في createWithAccount و createAccountFor). */
const newAccountShape = {
  email: z.string().email().max(320).optional(),
  username: z.string().max(USERNAME_MAX_LEN).optional(),
  password: z.string().min(PASSWORD_MIN_LEN, PASSWORD_POLICY_MSG).max(128).regex(PASSWORD_REGEX, PASSWORD_POLICY_MSG),
  name: z.string().min(1).max(255),
  role: ROLE.default("cashier"),
  customRoleId: z.number().int().positive().nullish(),
  branchId: z.number().int().positive().nullish(),
  permissionsOverride: PERM_OVERRIDE,
  operationPolicy: operationPolicySchema.nullish(),
  mustChangePassword: z.boolean().default(true),
} as const;

/** اشتراط معرّف دخول واحد على الأقل تُنفّذه الخدمة (createUserTx) برسالة عربية واضحة. */
const accountInput = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({ mode: z.literal("new"), ...newAccountShape }),
  z.object({ mode: z.literal("link"), userId: z.number().int().positive() }),
]);

/** يبني actor الموحّد من سياق الطلب. */
function toActor(ctx: { user: { id: number; branchId: number | null; role: string; isOwner?: boolean } }): import("../services/tx").MaybeScopedActor {
  return { userId: ctx.user.id, branchId: ctx.user.branchId, role: ctx.user.role, isOwner: ctx.user.isOwner };
}

const moneyStrOpt = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "قيمة مالية غير صالحة").optional();
const educationItem = z.object({
  degree: z.string().trim().min(1),
  major: z.string().trim().optional(),
  school: z.string().trim().optional(),
  year: z.number().int().optional(),
  gpa: z.string().trim().optional(),
});

const employeeInput = z.object({
  firstName: z.string().trim().min(1, "الاسم الأول مطلوب").max(100),
  fatherName: z.string().trim().max(100).optional(),
  grandfatherName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().min(1, "اللقب مطلوب").max(100),
  position: z.string().trim().max(100).optional(),
  department: z.string().trim().max(100).optional(),
  branchId: z.number().int().positive().nullish(),
  managerId: z.number().int().positive().nullish(), applicantId: z.number().int().positive().nullish(),
  payType: z.enum(PAY_TYPE_KEYS).default("monthly"),
  preferredPayoutMethod: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]).optional(),
  salary: moneyStrOpt,
  allowances: moneyStrOpt,
  dayRates: z.record(z.string(), z.number()).nullish(),
  /** جدول دوامه الأسبوعيّ: ساعات كل يوم، وصفرٌ = راحة (0139). null = الافتراضي العامّ. */
  workSchedule: z
    .record(z.string(), z.object({ hours: z.number().min(0).max(24), rate: z.number().min(0).nullish(), start: z.string().regex(/^\d{1,2}:\d{2}$/).nullish(), startTime: z.string().regex(/^\d{1,2}:\d{2}$/).nullish() }))
    .nullish(),
  /** إعفاءٌ من الحضور — راتبٌ ثابت (0141). للمُلّاك ولمن لا جهاز بصمة له. */
  attendanceExempt: z.boolean().optional(),
  hireDate: z.string().optional(),
  gender: z.string().trim().max(10).optional(),
  birthDate: z.string().optional(),
  maritalStatus: z.string().trim().max(20).optional(),
  nationality: z.string().trim().max(50).optional(),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().max(100).optional(),
  governorate: z.string().trim().max(80).optional(),
  district: z.string().trim().max(120).optional(),
  addressLandmark: z.string().trim().max(255).optional(),
  nationalId: z.string().trim().max(40).optional(),
  emergencyContactName: z.string().trim().max(150).optional(),
  emergencyContactPhone: z.string().trim().max(20).optional(),
  colorTag: z.string().trim().max(20).optional(),
  photoUrl: z.string().max(1_500_000).optional().refine(
    (v) => isSafeAttachmentUrl(v),
    "رابط الصورة غير آمن أو بصيغة غير مدعومة.",
  ),
  education: z.array(educationItem).nullish(),
  annualLeaveBalance: z.number().finite().min(0).max(9999999.99).multipleOf(0.01).nullish(),
  sickLeaveBalance: z.number().finite().min(0).max(9999999.99).multipleOf(0.01).nullish(),
  confirmDuplicateName: z.boolean().optional(),
});

export const employeeRouter = router({
  /**
   * تصفية خروج الموظّف — تجميعٌ للقراءة فقط عبر ستّ وحدات (وردية/عهدة/سلفة/عمولة/توصيل/جلسات).
   * `hr/READ` كافٍ: لا يكشف إلا ما تكشفه شاشات تلك الوحدات لمن يملك صلاحيتها، ولا يكتب شيئاً.
   */
  clearance: hrRead
    .input(z.object({ employeeId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      try {
        return await getEmployeeClearance(input.employeeId, companyBranchScope(ctx.user));
      } catch (error) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: error instanceof Error ? error.message : "تعذّر جلب تصفية الموظّف",
        });
      }
    }),

  list: hrRead
    .input(
      z
        .object({
          q: z.string().optional(),
          department: z.string().optional(),
          branchId: z.number().int().positive().optional(),
          status: z.enum(EMPLOYMENT_STATUS_KEYS).optional(),
          // طريقة الأجر — تُغذّي منتقيات مقصورة على الساعيّ/الشهريّ (مثلاً نموذج الحضور اليدويّ).
          payType: z.enum(PAY_TYPE_KEYS).optional(),
          includeInactive: z.boolean().optional(),
          limit: z.number().int().positive().max(500).optional(),
          offset: z.number().int().min(0).optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      const scope = companyBranchScope(ctx.user);
      const branchId = resolveTargetBranch(scope, input?.branchId, { required: false });
      return svc.listEmployees(branchId == null ? input : { ...input, branchId }, scope);
    }),

  get: hrRead.input(z.object({ id: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const e = await svc.getEmployee(input.id, companyBranchScope(ctx.user));
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "الموظف غير موجود" });
    return e;
  }),

  formOptions: hrRead.query(({ ctx }) => svc.formOptions(companyBranchScope(ctx.user))),

  checkDuplicate: hrRead
    .input(
      z.object({
        firstName: z.string().trim().max(100).optional(),
        fatherName: z.string().trim().max(100).optional(),
        grandfatherName: z.string().trim().max(100).optional(),
        lastName: z.string().trim().max(100).optional(),
        phone: z.string().trim().max(25).optional(),
        excludeId: z.number().int().positive().optional(),
      }),
    )
    .query(({ input, ctx }) =>
      svc.checkEmployeeDuplicate(input, undefined, companyBranchScope(ctx.user)),
    ),

  posSalesReps: salesOrReceptionCashierProcedure.query(({ ctx }) =>
    svc.listPosSalesRepresentatives(companyBranchScope(ctx.user)),
  ),

  create: hrWrite.input(employeeInput).mutation(async ({ input, ctx }) => {
    try {
      if (input.applicantId != null) assertOperationAuthorized(ctx.user, "recruitment.updateStage"); const scope = companyBranchScope(ctx.user);
      const branchId = resolveTargetBranch(scope, input.branchId, { required: false });
      const e = await svc.createEmployee({ ...input, branchId } as svc.EmployeeInput, scope);
      await logAudit(ctx, { action: "employee.create", entityType: "employee", entityId: e?.id, newValue: { name: e?.fullName, department: input.department ?? null, ...(input.applicantId != null ? { applicantId: input.applicantId } : {}) } }); if (input.applicantId != null) await logAudit(ctx, { action: "recruitment.updateStage", entityType: "jobApplicant", entityId: input.applicantId, newValue: { stage: "accepted", convertedEmployeeId: e?.id ?? null } });
      return e;
    } catch (err: any) {
      // كانت الرسالة تدّعي «البريد الإلكتروني مستخدم» لأي تكرار — حتى لو كان التصادم فعلياً
      // على الرقم الوطني (uq_employee_national_id) ⇒ تضليل. المفكّك المركزي يسمّي الحقل الحقيقي.
      if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: toArabicMessage({ cause: err }), cause: err });
      throw err;
    }
  }),

  /**
   * إنشاء موظف مع (اختياراً) حساب نظام مرتبط — ذرّياً. أوضاع: none/new/link.
   * الإنشاء/الربط (mode ≠ none) **محصور بـ admin** (منع تصعيد الامتياز)؛ القاعدة hr/FULL تكفي لـ none.
   */
  createWithAccount: hrWrite
    .input(employeeInput.extend({ account: accountInput.default({ mode: "none" }) }))
    .mutation(async ({ input, ctx }) => {
      const { account, ...emp } = input;
      if (account.mode !== "none" && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
      }
      try {
        if (emp.applicantId != null) assertOperationAuthorized(ctx.user, "recruitment.updateStage"); const scope = companyBranchScope(ctx.user);
        const branchId = resolveTargetBranch(scope, emp.branchId, { required: false });
        if (emp.managerId != null) await svc.assertEmployeeInScope(emp.managerId, scope);
        let spec: svc.AccountSpec;
        if (account.mode === "new") {
          const { mode, ...u } = account;
          spec = { mode: "new", user: u as CreateUserInput };
        } else {
          spec = account;
        }
        const { employeeId, userId } = await svc.createEmployeeWithAccount({ ...emp, branchId } as svc.EmployeeInput, spec, toActor(ctx), scope);
        const e = await svc.getEmployee(employeeId, scope);
        if (account.mode === "new") {
          await logAudit(ctx, { action: "user.create", entityType: "user", entityId: userId, newValue: { email: account.email ?? null, username: account.username ?? null, role: account.role } });
        }
        await logAudit(ctx, { action: "employee.create", entityType: "employee", entityId: employeeId, newValue: { name: e?.fullName, accountMode: account.mode, linkedUserId: userId, ...(emp.applicantId != null ? { applicantId: emp.applicantId } : {}) } }); if (emp.applicantId != null) await logAudit(ctx, { action: "recruitment.updateStage", entityType: "jobApplicant", entityId: emp.applicantId, newValue: { stage: "accepted", convertedEmployeeId: employeeId } });
        if (account.mode === "link") {
          await logAudit(ctx, { action: "employee.linkAccount", entityType: "employee", entityId: employeeId, newValue: { userId } });
        }
        const credentials = account.mode === "new"
          ? { userId, email: account.email ?? null, username: account.username ?? null, password: account.password, role: account.role, customRoleId: account.customRoleId ?? null, mustChangePassword: account.mustChangePassword }
          : null;
        return { employee: e, credentials };
      } catch (err: any) {
        // المفكّك المركزي يسمّي الحقل المتصادم فعلاً (بريد/رقم وطني/ربط حساب) بدل افتراض البريد.
        if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: toArabicMessage({ cause: err }), cause: err });
        throw err;
      }
    }),

  /** ربط حساب قائم بموظف قائم (وضع التعديل) — admin فقط. */
  linkAccount: adminProcedure
    .input(z.object({ employeeId: z.number().int().positive(), userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const e = await svc.linkEmployeeAccount(input.employeeId, input.userId);
      await logAudit(ctx, { action: "employee.linkAccount", entityType: "employee", entityId: input.employeeId, newValue: { userId: input.userId } });
      return e;
    }),

  /** فكّ ربط الحساب عن الموظف (يفصل فقط، لا يحذف المستخدم) — admin فقط. */
  unlinkAccount: adminProcedure
    .input(z.object({ employeeId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const e = await svc.unlinkEmployeeAccount(input.employeeId);
      await logAudit(ctx, { action: "employee.unlinkAccount", entityType: "employee", entityId: input.employeeId });
      return e;
    }),

  /** إنشاء حساب نظام جديد لموظف قائم وربطه — ذرّياً (وضع التعديل) — admin فقط. */
  createAccountFor: adminProcedure
    .input(z.object({ employeeId: z.number().int().positive(), ...newAccountShape }))
    .mutation(async ({ input, ctx }) => {
      const { employeeId, ...u } = input;
      try {
        const { employee, userId } = await svc.createAccountForEmployee(employeeId, u as CreateUserInput, toActor(ctx));
        await logAudit(ctx, { action: "user.create", entityType: "user", entityId: userId, newValue: { email: input.email ?? null, username: input.username ?? null, role: input.role } });
        await logAudit(ctx, { action: "employee.linkAccount", entityType: "employee", entityId: employeeId, newValue: { userId } });
        const credentials = { userId, email: input.email ?? null, username: input.username ?? null, password: input.password, role: input.role, customRoleId: input.customRoleId ?? null, mustChangePassword: input.mustChangePassword };
        return { employee, credentials };
      } catch (err: any) {
        // المفكّك المركزي يسمّي الحقل المتصادم فعلاً (بريد/رقم وطني/ربط حساب) بدل افتراض البريد.
        if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: toArabicMessage({ cause: err }), cause: err });
        throw err;
      }
    }),

  /** الحسابات القابلة للربط (نشطة وغير مرتبطة) — admin فقط. */
  linkableUsers: adminProcedure
    .input(z.object({ q: z.string().optional(), limit: z.number().int().positive().max(50).optional(), employeeId: z.number().int().positive().optional() }))
    .query(({ input }) => svc.listLinkableUsers(input)),

  update: hrWrite
    .input(employeeInput.extend({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const { id, ...rest } = input;
      try {
        const scope = companyBranchScope(ctx.user);
        await svc.assertEmployeeInScope(id, scope);
        const branchId = resolveTargetBranch(scope, rest.branchId, { required: false });
        const e = await svc.updateEmployee(
          id,
          { ...rest, branchId } as svc.EmployeeInput,
          { userId: ctx.user.id, role: ctx.user.role, isOwner: ctx.user.isOwner === true },
          scope,
        );
        // تغيير الأجر يُسجَّل ببصمته كاملةً (قبل/بعد) لا بالاسم وحده — وإلا صار تغييرُ أجرٍ
        // بلا أثر. والبصمة تشمل الجدول والأسعار لا الراتب وحده (وهي مسارات أجرٍ حقيقية).
        await logAudit(ctx, {
          action: "employee.update",
          entityType: "employee",
          entityId: id,
          oldValue: e.wageChange ? e.wageChange.from : undefined,
          newValue: e.wageChange
            ? { name: e.fullName, wageFields: e.wageChange.fields, wage: e.wageChange.to }
            : { name: e.fullName },
        });
        let attendanceRepriceWarning = false;
        if (e.wageChange) {
          try {
            await healAndRefoldMonthAttendance(baghdadToday().slice(0, 7), {
              employeeId: id,
              scopedBranchId: scope.branchId,
            });
          } catch (repriceErr) {
            attendanceRepriceWarning = true;
            logger.warn(
              { err: repriceErr, employeeId: id, branchId: scope.branchId },
              "employee.update: تعذّر إعادة تسعير حضور الشهر الحالي بعد تغيير الأجر",
            );
          }
        }
        return attendanceRepriceWarning ? { ...e, attendanceRepriceWarning: true as const } : e;
      } catch (err: any) {
        // المفكّك المركزي يسمّي الحقل المتصادم فعلاً (بريد/رقم وطني/ربط حساب) بدل افتراض البريد.
        if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: toArabicMessage({ cause: err }), cause: err });
        throw err;
      }
    }),

  setStatus: hrWrite
    .input(
      z.object({
        id: z.number().int().positive(),
        status: z.enum(EMPLOYMENT_STATUS_KEYS),
        terminationDate: z.string().optional(),
        terminationReason: z.string().trim().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (input.status === "terminated") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "استخدم مسار إنهاء الخدمة الرسمي لإنهاء خدمة الموظف.",
        });
      }
      const scope = companyBranchScope(ctx.user);
      const e = await svc.setEmploymentStatus(input.id, input.status, {
        terminationDate: input.terminationDate,
        terminationReason: input.terminationReason,
        actorUserId: ctx.user.id,
        actorRole: ctx.user.role,
        actorIsOwner: ctx.user.isOwner === true,
      }, scope);
      await logAudit(ctx, {
        action: "employee.setStatus",
        entityType: "employee",
        entityId: input.id,
        // الأثران الجانبيان للفصل يُسجَّلان صراحةً: تعطيلُ حسابٍ وتحريرُ ربطِ جهازٍ فعلان
        // أمنيّان يجب أن يظهرا في التدقيق لا أن يُستنتَجا.
        oldValue: {
          status: e.priorStatus,
          terminationDate: e.priorTerminationDate,
          terminationReason: e.priorTerminationReason,
        },
        newValue: {
          status: input.status,
          userDisabled: e.userDisabled,
          userReactivated: e.userReactivated,
          deviceLinksReleased: e.deviceLinksReleased,
          deviceLinksRestored: e.deviceLinksRestored,
        },
      });
      return e;
    }),

  /** ملخّص ارتباطات الموظف (نشاط + سبب منع الحذف + بيانات الكود عند المسح). */
  usage: hrRead.input(z.object({ id: z.number().int().positive() })).query(async ({ input, ctx }) => {
    await svc.assertEmployeeInScope(input.id, companyBranchScope(ctx.user));
    return getEmployeeUsage(input.id);
  }),

  /** حذف نهائي — للنظيف فقط (يُمنع مع رسالة عربية إن وُجد ارتباط). */
  delete: hrWrite
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await svc.deleteEmployee(input.id, companyBranchScope(ctx.user), ctx.user);
      await logAudit(ctx, { action: "employee.delete", entityType: "employee", entityId: input.id, ...(res.unlinkedApplicantIds?.length ? { newValue: { unlinkedApplicantIds: res.unlinkedApplicantIds } } : {}) }); for (const applicantId of res.unlinkedApplicantIds ?? []) await logAudit(ctx, { action: "recruitment.updateStage", entityType: "jobApplicant", entityId: applicantId, newValue: { convertedEmployeeId: null, deletedEmployeeId: input.id } });
      return res;
    }),
});
