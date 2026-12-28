/* ============================================================================
 * موجّه tRPC لوحدة «الأهداف والعمولات» (server/routers/commissionsRouter.ts)
 *
 * البوّابات (server/trpc.ts):
 *  - الكتابة: commissionsManagerProcedure — بوّابة موحّدة (manager قالبياً + منح صريح
 *    commissions=FULL) مع إلزام فرع لغير admin/manager.
 *  - القراءة: commissionsReadProcedure — بالخريطة المحلولة (accountant/auditor قالباهما READ).
 *  - «أدائي» الذاتي (يُضاف في شريحة لاحقة): protectedProcedure بهوية ctx.user حصراً.
 *
 * كل كتابة تُدقَّق عبر logAudit. يُركَّب من قائد التكامل تحت namespace: trpc.commissions
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isDupEntry } from "@shared/errorMap.ar";
import { logAudit } from "../services/auditService";
import {
  disburseCommissionRun,
  reverseCommissionDisbursement,
} from "../services/commissions/disbursement";
import {
  resolveDigitalPayoutHold,
  reviewDigitalCommissionDifferencesForRun,
} from "../services/commissions/digitalReconciliation";
import { computeCommissionRun } from "../services/commissions/engine";
import * as perfSvc from "../services/commissions/performance";
import * as plansSvc from "../services/commissions/plans";
import * as policiesSvc from "../services/commissions/policies";
import * as runsSvc from "../services/commissions/runs";
import * as runApprovalsSvc from "../services/commissions/runApprovals";
import * as targetsSvc from "../services/commissions/targets";
import {
  assertCompanyCommissionAuthority,
  commissionReadScope,
  commissionWriteScope,
} from "../services/commissions/scope";
import { commissionsReadProcedure, protectedProcedure, reportViewerProcedure, requireModule, router } from "../trpc";
import type { TrpcContext } from "../context";

const moneyStr = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "قيمة مالية غير صالحة");
const ratePctStr = z.string().trim().regex(/^\d+(\.\d{1,4})?$/, "نسبة غير صالحة (حتى ٤ منازل عشرية)");
const period = z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "الشهر يجب أن يكون بصيغة YYYY-MM");

const tierInput = z.object({
  threshold: moneyStr,
  ratePct: ratePctStr,
  fixedBonus: moneyStr,
});

const tierModeEnum = z.enum(["TARGET_PCT", "AMOUNT_SLAB"]);
const planBasisEnum = z.enum(["NET_SALES", "COLLECTED", "PROFIT"]);

const planPayload = z.object({
  name: z.string().trim().min(1, "اسم الخطة مطلوب").max(120),
  basis: planBasisEnum.default("NET_SALES"),
  tierMode: tierModeEnum,
  tiers: z.array(tierInput).min(1, "شريحة واحدة على الأقل").max(12),
  perInvoiceFixedAmount: moneyStr.default("0.00"),
  perInvoiceMinNetAmount: moneyStr.default("0.00"),
  bountyPerWorkOrder: moneyStr.default("0.00"),
  bountyPerOnlineOrder: moneyStr.default("0.00"),
  cashierBalancingAllowance: moneyStr.default("0.00"),
  cashierDisqualificationThreshold: moneyStr.default("5000.00"),
  notes: z.string().trim().max(255).nullish(),
});

function actorOf(ctx: { user: NonNullable<TrpcContext["user"]> }) {
  return {
    userId: ctx.user.id,
    branchId: ctx.user.branchId ?? 0,
    role: ctx.user.role,
    isOwner: Boolean(ctx.user.isOwner),
  };
}

// لا نستعمل moduleProcedure هنا: المالية المركزية المشروعة قد تكون بلا فرع مُسنَد.
// requireModule(FULL) يثبت المنح، ثم commissionWriteScope يحصره في سلطة الشركة أو مدير فرع.
const commissionsWriteProcedure = protectedProcedure.use(requireModule("commissions", "FULL"));

const plansRouter = router({
  list: commissionsReadProcedure.query(({ ctx }) => plansSvc.listPlans(commissionReadScope(ctx.user))),

  /** لوحة الإسناد: الموظفون المؤهَّلون (مرتبطون بمستخدم، غير منتهي الخدمة) + إسنادهم المفتوح. */
  assignmentBoard: commissionsReadProcedure.query(({ ctx }) =>
    plansSvc.listAssignmentBoard(commissionReadScope(ctx.user)),
  ),

  create: commissionsWriteProcedure.input(planPayload).mutation(async ({ input, ctx }) => {
    assertCompanyCommissionAuthority(ctx.user);
    const res = await plansSvc.createPlan(
      {
        name: input.name,
        basis: input.basis,
        tierMode: input.tierMode,
        tiers: input.tiers,
        perInvoiceFixedAmount: input.perInvoiceFixedAmount,
        perInvoiceMinNetAmount: input.perInvoiceMinNetAmount,
        bountyPerWorkOrder: input.bountyPerWorkOrder,
        bountyPerOnlineOrder: input.bountyPerOnlineOrder,
        cashierBalancingAllowance: input.cashierBalancingAllowance,
        cashierDisqualificationThreshold: input.cashierDisqualificationThreshold,
        notes: input.notes ?? null,
      },
      actorOf(ctx),
    );
    await logAudit(ctx, {
      action: "commissions.planCreate",
      entityType: "commissionPlan",
      entityId: res.planId,
      newValue: {
        name: input.name,
        basis: input.basis,
        tierMode: input.tierMode,
        perInvoiceFixedAmount: input.perInvoiceFixedAmount,
        perInvoiceMinNetAmount: input.perInvoiceMinNetAmount,
        tiers: input.tiers,
      },
    });
    return res;
  }),

  update: commissionsWriteProcedure
    .input(planPayload.extend({ planId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      const res = await plansSvc.updatePlan(
        {
          planId: input.planId,
          name: input.name,
          basis: input.basis,
          tierMode: input.tierMode,
          tiers: input.tiers,
          perInvoiceFixedAmount: input.perInvoiceFixedAmount,
          perInvoiceMinNetAmount: input.perInvoiceMinNetAmount,
          bountyPerWorkOrder: input.bountyPerWorkOrder,
          bountyPerOnlineOrder: input.bountyPerOnlineOrder,
          cashierBalancingAllowance: input.cashierBalancingAllowance,
          cashierDisqualificationThreshold: input.cashierDisqualificationThreshold,
          notes: input.notes ?? null,
        },
        actorOf(ctx),
      );
      await logAudit(ctx, {
        action: "commissions.planUpdate",
        entityType: "commissionPlan",
        entityId: input.planId,
        newValue: {
          name: input.name,
          basis: input.basis,
          tierMode: input.tierMode,
          perInvoiceFixedAmount: input.perInvoiceFixedAmount,
          perInvoiceMinNetAmount: input.perInvoiceMinNetAmount,
          tiers: input.tiers,
        },
      });
      return res;
    }),

  setActive: commissionsWriteProcedure
    .input(z.object({ planId: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      await plansSvc.setPlanActive(input.planId, input.isActive, actorOf(ctx));
      await logAudit(ctx, {
        action: "commissions.planSetActive",
        entityType: "commissionPlan",
        entityId: input.planId,
        newValue: { isActive: input.isActive },
      });
      return { ok: true };
    }),

  assign: commissionsWriteProcedure
    .input(z.object({ employeeId: z.number().int().positive(), planId: z.number().int().positive(), effectiveFrom: period }))
    .mutation(async ({ input, ctx }) => {
      const res = await plansSvc.assignPlan(input, actorOf(ctx), commissionWriteScope(ctx.user, "commissions.plans.assign"));
      await logAudit(ctx, {
        action: "commissions.assign",
        entityType: "commissionAssignment",
        entityId: res.assignmentId,
        newValue: { ...input, closedPrevious: res.closedPrevious },
      });
      return res;
    }),

  endAssignment: commissionsWriteProcedure
    .input(z.object({ assignmentId: z.number().int().positive(), effectiveTo: period }))
    .mutation(async ({ input, ctx }) => {
      await plansSvc.endAssignment(
        input,
        commissionWriteScope(ctx.user, "commissions.plans.endAssignment"),
        actorOf(ctx),
      );
      await logAudit(ctx, {
        action: "commissions.endAssignment",
        entityType: "commissionAssignment",
        entityId: input.assignmentId,
        newValue: { effectiveTo: input.effectiveTo },
      });
      return { ok: true };
    }),

  /** تصحيح إسناد خاطئ في شهر بدايته حين لا توجد تشغيلة عمولات معتمدة لذلك الشهر أو ما بعده. */
  replaceAssignment: commissionsWriteProcedure
    .input(
      z.object({
        assignmentId: z.number().int().positive(),
        planId: z.number().int().positive(),
        reason: z.string().trim().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return plansSvc.replaceAssignment(
        {
          assignmentId: input.assignmentId,
          planId: input.planId,
          reason: input.reason ?? null,
        },
        actorOf(ctx),
        commissionWriteScope(ctx.user, "commissions.plans.assign"),
      );
    }),

  /** إلغاء إسناد خاطئ بالكامل من شهر بدايته حين لا توجد تشغيلة عمولات معتمدة لذلك الشهر أو ما بعده. */
  cancelAssignment: commissionsWriteProcedure
    .input(
      z.object({
        assignmentId: z.number().int().positive(),
        reason: z.string().trim().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return plansSvc.cancelAssignment(
        {
          assignmentId: input.assignmentId,
          reason: input.reason ?? null,
        },
        actorOf(ctx),
        commissionWriteScope(ctx.user, "commissions.plans.endAssignment"),
      );
    }),
});

const targetsRouter = router({
  /** شبكة أهداف الشهر: الموظفون المؤهَّلون + الهدف الحالي + فعليّ الشهر السابق. */
  grid: commissionsReadProcedure
    .input(z.object({ period }))
    .query(({ input, ctx }) => targetsSvc.getTargetsGrid(input.period, commissionReadScope(ctx.user))),

  saveAll: commissionsWriteProcedure
    .input(
      z.object({
        period,
        rows: z
          .array(z.object({ employeeId: z.number().int().positive(), target: moneyStr.nullable() }))
          .min(1)
          .max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await targetsSvc.saveTargets(input, actorOf(ctx), commissionWriteScope(ctx.user, "commissions.targets.saveAll"));
      await logAudit(ctx, {
        action: "commissions.targetsSave",
        entityType: "salesTarget",
        entityId: input.period,
        newValue: { period: input.period, rows: input.rows.length, saved: res.saved, removed: res.removed },
      });
      return res;
    }),

  copyFromPrevious: commissionsWriteProcedure
    .input(z.object({ period, overwrite: z.boolean().default(false) }))
    .mutation(async ({ input, ctx }) => {
      const res = await targetsSvc.copyTargetsFromPrevious(input, actorOf(ctx), commissionWriteScope(ctx.user, "commissions.targets.copyFromPrevious"));
      await logAudit(ctx, {
        action: "commissions.targetsCopy",
        entityType: "salesTarget",
        entityId: input.period,
        newValue: { period: input.period, overwrite: input.overwrite, copied: res.copied },
      });
      return res;
    }),

  /** شبكة أهداف الفروع الشهرية الاختيارية ومقارنتها بمبيعات كل فرع الفعلية. */
  branchGrid: commissionsReadProcedure
    .input(z.object({ period }))
    .query(({ input, ctx }) =>
      targetsSvc.getBranchTargetsGrid(input.period, commissionReadScope(ctx.user)),
    ),

  /** حفظ أهداف الفروع الشهرية الاختيارية دفعة واحدة. */
  saveBranchAll: commissionsWriteProcedure
    .input(
      z.object({
        period,
        rows: z
          .array(
            z.object({
              branchId: z.number().int().positive(),
              target: moneyStr.nullable(),
              notes: z.string().trim().max(255).nullish(),
            }),
          )
          .min(1)
          .max(100),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      targetsSvc.saveBranchTargets(
        input,
        actorOf(ctx),
        commissionWriteScope(ctx.user, "commissions.targets.saveAll"),
      ),
    ),

  /** نسخ أهداف الفروع من الشهر السابق. */
  copyBranchFromPrevious: commissionsWriteProcedure
    .input(z.object({ period, overwrite: z.boolean().default(false) }))
    .mutation(async ({ input, ctx }) => {
      const res = await targetsSvc.copyBranchTargetsFromPrevious(
        input,
        actorOf(ctx),
        commissionWriteScope(ctx.user, "commissions.targets.copyFromPrevious"),
      );
      await logAudit(ctx, {
        action: "commissions.branchTargetsCopy",
        entityType: "branchSalesTarget",
        entityId: input.period,
        newValue: { period: input.period, overwrite: input.overwrite, copied: res.copied },
      });
      return res;
    }),
});

const runsRouter = router({
  list: commissionsReadProcedure.query(({ ctx }) => runsSvc.listRuns(commissionReadScope(ctx.user))),

  get: commissionsReadProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ input, ctx }) => runsSvc.getRun(input.id, commissionReadScope(ctx.user))),

  /** احتساب (أو إعادة احتساب مسودة) تشغيلة الشهر — ذرّي، بحارس تسلسل الأشهر. */
  compute: commissionsWriteProcedure.input(z.object({ period })).mutation(async ({ input, ctx }) => {
    try {
      const res = await computeCommissionRun(input.period, actorOf(ctx), commissionWriteScope(ctx.user, "commissions.runs.compute"));
      await logAudit(ctx, {
        action: "commissions.runCompute",
        entityType: "commissionRun",
        entityId: res.runId,
        newValue: { period: res.period, employeeCount: res.employeeCount, totalCommission: res.totalCommission, recomputed: res.recomputed },
      });
      return res;
    } catch (err) {
      // uq_commission_period يحسم سباق إنشاء مزدوج — نعيده CONFLICT برسالة عربية.
      if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: `توجد تشغيلة لشهر ${input.period} بالفعل — أعد المحاولة.` });
      throw err;
    }
  }),

  approve: commissionsWriteProcedure
    .input(z.object({
      id: z.number().int().positive(),
      requestKey: z.string().trim().min(8).max(120),
      reason: z.string().trim().min(3).max(500),
    }))
    .mutation(async ({ input, ctx }) => {
      const scopeBranchId = commissionWriteScope(ctx.user, "commissions.runs.approve");
      const res = await runApprovalsSvc.requestCommissionRunApproval({
        requestKey: input.requestKey,
        runId: input.id,
        reason: input.reason,
        scopeBranchId,
      }, actorOf(ctx), scopeBranchId);
      await logAudit(ctx, {
        action: "commissions.runApprovalRequest",
        entityType: "commissionRunApprovalRequest",
        entityId: res.id,
        newValue: { runId: input.id, scopeBranchId, reason: input.reason },
      });
      return res;
    }),

  approvalRequests: commissionsReadProcedure
    .input(z.object({
      status: z.enum(["PENDING", "APPROVED", "REJECTED", "STALE"]).optional(),
      runId: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => runApprovalsSvc.listCommissionRunApprovalRequests(
      actorOf(ctx),
      commissionReadScope(ctx.user),
      input,
    )),

  approveRequest: commissionsWriteProcedure
    .input(z.object({
      id: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      decisionKey: z.string().trim().min(8).max(120),
      reviewNote: z.string().trim().max(500).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      const res = await runApprovalsSvc.approveCommissionRunRequest(input, actorOf(ctx), null);
      await logAudit(ctx, {
        action: "commissions.runApprovalApprove",
        entityType: "commissionRunApprovalRequest",
        entityId: input.id,
        newValue: { expectedVersion: input.expectedVersion, decisionKey: input.decisionKey },
      });
      return res;
    }),

  rejectRequest: commissionsWriteProcedure
    .input(z.object({
      id: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      decisionKey: z.string().trim().min(8).max(120),
      reason: z.string().trim().min(3).max(500),
    }))
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      const res = await runApprovalsSvc.rejectCommissionRunRequest(input, actorOf(ctx), null);
      await logAudit(ctx, {
        action: "commissions.runApprovalReject",
        entityType: "commissionRunApprovalRequest",
        entityId: input.id,
        newValue: { expectedVersion: input.expectedVersion, reason: input.reason },
      });
      return res;
    }),

  remove: commissionsWriteProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      const res = await runsSvc.deleteDraft(input.id, null, actorOf(ctx));
      await logAudit(ctx, { action: "commissions.runDelete", entityType: "commissionRun", entityId: input.id, newValue: { period: res.period, clearedHistoricalRequestCount: res.clearedHistoricalRequestCount } });
      return res;
    }),

  /** إلغاء طلب اعتماد معلّق بواسطة مقدّم الطلب نفسه أو مالك النظام النشط. */
  cancelPendingRequest: commissionsWriteProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z.string().trim().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scopeBranchId = commissionWriteScope(ctx.user, "commissions.runs.approve");
      return runApprovalsSvc.cancelPendingCommissionRunRequest(
        { id: input.id, reason: input.reason ?? null },
        actorOf(ctx),
        scopeBranchId,
      );
    }),

  /** إعادة فتح تشغيلة عمولات معتمدة إلى مسودة — حصري للمالك النشط وبحراسة كاملة وتدقيق. */
  reopen: commissionsWriteProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z.string().trim().min(3, "سبب إعادة الفتح مطلوب").max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      return runsSvc.reopenOrReverseRun(input.id, actorOf(ctx), input.reason, null);
    }),

  /** مراجعة فروقات الكروت الرقمية لتشغيلة عمولات معتمدة تاريخياً (قراءة فقط). */
  reviewDigitalDifferences: commissionsReadProcedure
    .input(
      z.object({
        period,
        branchId: z.number().int().positive().optional(),
        userId: z.number().int().positive().optional(),
      }),
    )
    .query(({ input, ctx }) => {
      const scoped = commissionReadScope(ctx.user);
      return reviewDigitalCommissionDifferencesForRun({
        period: input.period,
        actorUserId: ctx.user.id,
        branchId: scoped ?? input.branchId,
        userId: input.userId,
      });
    }),

  /** تصديق المالك النشط على مراجعة فروقات الكروت الرقمية وفك تعليق digitalPayoutHold عن التشغيلة. */
  resolveDigitalPayoutHold: commissionsWriteProcedure
    .input(
      z.object({
        runId: z.number().int().positive(),
        note: z.string().trim().min(5, "ملاحظة المراجعة مطلوبة (5 أحرف على الأقل)").max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      return resolveDigitalPayoutHold(input.runId, actorOf(ctx), input.note);
    }),

  /** صرف تشغيلة عمولات معتمدة عبر المسار المستقل دون التداخل مع مسيّر الرواتب. */
  disburse: commissionsWriteProcedure
    .input(
      z.object({
        runId: z.number().int().positive(),
        lineIds: z.array(z.number().int().positive()).max(500).optional(),
        branchId: z.number().int().positive().nullable().optional(),
        paymentMethod: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]).default("CASH"),
        cashBucket: z.enum(["TREASURY", "DRAWER"]).nullable().optional(),
        shiftId: z.number().int().positive().nullable().optional(),
        referenceNumber: z.string().trim().max(120).nullable().optional(),
        cardLastFour: z.string().trim().max(4).nullable().optional(),
        note: z.string().trim().max(255).nullable().optional(),
        clientRequestId: z.string().trim().min(6).max(120),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      return disburseCommissionRun(input, {
        ...actorOf(ctx),
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
    }),

  /** عكس صرف العمولات المستقل (حصري للمالك النشط) بإنشاء سند استرداد تعويضي وقيد GL متوازن. */
  reverseDisbursement: commissionsWriteProcedure
    .input(
      z.object({
        runId: z.number().int().positive(),
        lineIds: z.array(z.number().int().positive()).max(500).optional(),
        branchId: z.number().int().positive().nullable().optional(),
        paymentMethod: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]).default("CASH"),
        cashBucket: z.enum(["TREASURY", "DRAWER"]).nullable().optional(),
        shiftId: z.number().int().positive().nullable().optional(),
        referenceNumber: z.string().trim().max(120).nullable().optional(),
        cardLastFour: z.string().trim().max(4).nullable().optional(),
        reason: z.string().trim().min(3, "سبب عكس الصرف مطلوب").max(255),
        clientRequestId: z.string().trim().min(6).max(120),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      return reverseCommissionDisbursement(input, {
        ...actorOf(ctx),
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      });
    }),
});

