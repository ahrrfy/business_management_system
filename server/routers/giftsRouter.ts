import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, desc, eq, gte, like, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { isDupEntry } from "@shared/errorMap.ar";
import { customers, giftVouchers, suppliers } from "../../drizzle/schema";
import { getDb } from "../db";
import { positiveMoneyString, ymdDate } from "../lib/schemas";
import { paginateKeyset, countIfOffset } from "../lib/paginateKeyset";
import { closeGiftCampaign, createGiftCampaign, listGiftCampaigns } from "../services/gifts/campaigns";
import { receiveInboundGift } from "../services/gifts/inbound";
import { getGiftVoucher } from "../services/gifts/list";
import { logAudit } from "../services/auditService";
import { approveGift, cancelOutboundGift, createDigitalOutboundGift, createOutboundGift, reverseGift } from "../services/gifts/outbound";
import { recordPurchaseBonusGift } from "../services/gifts/purchaseBonus";
import { giftsReport } from "../services/gifts/reports";
import { branchScopedProcedure, canCrossBranches, canSeeCostForUser, reportViewerProcedure, requireModule, router } from "../trpc";

function resolveGiftWriteBranch(
  ctx: { user: { role?: string | null; isOwner?: boolean | null; branchId?: number | null } },
  requestedBranchId?: number,
): number {
  const elevated = canCrossBranches(ctx.user);
  if (elevated) {
    const resolved = requestedBranchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
    if (resolved == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل سند الهدية",
          why: "لم يُحدَّد الفرع المطلوب لتنفيذ عملية الهدية",
          doThis: "اختر الفرع من قائمة الفروع ثم أعد الحفظ",
        }),
      });
    }
    return resolved;
  }
  const ownBranchId = ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
  if (ownBranchId == null || !Number.isInteger(ownBranchId) || ownBranchId <= 0) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ عملية الهدايا",
        why: "حسابك الحالي غير مربوط بفرع تشغيلي محدد",
        doThis: "اطلب من مسؤول النظام ربط حسابك بفرع ثم أعد المحاولة",
      }),
    });
  }
  if (requestedBranchId != null && Number(requestedBranchId) !== ownBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ عملية الهدايا على هذا الفرع",
        why: "الفرع المطلوب يقع خارج نطاق الفرع المسنَد لحسابك",
        doThis: "بدّل إلى فرعك المخصص أو اطلب تنفيذ العملية من مالك أو مسؤول نظام",
      }),
    });
  }
  return ownBranchId;
}

/**
 * وحدة الهدايا/المجانيات — G-م١ الوارد (بضاعة مجّانية من مورّد، صفر تكلفة تُخفِّف WAVG، بلا دين).
 * G-م٢ الصادر (قيد GIFT_OUT + حوكمة SOD) يُضاف لاحقاً في نفس الراوتر.
 * القراءة/الكتابة خلف مفتاح صلاحية `gifts` + عزل الفرع (غير المرتفع يرى/يكتب فرعه فقط).
 */
const giftsRead = branchScopedProcedure.use(requireModule("gifts", "READ"));
const giftsWrite = branchScopedProcedure.use(requireModule("gifts", "FULL"));
const digitalGiftWrite = branchScopedProcedure.use(requireModule("digital_cards", "FULL"));

const inboundLineSchema = z.object({
  variantId: z.number().int().positive(),
  productUnitId: z.number().int().positive(),
  quantity: z.number().positive(),
  refSalePrice: positiveMoneyString.nullish(),
});

