// بند 12أ (٧/٧): راوتر الأقساط. الصكوك أُزيلت من الإنشاء/السداد (٤/٨، قرار مالك «لا استثناء») —
// bounceCheck يبقى لارتجاع صكوكٍ قديمة مجدولة قبل هذا القرار فقط (لا مسار حيّ ينشئ صكاً جديداً).
//
// الصلاحيات — مرآة voucherRouter عمداً: سداد القسط يُنشئ **سند قبض حقيقياً** (createVoucher)
// فيَحمل نفس بوّابته (treasuryManagerProcedure = manager/accountant + منح صريح، **لا كاشير**
// — الكاشير ممنوع من إنشاء السندات في voucherRouter فلا نفتح له باباً خلفياً هنا). القراءة
// treasuryManagerReadProcedure. عزل الفروع بنمط voucherRouter حرفياً: غير الأدمن المُسنَد
// لفرع يُقيَّد بفرعه قراءةً وكتابةً؛ admin (أو مدير بلا فرع) يعبُر.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { assertSafeAttachmentUrl } from "@shared/attachmentUrl";
import { z } from "zod";
import { logAudit } from "../services/auditService";
import {
  bounceCheck,
  cancelPlan,
  createPlan,
  dueSoon,
  getPlan,
  listPlans,
  payLine,
  reschedulePlan,
} from "../services/installmentService";
import { listPendingInstallmentExternalPayments } from "../services/installment/payment";
import { adoptLegacyHistory } from "../services/installment/legacyAdoption";
import {
  confirmExternalPaymentAttempt,
  initiateExternalPaymentAttempt,
} from "../services/posExternalPayment";
import { canCrossBranches } from "../lib/branchAuthority";
import { requireAtomicPermission, router, treasuryManagerProcedure, treasuryManagerReadProcedure } from "../trpc";

const moneyStr = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح (موجب، منزلتان عشريتان كحدّ أقصى)");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");
const planStatus = z.enum(["ACTIVE", "COMPLETED", "CANCELLED"]);
// الصكوك أُزيلت من الإنشاء والسداد (قرار مالك ٤/٨: «لا استثناء» — مطابقةً لسياسة النظام العامة
// «لا تعامل بالصكوك»). القيمة تبقى في installmentService/DB لقراءة السجلات القديمة وارتجاعها
// (bounceCheck) فقط — لا مسار حيّ ينشئ خطّاً أو سنداً جديداً بصك بعد اليوم.
const payMethod = z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]);

type CtxUser = { id: number; role: string; branchId?: number | null; isOwner?: boolean | null };

/** عزل صارم للفرع: العابر للفروع (admin/owner) يعبُر (null)؛ غيره يُقيَّد بفرعه، وبلا فرع يُرفض FORBIDDEN. */
function restrictionFor(user: CtxUser): number | null {
  if (!canCrossBranches(user) && user.branchId != null) return Number(user.branchId);
  if (canCrossBranches(user)) return null;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: "لا يوجد فرع مسند لحسابك",
      why: "إدارة وعرض خطط الأقساط لغير المخوّلين بعبور الفروع يتطلب ارتباط الحساب بفرع محدد",
      doThis: "اطلب من الإدارة ربط حسابك بالفرع المناسب ثم أعد المحاولة",
    }),
  });
}

function actorOf(user: CtxUser, fallbackBranchId?: number | null) {
  return {
    userId: user.id,
    branchId: Number(user.branchId ?? fallbackBranchId ?? 0),
    role: user.role,
    isOwner: user.isOwner === true,
  };
}

