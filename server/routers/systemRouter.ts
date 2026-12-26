// راوتر النظام: معلومات + إدارة النسخ/الاستعادة/التصفير داخل النظام (للمدير فقط).
// العمليات المدمّرة (restore/reset) محصّنة: adminProcedure + إعادة كلمة مرور المدير + رمز تأكيد
// (اسم القاعدة) + نسخة أمان تلقائية (داخل السكربتات) + تدقيق. CSRF مغطّى عبر csrfGuard على /api/trpc.
import { count, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { adminProcedure, companyProfileReadProcedure, ownerProcedure, protectedProcedure, publicProcedure, router, settingsAdminProcedure } from "../trpc";
import type { TrpcContext } from "../context";
import { getDb } from "../db";
import { branches, users, products, customers, invoices } from "../../drizzle/schema";
import { verifyPassword } from "../auth/password";
import { invalidateAuthSessionCache } from "../auth/sessionCacheHooks";
import { appErrorMessage } from "../../shared/errors";
import {
  clearAccountAuthenticationFailures,
  isAccountAuthenticationLocked,
  recordAccountAuthenticationFailure,
} from "../services/accountAuthenticationLockout";
import { logAudit } from "../services/auditService";
import { getConfiguredTarget, describeTarget } from "../services/printService";
import * as maint from "../services/maintenanceService";
import { getTaxSettings, updateTaxSettings } from "../services/taxSettingsService";
import { getOpeningMode, getOpeningProgress, updateOpeningMode } from "../services/openingModeService";
import { getCompanyProfile, updateCompanyProfile } from "../services/companyProfileService";
import {
  getPrintDesignConfig,
  getPrintDesignHistory,
  printDesignConfigZod,
  rollbackPrintDesignConfig,
  savePrintDesignConfig,
} from "../services/printDesignService";
import { ownerProductionRestoreAvailable, startOwnerProductionRestore } from "../services/ownerRestoreService";
import { ownerRestoreConfirmation, ownerRestoreName } from "../../shared/ownerRestore";

/** يتحقّق من كلمة مرور المدير الحالية مع قفل الحساب عند تكرار الإخفاق (دفاع ضد النقر الخاطئ/جلسة مسروقة). */
async function assertPassword(ctx: TrpcContext, password: string) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "كلمة المرور غير صحيحة." });
  }
  const db = getDb();
  const fresh = db
    ? (
        await db
          .select({
            id: users.id,
            passwordHash: users.passwordHash,
            lockedUntil: users.lockedUntil,
          })
          .from(users)
          .where(eq(users.id, ctx.user.id))
          .limit(1)
      )[0]
    : null;
  const subject = fresh ?? ctx.user;
  if (isAccountAuthenticationLocked(subject)) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "تعذّر إتمام التحقق الأمني",
        why: "تم قفل التحقق مؤقتاً بعد محاولات كلمة مرور خاطئة متكررة",
        doThis: "انتظر انقضاء مدة القفل المؤقت ثم أعد المحاولة بكلمة المرور الصحيحة",
      }),
    });
  }
  if (!(await verifyPassword(password, subject.passwordHash))) {
    await recordAccountAuthenticationFailure(ctx.user.id);
    invalidateAuthSessionCache(ctx.user.id);
    await logAudit(ctx, {
      action: "system.password_check_failed",
      entityType: "user",
      entityId: ctx.user.id,
      outcome: "FAILURE",
    });
    throw new TRPCError({ code: "UNAUTHORIZED", message: "كلمة المرور غير صحيحة." });
  }
  await clearAccountAuthenticationFailures(ctx.user.id);
}

/** يتحقّق أن رمز التأكيد يطابق اسم القاعدة بالضبط. */
async function assertConfirm(confirm: string) {
  const db = await maint.currentDbName();
  if (!confirm || confirm.trim() !== db) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `رمز التأكيد يجب أن يطابق اسم القاعدة «${db}».` });
  }
}

function assertOnlineMaintenanceAllowed() {
  const message = maint.getOnlineMaintenanceBlockReason();
  if (message) throw new TRPCError({ code: "FORBIDDEN", message });
}

