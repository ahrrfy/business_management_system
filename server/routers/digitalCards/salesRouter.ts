import { routeOperationAuthority } from "../../services/authorization/operationAuthority";
// نيّة البيع والتنفيذ الخارجيّ (ش٧) + التثبيت المالي (ش٨) — راوتر البطاقات الرقمية والاشتراكات.
// `prepare` يحجز رصيد المحفظة ويسجّل النيّة **قبل** لمس جهاز المزوّد — بلا فاتورة ولا خصم رصيد.
// `markExecution` يسجّل نجاح كل كرت لحظةَ إصداره، فيبقى أثره حتى لو أُغلق المتصفّح بعدها.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { nonNegMoneyString } from "../../lib/schemas";
import { finalizeService, intentService, reviewResolutionService, writeoffService } from "../../services/digitalCards";
import { withTx } from "../../services/tx";
import { VERIFIED_DIGITAL_PRICE_APPROVAL } from "../../services/digitalCards/mixedCartService";
import {
  branchScopedProcedure,
  canSeeCostForUser,
  digitalCardsAdminReadProcedure,
  digitalCardsManagerProcedure,
  digitalCardsPosProcedure,
  requireModule,
  router,
} from "../../trpc";
import { actorOf, digitalRefundActionFields, digitalRefundControl, digitalRefundTender, requireDb, scopedBranchOf } from "./shared";
import { verifyManagerApproval } from "../saleRouter";
import { managerApprovalSchema } from "@shared/managerApproval";
import { recipeSelectionsSchema } from "@shared/recipeVariantSelection";

const digitalCardsFullWrite = branchScopedProcedure.use(requireModule("digital_cards", "FULL"));
const digitalCardsReadAny = branchScopedProcedure.use(requireModule("digital_cards", "READ"));

const studentSnapshotSchema = z.object({
  studentName: z.string().min(1).max(200),
  studentPhone: z.string().min(1).max(25),
  // Backward-compatible optional fields from the retired student-profile flow.
  customerId: z.number().int().positive().nullish(),
  guardianPhone: z.string().max(25).nullish(),
  address: z.string().max(500).nullish(),
  mode: z.enum(["UPDATE_PROFILE", "INVOICE_ONLY"]).optional(),
});

