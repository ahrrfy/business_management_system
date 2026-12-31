/**
 * kioskRouter — شاشة «قارئ الأسعار» للزبون (الكشك) + إدارة الأجهزة الخارجية.
 *
 * ثلاث طبقات وصول:
 *  ① القراءات (banner/lookup) عبر `kioskReadProcedure`: تقبل مستخدم نظام مسجَّل **أو** كوكي جهاز كشك
 *     **أو** وصولاً عاماً بلا مصادقة (قارئ الأسعار — branchId من المدخل إلزامي).
 *     عند الجهاز: الفرع **مفروض من القاعدة** (resolveKioskDevice) ⇒ يتجاهل أي branchId من العميل (لا IDOR).
 *  ② دخول/خروج الجهاز (deviceLogin/deviceMe/deviceLogout) publicProcedure: الهوية كوكي الجهاز.
 *  ③ إدارة الأجهزة (devices.*) adminProcedure: إنشاء/تدوير/إلغاء/حذف — الرمز الخام يُعرض مرّة واحدة.
 *
 * المخرَج آمن للزبون (kioskService): بلا تكلفة ولا كمية مخزون ولا أسعار جملة/حكومي.
 */
import { parse as parseCookie } from "cookie";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import { branches } from "../../drizzle/schema";
import { getDb } from "../db";
import { getSessionCookieOptions } from "../cookies";
import { KIOSK_COOKIE_NAME, KIOSK_TOKEN_TTL_MS, signKioskSession } from "../auth/kioskSession";
import { logAudit } from "../services/auditService";
import { kioskBanner, kioskLookup, kioskPromotions } from "../services/kioskService";
import { barcodeString } from "../lib/schemas";
import { appErrorMessage } from "@shared/errors";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import type { TrpcContext } from "../context";
import {
  createKioskDevice,
  deleteKioskDevice,
  deviceLoginByToken,
  listKioskDevices,
  resolveKioskDevice,
  rotateKioskDevice,
  setKioskDeviceActive,
  updateKioskDevice,
} from "../services/kioskDeviceService";
import { adminProcedure, isReadyStaffSession, middleware, publicProcedure, requireAtomicPermission, router, settingsAdminProcedure } from "../trpc";

/**
 * وسيط القراءة: يُمرّر المستخدم المسجَّل كما هو (deviceBranchId=null ⇒ يُستعمل branchId من المدخل)،
 * أو يحلّ جهاز الكشك من الكوكي فيفرض فرعه، أو يسمح بالوصول العام (بلا مصادقة — قارئ الأسعار)
 * حيث يجب أن يُرسل العميل branchId صراحةً.
 * إن وُجد كوكي جهاز لكنّه فشل في التحقق (ملغى/مُدوَّر/فرع معطّل) ⇒ يُرفض فوراً بـUNAUTHORIZED لمنع الالتفاف.
 */
const KIOSK_PUBLIC_BANNER_LIMIT = 100;
const KIOSK_STAFF_MODULES = ["products", "pos", "sales", "store"] as const;
const KIOSK_STAFF_OPERATIONS = [
  "kiosk.catalog",
  "kiosk.devices.list",
  "catalog.list",
  "catalog.posList",
] as const;

function canReadInternalKioskCatalog(user: NonNullable<TrpcContext["user"]>): boolean {
  if (user.isOwner === true || user.role === "admin") return true;
  if (hasOperationPolicy(user)) {
    return KIOSK_STAFF_OPERATIONS.some((op) => operationDecision(user, op).allowed);
  }
  const override = (user.permissionsOverride as PermissionMap | null | undefined) ?? null;
  return KIOSK_STAFF_MODULES.some((mod) => hasModuleAccess(user.role, override, mod, "READ"));
}

const kioskRead = middleware(async ({ ctx, next }) => {
  if (isReadyStaffSession(ctx.user) && canReadInternalKioskCatalog(ctx.user)) {
    const canCross = ctx.user.role === "admin" || ctx.user.isOwner === true;
    const lockedBranch = !canCross && ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
    return next({
      ctx: {
        ...ctx,
        deviceBranchId: lockedBranch as number | null,
        isPublicFallback: false,
      },
    });
  }
  const cookies = parseCookie(ctx.req.headers.cookie ?? "");
  const hasKioskCookie = Boolean(cookies[KIOSK_COOKIE_NAME]);
  const device = await resolveKioskDevice(ctx.req);
  if (device) {
    return next({
      ctx: {
        ...ctx,
        deviceBranchId: device.branchId as number | null,
        isPublicFallback: false,
      },
    });
  }
  if (hasKioskCookie) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "تعذّر التحقق من جلسة جهاز الكشك",
        why: "رمز الجهاز غير صالح أو تم إلغاؤه من قبل الإدارة",
        doThis: "أعد تفعيل الجهاز برمز صالح جديد من شاشة إدارة الأجهزة",
      }),
    });
  }
  // وصول عام (قارئ الأسعار بلا دخول) — يُقيَّد بمنتجات المتجر العامة (showInStore=true) وسقف صارم.
  return next({
    ctx: {
      ...ctx,
      deviceBranchId: null as number | null,
      isPublicFallback: true,
    },
  });
});
const kioskReadProcedure = publicProcedure.use(kioskRead);