export const systemRouter = router({
  /** لوحة معلومات النظام (للمدير): القاعدة، الأعداد، النسخ، الطباعة، الجدولة. */
  systemInfo: adminProcedure.query(async () => {
    const db = getDb();
    let counts = { branches: 0, users: 0, products: 0, customers: 0, invoices: 0 };
    if (db) {
      const [b, u, p, c, i] = await Promise.all([
        db.select({ n: count() }).from(branches),
        db.select({ n: count() }).from(users),
        db.select({ n: count() }).from(products),
        db.select({ n: count() }).from(customers),
        db.select({ n: count() }).from(invoices),
      ]);
      counts = { branches: b[0].n, users: u[0].n, products: p[0].n, customers: c[0].n, invoices: i[0].n };
    }
    const target = getConfiguredTarget();
    const dbName = await maint.currentDbName();
    const onlineMaintenanceBlockReason = maint.getOnlineMaintenanceBlockReason();
    return {
      db: { name: dbName, connected: db != null },
      counts,
      backups: await maint.backupsStats(),
      printer: { enabled: target != null, description: describeTarget(target) },
      // Kept for older settings clients. The application does not observe the scheduler.
      schedule: {
        dailyAt: null,
        offsiteConfigured: !!process.env.BACKUP_OFFSITE_DIR?.trim(),
      },
      confirmToken: dbName,
      onlineMaintenanceEnabled: onlineMaintenanceBlockReason === null,
      onlineMaintenanceBlockReason,
    };
  }),

  /** قائمة آخر النسخ الاحتياطية المحلّية (للمدير). */
  listBackups: adminProcedure.query(async ({ ctx }) => ({
    ...(await maint.backupReadiness()),
    ownerProductionRestoreAvailable: ctx.user.isOwner === true && await ownerProductionRestoreAvailable(),
  })),

  /** نسخة احتياطية الآن (تطابق DATABASE_URL). يعيد الملف المُنشأ. */
  backupNow: adminProcedure.mutation(async ({ ctx }) => {
    const created = await maint.runBackup();
    await logAudit(ctx, { action: "system.backup", entityType: "system", entityId: created.name });
    return { ok: true as const, created };
  }),

  /** حذف ملف SQL محلي أو تقاعد/تنظيف سجل النسخة بحواجز أمان صريحة. */
  deleteBackup: adminProcedure
    .input(
      z.object({
        name: z.string().max(180),
        scope: z.enum(["sql", "entry"]).optional(),
        password: z.string().max(256).optional(),
        confirm: z.string().max(180).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const scope = input.scope ?? "sql";
      const hasPassword = typeof input.password === "string" && input.password.length > 0;
      const hasConfirm = typeof input.confirm === "string" && input.confirm.trim().length > 0;
      if (scope === "entry" && hasPassword) {
        await assertPassword(ctx, input.password!);
      }
      if (scope === "entry" && hasConfirm) {
        await assertConfirm(input.confirm!);
      }
      let ok: boolean;
      try {
        ok = await maint.deleteBackup(input.name, {
          scope,
          isOwner: ctx.user.isOwner === true,
          passwordVerified: scope === "entry" && hasPassword,
          confirmVerified: scope === "entry" ? hasConfirm : undefined,
          actorId: ctx.user.id,
        });
      } catch (error) {
        if (error instanceof maint.BackupDeleteGuardError) {
          throw new TRPCError({ code: error.code, message: error.message });
        }
        throw error;
      }
      if (!ok) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذر العثور على النسخة المطلوبة",
            why: "الملف أو السجل المحدد غير موجود في مجلد النسخ الحالي.",
            doThis: "حدث قائمة النسخ الاحتياطية وتحقق من حالة السجل.",
          }),
        });
      }
      await logAudit(ctx, {
        action: scope === "entry" ? "system.backup.purge" : "system.backup.delete",
        entityType: "system",
        entityId: input.name,
      });
      return { ok: true as const, scope };
    }),

  /** استعادة من نسخة خادم (مدمّر): كلمة مرور + رمز تأكيد + نسخة أمان تلقائية. */
  restoreBackup: ownerProcedure
    .input(z.object({ name: z.string(), confirm: z.string(), password: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertOnlineMaintenanceAllowed();
      await assertPassword(ctx, input.password);
      await assertConfirm(input.confirm);
      const releaseLock = await maint.acquireRestoreLock();
      try {
        const abs = await maint.resolveStoredRestoreFile(input.name);
        if (!abs) throw new TRPCError({ code: "NOT_FOUND", message: "النسخة غير موجودة." });
        await logAudit(ctx, { action: "system.restore.begin", entityType: "system", entityId: input.name });
        await maint.runRestore(abs);
        await logAudit(ctx, { action: "system.restore", entityType: "system", entityId: input.name });
      } finally {
        await releaseLock();
      }
      return { ok: true as const, source: input.name };
    }),

  /**
   * يصرّح برفع استعادة لفترة قصيرة بعد إعادة التحقق. الملف نفسه لا يدخل JSON/tRPC؛
   * يُرسل كدفق خام إلى /api/backups/restore-upload كي لا يُحلَّل قبل المصادقة.
   */
  restoreUpload: ownerProcedure
    .input(z.object({
      fileName: z.string(),
      fileSize: z.number().int().positive(),
      confirm: z.string(),
      password: z.string().min(1),
    }))
    .mutation(async ({ ctx, input }) => {
      assertOnlineMaintenanceAllowed();
      if (ctx.sessionId == null) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "أعد تسجيل الدخول قبل إصدار تصريح الاستعادة." });
      }
      await assertPassword(ctx, input.password);
      await assertConfirm(input.confirm);
      const fileName = maint.normalizeRestoreFileName(input.fileName);
      const ticket = await maint.issueRestoreUploadTicket({
        userId: ctx.user.id,
        sessionId: ctx.sessionId,
        dbName: await maint.currentDbName(),
        fileName,
        fileSize: input.fileSize,
      });
      return { ok: true as const, ticket, uploadUrl: "/api/backups/restore-upload" };
    }),

  /** تصفير «نظام فارغ» (مدمّر جداً): كلمة مرور + رمز تأكيد + نسخة أمان تلقائية. */
  resetSystem: ownerProcedure
    .input(z.object({ confirm: z.string(), password: z.string().min(1), seed: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      assertOnlineMaintenanceAllowed();
      await assertPassword(ctx, input.password);
      await assertConfirm(input.confirm);
      const releaseLock = await maint.acquireRestoreLock();
      try {
        await logAudit(ctx, { action: "system.reset.begin", entityType: "system", entityId: null });
        await maint.runReset(!!input.seed);
        await logAudit(ctx, { action: "system.reset", entityType: "system", entityId: input.seed ? "seeded" : "empty" });
      } finally {
        await releaseLock();
      }
      return { ok: true as const };
    }),

  /** إعدادات الضريبة الحالية (أيّ مستخدم مُصادَق — تحتاجها شاشات البيع/الشراء الجديدة لتهيئة الافتراضي). */
  getTaxSettings: protectedProcedure.query(() => getTaxSettings()),

  /** تحديث إعدادات الضريبة (للمدير فقط). */
  updateTaxSettings: adminProcedure
    .input(
      z.object({
        enabledByDefault: z.boolean(),
        defaultTaxRatePercent: z.string().min(1),
        taxRegistrationNumber: z.string().trim().max(50).optional().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const before = await getTaxSettings();
      const settings = await updateTaxSettings(input, { userId: ctx.user.id });
      await logAudit(ctx, {
        action: "system.taxSettings.update",
        entityType: "system",
        entityId: null,
        oldValue: before,
        newValue: settings,
      });
      return { ok: true as const, settings };
    }),

  /** «وضع الافتتاح» الحالي (أيّ مُصادَق — يحتاجه POS للافتة والوسوم؛ الحارس الفعلي خادميّ لحظة البيع). */
  getOpeningMode: protectedProcedure.query(() => getOpeningMode()),

  /** مؤشر تقدّم الافتتاح «X من Y مُفتتَح» لكل فرع (أيّ مُصادَق — كميات بلا أي تكلفة). */
  getOpeningProgress: protectedProcedure.query(() => getOpeningProgress()),

  /** تفعيل/إطفاء وضع الافتتاح (admin فقط — فعل حوكمة يوازي قفل الفترة). التفعيل يشترط endsAt ≤ ٦٠ يوماً. */
  updateOpeningMode: adminProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        endsAtYmd: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "صيغة التاريخ YYYY-MM-DD")
          .optional()
          .nullable(),
        maxNegativeQtyPerLine: z.number().int().min(1).max(10_000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { before, after } = await updateOpeningMode(input, { userId: ctx.user.id });
      await logAudit(ctx, {
        action: after.enabled ? "openingMode.enable" : "openingMode.disable",
        entityType: "system",
        entityId: null,
        oldValue: before,
        newValue: after,
      });
      return { ok: true as const, settings: after };
    }),

  /** بيانات المنشأة وهويتها المؤسسية (أيّ مُصادَق — تحتاجه شاشات الطباعة والإدارة). */
  getCompanyProfile: companyProfileReadProcedure.query(() => getCompanyProfile()),

  /** تحديث بيانات المنشأة والهوية المؤسسية (admin فقط مع وحدة settings — تغيير هويّة المنشأة فعل حوكمة). */
  updateCompanyProfile: settingsAdminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1, "اسم المنشأة مطلوب").max(255),
        tradeName: z.string().trim().max(255).optional().nullable(),
        shortName: z.string().trim().max(100).optional().nullable(),
        legalSubtitle: z.string().trim().max(255).optional().nullable(),
        commercialRegistry: z.string().trim().max(100).optional().nullable(),
        taxNumber: z.string().trim().max(100).optional().nullable(),
        chamberLicense: z.string().trim().max(100).optional().nullable(),
        address: z.string().trim().max(500).optional().nullable(),
        phones: z
          .array(
            z.object({
              label: z.string().trim().max(100),
              number: z.string().trim().max(50),
            }),
          )
          .optional(),
        logoUrl: z.string().trim().max(2000).optional().nullable(),
        footerText: z.string().trim().max(500).optional().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const before = await getCompanyProfile();
      const profile = await updateCompanyProfile(input, { userId: ctx.user.id });
      await logAudit(ctx, {
        action: "system.companyProfile.update",
        entityType: "system",
        entityId: null,
        oldValue: before,
        newValue: profile,
      });
      return { ok: true as const, profile };
    }),

  /** تصميم الفواتير والمطبوعات المعتمد من كانفاس استوديو الطباعة (قراءة لجميع المصادقين للطباعة الحية). */
  getPrintDesign: companyProfileReadProcedure.query(() => getPrintDesignConfig()),

  /** سجل آخر 10 إصدارات محفوظة لتصميم الفواتير للاستعادة السريعة (إداري محمي). */
  getPrintDesignHistory: settingsAdminProcedure.query(() => getPrintDesignHistory()),

  /** حفظ وتعميم تصميم الفواتير الحي من الكانفاس (admin / settings مع سجل تدقيق). */
  updatePrintDesign: settingsAdminProcedure
    .input(printDesignConfigZod)
    .mutation(async ({ ctx, input }) => {
      const before = getPrintDesignConfig();
      const actor = ctx.user?.name || "مدير النظام";
      const config = savePrintDesignConfig(input, actor);
      await logAudit(ctx, {
        action: "system.printDesign.update",
        entityType: "system",
        entityId: null,
        oldValue: before,
        newValue: config,
      });
      return { ok: true as const, config, history: getPrintDesignHistory() };
    }),

  /** استعادة إصدار سابق معتمد من تصميم الفواتير (استرجاع بضغطة واحدة). */
  restorePrintDesign: settingsAdminProcedure
    .input(z.object({ version: z.number().int().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const before = getPrintDesignConfig();
      const actor = ctx.user?.name || "مدير النظام";
      const restored = rollbackPrintDesignConfig(input.version, actor);
      if (!restored) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّرت استعادة إصدار تصميم الفواتير",
            why: `الإصدار رقم v${input.version} غير موجود في سجل النسخ المعتمدة`,
            doThis: "حدّث قائمة سجل الإصدارات واختر إصداراً متاحاً للاستعادة",
          }),
        });
      }
      await logAudit(ctx, {
        action: "system.printDesign.rollback",
        entityType: "system",
        entityId: null,
        oldValue: before,
        newValue: restored,
      });
      return { ok: true as const, config: restored, history: getPrintDesignHistory() };
    }),
  startRestoreDrill: ownerProcedure
    .input(z.object({ name: z.string().max(180) }))
    .mutation(async ({ ctx, input }) => {
      assertOnlineMaintenanceAllowed();
      const result = await maint.startRestoreDrill(input.name);
      await logAudit(ctx, { action: "system.restore.drill.start", entityType: "system", entityId: result.name });
      return result;
    }),
  startOwnerProductionRestore: ownerProcedure
    .input(z.object({ name: ownerRestoreName, confirm: z.string().max(200), password: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.sessionId == null) throw new TRPCError({ code: "UNAUTHORIZED", message: "أعد تسجيل الدخول قبل الاستعادة." });
      if (input.confirm.trim() !== ownerRestoreConfirmation(input.name)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "اكتب عبارة التأكيد المطابقة للنسخة المختارة." });
      }
      await assertPassword(ctx, input.password);
      if (!await logAudit(ctx, { action: "system.restore.production.request", entityType: "system", newValue: { backupName: input.name } })) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذّر تسجيل طلب الاستعادة في سجل التدقيق." });
      }
      return startOwnerProductionRestore(input.name, ctx.user.id);
    }),
});