export const installmentRouter = router({
  /** Recover only provable legacy evidence; no monetary effect. */
  adoptLegacyHistory: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.edit"))
    .input(z.object({ planId: z.number().int().positive() }))
    .mutation(({ input, ctx }) => adoptLegacyHistory(input.planId, actorOf(ctx.user), restrictionFor(ctx.user))),
  /** طابور فرعي لمحاولات التحصيل التي تحتاج موظفاً مستقلاً للتأكيد والسداد. */
  pendingExternalPayments: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.installment.view"))
    .input(
      z.object({
        branchId: z.number().int().positive().nullish(),
        limit: z.number().int().min(1).max(200).default(100),
      }).optional(),
    )
    .query(({ input, ctx }) =>
      listPendingInstallmentExternalPayments(
        input ?? {},
        actorOf(ctx.user, input?.branchId),
        restrictionFor(ctx.user),
      ),
    ),

  /** إثبات مزوّد لتحصيل القسط غير النقدي — بلا إيصال أو أثر مالي حتى pay. */
  initiateExternalPayment: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.collect"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        lineId: z.number().int().positive(),
        method: z.enum(["CARD", "TRANSFER", "WALLET"]),
        amount: moneyStr,
        reference: z.string().trim().min(1).max(100),
        requestId: z.string().uuid(),
        deviceId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(({ input, ctx }) => {
      const restrict = restrictionFor(ctx.user);
      if (restrict != null && input.branchId !== restrict) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن تأكيد تحصيل لفرع آخر" });
      }
      return initiateExternalPaymentAttempt(
        {
          ...input,
          channel: "SALES_COLLECTION",
          verificationPolicy: "INDEPENDENT_APPROVAL",
          businessBinding: { type: "INSTALLMENT_LINE", id: input.lineId },
        },
        actorOf(ctx.user, input.branchId),
      );
    }),

  /** انتقال محاولة تحصيل القسط INITIATED→CONFIRMED؛ الاستهلاك يبقى داخل pay الذرّي. */
  confirmExternalPayment: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.collect"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        lineId: z.number().int().positive(),
        attemptId: z.number().int().positive(),
        deviceId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(({ input, ctx }) => {
      const restrict = restrictionFor(ctx.user);
      if (restrict != null && input.branchId !== restrict) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن تأكيد تحصيل لفرع آخر" });
      }
      return confirmExternalPaymentAttempt(
        {
          ...input,
          channel: "SALES_COLLECTION",
          verificationPolicy: "INDEPENDENT_APPROVAL",
          businessBinding: { type: "INSTALLMENT_LINE", id: input.lineId },
        },
        actorOf(ctx.user, input.branchId),
      );
    }),

  /** إنشاء خطة أقساط — لا قيد محاسبي (جدولة تحصيل فوق الذمّة القائمة). */
  create: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.create"))
    .input(
      z.object({
        clientRequestId: z.string().uuid(),
        customerId: z.number().int().positive(),
        invoiceId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        totalAmount: moneyStr,
        downPayment: moneyStr.nullish(),
        notes: z.string().max(1000).nullish(),
        lines: z
          .array(
            z.object({
              dueDate: ymd,
              amount: moneyStr,
            }),
          )
          .min(1, "قسط واحد على الأقل")
          .max(60, "٦٠ قسطاً كحدّ أقصى"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const restrict = restrictionFor(ctx.user);
      if (restrict != null && input.branchId !== restrict) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن إنشاء خطة لفرع آخر" });
      }
      if (restrict == null && !canCrossBranches(ctx.user) && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن إنشاء خطة" });
      }
      // كل الأقساط الجديدة نقدية (لا صكوك — راجع تعليق payMethod أعلاه).
      const lines = input.lines.map((l) => ({ ...l, kind: "CASH" as const }));
      const res = await createPlan({ ...input, lines }, actorOf(ctx.user, input.branchId));
      await logAudit(ctx, {
        action: "installment.plan.create",
        entityType: "installmentPlan",
        entityId: res.planId,
        newValue: {
          customerId: input.customerId,
          invoiceId: input.invoiceId,
          branchId: input.branchId,
          totalAmount: input.totalAmount,
          downPayment: input.downPayment ?? "0",
          linesCount: input.lines.length,
        },
      });
      return res;
    }),

  /** سداد قسط — يُنشئ سند قبض حقيقياً؛ قد يعود PENDING_APPROVAL (Maker-Checker) والقسط يبقى معلَّقاً. */
  pay: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.collect"))
    .input(
      z.object({
        lineId: z.number().int().positive(),
        clientRequestId: z.string().uuid(),
        paymentMethod: payMethod.nullish(),
        referenceNumber: z.string().trim().max(100).nullish(),
        cardLastFour: z.string().trim().regex(/^\d{4}$/, "آخر ٤ أرقام للبطاقة").nullish(),
        note: z.string().max(255).nullish(),
        // نفس سقف voucherRouter.create — رسالة الحجم الودودة تأتي من طبقة أدنى.
        attachmentUrl: z.string().max(4_000_000).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        deviceId: z.string().trim().min(1).max(64).nullish(),
        payments: z
          .array(
            z.object({
              amount: moneyStr,
              method: payMethod,
              referenceNumber: z.string().trim().max(100).nullish(),
              cardLastFour: z.string().trim().regex(/^\d{4}$/, "آخر ٤ أرقام للبطاقة").nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              deviceId: z.string().trim().min(1).max(64).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .nullish(),
      }).superRefine((input, ctx) => {
        if (input.payments && input.payments.length > 0) {
          for (let idx = 0; idx < input.payments.length; idx++) {
            const leg = input.payments[idx]!;
            if (leg.method !== "CASH" && leg.externalPaymentAttemptId == null) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "externalPaymentAttemptId"],
                message: "أكّد الدفع الخارجي قبل سداد القسط",
              });
            }
            if (leg.method !== "CASH" && !leg.deviceId && !input.deviceId) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "deviceId"],
                message: "جهاز محاولة الدفع الخارجية إلزامي",
              });
            }
            if (
              leg.method === "CASH" &&
              (leg.externalPaymentAttemptId != null || leg.deviceId != null)
            ) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "externalPaymentAttemptId"],
                message: "السداد النقدي لا يحمل محاولة دفع خارجية",
              });
            }
          }
          return;
        }
        const method = input.paymentMethod ?? "CASH";
        if (method !== "CASH" && input.externalPaymentAttemptId == null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["externalPaymentAttemptId"],
            message: "أكّد الدفع الخارجي قبل سداد القسط",
          });
        }
        if (method !== "CASH" && !input.deviceId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["deviceId"],
            message: "جهاز محاولة الدفع الخارجية إلزامي",
          });
        }
        if (
          method === "CASH" &&
          (input.externalPaymentAttemptId != null || input.deviceId != null)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["externalPaymentAttemptId"],
            message: "السداد النقدي لا يحمل محاولة دفع خارجية",
          });
        }
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertSafeAttachmentUrl(input.attachmentUrl);
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن السداد" });
      }
      const res = await payLine(
        input,
        actorOf(ctx.user),
        restrictionFor(ctx.user),
      );
      await logAudit(ctx, {
        action: "installment.line.pay",
        entityType: "installmentLine",
        entityId: input.lineId,
        newValue: {
          status: res.status,
          receiptId: res.receiptId,
          voucherNumber: res.voucherNumber,
          planCompleted: res.planCompleted,
          paymentMethod:
            input.payments && input.payments.length > 1
              ? "MIXED"
              : (input.paymentMethod ?? input.payments?.[0]?.method ?? "CASH"),
        },
      });
      return res;
    }),

  /** ارتجاع شيك معلَّق — لا حركة مالية (الشيك لم يُحصَّل أصلاً). */
  bounce: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.cancel"))
    .input(z.object({ lineId: z.number().int().positive(), note: z.string().max(255).nullish() }))
    .mutation(async ({ input, ctx }) => {
      const res = await bounceCheck(
        input,
        actorOf(ctx.user),
        restrictionFor(ctx.user),
      );
      await logAudit(ctx, {
        action: "installment.line.bounce",
        entityType: "installmentLine",
        entityId: input.lineId,
        newValue: { note: input.note ?? null },
      });
      return res;
    }),

  /** إلغاء خطة بلا أي قسط مسدَّد. */
  cancel: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.cancel"))
    .input(z.object({
      planId: z.number().int().positive(),
      reason: z.string().max(500).nullish(),
      clientRequestId: z.string().uuid(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await cancelPlan(
        input,
        actorOf(ctx.user),
        restrictionFor(ctx.user),
      );
      await logAudit(ctx, {
        action: "installment.plan.cancel",
        entityType: "installmentPlan",
        entityId: input.planId,
        newValue: { reason: input.reason ?? null },
      });
      return res;
    }),

  /** إعادة جدولة الأقساط المتبقية في خطة نشطة دون المساس بالأقساط المسدَّدة. */
  reschedule: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.installment.edit"))
    .input(z.object({
      planId: z.number().int().positive(),
      reason: z.string().trim().max(500).nullish(),
      clientRequestId: z.string().uuid(),
      lines: z
        .array(z.object({ dueDate: ymd, amount: moneyStr }))
        .min(1, "قسط واحد على الأقل")
        .max(60, "٦٠ قسطاً كحدّ أقصى"),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await reschedulePlan(
        input,
        actorOf(ctx.user),
        restrictionFor(ctx.user),
      );
      await logAudit(ctx, {
        action: "installment.plan.reschedule",
        entityType: "installmentPlan",
        entityId: input.planId,
        newValue: {
          rescheduledCount: res.rescheduledCount,
          remainingAmount: res.remainingAmount,
          reason: input.reason ?? null,
        },
      });
      return res;
    }),

  /** قائمة الخطط: كل الفلاتر في SQL قبل الصفحة المحدودة، بنفس مصدر التصدير. */
  list: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.installment.view"))
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          customerId: z.number().int().positive().optional(),
          status: planStatus.optional(),
          q: z.string().max(120).optional(),
          from: ymd.optional(),
          to: ymd.optional(),
          limit: z.number().int().positive().max(200).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const restrict = restrictionFor(ctx.user);
      const branchId = restrict ?? input?.branchId;
      return listPlans({ ...input, branchId });
    }),

  /** تفاصيل خطة بأقساطها — عزل فرع بنمط voucherRouter.get (داخل الخدمة). */
  get: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.installment.view"))
    .input(z.object({ planId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => getPlan(input.planId, restrictionFor(ctx.user))),

  /** طابور التحصيل: أقساط معلَّقة مستحقّة خلال N أيام أو متأخّرة — الأشد تأخّراً أولاً. */
  dueSoon: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.installment.view"))
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          days: z.number().int().min(0).max(90).default(7),
          limit: z.number().int().min(1).max(5000).default(200).optional(),
          offset: z.number().int().min(0).default(0).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const restrict = restrictionFor(ctx.user);
      return dueSoon({
        branchId: restrict != null ? restrict : (input?.branchId ?? null),
        days: input?.days ?? 7,
        limit: input?.limit ?? 200,
        offset: input?.offset ?? 0,
      });
    }),
});
