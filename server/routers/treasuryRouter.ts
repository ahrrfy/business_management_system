// راوتر لوحة الخزينة (قراءة). branchScopedProcedure (يَتيح الكاشير لرؤية دَرْجه فقط، ويَحجب TREASURY عنه).
// التمييز عن /reports/treasury الموجود: هذا داشبورد لحظي (آخر تحديث + sparklines + breakdowns) ،
// والآخر تقرير فترة. لذا لا تداخل وظيفي.

import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { canViewDrawerCash } from "@shared/workOrderControlAuthority";
import {
  acceptPendingTreasuryReceipt,
  getCashFlowSeries,
  getDashboard,
  getKpiTrends,
  getOpenShifts,
  getPaymentMethodBreakdown,
  getRecentMovements,
  listMyPendingTreasuryReceipts,
  listPendingTreasuryQueue,
  reassignPendingTreasuryReceipt,
} from "../services/treasuryService";
import { fundTreasury, reverseTreasuryFunding } from "../services/treasuryFundingService";
import {
  closeDailyCashReconciliation,
  getDailyCashReconciliation,
  recordDailyTreasuryCount,
  reopenDailyCashReconciliation,
} from "../services/cashDailyReconciliationService";
import { auditMetadataFromContext, logAudit } from "../services/auditService";
import { retryOnDup } from "../lib/retryDup";
import { cashVarianceRouter } from "./cashVarianceRouter";
import { missedDailyCountExceptionRouter } from "./missedDailyCountExceptionRouter";
import { branchScopedProcedure, managerBranchScopedProcedure, reportViewerProcedure, requireAtomicPermission, requireModule, router, treasuryManagerProcedure } from "../trpc";

const periodEnum = z.enum(["today", "yesterday", "week", "month"]);
const businessDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح");
const cashBreakdownSchema = z.record(z.string(), z.number().int().min(0).max(10_000));

// إنفاذ وحدة «الخزينة» (treasury) فَوق عَزل الفرع: قراءة. الكاشير (treasury=READ) يَصل ويَرى
// دَرْجه فقط (getDashboard يُمرّر الدور)؛ أدوار غَير مالية (مخزن/مشتريات…) = NONE ⇒ تُحجَب فِعلياً.
const treasuryRead = branchScopedProcedure.use(requireModule("treasury", "READ"));
const treasuryWrite = branchScopedProcedure.use(requireModule("treasury", "FULL"));
const treasuryDailyRead = reportViewerProcedure.use(requireModule("treasury", "READ"));

