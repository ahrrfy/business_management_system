// العروض (البطاقات/الاشتراكات) — راوتر البطاقات الرقمية والاشتراكات.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { nonNegMoneyString } from "../../lib/schemas";
import { offeringService, pricingService } from "../../services/digitalCards";
import { withTx } from "../../services/tx";
import { canSeeCostForUser, digitalCardsAdminReadProcedure, digitalCardsManagerProcedure, router } from "../../trpc";
import { actorOf, idInput, requireDb, scopedBranchOf } from "./shared";

const offeringTypeEnum = z.enum(["TELECOM_CARD", "GLOBAL_CARD", "EDUCATIONAL_SUBSCRIPTION", "OTHER"]);
const pricingModeEnum = z.enum(["FIXED_MARGIN", "PERCENT_MARGIN", "FIXED_PLUS_PERCENT", "FIXED_SELL_PRICE"]);

const offeringBranchSchema = z.object({
  branchId: z.number().int().positive(),
  walletId: z.number().int().positive().nullish(),
  isFavorite: z.boolean().optional(),
  displayOrder: z.number().int().min(0).max(9999).optional(),
});

export const offeringsRouter = router({
  list: digitalCardsAdminReadProcedure
    .input(
      z
        .object({
          providerId: z.number().int().positive().optional(),
          offeringType: offeringTypeEnum.optional(),
          isActive: z.boolean().optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      const rows = await offeringService.listOfferings(requireDb(), {
        ...(input ?? {}),
        ...(scoped != null ? { branchId: scoped } : {}),
      });
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({
        ...r,
        fixedMargin: null as unknown as string,
        marginPercent: null as unknown as string,
        minimumMargin: null as unknown as string,
      }));
    }),

  get: digitalCardsAdminReadProcedure
    .input(idInput)
    .query(async ({ input, ctx }) => {
      const row = await offeringService.getOffering(requireDb(), input.id, scopedBranchOf(ctx));
      if (canSeeCostForUser(ctx.user)) return row;
      return {
        ...row,
        fixedMargin: null as unknown as string,
        marginPercent: null as unknown as string,
        minimumMargin: null as unknown as string,
      };
    }),

  create: digitalCardsManagerProcedure
    .input(
      z.object({
        providerId: z.number().int().positive(),
        offeringType: offeringTypeEnum,
        name: z.string().min(1).max(200),
        requiresStudentData: z.boolean().optional(),
        subscriptionDurationDays: z.number().int().min(1).max(3650).nullish(),
        faceValue: nonNegMoneyString.nullish(),
        faceCurrency: z.string().length(3).nullish(),
        pricingMode: pricingModeEnum,
        fixedMargin: nonNegMoneyString.optional(),
        marginPercent: nonNegMoneyString.optional(),
        minimumMargin: nonNegMoneyString.optional(),
        roundingStep: nonNegMoneyString.optional(),
        priceValidityHours: z.number().int().positive().max(8760).nullish(),
        cardColorToken: z.string().max(30).nullish(),
        imageUrl: z.string().max(3_000_000).nullish(),
        categoryId: z.number().int().positive().nullish(),
        productId: z.number().int().positive().nullish(),
        branches: z.array(offeringBranchSchema).min(1),
        initialPrice: z
          .object({
            businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            providerShare: nonNegMoneyString,
            sellPrice: nonNegMoneyString,
          })
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (scopedBranchOf(ctx) != null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر انشاء البطاقة الرقمية",
            why: "تعريف البطاقات في الكتالوج المركزي محصور بالادارة العامة او المالك",
            doThis: "اطلب من مسؤول النظام اضافة البطاقة وربطها بفرعك",
          }),
        });
      }
      const actor = actorOf(ctx);
      return withTx(async (tx) => {
        const created = await offeringService.createOffering(tx, input, actor);
        if (input.initialPrice) {
          for (const b of input.branches) {
            const { batchId } = await pricingService.createOrGetDraft(
              tx,
              {
                branchId: b.branchId,
                providerId: input.providerId,
                businessDate: input.initialPrice.businessDate,
              },
              actor,
            );
            await pricingService.saveDraft(
              tx,
              {
                batchId,
                lines: [
                  {
                    offeringId: created.offeringId,
                    providerShare: input.initialPrice.providerShare,
                    sellPrice: input.initialPrice.sellPrice,
                  },
                ],
              },
              actor,
            );
          }
        }
        return created;
      });
    }),

  update: digitalCardsManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().min(1).max(200).optional(),
        offeringType: offeringTypeEnum.optional(),
        requiresStudentData: z.boolean().optional(),
        subscriptionDurationDays: z.number().int().min(1).max(3650).nullish(),
        faceValue: nonNegMoneyString.nullish(),
        faceCurrency: z.string().length(3).nullish(),
        pricingMode: pricingModeEnum.optional(),
        fixedMargin: nonNegMoneyString.optional(),
        marginPercent: nonNegMoneyString.optional(),
        minimumMargin: nonNegMoneyString.optional(),
        roundingStep: nonNegMoneyString.optional(),
        priceValidityHours: z.number().int().positive().max(8760).nullish(),
        cardColorToken: z.string().max(30).nullish(),
        imageUrl: z.string().max(3_000_000).nullish(),
        branches: z.array(offeringBranchSchema).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      withTx((tx) =>
        offeringService.updateOffering(tx, input, actorOf(ctx), scopedBranchOf(ctx)),
      ),
    ),

  toggle: digitalCardsManagerProcedure
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      if (scopedBranchOf(ctx) != null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تغيير حالة البطاقة المركزية",
            why: "تعطيل او تفعيل البطاقة على مستوى الشركة محصور بالادارة العامة او المالك",
            doThis: "راجع مسؤول النظام لتغيير حالة البطاقة في الكتالوج العام",
          }),
        });
      }
      return withTx((tx) => offeringService.updateOffering(tx, input, actorOf(ctx), null));
    }),

  reorder: digitalCardsManagerProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        order: z
          .array(
            z.object({
              offeringId: z.number().int().positive(),
              displayOrder: z.number().int().min(0).max(9999),
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (scopedBranchOf(ctx) != null && input.branchId !== scopedBranchOf(ctx)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن إعادة ترتيب بطاقات فرع آخر" });
      }
      return withTx((tx) => offeringService.reorderOfferings(tx, input, actorOf(ctx)));
    }),
});
