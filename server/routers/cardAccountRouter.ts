// راوتر «حساب البطاقة/البنك» — قراءة الرصيد/الحركات المشتقّة + لقطات المطابقة.
//
// RBAC: reportViewerProcedure (manager/accountant/auditor + منح صريح reports≥READ) — نفس بوّابة
// التقارير المالية (§٦ الخطّ الأحمر): أموال البطاقة بيانٌ ماليّ يُحجَب عن الكاشير/المخزن. البوّابة
// أيضاً تَرفض طلب فرعٍ غير فرع غير-الأدمن (عزل IDOR). الإنشاء يُحجَب عن المدقّق (auditor) — قراءةٌ فقط.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { reportViewerProcedure, requireAtomicPermission, router, treasuryManagerProcedure } from "../trpc";
import { logAudit } from "../services/auditService";
import { retryOnDup } from "../lib/retryDup";
import { moneyString, positiveMoneyString, ymdDate } from "../lib/schemas";
import { canonicalOperationAllowed } from "../operationAuthorization";

/** أدوار كتابة المطابقة: المدير/المحاسب (+admin). القراءة أوسع (تشمل المدقّق ومنح reports الصريحة)
 *  لكنّ الكتابة (سجلّ تدقيقيّ ماليّ) مقصورة على هؤلاء — لا يكفي منحُ «تقارير: قراءة» لدورٍ آخر. */
const RECON_WRITERS = new Set(["admin", "manager", "accountant"]);
import {
  createCardReconciliation,
  deleteCardReconciliation,
  getCardMovements,
  getCardSummary,
  listCardReconciliations,
  reverseCardBatchSettlement,
  settleCardBatchToTreasury,
  type CardScope,
} from "../services/cardAccountService";

function scopeOf(ctx: { user: { role: string; branchId?: number | null; isOwner?: boolean | null } }): CardScope {
  return {
    role: ctx.user.role,
    branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
    isOwner: Boolean(ctx.user.isOwner),
  };
}

const branchInput = z.number().int().positive().optional();
/** ش٥ — نوع الحساب المشتقّ: بطاقة/بنك (افتراضيّ) أو رصيد زين (TELECOM). */
const accountKindInput = z.enum(["CARD", "TELECOM"]).optional();