export const salesRouter = router({
  prepare: digitalCardsPosProcedure
    .input(
      z.object({
        clientRequestId: z.string().min(8).max(80),
        branchId: z.number().int().positive(),
        shiftId: z.number().int().positive().nullish(),
        paymentMethod: z.string().min(1).max(20),
        externalPaymentAttemptId: z.number().int().positive().optional(),
        externalPaymentDeviceId: z.string().trim().min(1).max(64).optional(),
        closeRejectedWithoutPayment: z.literal(true).optional(),
        capturedDigitalPayment: z.object({ confirmed: z.literal(true), amount: nonNegMoneyString, deviceId: z.string().trim().min(1).max(64) }).strict().optional(),
        cartFingerprint: z.string().min(1).max(64),
        customerId: z.number().int().positive().nullish(),
        priceTier: z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]).nullish(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
        notes: z.string().max(5000).nullish(),
        sourceType: z.enum(["POS", "INVOICE", "RECEPTION"]).default("POS"),
        sourcePayload: z.unknown().optional(),
        managerApproval: managerApprovalSchema.optional(),
        regularLines: z.array(z.object({
          lineKey: z.string().min(1).max(64),
          variantId: z.number().int().positive(),
          productUnitId: z.number().int().positive(),
          quantity: z.string().regex(/^\d+(\.\d{1,3})?$/).refine((value) => /[1-9]/.test(value), "الكمية يجب أن تكون موجبة"),
          unitPriceOverride: nonNegMoneyString.nullish(),
          discountAmount: nonNegMoneyString.nullish(),
          discountPercent: z.string().regex(/^\d+(\.\d{1,2})?$/).nullish(),
          promotionId: z.number().int().positive().nullish(),
          promotionDiscount: nonNegMoneyString.nullish(),
          cashierDiscountAmount: nonNegMoneyString.nullish(),
          isGift: z.boolean().optional(),
          recipeSelections: recipeSelectionsSchema.optional(),
        }).strict()).max(100).optional(),
        lines: z
          .array(
            z.object({
              lineKey: z.string().min(1).max(64),
              providerBasketKey: z.string().trim().min(1).max(64).optional(),
              offeringId: z.number().int().positive(),
              priceVersionId: z.number().int().positive(),
              expectedSellPrice: nonNegMoneyString,
              providerReference: z.string().max(120),
              student: studentSnapshotSchema.nullish(),
            }),
          )
          .min(1)
          .max(50),
      }).superRefine((input, ctx) => {
        if (input.paymentMethod === "CASH" && input.shiftId == null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["shiftId"], message: "يلزم فتح وردية عند الدفع النقدي" });
        }
        if (input.paymentMethod === "CARD" && !input.externalPaymentAttemptId && !input.closeRejectedWithoutPayment) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["externalPaymentAttemptId"], message: "أكّد دفع البطاقة قبل إعداد الكروت" });
        }
        if (input.paymentMethod === "CASH" && input.externalPaymentAttemptId != null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["externalPaymentAttemptId"], message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
        }
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      if (scoped != null && input.branchId !== scoped) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا صلاحية على فرع آخر" });
      }
      const { managerApproval, ...request } = input;
      const approvedBy = managerApproval
        ? await verifyManagerApproval(managerApproval, ctx, input.branchId)
        : null;
      const baseActor = actorOf(ctx);
      const actor = {
        ...baseActor,
        canWaiveShipping: baseActor.canWaiveShipping === true || approvedBy != null,
      };
      return withTx((tx) =>
        intentService.prepare(
          tx,
          {
            ...request,
            ...(approvedBy != null
              ? { priceApprovalCapability: VERIFIED_DIGITAL_PRICE_APPROVAL }
              : {}),
            priceApprovedBy: approvedBy ?? (actor.role === "admin" ? actor.userId : null),
            ...(approvedBy != null && approvedBy !== actor.userId
              ? {
                  creditApprovedBy: approvedBy,
                  creditApprovalCapability: intentService.VERIFIED_DIGITAL_CREDIT_APPROVAL,
                }
              : {}),
          },
          actor,
        ),
      );
    }),

  claimExecution: digitalCardsPosProcedure
    .input(
      z.object({
        intentId: z.number().int().positive(),
        intentItemId: z.number().int().positive(),
        claimToken: z.string().min(8).max(80),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => intentService.claimExecution(tx, input, actorOf(ctx))),
    ),

  markExecution: digitalCardsPosProcedure
    .input(
      z.object({
        intentId: z.number().int().positive(),
        intentItemId: z.number().int().positive(),
        claimToken: z.string().min(8).max(80),
        status: z.enum(["SUCCESS", "FAILED", "UNKNOWN"]),
        providerReference: z.string().max(120).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => intentService.markExecution(tx, input, actorOf(ctx))),
    ),

  getIntent: digitalCardsPosProcedure
    .input(
      z.object({
        intentId: z.number().int().positive().optional(),
        clientRequestId: z.string().min(8).max(80).optional(),
        branchId: z.number().int().positive().optional(),
        shiftId: z.number().int().positive().nullish(),
      }).refine(
        (d) => d.intentId != null || (d.clientRequestId != null && d.branchId != null),
        { message: "يلزم تحديد رقم العملية أو مفتاح الطلب والفرع" },
      ),
    )
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      if (scoped != null && input.branchId != null && input.branchId !== scoped) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر قراءة حالة العملية الرقمية",
            why: "حسابك مقيّد بفرع محدد ولا يملك صلاحية الوصول إلى بيانات فرع آخر",
            doThis: "افتح شاشة نقطة البيع ضمن فرعك المعتمد أو راجع مدير النظام",
          }),
        });
      }
      const res = await intentService.getIntent(
        requireDb(),
        input.intentId != null
          ? input.intentId
          : {
              clientRequestId: input.clientRequestId,
              branchId: scoped ?? input.branchId,
              shiftId: input.shiftId,
            },
        actorOf(ctx),
      );
      if (!res) throw new TRPCError({ code: "NOT_FOUND", message: "النيّة غير موجودة" });
      return res;
    }),

  cancelIntent: digitalCardsPosProcedure
    .input(
      z.object({
        intentId: z.number().int().positive().optional(),
        clientRequestId: z.string().min(8).max(80).optional(),
        branchId: z.number().int().positive().optional(),
        shiftId: z.number().int().positive().nullish(),
        paymentMethod: z.enum(["CASH", "CARD", "CREDIT"]).optional(),
        sourceType: z.enum(["POS", "INVOICE", "RECEPTION"]).optional(),
        cartFingerprint: z.string().min(1).max(64).optional(),
        reason: z.string().max(300).nullish(),
        managerApproval: managerApprovalSchema.optional(),
        releaseWorkspaceAfterReview: z.boolean().optional(),
        unreadableOverride: z.object({
          scopeKey: z.string().min(1).max(240),
          rawSha256: z.string().min(8).max(128),
          excludeClientRequestIds: z.array(z.string().min(8).max(80)).max(50).default([]),
        }).optional(),
      }).refine(
        (d) =>
          d.intentId != null ||
          (d.clientRequestId != null && d.branchId != null) ||
          (d.unreadableOverride != null && d.branchId != null),
        { message: "يلزم تحديد رقم العملية أو مفتاح الطلب والفرع" },
      ),
    )
    .mutation(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      if (scoped != null && input.branchId != null && input.branchId !== scoped) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء العملية الرقمية",
            why: "حسابك مقيّد بفرع محدد ولا يملك صلاحية تعديل عمليات فرع آخر",
            doThis: "نفّذ الإجراء من حساب الفرع نفسه أو اطلب معالجة مدير الفرع",
          }),
        });
      }
      const authoritativeBranchId = await intentService.resolveCancelTargetBranchId(input, scoped);
      const { managerApproval, ...rest } = input;
      const approvedBy = managerApproval
        ? await verifyManagerApproval(managerApproval, ctx, authoritativeBranchId)
        : null;
      return withTx((tx) =>
        intentService.cancelIntent(
          tx,
          {
            ...rest,
            authoritativeBranchId,
            approvedBy,
          },
          actorOf(ctx),
        ),
      );
    }),

  /** طابور المراجعة — إشرافيّ: كروتٌ صدرت ولم تُثبَّت بفاتورة. */
  needsReview: digitalCardsAdminReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      return intentService.listNeedsReview(requireDb(), { branchId: scoped ?? input?.branchId ?? null });
    }),

  /** تفاصيل السبب وطلب المعالجة الآمن لعملية واحدة. */
  reviewDetails: digitalCardsAdminReadProcedure
    .input(z.object({ intentId: z.number().int().positive() }))
    .query(async ({ input, ctx }) =>
      reviewResolutionService.getReviewDetails(requireDb(), input.intentId, scopedBranchOf(ctx), {
        includeCost: canSeeCostForUser(ctx.user),
      })),

  /** طلب قرار فقط؛ لا فاتورة ولا حركة رصيد حتى يعتمد مدير آخر. */
  requestReviewResolution: digitalCardsManagerProcedure
    .input(z.object({
      intentId: z.number().int().positive(),
      decision: z.enum(["CANCEL_NO_ISSUE", "FINALIZE_SALE", "WRITEOFF_LOSS", "SETTLE_PARTIAL"]),
      reason: z.string().min(5).max(500),
      settlement: z.object({ captureConfirmed: z.literal(true), refundMethod: z.enum(["CASH", "CARD"]), regularDisposition: z.enum(["SELL", "RELEASE"]), recovery: z.object({postingShiftId:z.number().int().positive().nullish(),cashCustodyReceiptId:z.number().int().positive().optional(),reason:z.string().trim().min(5).max(500)}).strict().optional() }).strict().optional(),
      items: z.array(z.object({
        intentItemId: z.number().int().positive(),
        outcome: z.enum(["ISSUED", "NOT_ISSUED"]),
        providerReference: z.string().max(120).nullish(),
      })).max(50),
    }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => reviewResolutionService.requestResolution(tx, input, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.requestReviewResolution") }))),

  approveReviewResolution: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive(),
      ...digitalRefundActionFields,
    }))
    .mutation(async ({ input, ctx }) => withTx(async (tx) => {
      const actor = { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.approveReviewResolution") };
      if (input.stage !== "EXECUTE") return { stage: input.stage, ...await reviewResolutionService.controlResolutionRefund(tx, input, digitalRefundControl(input), actor) };
      return { stage: "EXECUTE" as const, ...await reviewResolutionService.approveResolution(tx, { ...input, refund: input.refund.method === "CARD" && !("reference" in input.refund) ? undefined : digitalRefundTender(input.refund) }, actor) };
    })),

  rejectReviewResolution: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive(), reason: z.string().min(3).max(500) }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => reviewResolutionService.rejectResolution(tx, input, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.rejectReviewResolution") }))),

  /** كنّاس النيّات المهجورة — يُشغّله المدير يدوياً حتى تُجدوَل مهمّة دورية. */
  expireStale: digitalCardsManagerProcedure.mutation(async ({ ctx }) => {
    const scopedBranchId = scopedBranchOf(ctx);
    return withTx((tx) => intentService.expireStaleIntents(tx, new Date(), scopedBranchId));
  }),

  /* شطب النيّة العالقة (هجرة 0129): الطلب بلا أثرٍ ماليّ، وكلّ الأثر في الاعتماد
   * الذي يفرض SOD (طالب ≠ معتمِد). الثلاثة مديريّة. */
  requestWriteoff: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive(), reason: z.string().min(3).max(300) }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => writeoffService.requestWriteoff(tx, input, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.requestWriteoff") })),
    ),

  approveWriteoff: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => writeoffService.approveWriteoff(tx, input, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.approveWriteoff") })),
    ),

  rejectWriteoff: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive(), reason: z.string().max(300).nullish() }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => writeoffService.rejectWriteoff(tx, input, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.rejectWriteoff") })),
    ),

  /** التثبيت المالي (ش٨): الفاتورة والقبض والتسوية والتفاصيل في معاملة واحدة — أو لا شيء. */
  finalize: digitalCardsPosProcedure
    .input(
      z.object({
        intentId: z.number().int().positive(),
        clientRequestId: z.string().min(8).max(80),
        paymentAmount: nonNegMoneyString,
        paymentMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM", "CREDIT"]),
        customerId: z.number().int().positive().nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => finalizeService.finalize(tx, input, actorOf(ctx))),
    ),

  /** Complete an all-success NEEDS_REVIEW intent from its locked snapshots. */
  recover: digitalCardsManagerProcedure
    .input(z.object({ intentId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) =>
      withTx((tx) => finalizeService.recoverNeedsReview(tx, input.intentId, { ...actorOf(ctx), operationAuthority: routeOperationAuthority(ctx.user, "digitalCards.sales.recover") })),
    ),

  saleDetails: digitalCardsAdminReadProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(async ({ input, ctx }) =>
      finalizeService.getSaleDetails(requireDb(), input.invoiceId, scopedBranchOf(ctx), {
        includeCost: canSeeCostForUser(ctx.user),
      })),

  /** إعادة طباعة (§١٢.١-٤): لقطات الكرت من الخادم — بلا حصة مزوّد ولا ربح، فالكاشير والمحاسب والمدقّق يرونها. */
  printDetails: digitalCardsReadAny
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(async ({ input, ctx }) =>
      finalizeService.reprintDetails(requireDb(), input.invoiceId, scopedBranchOf(ctx))),

  /** تعديل غير مالي لبيانات المشترك أو الرقم المرجعي بعد الإصدار مع حفظ سجل التدقيق. */
  updateDetailMetadata: digitalCardsFullWrite
    .input(
      z.object({
        detailId: z.number().int().positive(),
        invoiceId: z.number().int().positive(),
        studentName: z.string().max(200).nullish(),
        studentPhone: z.string().max(25).nullish(),
        providerReference: z.string().max(120).nullish(),
        reason: z.string().trim().min(3).max(300),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      finalizeService.updateDetailMetadataWithTx(input, actorOf(ctx), scopedBranchOf(ctx)),
    ),

  /** سجل الاشتراكات والبطاقات الصادرة لمتابعة الصلاحية والتجديد بنقرة واحدة (بلا تسريب تكلفة). */
  listSubscriptions: digitalCardsPosProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        status: z.enum(["ALL", "ACTIVE", "EXPIRING_SOON", "EXPIRED", "REVERSED"]).optional(),
        subscriptionsOnly: z.boolean().optional(),
        q: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(300).optional(),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const scoped = scopedBranchOf(ctx);
      return finalizeService.listSubscriptionsWithDb({
        ...input,
        branchId: scoped ?? input?.branchId ?? null,
      });
    }),
});
