import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import { canCrossBranches } from "@shared/predicates";
import {
  CHARITY_BENEFICIARY_CATEGORIES,
  SADAQAH_ALLOCATION_STATUSES,
  SADAQAH_DEDUCTION_MODES,
  ZAKAT_CALENDAR_TYPES,
  ZAKAT_EQUITY_SOURCE_ROLES,
  ZAKAT_INVENTORY_VALUATION_MODES,
} from "@shared/zakatSadaqahTerms";
import {
  nonNegMoneyString,
  percentString,
  positiveMoneyString,
  signedMoneyString,
  ymdDate,
} from "../lib/schemas";
import {
  companyBranchScope,
  resolveTargetBranch,
} from "../services/companyBranchScope";
import { logAuditTx } from "../services/auditService";
import { upgradeIraqiUnifiedProfile } from "../services/accounting/statutoryAccounting";
import { withTx, type Actor } from "../services/tx";
import {
  approveMonthlySadaqahRun,
  disburseMonthlySadaqahRun,
  getSadaqahRule,
  getZakatSadaqahOverview,
  listCharityBeneficiaries,
  listCharityDisbursements,
  listSadaqahAllocations,
  listSadaqahMonthlyRuns,
  prepareMonthlySadaqahRun,
  previewSadaqahRuleImpact,
  upsertCharityBeneficiary,
  upsertSadaqahRule,
  voidSadaqahRun,
} from "../services/zakatSadaqah/sadaqahService";
import {
  approveZakatAssessment,
  deleteZakatDraft,
  disburseZakatAssessment,
  listZakatAssessments,
  previewZakatWorksheet,
  saveZakatAssessmentDraft,
  voidZakatAssessment,
} from "../services/zakatSadaqah/zakatService";
import { reverseCharityDisbursement } from "../services/zakatSadaqah/disbursementHelper";
import {
  canSeeCostForUser,
  ownerProcedure,
  reportViewerProcedure,
  router,
  treasuryGlobalProcedure,
  treasuryManagerProcedure,
} from "../trpc";

const ymString = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "الشهر بصيغة YYYY-MM");

const charityPaymentMethod = z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]);
const cashBucketSchema = z.enum(["DRAWER", "TREASURY"]);

function assertCompanyWideAccess(
  user: { role?: string | null; isOwner?: boolean | null },
  actionTitle: string,
): void {
  if (!canCrossBranches(user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `صلاحية ${actionTitle} مقصورة على الإدارة العامة أو المالك`,
        why: "هذه العملية تمس المركز المالي الموحد للشركة عبر جميع الفروع",
        doThis: "نفّذ الإجراء بحساب المالك أو مدير النظام العام",
      }),
    });
  }
}

function actorOf(
  user: {
    id: number;
    role: string;
    branchId?: number | null;
    isOwner?: boolean | null;
  },
  resolvedBranchId?: number | null,
): Actor {
  const scope = companyBranchScope(user);
  const effectiveBranch =
    scope.branchId ??
    (resolvedBranchId != null
      ? Number(resolvedBranchId)
      : user.branchId != null
        ? Number(user.branchId)
        : 0);
  return {
    userId: Number(user.id),
    role: user.role,
    branchId: effectiveBranch,
    isOwner: user.isOwner === true,
  };
}

function resolveCharityReadScope(
  user: {
    id: number;
    role: string;
    branchId?: number | null;
    isOwner?: boolean | null;
  },
  requestedBranchId?: number | null,
): number | undefined {
  const scope = companyBranchScope(user);
  if (scope.branchId != null) {
    return scope.branchId;
  }
  return requestedBranchId != null ? Number(requestedBranchId) : undefined;
}

function assertCostAuthorized(
  user: Parameters<typeof canSeeCostForUser>[0],
  actionTitle: string,
): void {
  if (!canSeeCostForUser(user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `صلاحية ${actionTitle} غير متاحة لحسابك`,
        why: "تعرض هذه الشاشة بيانات الأرباح المحققة وتكلفة المبيعات المحجوبة عن صلاحيات حسابك الحالي",
        doThis: "اطلب من مدير النظام منح صلاحية الاطلاع على التكلفة والربحية لحسابك إن كان ذلك ضمن مهامك",
      }),
    });
  }
}