/** الفرع الفعّال: المفروض من الجهاز (إن وُجد) وإلّا المُرسَل من المستخدم. */
function effectiveBranchId(deviceBranchId: number | null, inputBranchId?: number): number {
  const b = deviceBranchId ?? inputBranchId;
  if (!b || !Number.isInteger(b) || b <= 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الفرع غير محدّد." });
  }
  return b;
}

const deviceIdInput = z.object({ id: z.number().int().positive() });

export const kioskRouter = router({
  /** قائمة الفروع النشطة (عامة — لقارئ الأسعار بلا دخول). أسماء ومعرّفات فقط. */
  publicBranches: publicProcedure.query(async () => {
    const db = getDb();
    if (!db) return [];
    return db
      .select({ id: branches.id, name: branches.name })
      .from(branches)
      .where(eq(branches.isActive, true))
      .orderBy(asc(branches.id));
  }),

  /** منتجات البنر المتوفّرة في الفرع (للوصول العام بدون جهاز مقترن: showInStore=true وسقف 100 منتج). */
  banner: kioskReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }))
    .query(({ input, ctx }) =>
      kioskBanner(
        effectiveBranchId(ctx.deviceBranchId, input.branchId),
        ctx.isPublicFallback
          ? { publicOnly: true, limit: KIOSK_PUBLIC_BANNER_LIMIT }
          : undefined,
      ),
    ),

  /** بحث سعر بالباركود (المسح). يعيد null إن لم يُعرَف الباركود (الوصول العام يقتصر على showInStore=true). */
  lookup: kioskReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional(), barcode: barcodeString }))
    .query(({ input, ctx }) =>
      kioskLookup(
        input.barcode,
        effectiveBranchId(ctx.deviceBranchId, input.branchId),
        ctx.isPublicFallback ? { publicOnly: true } : undefined,
      ),
    ),

  /** البنرات الإعلانية والترويجية الفعّالة لشاشة الكشك. */
  promotions: kioskReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(({ input, ctx }) => kioskPromotions(ctx.deviceBranchId ?? input?.branchId ?? null)),

  // ───────────────────────── مصادقة الجهاز الخارجي ─────────────────────────

  /** دخول الجهاز بالرمز الخام ⇒ كوكي جهاز (KIOSK_COOKIE_NAME). محدود المعدّل في index.ts. */
  deviceLogin: publicProcedure
    .input(z.object({ token: z.string().min(8).max(128) }))
    .mutation(async ({ input, ctx }) => {
      const ip = ctx.req.ip ?? null;
      const r = await deviceLoginByToken(input.token, ip);
      if (!r) {
        await logAudit(ctx, {
          action: "kiosk.deviceLogin.failed",
          entityType: "kioskDevice",
          entityId: null,
          outcome: "FAILURE",
          newValue: { prefix: input.token.slice(0, 12) },
        });
        throw new TRPCError({ code: "UNAUTHORIZED", message: "رمز الجهاز غير صحيح أو مُلغى — اطلب من المدير تزويد رمز جديد." });
      }
      const token = await signKioskSession(r.deviceId, r.branchId, r.tokenPrefix);
      ctx.res.cookie(KIOSK_COOKIE_NAME, token, { ...getSessionCookieOptions(ctx.req), maxAge: KIOSK_TOKEN_TTL_MS });
      await logAudit(ctx, {
        action: "kiosk.deviceLogin",
        entityType: "kioskDevice",
        entityId: r.deviceId,
        newValue: { branchId: r.branchId, label: r.label },
      });
      return { ok: true as const, branchId: r.branchId, branchName: r.branchName, label: r.label };
    }),

  /** حالة الجهاز الحالي من الكوكي (لصفحة /kiosk) مع تجديد تلقائي للكوكي. null = غير مُصرَّح. */
  deviceMe: publicProcedure.query(async ({ ctx }) => {
    const device = await resolveKioskDevice(ctx.req);
    if (!device) return null;
    const token = await signKioskSession(device.deviceId, device.branchId, device.tokenPrefix);
    ctx.res.cookie(KIOSK_COOKIE_NAME, token, { ...getSessionCookieOptions(ctx.req), maxAge: KIOSK_TOKEN_TTL_MS });
    return {
      deviceId: device.deviceId,
      branchId: device.branchId,
      branchName: device.branchName,
      label: device.label,
    };
  }),

  /** خروج الجهاز: مسح كوكي الجهاز فقط (لا يمسّ كوكي جلسة النظام). */
  deviceLogout: publicProcedure.mutation(async ({ ctx }) => {
    ctx.res.clearCookie(KIOSK_COOKIE_NAME, getSessionCookieOptions(ctx.req));
    return { ok: true } as const;
  }),

  // ───────────────────────── إدارة الأجهزة (مدير) ─────────────────────────

  devices: router({
    /** قائمة الأجهزة (بلا الرمز الخام — يُعرض مرّة واحدة عند الإنشاء/التدوير فقط). */
    list: adminProcedure
      .use(requireAtomicPermission("pos.kiosk.view"))
      .query(() => listKioskDevices()),

    /** إنشاء جهاز ⇒ يُعيد الرمز الخام مرّة واحدة (احفظه فوراً؛ لن يظهر ثانيةً). */
    create: adminProcedure
      .use(requireAtomicPermission("pos.kiosk.manage"))
      .input(z.object({ branchId: z.number().int().positive(), label: z.string().trim().min(1).max(120) }))
      .mutation(async ({ input, ctx }) => {
        const r = await createKioskDevice({ branchId: input.branchId, label: input.label, createdBy: ctx.user.id });
        await logAudit(ctx, {
          action: "kiosk.device.create",
          entityType: "kioskDevice",
          entityId: r.id,
          newValue: { branchId: input.branchId, label: input.label, tokenPrefix: r.tokenPrefix },
        });
        return { id: r.id, rawToken: r.rawToken, tokenPrefix: r.tokenPrefix };
      }),

    /** تعديل اسم الجهاز أو فرعه المربوط. */
    update: settingsAdminProcedure
      .use(requireAtomicPermission("pos.kiosk.manage"))
      .input(
        z.object({
          id: z.number().int().positive(),
          label: z.string().trim().min(1).max(120).optional(),
          branchId: z.number().int().positive().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        await updateKioskDevice(input.id, { label: input.label, branchId: input.branchId });
        await logAudit(ctx, {
          action: "kiosk.device.update",
          entityType: "kioskDevice",
          entityId: input.id,
          newValue: { label: input.label, branchId: input.branchId },
        });
        return { ok: true as const };
      }),

    /** تدوير الرمز ⇒ رمز خام جديد (يُبطل القديم فوراً). */
    rotate: adminProcedure
      .use(requireAtomicPermission("pos.kiosk.reboot"))
      .input(deviceIdInput).mutation(async ({ input, ctx }) => {
      const r = await rotateKioskDevice(input.id);
      await logAudit(ctx, {
        action: "kiosk.device.rotate",
        entityType: "kioskDevice",
        entityId: input.id,
        newValue: { tokenPrefix: r.tokenPrefix },
      });
      return { rawToken: r.rawToken, tokenPrefix: r.tokenPrefix };
    }),

    /** تفعيل/إلغاء الجهاز (الإلغاء يُبطل توكنه فوراً). */
    setActive: adminProcedure
      .use(requireAtomicPermission("pos.kiosk.reboot"))
      .input(z.object({ id: z.number().int().positive(), active: z.boolean() }))
      .mutation(async ({ input, ctx }) => {
        await setKioskDeviceActive(input.id, input.active);
        await logAudit(ctx, {
          action: input.active ? "kiosk.device.reactivate" : "kiosk.device.revoke",
          entityType: "kioskDevice",
          entityId: input.id,
        });
        return { ok: true as const };
      }),

    /** حذف الجهاز نهائياً. */
    remove: adminProcedure
      .use(requireAtomicPermission("pos.kiosk.reboot"))
      .input(deviceIdInput).mutation(async ({ input, ctx }) => {
      await deleteKioskDevice(input.id);
      await logAudit(ctx, { action: "kiosk.device.delete", entityType: "kioskDevice", entityId: input.id });
      return { ok: true as const };
    }),
  }),
});
