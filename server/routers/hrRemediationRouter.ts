import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { EXPIRED_LOAN_REMEDIATION_ACTIONS } from "@shared/hr";
import { ownerProcedure, requireModule, router } from "../trpc";
import {
  cancelOrphanPendingTerminations,
  dryRunAudit,
  remediateRetroactiveTerminationAndPayroll,
  resolveExpiredAdvance,
} from "../services/hr/hrRemediationService";
import { reverseOrAdjustPaidPayrollItem } from "../services/payroll/itemRemediation";

const ownerHrRead = ownerProcedure.use(requireModule("hr", "READ"));
const ownerHrWrite = ownerProcedure.use(requireModule("hr", "FULL"));

const PERIOD_SCHEMA = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "الشهر يجب أن يكون بصيغة YYYY-MM");

const YMD_SCHEMA = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ يجب أن يكون بصيغة YYYY-MM-DD");

const CLIENT_REQUEST_ID_SCHEMA = z
  .string()
  .trim()
  .min(8, "معرف الطلب مطلوب")
  .max(80, "معرف الطلب طويل جداً")
  .regex(/^[A-Za-z0-9._:-]+$/, "معرف الطلب يحتوي على رموز غير صالحة");

function requireUserActor(ctx: {
  user?: {
    id: number;
    branchId?: number | null;
    isOwner?: boolean | null;
    role?: string | null;
  } | null;
}) {
  if (!ctx.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: appErrorMessage({
        what: "الجلسة غير مصادق عليها",
        why: "يجب تسجيل الدخول قبل تنفيذ إجراءات المعالجة التصحيحية",
        doThis: "سجّل الدخول ثم أعد المحاولة",
      }),
    });
  }
  return {
    userId: Number(ctx.user.id),
    branchId: ctx.user.branchId ?? null,
    isOwner: Boolean(ctx.user.isOwner),
    role: ctx.user.role ?? undefined,
  };
}

export const hrRemediationRouter = router({
  dryRunAudit: ownerHrRead
    .input(
      z.object({
        period: PERIOD_SCHEMA,
        branchId: z.number().int().positive().optional(),
        employeeId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const actor = requireUserActor(ctx);
      return dryRunAudit(actor, {
        period: input.period,
        branchId: input.branchId,
        employeeId: input.employeeId,
      });
    }),

  resolveExpiredAdvance: ownerHrWrite
    .input(
      z.object({
        loanRequestId: z.number().int().positive(),
        action: z.enum(EXPIRED_LOAN_REMEDIATION_ACTIONS),
        reason: z.string().trim().min(3).max(255),
        cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
        targetMode: z
          .enum(["OTHER_DEDUCTION", "CURRENT_PERIOD_SALARY_ADVANCE"])
          .optional(),
        clientRequestId: CLIENT_REQUEST_ID_SCHEMA,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = requireUserActor(ctx);
      return resolveExpiredAdvance(actor, input);
    }),

  reversePaidPayrollItem: ownerHrWrite
    .input(
      z.object({
        runId: z.number().int().positive(),
        itemId: z.number().int().positive(),
        mode: z.enum(["CASH_RETURNED", "CONVERT_TO_RECEIVABLE"]),
        reason: z.string().trim().min(5).max(255),
        returnedAt: YMD_SCHEMA.optional(),
        cashBucket: z.enum(["TREASURY", "DRAWER"]).optional(),
        shiftId: z.number().int().positive().nullable().optional(),
        referenceNumber: z.string().trim().max(120).nullable().optional(),
        clientRequestId: CLIENT_REQUEST_ID_SCHEMA,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = requireUserActor(ctx);
      return reverseOrAdjustPaidPayrollItem(
        {
          userId: actor.userId,
          branchId: actor.branchId ?? 0,
          isOwner: actor.isOwner,
          role: actor.role,
        },
        input,
      );
    }),

  remediateRetroactiveTermination: ownerHrWrite
    .input(
      z.object({
        employeeId: z.number().int().positive(),
        existingTerminationId: z.number().int().positive().optional(),
        terminationInput: z
          .object({
            terminationType: z.string().trim().min(1).max(60),
            lastDay: YMD_SCHEMA,
            reason: z.string().trim().max(500).optional(),
            earnedGrossWages: z.string().trim().optional(),
            wageReductions: z.string().trim().optional(),
            advanceRecovery: z.string().trim().optional(),
            penaltyRecovery: z.string().trim().optional(),
            commissionClawbackRecovery: z.string().trim().optional(),
            incomeTax: z.string().trim().optional(),
            employeeSocialSecurity: z.string().trim().optional(),
            employerSocialSecurity: z.string().trim().optional(),
            leaveCompensation: z.string().trim().optional(),
            noticeCompensation: z.string().trim().optional(),
            eosBenefit: z.string().trim().optional(),
            otherSettlement: z.string().trim().optional(),
            otherSettlementLabel: z.string().trim().max(120).optional(),
            settlementEvidenceNote: z.string().trim().min(10).max(1000),
            zeroAmountsAttested: z.boolean(),
            wageDivergenceReason: z.string().trim().max(300).optional(),
            paymentMethod: z
              .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
              .optional(),
            cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
            shiftId: z.number().int().positive().nullish(),
            cardLastFour: z
              .string()
              .trim()
              .regex(/^\d{4}$/, "أدخل آخر 4 أرقام للبطاقة")
              .nullish(),
            paymentReference: z.string().trim().max(120).optional(),
            excessDebtHandling: z
              .enum(["KEEP_AS_CLAIMABLE_RECEIVABLE", "WRITE_OFF_WITH_WAIVER"])
              .nullish(),
            excessDebtWaiverReason: z
              .string()
              .trim()
              .min(5)
              .max(255)
              .nullish(),
          })
          .optional(),
        payrollReversalMode: z.enum([
          "CASH_RETURNED",
          "CONVERT_TO_RECEIVABLE",
        ]),
        reason: z.string().trim().min(5).max(255),
        returnedAt: YMD_SCHEMA.optional(),
        cashBucket: z.enum(["TREASURY", "DRAWER"]).optional(),
        shiftId: z.number().int().positive().nullable().optional(),
        referenceNumber: z.string().trim().max(120).nullable().optional(),
        clientRequestId: CLIENT_REQUEST_ID_SCHEMA,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = requireUserActor(ctx);
      return remediateRetroactiveTerminationAndPayroll(actor, input);
    }),

  cancelOrphanPendingTerminations: ownerHrWrite
    .input(
      z
        .object({
          terminationIds: z
            .array(z.number().int().positive())
            .max(200)
            .optional(),
          employeeId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
          reason: z.string().trim().max(255).optional(),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = requireUserActor(ctx);
      return cancelOrphanPendingTerminations(actor, input);
    }),
});