export const zakatSadaqahRouter = router({
  overview: reportViewerProcedure
    .input(
      z
        .object({
          month: ymString.optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "عرض نظرة الزكاة والصدقة");
      return getZakatSadaqahOverview({
        month: input?.month,
        branchId: resolveCharityReadScope(ctx.user, input?.branchId),
        includeCompanyZakat: canCrossBranches(ctx.user),
      });
    }),

  getRule: reportViewerProcedure.query(({ ctx }) => {
    assertCostAuthorized(ctx.user, "عرض قاعدة استقطاع الصدقة");
    return getSadaqahRule(resolveCharityReadScope(ctx.user) ?? null);
  }),

  previewRule: reportViewerProcedure
    .input(
      z.object({
        mode: z.enum(SADAQAH_DEDUCTION_MODES),
        minInvoiceAmount: nonNegMoneyString,
        ratePercent: percentString,
        fixedAmount: nonNegMoneyString,
        branchScopeId: z.number().int().positive().nullish(),
        month: ymString.optional(),
        sampleInvoiceAmount: nonNegMoneyString.optional(),
        sampleInvoiceProfit: signedMoneyString.optional(),
      }),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "معاينة أثر قاعدة الصدقة");
      return previewSadaqahRuleImpact({
        ...input,
        branchScopeId:
          resolveCharityReadScope(ctx.user, input.branchScopeId) ?? null,
      });
    }),

  upsertRule: treasuryGlobalProcedure
    .input(
      z.object({
        name: z.string().trim().max(160).optional(),
        isActive: z.boolean(),
        mode: z.enum(SADAQAH_DEDUCTION_MODES),
        minInvoiceAmount: nonNegMoneyString,
        ratePercent: percentString,
        fixedAmount: nonNegMoneyString,
        branchScopeId: z.number().int().positive().nullish(),
        retroactiveCurrentMonth: z.boolean().optional(),
        retroactiveMonth: ymString.optional(),
      }),
    )
    .mutation(({ input, ctx }) => {
      const scope = companyBranchScope(ctx.user);
      const targetBranchScope =
        scope.branchId != null
          ? resolveTargetBranch(scope, input.branchScopeId, { required: true })
          : (input.branchScopeId ?? null);
      if (targetBranchScope == null) {
        assertCompanyWideAccess(ctx.user, "تعديل قاعدة الصدقة العامة للشركة");
      }
      return upsertSadaqahRule(
        { ...input, branchScopeId: targetBranchScope },
        actorOf(ctx.user, targetBranchScope),
      );
    }),

  listAllocations: reportViewerProcedure
    .input(
      z
        .object({
          month: ymString.optional(),
          status: z.enum(SADAQAH_ALLOCATION_STATUSES).optional(),
          branchId: z.number().int().positive().optional(),
          search: z.string().trim().max(80).optional(),
          limit: z.number().int().min(1).max(500).optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "عرض مخصصات صدقة الفواتير");
      return listSadaqahAllocations({
        month: input?.month,
        status: input?.status,
        branchId: resolveCharityReadScope(ctx.user, input?.branchId),
        search: input?.search,
        limit: input?.limit,
      });
    }),

  listMonthlyRuns: reportViewerProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "عرض مسيرات الصدقة الشهرية");
      return listSadaqahMonthlyRuns(resolveCharityReadScope(ctx.user, input?.branchId));
    }),

  prepareRun: treasuryGlobalProcedure
    .input(
      z.object({
        month: ymString,
        branchId: z.number().int().positive().nullish(),
        notes: z.string().trim().max(500).nullish(),
      }),
    )
    .mutation(({ input, ctx }) => {
      const scope = companyBranchScope(ctx.user);
      const targetBranch =
        scope.branchId != null
          ? resolveTargetBranch(scope, input.branchId, { required: true })
          : (input.branchId ?? null);
      return prepareMonthlySadaqahRun(
        { ...input, branchId: targetBranch },
        actorOf(ctx.user, targetBranch),
      );
    }),

  approveRun: treasuryGlobalProcedure
    .input(z.object({ runId: z.number().int().positive() }))
    .mutation(({ input, ctx }) =>
      approveMonthlySadaqahRun(input, actorOf(ctx.user)),
    ),

  disburseRun: treasuryManagerProcedure
    .input(
      z.object({
        month: ymString,
        runId: z.number().int().positive().nullish(),
        branchId: z.number().int().positive().optional(),
        beneficiaryId: z.number().int().positive().nullish(),
        beneficiaryName: z.string().trim().max(200).nullish(),
        amount: positiveMoneyString,
        paymentMethod: charityPaymentMethod,
        cashBucket: cashBucketSchema.nullish(),
        shiftId: z.number().int().positive().nullish(),
        referenceNumber: z.string().trim().max(100).nullish(),
        notes: z.string().trim().max(500).nullish(),
        clientRequestId: z.string().trim().min(4).max(100),
      }),
    )
    .mutation(({ input, ctx }) => {
      const scope = companyBranchScope(ctx.user);
      const targetBranchId = resolveTargetBranch(
        scope,
        input.branchId ?? ctx.user.branchId,
        { required: true },
      )!;
      return disburseMonthlySadaqahRun(
        { ...input, branchId: targetBranchId },
        actorOf(ctx.user, targetBranchId),
      );
    }),

  zakatPreview: reportViewerProcedure
    .input(
      z.object({
        draftId: z.number().int().positive().nullish(),
        asOfDate: ymdDate.optional(),
        calendarType: z.enum(ZAKAT_CALENDAR_TYPES),
        goldPrice24kIqd: positiveMoneyString,
        inventoryValuationMode: z
          .enum(ZAKAT_INVENTORY_VALUATION_MODES)
          .optional(),
        manualInventoryAdjustmentIqd: signedMoneyString.optional(),
        doubtfulReceivablesDeductionIqd: nonNegMoneyString.optional(),
        equitySourceRole: z.enum(ZAKAT_EQUITY_SOURCE_ROLES).optional(),
      }),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "معاينة شهادة الزكاة السنوية");
      assertCompanyWideAccess(ctx.user, "معاينة شهادة الزكاة السنوية");
      return previewZakatWorksheet(input);
    }),

  upgradeStatutoryProfile: treasuryGlobalProcedure
    .input(
      z
        .object({
          accountantName: z.string().trim().min(2).max(150).optional(),
          approvalReference: z.string().trim().min(2).max(255).optional(),
        })
        .optional(),
    )
    .mutation(({ input, ctx }) => {
      assertCompanyWideAccess(
        ctx.user,
        "ترقية الدليل المحاسبي النظامي لحسابات الزكاة والصدقة",
      );
      const approval =
        input?.accountantName && input?.approvalReference
          ? {
              accountantName: input.accountantName,
              approvalReference: input.approvalReference,
            }
          : undefined;
      return withTx(async (tx) => {
        const res = await upgradeIraqiUnifiedProfile(
          tx,
          Number(ctx.user.id),
          approval,
        );
        await logAuditTx(tx, actorOf(ctx.user), {
          action: "zakatSadaqah.upgradeStatutoryProfile",
          entityType: "statutoryAccountingProfile",
          entityId: res.profileId,
          newValue: res,
        });
        return res;
      });
    }),

  listZakatAssessments: reportViewerProcedure.query(({ ctx }) => {
    assertCostAuthorized(ctx.user, "عرض شهادات الزكاة السنوية");
    assertCompanyWideAccess(ctx.user, "عرض شهادات الزكاة السنوية");
    return listZakatAssessments();
  }),

  saveZakatDraft: treasuryGlobalProcedure
    .input(
      z.object({
        id: z.number().int().positive().nullish(),
        label: z.string().trim().min(2).max(200),
        asOfDate: ymdDate.optional(),
        calendarType: z.enum(ZAKAT_CALENDAR_TYPES),
        inventoryValuationMode: z.enum(ZAKAT_INVENTORY_VALUATION_MODES),
        equitySourceRole: z.enum(ZAKAT_EQUITY_SOURCE_ROLES),
        goldPrice24kIqd: positiveMoneyString,
        manualInventoryAdjustmentIqd: signedMoneyString.optional(),
        doubtfulReceivablesDeductionIqd: nonNegMoneyString.optional(),
        notes: z.string().trim().max(500).nullish(),
        refreshSnapshot: z.boolean().optional(),
      }),
    )
    .mutation(({ input, ctx }) => {
      assertCompanyWideAccess(ctx.user, "حفظ مسودة الزكاة السنوية");
      return saveZakatAssessmentDraft(input, actorOf(ctx.user));
    }),

  approveAssessment: treasuryGlobalProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(({ input, ctx }) => {
      assertCompanyWideAccess(ctx.user, "اعتماد شهادة الزكاة السنوية");
      return approveZakatAssessment(input, actorOf(ctx.user));
    }),

  disburseZakat: treasuryManagerProcedure
    .input(
      z.object({
        assessmentId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        beneficiaryId: z.number().int().positive().nullish(),
        beneficiaryName: z.string().trim().max(200).nullish(),
        amount: positiveMoneyString,
        paymentMethod: charityPaymentMethod,
        cashBucket: cashBucketSchema.nullish(),
        shiftId: z.number().int().positive().nullish(),
        referenceNumber: z.string().trim().max(100).nullish(),
        notes: z.string().trim().max(500).nullish(),
        clientRequestId: z.string().trim().min(4).max(100),
      }),
    )
    .mutation(({ input, ctx }) => {
      assertCompanyWideAccess(ctx.user, "صرف فريضة الزكاة السنوية");
      const scope = companyBranchScope(ctx.user);
      const targetBranchId = resolveTargetBranch(
        scope,
        input.branchId ?? ctx.user.branchId,
        { required: true },
      )!;
      return disburseZakatAssessment(
        { ...input, branchId: targetBranchId },
        actorOf(ctx.user, targetBranchId),
      );
    }),

  listBeneficiaries: reportViewerProcedure
    .input(z.object({ onlyActive: z.boolean().optional() }).optional())
    .query(({ input, ctx }) => {
      companyBranchScope(ctx.user);
      return listCharityBeneficiaries(input?.onlyActive === true);
    }),

  upsertBeneficiary: treasuryGlobalProcedure
    .input(
      z.object({
        id: z.number().int().positive().nullish(),
        name: z.string().trim().min(2).max(200),
        category: z.enum(CHARITY_BENEFICIARY_CATEGORIES),
        contactPhone: z.string().trim().max(40).nullish(),
        locationNote: z.string().trim().max(255).nullish(),
        notes: z.string().trim().max(500).nullish(),
        isActive: z.boolean().optional(),
      }),
    )
    .mutation(({ input, ctx }) =>
      upsertCharityBeneficiary(input, actorOf(ctx.user)),
    ),

  listDisbursements: reportViewerProcedure
    .input(
      z
        .object({
          kind: z.enum(["SADAQAH_RUN", "ZAKAT_ASSESSMENT"]).optional(),
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(500).optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "عرض سجل دفعات الزكاة والصدقة");
      return listCharityDisbursements({
        kind: canCrossBranches(ctx.user) ? input?.kind : "SADAQAH_RUN",
        branchId: resolveCharityReadScope(ctx.user, input?.branchId),
        limit: input?.limit,
      });
    }),

  voidAssessment: ownerProcedure
    .input(
      z.object({
        assessmentId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      voidZakatAssessment(input, {
        ...actorOf(ctx.user),
        isOwner: ctx.user.isOwner === true,
      }),
    ),

  deleteZakatDraft: ownerProcedure
    .input(
      z.object({
        assessmentId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      deleteZakatDraft(input, {
        ...actorOf(ctx.user),
        isOwner: ctx.user.isOwner === true,
      }),
    ),

  voidSadaqahRun: ownerProcedure
    .input(
      z.object({
        runId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      voidSadaqahRun(input, {
        ...actorOf(ctx.user),
        isOwner: ctx.user.isOwner === true,
      }),
    ),

  reverseDisbursement: ownerProcedure
    .input(
      z.object({
        disbursementId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      reverseCharityDisbursement(input, {
        ...actorOf(ctx.user),
        isOwner: ctx.user.isOwner === true,
      }),
    ),
});
