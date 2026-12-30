import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { canSeeCostForUser, managerProcedure, router, workordersExecProcedure } from "../trpc";
import { canCrossBranches } from "../lib/branchAuthority";
import {
  nonNegMoneyString,
  positiveMoneyString,
  positiveQtyString,
  positiveRateString,
} from "../lib/schemas";
import { logAudit } from "../services/auditService";
import {
  COLOR_MODES,
  FINISHING_UNITS,
  PAPER_SIZE_CODES,
  PAPER_UPCHARGE_UNITS,
  PRICING_MODES,
} from "@shared/printPricing";
import { PRINT_MATERIAL_CONSUMPTION_BASES } from "@shared/workOrderInvoiceContract";
import {
  createFinishing,
  createPaperUpcharge,
  createWideMedia,
  deleteFacePrice,
  estimatePrintForUser,
  getPrintPricingBundleForUser,
  updateFinishing,
  updatePaperUpcharge,
  updatePrintPricingSettings,
  updateWideMedia,
  upsertFacePrice,
} from "../services/printPricing";

/**
 * محرّك تسعير الطباعة الرقمية (Digital) — حاسبة + إعدادات + ربط الأصناف المخزنية الخام.
 * القراءة متاحة لمنفّذي أوامر الشغل/الاستقبال مع حجب الكلفة والهامش لغير المخوّل (RBAC-07)،
 * وتعديل الإعدادات والهوامش محصور بالمدير المخوّل بالتكلفة.
 */

// نسبة الهامش (٪) — تسمح بأكثر من ١٠٠٪ (markup مشروع) لكن ضمن decimal(6,3) ≤ ٩٩٩٫٩٩٩.
const marginPercentString = z
  .string()
  .regex(/^\d+(\.\d{1,3})?$/, "نسبة هامش غير صالحة")
  .refine((s) => Number(s) <= 999.999, "نسبة الهامش مرتفعة جداً");

const positiveInt = z.number().int().min(1).max(1_000_000);

const consumptionBasisEnum = z.enum([
  ...PRINT_MATERIAL_CONSUMPTION_BASES,
  "PER_UNIT",
] as const);

const materialBindingFields = {
  materialVariantId: z.number().int().positive().nullable().optional(),
  consumptionBasis: consumptionBasisEnum.nullable().optional(),
  consumptionFactor: positiveRateString.nullable().optional(),
};

const commonEstimate = {
  applySetupFee: z.boolean().optional(),
  marginPercentOverride: marginPercentString.nullable().optional(),
};

const estimateInput = z.discriminatedUnion("category", [
  z.object({
    category: z.literal("SMALL"),
    paperSize: z.enum(PAPER_SIZE_CODES),
    colorMode: z.enum(COLOR_MODES),
    sides: z.union([z.literal(1), z.literal(2)]),
    copies: positiveInt,
    pagesPerCopy: positiveInt,
    paperUpchargeId: z.number().int().positive().nullable().optional(),
    finishingIds: z.array(z.number().int().positive()).max(30).optional(),
    ...commonEstimate,
  }),
  z.object({
    category: z.literal("WIDE"),
    mediaId: z.number().int().positive(),
    width: positiveQtyString, // بالمتر (موجب، ٣ منازل)
    height: positiveQtyString,
    quantity: positiveInt,
    finishingIds: z.array(z.number().int().positive()).max(30).optional(),
    ...commonEstimate,
  }),
]);

function assertGlobalPrintPricingAdmin(user: { role?: string | null; isOwner?: boolean | null }) {
  if (!canCrossBranches(user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تعديل إعدادات تسعير الطباعة العامة",
        why: "جداول تسعير الطباعة موحّدة على مستوى الشركة كلها ولا يجوز تعديلها من مدير فرع واحد",
        doThis: "اطلب تنفيذ التعديل من المالك أو مسؤول النظام المخوّل على مستوى الشركة",
      }),
    });
  }
}

