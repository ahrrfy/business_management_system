// المزوّدون — راوتر البطاقات الرقمية والاشتراكات (ش٣).
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "../../../shared/errors";
import { canCrossBranches } from "../../lib/branchAuthority";
import { nonNegMoneyString } from "../../lib/schemas";
import { providerService } from "../../services/digitalCards";
import { withTx } from "../../services/tx";
import { canSeeCostForUser, digitalCardsAdminReadProcedure, digitalCardsManagerProcedure, router } from "../../trpc";
import { actorOf, idInput, requireDb, type Ctx } from "./shared";

const providerTypeEnum = z.enum(["TELECOM", "GLOBAL_CARDS", "EDUCATIONAL", "OTHER"]);
const settlementModeEnum = z.enum(["PREPAID", "POSTPAID"]);
const recognitionModeEnum = z.enum(["PRINCIPAL_GROSS"]);
const referencePolicyEnum = z.enum(["REQUIRED", "OPTIONAL", "NONE"]);
const settlementCycleEnum = z.enum(["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY", "ON_DEMAND"]);

function assertCentralCatalogAuthority(ctx: Ctx) {
  if (!canCrossBranches(ctx.user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تعديل سجل المزوّد المركزي",
        why: "إضافة أو تعديل أو تعطيل مزوّدي البطاقات المركزيين يؤثّر على كل الفروع وهو محصور بالإدارة العامة أو المالك",
        doThis: "اطلب من المالك أو مدير النظام تنفيذ التعديل على سجل المزوّد المركزي",
      }),
    });
  }
}

export const providersRouter = router({
  list: digitalCardsAdminReadProcedure.query(async ({ ctx }) => {
    const rows = await providerService.listProviders(requireDb());
    if (canSeeCostForUser(ctx.user)) return rows;
    return rows.map((r) => ({ ...r, currentBalance: null }));
  }),

  get: digitalCardsAdminReadProcedure
    .input(idInput)
    .query(async ({ input, ctx }) => {
      const row = await providerService.getProvider(requireDb(), input.id);
      if (canSeeCostForUser(ctx.user)) return row;
      return { ...row, currentBalance: null };
    }),

  create: digitalCardsManagerProcedure
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        providerType: providerTypeEnum,
        settlementMode: settlementModeEnum,
        recognitionMode: recognitionModeEnum.default("PRINCIPAL_GROSS"),
        referencePolicy: referencePolicyEnum.default("REQUIRED"),
        settlementCycle: settlementCycleEnum.default("ON_DEMAND"),
        lowBalanceThreshold: nonNegMoneyString.optional(),
        logoUrl: z.string().max(3_000_000).nullish(),
        notes: z.string().max(2000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCentralCatalogAuthority(ctx);
      return withTx((tx) => providerService.createProvider(tx, input, actorOf(ctx)));
    }),

  update: digitalCardsManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        providerType: providerTypeEnum.optional(),
        settlementMode: settlementModeEnum.optional(),
        recognitionMode: recognitionModeEnum.optional(),
        referencePolicy: referencePolicyEnum.optional(),
        settlementCycle: settlementCycleEnum.optional(),
        lowBalanceThreshold: nonNegMoneyString.optional(),
        logoUrl: z.string().max(3_000_000).nullish(),
        notes: z.string().max(2000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCentralCatalogAuthority(ctx);
      return withTx((tx) => providerService.updateProvider(tx, input, actorOf(ctx)));
    }),

  applyLogoToOfferings: digitalCardsManagerProcedure
    .input(
      z.object({
        providerId: z.number().int().positive(),
        logoUrl: z.string().max(3_000_000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCentralCatalogAuthority(ctx);
      return withTx((tx) => providerService.applyLogoToOfferings(tx, input, actorOf(ctx)));
    }),

  toggle: digitalCardsManagerProcedure
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      assertCentralCatalogAuthority(ctx);
      return withTx((tx) => providerService.updateProvider(tx, input, actorOf(ctx)));
    }),
});
