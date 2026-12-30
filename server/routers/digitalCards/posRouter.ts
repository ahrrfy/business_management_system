// شبكة بطاقات نقطة البيع (ش٥) — راوتر البطاقات الرقمية والاشتراكات.
// البوّابة الوحيدة المتاحة للكاشير على هذه الوحدة. المخرَج بلا تكلفة/هامش/رصيد —
// محجوبةٌ في طبقة الاستعلام نفسها (posCards.ts) لا في العرض.
import { z } from "zod";
import { posCardsService } from "../../services/digitalCards";
import { digitalCardsPosProcedure, router } from "../../trpc";
import { requireDb, scopedBranchOf } from "./shared";

export const posRouter = router({
  listCards: digitalCardsPosProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        category: z.enum(["FAVORITES", "TELECOM", "GLOBAL", "EDUCATIONAL", "ALL"]).optional(),
        providerId: z.number().int().positive().optional(),
        q: z.string().max(120).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      // الفرع يُفرَض خادمياً: غير المرتفع يقرأ فرعه مهما أرسل (منع IDOR عبر branchId).
      const scoped = scopedBranchOf(ctx);
      return posCardsService.listCards(requireDb(), { ...input, branchId: scoped ?? input.branchId });
    }),

  /** تأكيد السعر قبل إضافة البطاقة للسلة — لا يُنشئ أثراً مالياً، فقط يُثبّت سعر الخادم. */
  confirmCard: digitalCardsPosProcedure
    .input(z.object({ branchId: z.number().int().positive(), offeringId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      return posCardsService.confirmCard(requireDb(), {
        branchId: scoped ?? input.branchId,
        offeringId: input.offeringId,
      });
    }),

  /** فحص تكرار داخلي فقط؛ لا يتصل بجهاز المزوّد أو منصته. */
  validateReference: digitalCardsPosProcedure
    .input(z.object({
      branchId: z.number().int().positive(),
      offeringId: z.number().int().positive(),
      providerReference: z.string().max(120),
    }))
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      return posCardsService.assertReferenceAvailable(requireDb(), {
        ...input,
        branchId: scoped ?? input.branchId,
      });
    }),

  /** فحص جاهزية السلة والمحفظة وسقف ائتمان العميل قبل سحب البطاقة المصرفية. */
  preflightSale: digitalCardsPosProcedure
    .input(z.object({
      branchId: z.number().int().positive(),
      paymentMethod: z.enum(["CASH", "CARD", "CREDIT"]),
      customerId: z.number().int().positive().nullish(),
      expectedTotal: z.string().regex(/^\d+(\.\d{1,2})?$/).nullish(),
      hasCreditOverride: z.boolean().optional(),
      lines: z.array(z.object({
        offeringId: z.number().int().positive(),
        priceVersionId: z.number().int().positive(),
        expectedSellPrice: z.string().regex(/^\d+(\.\d{1,2})?$/),
        providerReference: z.string().max(120).nullish(),
        providerBasketKey: z.string().max(64).nullish(),
      })).min(1).max(50),
    }))
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      return posCardsService.preflightSaleWithDb({
        ...input,
        branchId: scoped ?? input.branchId,
      });
    }),
});