export const giftsRouter = router({
  /**
   * قائمة سندات الهدايا — عزل الفرع (نمط consignmentRouter المُثبَت): غير المرتفع يرى فرعه فقط
   * (من ctx.user مباشرةً)؛ admin/manager يحترمان branchId المُرسَل (عرض عبر-الفروع).
   *
   * ترقيمٌ حقيقيّ (offset+total عبر paginateKeyset/countIfOffset — نمط auditRouter) بدل الاقتطاع
   * الصامت القديم (`LIMIT 200` بلا مؤشّر/عدّاد). from/to لمدى التاريخ (نفس اتفاقية Z الإلزامية —
   * راجع تعليق `activeToday` في promotionsV2Router.ts). q خادميّ (يبحث في رقم السند/السبب/رقم عرض
   * المورّد) بدل الفلترة العميلية القديمة التي كانت تعمل على صفحة واحدة فقط بعد الترقيم.
   * استعلامٌ مباشر هنا لا عبر `listGifts` (الخدمة لا تدعم from/to ولا offset حقيقياً؛ إبقاؤها كما
   * هي يحفظ اختباراتها القائمة، والاستعلام هنا يطابق أعمدتها وحراستها حرفياً).
   */
  list: giftsRead
    .input(
      z
        .object({
          direction: z.enum(["OUT", "IN"]).optional(),
          status: z.enum(["DRAFT", "PENDING_APPROVAL", "APPROVED", "DELIVERED", "CANCELLED", "REVERSED"]).optional(),
          branchId: z.number().int().positive().optional(),
          q: z.string().max(120).optional(),
          from: ymdDate.nullish(),
          to: ymdDate.nullish(),
          limit: z.number().int().positive().max(200).optional(),
          offset: z.number().int().min(0).optional(),
          cursor: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return { rows: [], total: 0, hasMore: false, nextCursor: null as number | null };
      const elevated = canCrossBranches(ctx.user);
      const scopedBranchId = elevated ? null : (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (!elevated && scopedBranchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض قائمة الهدايا",
            why: "حسابك الحالي غير مربوط بفرع تشغيلي محدد",
            doThis: "اطلب من مسؤول النظام إسناد فرع لحسابك ثم حدّث الصفحة",
          }),
        });
      }
      if (!elevated && input?.branchId != null && Number(input.branchId) !== scopedBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض هدايا فرع آخر",
            why: "صلاحية حسابك مقصورة على فرعك المسنَد فقط",
            doThis: "أزل فلتر الفرع الآخر لعرض هدايا فرعك",
          }),
        });
      }
      const branch = scopedBranchId ?? (elevated ? input?.branchId : undefined);

      const conds: SQL[] = [];
      if (branch != null) conds.push(eq(giftVouchers.branchId, branch));
      if (input?.direction) conds.push(eq(giftVouchers.direction, input.direction));
      if (input?.status) conds.push(eq(giftVouchers.status, input.status));
      if (input?.q?.trim()) {
        const term = `%${input.q.trim()}%`;
        conds.push(or(like(giftVouchers.giftNumber, term), like(giftVouchers.reason, term), like(giftVouchers.supplierRef, term))!);
      }
      // ⚠️ لاحقة Z إلزامية (تدقيق ١٧/٧ #٧، مطابقٌ لـactiveToday في promotionsV2Router.ts): بلا Z
      // يُفسَّر الحدّ بمنطقة عملية Node فينزاح على أي جهاز بغير TZ=UTC.
      if (input?.from) conds.push(gte(giftVouchers.createdAt, new Date(input.from + "T00:00:00Z")));
      if (input?.to) conds.push(lte(giftVouchers.createdAt, new Date(input.to + "T23:59:59Z")));

      const selectCols = {
        id: giftVouchers.id,
        giftNumber: giftVouchers.giftNumber,
        direction: giftVouchers.direction,
        branchId: giftVouchers.branchId,
        status: giftVouchers.status,
        giftType: giftVouchers.giftType,
        reason: giftVouchers.reason,
        sellable: giftVouchers.sellable,
        supplierId: giftVouchers.supplierId,
        supplierName: suppliers.name,
        customerId: giftVouchers.customerId,
        customerName: customers.name,
        supplierRef: giftVouchers.supplierRef,
        estimatedValue: giftVouchers.estimatedValue,
        totalCost: giftVouchers.totalCost,
        createdAt: giftVouchers.createdAt,
      };

      const { rows, hasMore, nextCursor, usingCursor } = await paginateKeyset({
        cursor: input?.cursor,
        limit: input?.limit,
        offset: input?.offset,
        defaultLimit: 50,
        idCol: giftVouchers.id,
        baseConds: conds,
        runQuery: (where, lim, off) =>
          db
            .select(selectCols)
            .from(giftVouchers)
            .leftJoin(suppliers, eq(giftVouchers.supplierId, suppliers.id))
            .leftJoin(customers, eq(giftVouchers.customerId, customers.id))
            .where(where)
            .orderBy(desc(giftVouchers.id))
            .limit(lim)
            .offset(off),
      });
      const total = await countIfOffset(
        usingCursor,
        async () => {
          const baseWhere = conds.length ? and(...conds) : undefined;
          const totalRow = (await db.select({ n: sql<number>`COUNT(*)` }).from(giftVouchers).where(baseWhere))[0];
          return Number(totalRow?.n ?? 0);
        },
        { rowsLength: rows.length, limit: input?.limit ?? 50, offset: input?.offset },
      );
      // حجب التكلفة (تدقيق Codex P1) — نفس دلالة listGifts.redactCost.
      const redact = !canSeeCostForUser(ctx.user);
      return {
        rows: rows.map((r) => (redact ? { ...r, totalCost: null as string | null } : r)),
        total,
        hasMore,
        nextCursor,
      };
    }),

  // تفاصيل سند هدية للطباعة (رأس + أطراف + أسطر بأسماء المنتجات، بلا تكلفة) — بعزل الفرع (نمط consignments.get).
  get: giftsRead
    .input(z.object({ giftId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      const scopedBranchId = elevated ? null : (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (!elevated && scopedBranchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر فتح سند الهدية",
            why: "حسابك الحالي غير مربوط بفرع تشغيلي محدد",
            doThis: "اطلب من مسؤول النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const gift = await getGiftVoucher(
        { scopedBranchId, redactCost: !canSeeCostForUser(ctx.user) },
        input.giftId,
      );
      if (!gift) throw new TRPCError({ code: "NOT_FOUND", message: "سند الهدية غير موجود" });
      return gift;
    }),

  // تقرير الهدايا (كشف إساءة + أثر ماليّ) — خلف بوّابة التقارير الحمراء (تُظهر التكلفة). عزل الفرع لغير المرتفع.
  report: reportViewerProcedure
    .input(z.object({ from: z.string(), to: z.string(), branchId: z.number().int().positive().optional() }))
    .query(({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      const ownBranchId = ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
      if (!elevated && ownBranchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض تقرير الهدايا",
            why: "حسابك الحالي غير مربوط بفرع تشغيلي محدد",
            doThis: "اطلب من مسؤول النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      if (!elevated && input.branchId != null && Number(input.branchId) !== ownBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض تقرير هدايا فرع آخر",
            why: "صلاحية حسابك مقصورة على تقارير فرعك المسنَد فقط",
            doThis: "اختر فرعك لعرض التقرير أو اطلب المراجعة من مالك أو مسؤول نظام",
          }),
        });
      }
      const branchId = elevated ? input.branchId ?? null : ownBranchId;
      return giftsReport({ from: input.from, to: input.to, branchId });
    }),

  receiveInbound: giftsWrite
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        supplierId: z.number().int().positive().nullish(),
        giftType: z.string().max(32).nullish(),
        reason: z.string().max(255).nullish(),
        supplierRef: z.string().max(64).nullish(),
        estimatedValue: positiveMoneyString.nullish(),
        notes: z.string().max(500).nullish(),
        sellable: z.boolean().optional(), // false = استخدام داخليّ/عيّنة (لا يدخل مخزون البيع)
        clientRequestId: z.string().max(64).nullish(),
        lines: z.array(inboundLineSchema).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // عزل الفرع: غير المرتفع محصور بفرعه؛ المرتفع يحدّد الفرع صراحةً.
      const branchId = resolveGiftWriteBranch(ctx, input.branchId);
      const actor = { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: Boolean(ctx.user.isOwner) };
      // إعادة المحاولة على تصادم رقم السند اللحظيّ (uq_gift_number) — نمط consignmentRouter.
      const attempt = () => receiveInboundGift({ ...input, branchId }, actor);
      try {
        return await attempt();
      } catch (e) {
        if (isDupEntry(e)) return await attempt();
        throw e;
      }
    }),

  // G-م٢: منح هدية صادرة للعميل (GIFT_OUT + حوكمة SOD). فوق العتبة أو من غير مدير ⇒ PENDING_APPROVAL.
  createOutbound: giftsWrite
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        customerId: z.number().int().positive().nullish(),
        giftType: z.string().max(32).nullish(),
        reason: z.string().max(255).nullish(),
        notes: z.string().max(500).nullish(),
        campaignId: z.number().int().positive().nullish(), // ربط حملة (G-م٧) — ميزانيّتها تُفرَض إن وُجدت
        clientRequestId: z.string().max(64).nullish(),
        lines: z.array(inboundLineSchema).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveGiftWriteBranch(ctx, input.branchId);
      const actor = { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: Boolean(ctx.user.isOwner) };
      const attempt = () => createOutboundGift({ ...input, branchId }, actor);
      let r;
      try {
        r = await attempt();
      } catch (e) {
        if (isDupEntry(e)) r = await attempt();
        else throw e;
      }
      // حجب التكلفة عمّن لا يراها (تدقيق Codex P1) — المُنشئ غير مرئيّ الكلفة لا يتلقّى totalCost.
      return canSeeCostForUser(ctx.user) ? r : { ...r, totalCost: null };
    }),

  /** إهداء بطاقات واشتراكات رقمية — صلاحية محاسب فما فوق (`accountant`, `manager`, `admin`, `owner`). */
  createDigitalOutbound: digitalGiftWrite
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        customerId: z.number().int().positive().nullish(),
        giftType: z.string().max(32).nullish(),
        reason: z.string().max(255).nullish(),
        notes: z.string().max(500).nullish(),
        campaignId: z.number().int().positive().nullish(),
        clientRequestId: z.string().max(64).nullish(),
        digitalLines: z
          .array(
            z.object({
              offeringId: z.number().int().positive(),
              priceVersionId: z.number().int().positive(),
              providerReference: z.string().max(120).nullish(),
              providerBasketKey: z.string().max(64).nullish(),
              student: z
                .object({
                  studentName: z.string().min(1).max(200),
                  studentPhone: z.string().min(1).max(25),
                })
                .nullish(),
            }),
          )
          .min(1)
          .max(50),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveGiftWriteBranch(ctx, input.branchId);
      const actor = { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: Boolean(ctx.user.isOwner) };
      const attempt = () => createDigitalOutboundGift({ ...input, branchId }, actor);
      let r;
      try {
        r = await attempt();
      } catch (e) {
        if (isDupEntry(e)) r = await attempt();
        else throw e;
      }
      return canSeeCostForUser(ctx.user) ? r : { ...r, totalCost: null };
    }),

  // اعتماد هدية صادرة معلَّقة (مدير آخر، SOD-04). الخدمة تفرض دور المدير + عزل الفرع + منع اعتماد الذات.
  approveGift: giftsWrite
    .input(z.object({ giftId: z.number().int().positive(), allowBudgetOverride: z.boolean().optional() }))
    .mutation(async ({ input, ctx }) => {
      const actor = { userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role, isOwner: Boolean(ctx.user.isOwner) };
      return approveGift(input.giftId, actor, { allowBudgetOverride: input.allowBudgetOverride });
    }),
  // و-١: إلغاء طلب هديةٍ معلَّق — المخرج الوحيد غير الاعتماد. صفر أثرٍ ماليّ (الأثر لا يُطبَّق
  // إلّا عند الاعتماد)، والخدمة تفرض: معلَّقة فقط + صاحب الطلب أو مدير + عزل الفرع.
  cancelGift: giftsWrite
    .input(z.object({ giftId: z.number().int().positive(), reason: z.string().max(300).optional() }))
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      };
      const r = await cancelOutboundGift(input.giftId, actor, input.reason);
      await logAudit(ctx, {
        action: "gift.cancel",
        entityType: "giftVoucher",
        entityId: input.giftId,
        newValue: { status: "CANCELLED", reason: input.reason ?? null },
      });
      return r;
    }),

  reverseGift: giftsWrite
    .input(
      z.object({
        giftId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(300),
        clientRequestId: z.string().trim().min(4).max(80).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      };
      return reverseGift(input, actor);
    }),


  // بونص «اشترِ واحصل» (G-م٦): تسجيل الكمية المجّانية المرافقة لأمر شراء كسند هدية وارد للمورّد نفسه.
  receivePurchaseBonus: giftsWrite
    .input(
      z.object({
        purchaseOrderId: z.number().int().positive(),
        bonusLines: z.array(z.object({ variantId: z.number().int().positive(), freeBaseQuantity: z.number().int().positive() })).min(1),
        clientRequestId: z.string().max(80).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = { userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role };
      const attempt = () => recordPurchaseBonusGift(input, actor);
      try {
        return await attempt();
      } catch (e) {
        if (isDupEntry(e)) return await attempt();
        throw e;
      }
    }),

  // حملات الهدايا (G-م٧): تصنيف + ميزانيّة اختياريّة تُفرَض عند الربط في createOutbound.
  campaignCreate: giftsWrite
    .input(
      z.object({
        name: z.string().min(1).max(120),
        reason: z.string().max(255).nullish(),
        startDate: ymdDate.nullish(),
        endDate: ymdDate.nullish(),
        budgetCost: positiveMoneyString.nullish(),
      }),
    )
    .mutation(({ input, ctx }) => createGiftCampaign(input, { userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role })),

  campaignList: giftsRead
    .input(z.object({ status: z.enum(["ACTIVE", "CLOSED"]).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const rows = await listGiftCampaigns(input ?? {});
      // حجب التكلفة عمّن لا يراها (تدقيق Codex P1) — مخزن/مشتريات لهما gifts≥READ لكنّهما ليسا canSeeCost.
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({ ...r, budgetCost: null, spent: null }));
    }),

  campaignClose: giftsWrite
    .input(z.object({ campaignId: z.number().int().positive() }))
    .mutation(({ input, ctx }) =>
      closeGiftCampaign(input.campaignId, { userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role }),
    ),
});