export const cardAccountRouter = router({
  /** ملخّص الرصيد الجاري + دخل/صرف اليوم + آخر لقطة مطابقة. */
  summary: reportViewerProcedure
    .use(requireAtomicPermission("treasury.card_account.view"))
    .input(z.object({ branchId: branchInput, accountKind: accountKindInput }).optional())
    .query(({ input, ctx }) => getCardSummary(input ?? {}, scopeOf(ctx))),

  /** حركات حساب البطاقة (دخل/صرف) برصيدٍ جارٍ لكل صفّ (للفرع المحدَّد) + إجماليات النطاق. */
  movements: reportViewerProcedure
    .use(requireAtomicPermission("treasury.card_account.view"))
    .input(
      z
        .object({
          branchId: branchInput,
          from: ymdDate.optional(),
          to: ymdDate.optional(),
          direction: z.enum(["IN", "OUT"]).optional(),
          // بحث نصّي (الوصف/المرجع/رقم السند/الطرف الحرّ/آخر ٤ أرقام) + نوع مصدر الحركة —
          // وظيفة الشاشة الأساسية (مطابقة كشف البنك بحثاً عن حركة بعينها).
          q: z.string().trim().min(1).max(200).optional(),
          sourceType: z.enum(["VOUCHER", "INVOICE_PAYMENT", "WORK_ORDER", "DRAFT_DEPOSIT", "OTHER"]).optional(),
          accountKind: accountKindInput,
          limit: z.number().int().min(1).max(500).optional(),
          offset: z.number().int().min(0).optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => getCardMovements(input ?? {}, scopeOf(ctx))),

  /** سجلّ لقطات المطابقة السابقة. */
  reconciliations: reportViewerProcedure
    .use(requireAtomicPermission("treasury.card_account.view"))
    .input(z.object({ branchId: branchInput, accountKind: accountKindInput, limit: z.number().int().min(1).max(200).optional() }).optional())
    .query(({ input, ctx }) => listCardReconciliations(input ?? {}, scopeOf(ctx))),

  /** إنشاء لقطة مطابقة: النظام يحسب الرصيد المتوقَّع، والمستخدم يُدخل رصيد كشف البنك ⇒ الفرق. */
  createReconciliation: reportViewerProcedure
    .use(requireAtomicPermission("treasury.card_account.reconcile"))
    .input(
      z.object({
        branchId: branchInput,
        accountKind: accountKindInput,
        asOfDate: ymdDate,
        // موقَّع: الحساب قد يكون بالسالب (صرف البطاقة يفوق دخلها/سحب على المكشوف) — الخدمة/القاعدة
        // تتعاملان مع systemBalance/difference موقَّعَين.
        statementBalance: moneyString,
        statementLabel: z.string().max(120).optional(),
        note: z.string().max(1000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // بوّابة كتابة صريحة: الإنشاء (سجلّ تدقيقيّ ماليّ) للمدير/المحاسب فقط — منحُ «تقارير: قراءة»
      // لدورٍ آخر (كاشير/مخزن عبر override) يُتيح القراءة لا الكتابة، والمدقّق قارئٌ فقط.
      if (!canonicalOperationAllowed(ctx.user, "cardAccount.createReconciliation") && !RECON_WRITERS.has(ctx.user.role) && !ctx.user.isOwner) {
        throw new TRPCError({ code: "FORBIDDEN", message: "إنشاء سجلّ المطابقة للمدير/المحاسب فقط — الوصول القرائيّ لا يكفي." });
      }
      const res = await createCardReconciliation(input, {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        isOwner: Boolean(ctx.user.isOwner),
      });
      // أثرٌ تدقيقيّ: مطابقة حساب البطاقة سجلٌّ ماليّ حسّاس (رصيد النظام مقابل كشف البنك + الفرق) — يُدوَّن مُنشئه (تدقيق ٢٥/٧).
      await logAudit(ctx, {
        action: "cardAccount.reconcile",
        entityType: "cardReconciliation",
        entityId: Number(res.id),
        newValue: { branchId: res.branchId, asOfDate: res.asOfDate, systemBalance: res.systemBalance, statementBalance: res.statementBalance, difference: res.difference },
      });
      return res;
    }),

  /** تصفية حساب البطاقة المصرفية (الماستر) أو زين كاش (TELECOM) إلى خزينة الفرع مع عمولة (MDR). */
  settleBatch: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.card_account.reconcile"))
    .input(
      z.object({
        branchId: branchInput,
        accountKind: accountKindInput,
        grossAmount: positiveMoneyString,
        feeAmount: z.string().regex(/^\d+(\.\d{1,2})?$/, "عمولة غير صالحة").optional(),
        referenceNote: z.string().trim().max(240).optional(),
        clientRequestId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDup(() =>
        settleCardBatchToTreasury(input, {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
          isOwner: Boolean(ctx.user.isOwner),
        }),
      );
      await logAudit(ctx, {
        action: "cardAccount.settleBatch",
        entityType: "receipt",
        entityId: res.treasuryInReceiptId,
        branchId: res.branchId,
        newValue: {
          settlementReference: res.settlementReference,
          grossAmount: res.grossAmount,
          feeAmount: res.feeAmount,
          netTreasuryAmount: res.netTreasuryAmount,
          cardBalanceAfter: res.cardBalanceAfter,
          treasuryBalanceAfter: res.treasuryBalanceAfter,
        },
      });
      return res;
    }),

  /** عكس تصفية دفعة بطاقة مصرفية (CBS-*) بقيد عكسي متوازن وإعادة الصافي من الخزينة لحساب البطاقة. */
  reverseBatchSettlement: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.card_account.reconcile"))
    .input(
      z.object({
        settlementReference: z.string().trim().min(5).max(80),
        reason: z.string().trim().min(5).max(300),
        clientRequestId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDup(() =>
        reverseCardBatchSettlement(input, {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
          isOwner: Boolean(ctx.user.isOwner),
        }),
      );
      await logAudit(ctx, {
        action: "cardAccount.reverseBatchSettlement",
        entityType: "receipt",
        entityId: res.treasuryOutReceiptId,
        branchId: res.branchId,
        newValue: {
          settlementReference: res.settlementReference,
          reversalReference: res.reversalReference,
          grossAmount: res.grossAmount,
          feeAmount: res.feeAmount,
          netTreasuryAmount: res.netTreasuryAmount,
          reason: input.reason,
          cardBalanceAfter: res.cardBalanceAfter,
          treasuryBalanceAfter: res.treasuryBalanceAfter,
        },
      });
      return res;
    }),

  /** حذف لقطة مطابقة بطاقة أو زين كاش أُدخلت بالخطأ (لا تمس القيود ولا الإيصالات). */
  deleteReconciliation: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.card_account.reconcile"))
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z.string().trim().min(5).max(300),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await deleteCardReconciliation(input, {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        isOwner: Boolean(ctx.user.isOwner),
      });
      await logAudit(ctx, {
        action: "cardAccount.deleteReconciliation",
        entityType: "cardReconciliation",
        entityId: res.id,
        branchId: res.branchId,
        newValue: { asOfDate: res.asOfDate, reason: input.reason },
      });
      return res;
    }),
});