export const printPricingRouter = router({
  // ─── الحاسبة (قراءة حيّة) ──────────────────────────────────────────────
  estimate: workordersExecProcedure
    .input(estimateInput)
    .query(({ input, ctx }) => estimatePrintForUser(input, ctx.user)),

  // ─── قراءة كل الإعدادات (للحاسبة + شاشة الإعدادات مع حجب الهامش لغير المخوّل) ─
  settings: workordersExecProcedure.query(({ ctx }) =>
    getPrintPricingBundleForUser(ctx.user),
  ),

  // ─── الإعدادات العامّة (وضع/هامش/تجهيز) ───────────────────────────────
  updateSettings: managerProcedure
    .input(
      z.object({
        pricingMode: z.enum(PRICING_MODES).optional(),
        defaultMarginPercent: marginPercentString.optional(),
        setupFee: nonNegMoneyString.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      if (
        (input.defaultMarginPercent !== undefined || input.pricingMode !== undefined) &&
        !canSeeCostForUser(ctx.user)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تعديل سياسة هامش تسعير الطباعة",
            why: "حسابك غير مخوّل بعرض أو تعديل التكلفة والهامش",
            doThis: "اطلب تنفيذ التعديل من المالك أو مدير مخوّل برؤية التكلفة والربح",
          }),
        });
      }
      await updatePrintPricingSettings(input, Number(ctx.user.id));
      await logAudit(ctx, {
        action: "printPricing.updateSettings",
        entityType: "printPricingSettings",
        entityId: 1,
        newValue: input,
      });
      return { ok: true };
    }),

  // ─── سعر الوجه (المقاس × النمط) ───────────────────────────────────────
  upsertFacePrice: managerProcedure
    .input(
      z.object({
        paperSize: z.enum(PAPER_SIZE_CODES),
        colorMode: z.enum(COLOR_MODES),
        pricePerFace: positiveMoneyString,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      await upsertFacePrice(input, Number(ctx.user.id));
      await logAudit(ctx, {
        action: "printPricing.upsertFacePrice",
        entityType: "printFacePrices",
        newValue: input,
      });
      return { ok: true };
    }),

  deleteFacePrice: managerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      await deleteFacePrice(input.id);
      await logAudit(ctx, {
        action: "printPricing.deleteFacePrice",
        entityType: "printFacePrices",
        entityId: input.id,
      });
      return { ok: true };
    }),

  // ─── الورق المميّز (اختياريّ) ─────────────────────────────────────────
  createPaperUpcharge: managerProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(120),
        unit: z.enum(PAPER_UPCHARGE_UNITS),
        upcharge: positiveMoneyString,
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      const res = await createPaperUpcharge(input);
      await logAudit(ctx, {
        action: "printPricing.createPaperUpcharge",
        entityType: "printPaperUpcharges",
        entityId: res.id,
        newValue: input,
      });
      return res;
    }),

  updatePaperUpcharge: managerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().trim().min(1).max(120).optional(),
        unit: z.enum(PAPER_UPCHARGE_UNITS).optional(),
        upcharge: positiveMoneyString.optional(),
        isActive: z.boolean().optional(),
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      await updatePaperUpcharge(input);
      await logAudit(ctx, {
        action: "printPricing.updatePaperUpcharge",
        entityType: "printPaperUpcharges",
        entityId: input.id,
        newValue: input,
      });
      return { ok: true };
    }),

  // ─── الوسائط العريضة (فلكس) ───────────────────────────────────────────
  createWideMedia: managerProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(120),
        pricePerSqm: positiveMoneyString,
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      const res = await createWideMedia(input);
      await logAudit(ctx, {
        action: "printPricing.createWideMedia",
        entityType: "printWideMedia",
        entityId: res.id,
        newValue: input,
      });
      return res;
    }),

  updateWideMedia: managerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().trim().min(1).max(120).optional(),
        pricePerSqm: positiveMoneyString.optional(),
        isActive: z.boolean().optional(),
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      await updateWideMedia(input);
      await logAudit(ctx, {
        action: "printPricing.updateWideMedia",
        entityType: "printWideMedia",
        entityId: input.id,
        newValue: input,
      });
      return { ok: true };
    }),

  // ─── خيارات التشطيب ───────────────────────────────────────────────────
  createFinishing: managerProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(120),
        unit: z.enum(FINISHING_UNITS),
        price: positiveMoneyString,
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      const res = await createFinishing(input);
      await logAudit(ctx, {
        action: "printPricing.createFinishing",
        entityType: "printFinishingOptions",
        entityId: res.id,
        newValue: input,
      });
      return res;
    }),

  updateFinishing: managerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().trim().min(1).max(120).optional(),
        unit: z.enum(FINISHING_UNITS).optional(),
        price: positiveMoneyString.optional(),
        isActive: z.boolean().optional(),
        ...materialBindingFields,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertGlobalPrintPricingAdmin(ctx.user);
      await updateFinishing(input);
      await logAudit(ctx, {
        action: "printPricing.updateFinishing",
        entityType: "printFinishingOptions",
        entityId: input.id,
        newValue: input,
      });
      return { ok: true };
    }),
});