export const treasuryRouter = router({
  cashVariance: cashVarianceRouter,
  missedDailyCount: missedDailyCountExceptionRouter,
  // الرصيد الفعلي/النظامي للخزينة معلومة حساسة؛ لا يقرأها الكاشير حتى لو كان
  // treasury=READ لاحتياج الوردية. القراءة لمشاهدي التقارير الماليين فقط، وتشمل المراجع.
  dailyCashReconciliation: treasuryDailyRead
    .input(z.object({ branchId: z.number().int().positive(), businessDate: businessDateSchema }))
    .query(({ input, ctx }) =>
      getDailyCashReconciliation(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      }),
    ),

  recordDailyTreasuryCount: treasuryManagerProcedure
    .input(z.object({
      branchId: z.number().int().positive(),
      businessDate: businessDateSchema,
      countedCash: z.string().regex(/^\d+(\.\d{1,2})?$/, "النقد المعدود غير صالح"),
      countedBreakdown: cashBreakdownSchema,
      notes: z.string().max(500).nullish(),
      expectedVersion: z.number().int().min(0),
      clientRequestId: z.string().min(1).max(64),
    }))
    .mutation(({ input, ctx }) =>
      retryOnDup(() => recordDailyTreasuryCount(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        auditMetadataFromContext(ctx),
      )),
    ),

  closeDailyCashReconciliation: treasuryManagerProcedure
    .input(z.object({
      reconciliationId: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      clientRequestId: z.string().min(1).max(64),
    }))
    .mutation(({ input, ctx }) =>
      closeDailyCashReconciliation(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        auditMetadataFromContext(ctx),
      ),
    ),

  reopenDailyCashReconciliation: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.period.reopen"))
    .input(z.object({
      reconciliationId: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      reason: z.string().trim().min(10).max(500),
      clientRequestId: z.string().trim().min(1).max(64),
    }))
    .mutation(({ input, ctx }) =>
      reopenDailyCashReconciliation(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        auditMetadataFromContext(ctx),
      ),
    ),

  /** عقود تسليم النقد المعلقة المسندة للمستخدم الحالي وحده. */
  pendingHandoverReceipts: treasuryRead.query(async ({ ctx }) => {
    return listMyPendingTreasuryReceipts({
      userId: ctx.user.id,
      branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
      role: ctx.user.role,
      isOwner: Boolean(ctx.user.isOwner),
    });
  }),

  /**
   * طابور العهد المعلّقة كلّها في نطاق المدير (لا المسندة إليه وحده) — يكشف النقد
   * المحبوس لدى مستلمٍ غائب/معطَّل مع عمره. المسار أ من ورقة الإصلاحات ١٦/٨.
   */
  pendingHandoverQueue: treasuryManagerProcedure.query(async ({ ctx }) => {
    return listPendingTreasuryQueue({
      userId: ctx.user.id,
      branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
      role: ctx.user.role,
      isOwner: Boolean(ctx.user.isOwner),
    });
  }),

  /** إعادة إسناد عهدة معلّقة لمستلمٍ آخر — مخرج النقد المحبوس (بلا حركة دينار). */
  reassignHandoverReceipt: treasuryManagerProcedure
    .input(z.object({ receiptId: z.number().int().positive(), toUserId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      return reassignPendingTreasuryReceipt(
        input.receiptId,
        input.toUserId,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        ctx,
      );
    }),

  /** قبول صريح من المستلم نفسه؛ بعده فقط يصبح النقد جزءاً من رصيد الخزينة. */
  acceptHandoverReceipt: treasuryWrite
    .input(z.object({
      receiptId: z.number().int().positive(),
      countedCash: z.string().regex(/^\d+(\.\d{1,2})?$/, "النقد المعدود غير صالح"),
      countedBreakdown: z.record(z.string(), z.number().int().min(0).max(10_000)),
      clientRequestId: z.string().min(1).max(64),
    }))
    .mutation(async ({ input, ctx }) => {
      return acceptPendingTreasuryReceipt(
        input.receiptId,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        ctx,
        {
          countedCash: input.countedCash,
          countedBreakdown: input.countedBreakdown,
          clientRequestId: input.clientRequestId,
        },
      );
    }),

  /** لوحة قيادة كاملة: drawer/treasury per branch + KPIs اليوم + عدد الورديات المفتوحة. */
  getDashboard: treasuryRead
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      // F1 نمط: ctx.scopedBranchId مفعّل (admin/manager = null، غيرهم = branchId).
      return getDashboard(input ?? {}, {
        scopedBranchId: (ctx as { scopedBranchId: number | null }).scopedBranchId,
        role: ctx.user.role,
        userId: ctx.user.id,
        hideOpenShiftCash: !canViewDrawerCash(ctx.user),
      });
    }),

  /** آخر N حركة موحَّدة (receipts + expenses) لجدول الداشبورد — مدى تاريخ + ترقيم اختياريّان
   *  (كانت مثبَّتة على آخر ٢٠ صامتاً بلا تصفّح لما قبلها). نجلب صفّاً إضافياً (limit+1) لتحديد
   *  hasMore دون تغيير عقد الخدمة (يبقى مصفوفة بسيطة — تطابق اختبارات treasuryMovements/P0Integrity). */
  getRecentMovements: treasuryRead
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(100).default(20),
          offset: z.number().int().min(0).max(100_000).optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)").optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)").optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const limit = input?.limit ?? 20;
      const rows = await getRecentMovements(
        { ...(input ?? {}), limit: limit + 1 },
        {
          scopedBranchId: (ctx as { scopedBranchId: number | null }).scopedBranchId,
          role: ctx.user.role,
          userId: ctx.user.id,
          actorBranchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
          operationPolicyEnabled: hasOperationPolicy(ctx.user),
          scopedOwnerId: ctx.scopedOwnerId,
          canAcceptHandover: operationDecision(ctx.user, "treasury.acceptHandoverReceipt").allowed,
        },
      );
      return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
    }),

  /** سلسلة تدفّق نقدي يومية — تَملأ الأيام الفارغة بأصفار للـchart. */
  getCashFlowSeries: treasuryRead
    .input(
      z
        .object({
          days: z.number().int().min(7).max(90).default(30),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      return getCashFlowSeries(input ?? {}, {
        scopedBranchId: (ctx as { scopedBranchId: number | null }).scopedBranchId,
        role: ctx.user.role,
      });
    }),

  /** توزيع المقبوضات والمدفوعات حسب طريقة الدفع (للدونات). */
  getPaymentMethodBreakdown: treasuryRead
    .input(
      z
        .object({
          period: periodEnum.default("today"),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      return getPaymentMethodBreakdown(input ?? {}, {
        scopedBranchId: (ctx as { scopedBranchId: number | null }).scopedBranchId,
        role: ctx.user.role,
        userId: ctx.user.id,
      });
    }),

  /** اتجاهات الـKPIs (قيمة اليوم/الأمس/delta٪/sparkline). */
  getKpiTrends: treasuryRead
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      return getKpiTrends(input ?? {}, {
        scopedBranchId: (ctx as { scopedBranchId: number | null }).scopedBranchId,
        role: ctx.user.role,
        userId: ctx.user.id,
        hideOpenShiftCash: !canViewDrawerCash(ctx.user),
      });
    }),

  /** بطاقات الورديات المفتوحة الآن (للوحة جانبية في الداشبورد). */
  getOpenShifts: treasuryRead
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const scopedBranchId = (ctx as { scopedBranchId: number | null }).scopedBranchId;
      if (scopedBranchId == null && ctx.user.role !== "admin" && ctx.user.role !== "manager") {
        // دفاع متعمّق: إن وصلنا هنا بدون فرع لغير الإداريين فالـmiddleware سَمَح (لا يجب أن يَحدث).
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد" });
      }
      return getOpenShifts(input ?? {}, {
        scopedBranchId,
        role: ctx.user.role,
        userId: ctx.user.id,
        hideOpenShiftCash: !canViewDrawerCash(ctx.user),
      });
    }),

  /**
   * تمويل الخزينة (إيداع رأس مال / رصيد افتتاحيّ) — العهدة الوسيطة (imprest، ٢٨/٧/٢٦).
   * البوّابة الوحيدة لضخّ نقدٍ خارجيّ في الخزينة كي تُموَّل عهد الورديات. admin (أيّ فرع) أو
   * manager (فرعه فقط). idempotent (نقرٌ مزدوج لا يضاعف).
   * البوّابة الموحّدة: managerBranchScopedProcedure + requireModule("treasury","FULL") ⇒ يحترم منع
   * الوحدة الصريح (permissionsOverride treasury=NONE) كسائر نقاط الخزينة، لا اسم الدور الخام وحده.
   * retryOnDup: ترقيم TF- يحرّر GET_LOCK قبل الالتزام ⇒ تمويلان متزامنان قد يحسبان نفس الرقم؛ القيد
   * الفريد (dedupeKey) يرفض الثاني فنعيد المحاولة (fundTreasury ذرّيّ داخل withTx، والمفتاح المكرّر يعود idempotent).
   */
  fundTreasury: managerBranchScopedProcedure
    .use(requireModule("treasury", "FULL"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "المبلغ مبلغ غير سالب"),
        description: z.string().min(1, "التبرير مطلوب").max(500),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDup(() => fundTreasury(
        {
          branchId: input.branchId,
          amount: input.amount,
          description: input.description,
          notes: input.notes ?? null,
          clientRequestId: input.clientRequestId,
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
      ));
      await logAudit(ctx, {
        action: "treasury.fund",
        entityType: "receipt",
        entityId: res.receiptId,
        newValue: {
          referenceNumber: res.referenceNumber,
          amount: input.amount,
          branchId: input.branchId,
          treasuryBalanceAfter: res.treasuryBalanceAfter,
        },
      });
      return res;
    }),

  /** عكس تغذية رأس المال للخزينة (TF-*) بسند تعويضي معاكس (CANCEL-TF-*). */
  reverseTreasuryFunding: treasuryManagerProcedure
    .input(
      z.object({
        receiptId: z.number().int().positive(),
        reason: z.string().trim().min(5, "سبب العكس مطلوب (5 أحرف على الأقل)").max(500),
        clientRequestId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDup(() =>
        reverseTreasuryFunding(input, {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? -1 : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        }),
      );
      await logAudit(ctx, {
        action: "treasury.reverseFunding",
        entityType: "receipt",
        entityId: res.reversalReceiptId,
        newValue: {
          originalReceiptId: res.originalReceiptId,
          reversalReferenceNumber: res.reversalReferenceNumber,
          reason: input.reason,
          treasuryBalanceAfter: res.treasuryBalanceAfter,
        },
      });
      return res;
    }),
});
