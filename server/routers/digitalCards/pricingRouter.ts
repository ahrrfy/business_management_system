// أسعار اليوم (ش٤) — راوتر البطاقات الرقمية والاشتراكات.
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { nonNegMoneyString } from "../../lib/schemas";
import { pricingService } from "../../services/digitalCards";
import { withTx } from "../../services/tx";
import { canSeeCostForUser, digitalCardsAdminReadProcedure, digitalCardsManagerProcedure, digitalCardsPosProcedure, router } from "../../trpc";
import { actorOf, requireDb, scopedBranchOf, type Ctx } from "./shared";

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

const scopeInput = z.object({
  branchId: z.number().int().positive(),
  providerId: z.number().int().positive(),
  businessDate: ymd,
});

const priceDraftScopeInput = scopeInput.extend({
  changeReason: z.string().trim().min(3).max(300).nullish(),
});

const lineInput = z.object({
  offeringId: z.number().int().positive(),
  providerShare: nonNegMoneyString,
  // سعر البيع يُدخل صراحةً في شاشة أسعار اليوم. إبقاؤه اختيارياً يحافظ على
  // تكامل الواجهات/العملاء القديمة التي كانت ترسل التكلفة فقط.
  sellPrice: nonNegMoneyString.optional(),
});

const uniqueLinesInput = z.array(lineInput).min(1).max(500).superRefine((lines, ctx) => {
  const seen = new Set<number>();
  lines.forEach((line, index) => {
    if (seen.has(line.offeringId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, "offeringId"],
        message: "البطاقة مكررة في قائمة الأسعار",
      });
    }
    seen.add(line.offeringId);
  });
});

/** يفرض فرع المستخدم على أي نطاق قادم من العميل (منع IDOR عبر branchId). */
function assertBranch(ctx: Ctx, branchId: number) {
  const scoped = scopedBranchOf(ctx);
  if (scoped != null && branchId !== scoped) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا صلاحية على فرع آخر" });
  }
}

function redactBigChangeLine<T extends {
  currentShare: string | null;
  newShare: string | null;
  providerShareChangePercent?: string | null;
  sellPriceChangePercent?: string | null;
  changePercent: string;
}>(b: T) {
  return {
    ...b,
    currentShare: null,
    newShare: null,
    providerShareChangePercent: undefined,
    changePercent: b.sellPriceChangePercent ?? "0.00",
  };
}

export const pricingRouter = router({
  getMorningSheet: digitalCardsAdminReadProcedure.input(scopeInput).query(async ({ input, ctx }) => {
    assertBranch(ctx, input.branchId);
    const sheet = await pricingService.getMorningSheet(requireDb(), input);
    if (canSeeCostForUser(ctx.user)) return sheet;
    return {
      ...sheet,
      rows: sheet.rows.map((r) => ({
        ...r,
        minimumMargin: null,
        fixedMargin: null,
        marginPercent: null,
        currentProviderShare: null,
        draftProviderShare: null,
        draftMarginAmount: null,
      })),
      bigChanges: sheet.bigChanges.map((b) => redactBigChangeLine(b)),
    };
  }),

  /** معاينة السعر خادمياً — الواجهة لا تعيد بناء معادلة التقريب (§٧.٣). */
  preview: digitalCardsAdminReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        providerId: z.number().int().positive(),
        lines: z.array(lineInput).max(500),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertBranch(ctx, input.branchId);
      const rows = await pricingService.previewPrices(requireDb(), input);
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({
        ...r,
        providerShare: null,
        marginAmount: null,
        minimumMargin: null,
      }));
    }),

  copyPrevious: digitalCardsManagerProcedure.input(priceDraftScopeInput).mutation(async ({ input, ctx }) => {
    assertBranch(ctx, input.branchId);
    return withTx((tx) => pricingService.copyPrevious(tx, input, actorOf(ctx)));
  }),

  saveDraft: digitalCardsManagerProcedure
    .input(priceDraftScopeInput.extend({ lines: uniqueLinesInput }))
    .mutation(async ({ input, ctx }) => {
      assertBranch(ctx, input.branchId);
      const actor = actorOf(ctx);
      return withTx(async (tx) => {
        const { batchId } = await pricingService.createOrGetDraft(tx, input, actor);
        return pricingService.saveDraft(tx, { batchId, lines: input.lines }, actor);
      });
    }),

  /** الحفظ والنشر في معاملة واحدة — لا حالة وسطية بين مسودّة مكتوبة ودُفعة منشورة. */
  publish: digitalCardsManagerProcedure
    .input(priceDraftScopeInput.extend({ lines: uniqueLinesInput }))
    .mutation(async ({ input, ctx }) => {
      assertBranch(ctx, input.branchId);
      const actor = actorOf(ctx);
      return withTx(async (tx) => {
        const { batchId } = await pricingService.createOrGetDraft(tx, input, actor);
        await pricingService.saveDraft(tx, { batchId, lines: input.lines }, actor);
        return pricingService.publish(
          tx,
          { batchId, expectedOfferingIds: input.lines.map((line) => line.offeringId) },
          actor,
        );
      });
    }),

  cancelDraft: digitalCardsManagerProcedure
    .input(z.object({ batchId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) =>
        pricingService.cancelDraft(
          tx,
          { ...input, scopedBranchId: scopedBranchOf(ctx) },
          actorOf(ctx),
        ),
      ),
    ),

  /** §٧.١: اعتماد مديرٍ آخر لتغييرٍ ≥٥٠٪ في حصة المزوّد — يُجيز النشر ولا يَنشر. */
  approveBigChange: digitalCardsManagerProcedure
    .input(z.object({ batchId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await withTx((tx) =>
        pricingService.approveBigChange(
          tx,
          { ...input, scopedBranchId: scopedBranchOf(ctx) },
          actorOf(ctx),
        ),
      );
      if (canSeeCostForUser(ctx.user)) return res;
      return {
        ...res,
        approved: res.approved.map((b) => redactBigChangeLine(b)),
      };
    }),

  /** بلاغ الكاشير «السعر لدى الجهاز مختلف» — لا يغيّر سعراً بذاته (§٧.٥). */
  reportMismatch: digitalCardsPosProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        offeringId: z.number().int().positive(),
        reportedProviderShare: nonNegMoneyString,
        notes: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertBranch(ctx, input.branchId);
      return withTx((tx) => pricingService.reportMismatch(tx, input, actorOf(ctx)));
    }),

  mismatchReports: digitalCardsAdminReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        status: z.enum(["OPEN", "APPROVED", "REJECTED", "RESOLVED"]).optional(),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      const rows = await pricingService.listMismatchReports(requireDb(), {
        status: input?.status,
        branchId: scoped ?? input?.branchId ?? null,
      });
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({
        ...r,
        reportedProviderShare: null,
        currentProviderShare: null,
      }));
    }),

  approveMismatch: digitalCardsManagerProcedure
    .input(
      z.object({
        reportId: z.number().int().positive(),
        businessDate: ymd,
        sellPrice: nonNegMoneyString,
        newSellPrice: nonNegMoneyString.nullish(),
        notes: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      withTx((tx) =>
        pricingService.approveMismatch(
          tx,
          { ...input, scopedBranchId: scopedBranchOf(ctx) },
          actorOf(ctx),
        ),
      ),
    ),

  rejectMismatch: digitalCardsManagerProcedure
    .input(z.object({ reportId: z.number().int().positive(), notes: z.string().max(500).nullish() }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) =>
        pricingService.rejectMismatch(
          tx,
          { ...input, scopedBranchId: scopedBranchOf(ctx) },
          actorOf(ctx),
        ),
      ),
    ),
});
