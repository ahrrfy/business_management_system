import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "../../shared/errors";
import { nonNegMoneyString, percentString } from "../lib/schemas";
import { auditMetadataFromContext } from "../services/auditService";
import {
  codeHash,
  createCrmCampaign,
  createCrmCouponProgram,
  createUnifiedCrmCouponProgram,
  exportCrmCouponsPdf,
  getCrmDashboard,
  issueCrmCoupons,
  listCrmCampaigns,
  listCrmCouponBatches,
  listCrmCouponPrograms,
  listIssuedCrmCoupons,
  markCrmCouponVoid,
  normalizeCode,
  previewCrmCoupon,
  setCrmCouponProgramStatus,
  transitionCrmCampaign,
  updateCrmCampaign,
  updateCrmCouponProgram,
  type CrmActor,
} from "../services/crm/crmRouterOperations";
import type { TrpcContext } from "../context";
import { campaignsManagerProcedure, campaignsReadProcedure, canSeeCostForUser, router } from "../trpc";

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ يجب أن يكون YYYY-MM-DD");
const campaignStatus = z.enum(["DRAFT", "REVIEW", "APPROVED", "SCHEDULED", "ACTIVE", "PAUSED", "ENDED"]);
const programStatus = z.enum(["DRAFT", "ACTIVE", "PAUSED", "ENDED"]);

const promotionDesignSchema = z.object({
  title: z.string().max(80).optional(),
  subtitle: z.string().max(140).optional(),
  terms: z.string().max(500).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  activeDays: z.array(z.number().int().min(0).max(6)).max(7).optional().nullable(),
  isAutoBounceBack: z.boolean().optional(),
  autoBounceBackMinInvoice: nonNegMoneyString.optional().nullable(),
  bounceBackValidityDays: z.number().int().min(1).max(365).optional().nullable(),
  bounceBackPrefix: z.string().trim().max(12).optional().nullable(),
  bounceBackHeadline: z.string().trim().max(100).optional().nullable(),
}).optional();

function toCrmActor(
  ctx: Pick<TrpcContext, "req" | "sessionId"> & {
    user: NonNullable<TrpcContext["user"]>;
  },
): CrmActor {
  return {
    id: ctx.user.id,
    role: ctx.user.role,
    branchId: ctx.user.branchId ?? null,
    isOwner: Boolean(ctx.user.isOwner),
    audit: auditMetadataFromContext(ctx),
  };
}

function assertManualIssueProgramAllowed(program: { isFirstOrderSelfService: boolean }): void {
  if (program.isFirstOrderSelfService) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن إصدار دفعة يدوية لكوبون الطلب الأول",
        why: "هذا البرنامج يصدر رمزاً شخصياً فقط عندما يطلبه العميل قبل أول طلب متجر",
        doThis: "دع العميل يطلب الكوبون من صفحة الولاء، أو أنشئ برنامجاً عادياً للإصدار الإداري",
      }),
    });
  }
}