const policiesRouter = router({
  get: commissionsReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullable().optional() }).optional())
    .query(({ input, ctx }) => {
      const scoped = commissionReadScope(ctx.user);
      const targetBranchId = scoped ?? (input?.branchId ?? null);
      return policiesSvc.getCommissionAttributionPolicy(targetBranchId);
    }),

  upsert: commissionsWriteProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().nullable().optional(),
        workOrderTechnicianPct: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "نسبة غير صالحة"),
        receptionDraftSplitPct: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "نسبة غير صالحة"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCompanyCommissionAuthority(ctx.user);
      const res = await policiesSvc.upsertCommissionAttributionPolicy(
        {
          branchId: input.branchId ?? null,
          workOrderTechnicianPct: input.workOrderTechnicianPct,
          receptionDraftSplitPct: input.receptionDraftSplitPct,
        },
        actorOf(ctx),
      );
      await logAudit(ctx, {
        action: "commissions.policyUpsert",
        entityType: "commissionAttributionPolicy",
        entityId: res.branchId ?? 0,
        newValue: res,
      });
      return res;
    }),
});

const performanceRouter = router({
  /**
   * لوحة الإنجاز الحيّة — تقرير قراءة: بوّابة التقارير الموحّدة (manager/accountant/auditor
   * قالبياً + منح صريح) — ⚠ خط أحمر §٦: تبقى requireModuleGate بقائمة الأدوار، لا requireModule عارٍ.
   */
  leaderboard: reportViewerProcedure
    .input(z.object({ period, branchId: z.number().int().positive().nullable().optional() }))
    .query(({ input, ctx }) => {
      const scoped = commissionReadScope(ctx.user);
      const effectiveBranchId = scoped ?? (input.branchId ?? null);
      return perfSvc.getLeaderboard(input.period, effectiveBranchId);
    }),

  /** «أدائي» — ذاتي بحت: الهوية من ctx.user.id حصراً، لا يقبل employeeId إطلاقاً. */
  myStatus: protectedProcedure
    .input(z.object({ period: period.optional() }).optional())
    .query(({ input, ctx }) => perfSvc.getMyStatus(ctx.user.id, input?.period)),

  /** إشعارات الاحتفال اللحظي بالصفقات الكبرى وإغلاق الأهداف اليومية */
  recentCelebrations: commissionsReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const allowedScope = commissionReadScope(ctx.user);
      const targetBranchId = allowedScope ?? (input?.branchId ?? null);
      return perfSvc.getRecentCelebrations(targetBranchId);
    }),
});

export const commissionsRouter = router({
  plans: plansRouter,
  policies: policiesRouter,
  targets: targetsRouter,
  runs: runsRouter,
  performance: performanceRouter,
  /** ملخص عمولات موظف واحد (للعرض في بطاقة التعويضات داخل ملف الموظف) — يتطلب قراءة وحدة العمولات. */
  employeeSummary: commissionsReadProcedure
    .input(z.object({ employeeId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      perfSvc.getEmployeeCommissionSummary(input.employeeId, commissionReadScope(ctx.user)),
    ),
});