export const crmRouter = router({
  dashboard: campaignsReadProcedure.query(({ ctx }) => getCrmDashboard(toCrmActor(ctx))),

  campaigns: router({
    list: campaignsReadProcedure.query(({ ctx }) => listCrmCampaigns(toCrmActor(ctx))),

    create: campaignsManagerProcedure.input(z.object({
      name: z.string().trim().min(2).max(255),
      objective: z.string().trim().max(4000).nullish(),
      branchId: z.number().int().positive().nullish(),
      startsOn: ymd.nullish(),
      endsOn: ymd.nullish(),
      ownerUserId: z.number().int().positive().nullish(),
    })).mutation(({ input, ctx }) => createCrmCampaign(toCrmActor(ctx), input)),

    transition: campaignsManagerProcedure
      .input(z.object({ id: z.number().int().positive(), status: campaignStatus }))
      .mutation(({ input, ctx }) => transitionCrmCampaign(toCrmActor(ctx), input)),

    update: campaignsManagerProcedure
      .input(z.object({
        id: z.number().int().positive(),
        name: z.string().trim().min(2).max(255),
        objective: z.string().trim().max(4000).nullish(),
        startsOn: ymd.nullish(),
        endsOn: ymd.nullish(),
      }))
      .mutation(({ input, ctx }) => updateCrmCampaign(toCrmActor(ctx), input)),
  }),

  coupons: router({
    /** معاينة الكوبون للـPOS. لا تستهلكه؛ إعادة التحقق والاستهلاك الحاسمان يجريان داخل sales.create. */
    preview: campaignsReadProcedure.input(z.object({
      code: z.string().trim().min(3).max(64),
      branchId: z.number().int().positive(),
      customerId: z.number().int().positive().nullish(),
      customerTier: z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]),
      lines: z.array(z.object({
        productId: z.number().int().positive(),
        variantId: z.number().int().positive(),
        productUnitId: z.number().int().positive(),
        unitPrice: z.string().regex(/^\d+(\.\d{1,2})?$/),
        quantity: z.number().int().positive().max(100000),
        hasContractPrice: z.boolean().default(false),
      })).min(1).max(200),
    })).mutation(({ input, ctx }) => previewCrmCoupon(toCrmActor(ctx), input)),

    programs: campaignsReadProcedure.query(async ({ ctx }) => {
      const rows = await listCrmCouponPrograms(toCrmActor(ctx));
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((row) => ({
        ...row,
        linkedGrossProfit: null as unknown as string,
      }));
    }),

    createProgram: campaignsManagerProcedure.input(z.object({
      campaignId: z.number().int().positive().nullish(),
      promotionId: z.number().int().positive(),
      name: z.string().trim().min(2).max(255),
      branchId: z.number().int().positive().nullish(),
      validFrom: ymd,
      validTo: ymd.nullish(),
      perCouponLimit: z.number().int().min(1).max(1000).default(1),
      perCustomerLimit: z.number().int().min(1).max(1000).default(1),
      isFirstOrderSelfService: z.boolean().default(false),
      codePrefix: z.string().trim().min(1).max(12).default("CRM"),
      design: promotionDesignSchema,
      affiliateName: z.string().trim().max(255).optional(),
      affiliatePhone: z.string().trim().max(32).optional(),
      affiliateCommissionRate: percentString.default("0.00"),
    })).mutation(({ input, ctx }) => createCrmCouponProgram(toCrmActor(ctx), input)),

    /** إنشاء موحّد للعرض الترويجي وبرنامج الكوبونات معاً في معاملة ذرية واحدة */
    createUnified: campaignsManagerProcedure.input(z.object({
      archetype: z.enum(["COUPON_BATCH", "AFFILIATE", "BOUNCE_BACK", "FIRST_ORDER", "DIRECT_PROMO"]).default("COUPON_BATCH"),
      applicationMode: z.enum(["COUPON", "AUTO"]).default("COUPON"),
      name: z.string().trim().min(2).max(255),
      description: z.string().trim().max(1000).optional(),
      codePrefix: z.string().trim().max(12).default("CRM"),
      type: z.enum(["PERCENT", "AMOUNT"]),
      status: z.enum(["DRAFT", "ACTIVE"]).default("ACTIVE"),
      discountPercent: percentString.optional(),
      discountAmount: nonNegMoneyString.optional(),
      maxDiscountAmount: nonNegMoneyString.optional(),
      minOrderSpend: nonNegMoneyString.default("0"),
      freeShipping: z.boolean().default(false),
      shippingDiscountAmount: nonNegMoneyString.default("0"),
      scope: z.enum(["ALL", "CATEGORIES", "PRODUCTS"]).default("ALL"),
      targetCategoryIds: z.array(z.number().int().positive()).max(500).optional(),
      targetProductIds: z.array(z.number().int().positive()).max(500).optional(),
      customerTier: z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]).optional(),
      branchId: z.number().int().positive().nullish(),
      validFrom: ymd,
      validTo: ymd.nullish(),
      perCouponLimit: z.number().int().min(1).max(1000).default(1),
      perCustomerLimit: z.number().int().min(1).max(1000).default(1),
      isFirstOrderSelfService: z.boolean().default(false),
      initialBatchCount: z.number().int().min(0).max(500).default(0),
      customCodes: z.array(z.string().trim().min(2).max(32)).max(500).optional(),
      exportPdfOnCreate: z.boolean().default(false),
      affiliateName: z.string().trim().max(255).optional(),
      affiliatePhone: z.string().trim().max(32).optional(),
      affiliateCommissionRate: percentString.default("0.00"),
      design: promotionDesignSchema,
      campaignId: z.number().int().positive().nullish(),
    })).mutation(({ input, ctx }) => createUnifiedCrmCouponProgram(toCrmActor(ctx), input)),

    setProgramStatus: campaignsManagerProcedure
      .input(z.object({ programId: z.number().int().positive(), status: programStatus }))
      .mutation(({ input, ctx }) => setCrmCouponProgramStatus(toCrmActor(ctx), input)),

    updateProgram: campaignsManagerProcedure
      .input(z.object({
        programId: z.number().int().positive(),
        name: z.string().trim().min(2).max(255),
        validTo: ymd.nullish(),
        campaignId: z.number().int().positive().nullish(),
      }))
      .mutation(({ input, ctx }) => updateCrmCouponProgram(toCrmActor(ctx), input)),

    issue: campaignsManagerProcedure.input(z.object({
      programId: z.number().int().positive(),
      count: z.number().int().min(1).max(500),
      customerId: z.number().int().positive().nullish(),
    })).mutation(({ input, ctx }) =>
      issueCrmCoupons(toCrmActor(ctx), input, assertManualIssueProgramAllowed),
    ),

    batches: campaignsReadProcedure
      .input(
        z.object({
          programId: z.number().int().positive(),
          limit: z.number().int().positive().max(200).default(50),
          offset: z.number().int().min(0).default(0),
        }),
      )
      .query(({ input, ctx }) => listCrmCouponBatches(toCrmActor(ctx), input)),

    listIssued: campaignsReadProcedure
      .input(z.object({
        programId: z.number().int().positive(),
        limit: z.number().int().positive().max(500).default(50),
        offset: z.number().int().min(0).default(0),
        q: z.string().trim().max(64).optional(),
        status: z.enum(["ACTIVE", "REDEEMED", "VOID"]).optional(),
      }))
      .query(({ input, ctx }) => listIssuedCrmCoupons(toCrmActor(ctx), input)),

    void: campaignsManagerProcedure
      .input(z.object({ couponId: z.number().int().positive() }))
      .mutation(({ input, ctx }) => markCrmCouponVoid(toCrmActor(ctx), input)),

    exportPdf: campaignsReadProcedure
      .input(z.object({
        programId: z.number().int().positive(),
        codes: z.array(z.string().min(1)).max(500).optional(),
      }))
      .mutation(({ input, ctx }) => exportCrmCouponsPdf(toCrmActor(ctx), input)),
  }),
});

export { codeHash, normalizeCode };
