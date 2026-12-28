// راوتر سندات القبض/الصرف المستقلّة. managerProcedure (تأثير مالي مباشر على الذمم + الصندوق).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { assertSafeAttachmentUrl } from "@shared/attachmentUrl";
import { failOpaque } from "../lib/opaqueFailure";
import { z } from "zod";
import { noteIdempotentAuditReplay } from "../services/ambientAuditContext";
import { logAudit, logAuditTx } from "../services/auditService";
import {
  approveVoucher,
  cancelVoucher,
  createVoucher,
  getVoucher,
  listVouchers,
  recentVouchersForParty,
  listVoucherDeliveryParties,
  rejectVoucher,
} from "../services/voucherService";
import {
  router,
  treasuryGlobalProcedure,
  treasuryGlobalReadProcedure,
  treasuryManagerProcedure,
  treasuryManagerReadProcedure,
} from "../trpc";
import { isDupEntry } from "@shared/errorMap.ar";
import { withTx } from "../services/tx";
import { resubmitRejectedExpensePayment } from "../services/voucher/approval";
// notifyApprovalPendingByReceipt is enqueued centrally inside createVoucher /
// createSystemPaymentRequestTx (voucher/create.ts + tx.ts.enqueuePostCommit) —
// the router only wires the decision notifier (which is not enqueue-able because
// it fires from approveVoucher/rejectVoucher, not from a Tx write path).
import { notifyApprovalDecisionByReceipt } from "../services/approvalEventNotifier";
import {
  VOUCHER_CATEGORY_POSTING_ROLES,
  isVoucherCategoryRoleCompatible,
} from "../../shared/voucherCategoryAccounting";
import { assertVoucherCategoryDefinition } from "../services/voucher/categoryAccounting";
import { ensureDefaultVoucherCategories } from "../services/voucher/defaults";
import { syncExpenseCategoriesToVouchersInTx } from "../services/voucher/syncExpenses";
import { syncRevenueCategoriesToVouchersInTx } from "../services/voucher/syncRevenue";
import { extractInsertId } from "../lib/insertId";
import { assertBranchOwnership } from "../services/voucher/helpers";
import {
  hasSystemPaymentRequestEnvelope,
  isCanonicalSystemPaymentRequest,
  isSystemPaymentReference,
  parseSystemPaymentRequest,
} from "../services/voucher/create";
import { detectNonCancellableHrSubledgerReceiptTx } from "../services/hr/receiptClassification";
import { withMysqlDeadlockRetry } from "../services/voucher/deadlockRetry";
import { positiveMoneyString } from "../lib/schemas";
import { money } from "../services/money";
import { listSupplierAdvanceRefundSources } from "../services/purchase/advanceRefund";
import { canCrossBranches } from "../lib/branchAuthority";

const partyType = z.enum(["CUSTOMER", "SUPPLIER", "DELIVERY_PARTY", "OTHER"]);
// قرار المالك (٢٢/٧): لا تعامل بالصكوك — CHECK محذوف من طرق الإنشاء، ويبقى في reportableMethod
// وفي المخطط للسجلات التاريخية فقط (فلترة/عرض السندات القديمة).
const creatableMethod = z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]);
const reportableMethod = z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "EXCHANGE"]);
const voucherType = z.enum(["RECEIPT", "PAYMENT"]);
const approvalStatus = z.enum(["APPROVED", "PENDING_APPROVAL", "REJECTED"]);
const moneyStr = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح (موجب، منزلتان عشريتان كحدّ أقصى)");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");
const voucherCategoryDirection = z.enum(["IN", "OUT", "BOTH"]);
const voucherCategoryPostingRole = z.enum(VOUCHER_CATEGORY_POSTING_ROLES);

// فلاتر القائمة والمجاميع — schema واحد يضمن تطابق شروط list وaggregate للأبد.
const voucherListFilters = z.object({
  branchId: z.number().int().positive().optional(),
  voucherType: voucherType.optional(),
  partyType: partyType.optional(),
  partyId: z.number().int().positive().optional(),
  status: z.enum(["COMPLETED", "REVERSED"]).optional(),
  approvalStatus: approvalStatus.optional(),
  voucherCategoryId: z.number().int().positive().optional(),
  paymentMethod: reportableMethod.optional(),
  q: z.string().trim().max(100).optional(),
  from: ymd.optional(),
  to: ymd.optional(),
});
type VoucherListFilters = z.infer<typeof voucherListFilters>;

export const voucherRouter = router({
  supplierAdvanceRefundSources: treasuryManagerReadProcedure
    .input(z.object({ supplierId: z.number().int().positive(), branchId: z.number().int().positive() }))
    .query(({ input, ctx }) => listSupplierAdvanceRefundSources(input, {
      userId: ctx.user.id,
      branchId: canCrossBranches(ctx.user) ? input.branchId : Number(ctx.user.branchId ?? 0),
      role: ctx.user.role,
      isOwner: Boolean(ctx.user.isOwner),
    })),

  create: treasuryManagerProcedure
    .input(
      z.object({
        voucherType,
        // م٤ (الاستنتاج قبل السؤال): الفرعُ اختياريّ — الخادم يشتقّه من الفاعل حين يغيب، ويبقى
        // مقبولاً صراحةً لمن يمرّره (أندرويد/أوفلاين/أدمن يعبُر الفروع بقصدٍ من قائمةٍ خادميّة).
        branchId: z.number().int().positive().optional(),
        amount: moneyStr.optional(),
        paymentMethod: creatableMethod.optional(),
        payments: z
          .array(
            z.object({
              amount: positiveMoneyString,
              method: creatableMethod,
              referenceNumber: z.string().max(100).nullish(),
              cardLastFour: z.string().max(4).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        partyType,
        partyId: z.number().int().positive().nullish(),
        description: z.string().min(1, "الوصف مطلوب").max(500),
        referenceNumber: z.string().max(100).nullish(),
        checkNumber: z.string().max(50).nullish(),
        cardLastFour: z.string().max(4).nullish(),
        // vouchers-pro:
        voucherCategoryId: z.number().int().positive().nullish(),
        counterpartyName: z.string().max(200).nullish(),
        voucherDate: ymd.nullish(),
        // حدّ zod أعلى من سقف assertValidImageDataUrl (٢م بايت مُفكّكة ≈ ٢.٧م نصّاً) عمداً —
        // كي تكون رسالة الخطأ الودودة (PAYLOAD_TOO_LARGE بالعربية) هي ما يَظهر، لا خطأ zod الخام.
        attachmentUrl: z.string().max(4_000_000).nullish(),
        internalNote: z.string().max(2000).nullish(),
        // attachment-upload (٥/٧): ربط سند العميل بفاتورة بيع مُحدَّدة (اختياري).
        invoiceId: z.number().int().positive().nullish(),
        supplierAllocations: z.array(z.object({ supplierInvoiceId: z.number().int().positive(), invoiceVersion: z.number().int().positive(), amount: positiveMoneyString })).min(1).max(500).optional(),
        supplierCashSource: z.object({ mode: z.enum(["DRAWER", "TREASURY"]), shiftId: z.number().int().positive().nullish() }).optional(),
        supplierAdvanceRefundReceiptId: z.number().int().positive().optional(),
        supplierReceiptPurpose: z.enum(["ADVANCE_REFUND", "CREDIT_OBLIGATION"]).optional(),
        allowSupplierOverpay: z.boolean().optional(),
        clientRequestId: z.string().min(1).max(80),
      }).superRefine((input, refinement) => {
        if (input.payments && input.payments.length > 0) {
          if (input.voucherType !== "RECEIPT") {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["payments"],
              message: "تقسيم الدفع مدعوم لسندات القبض (RECEIPT) فقط",
            });
          }
          for (let idx = 0; idx < input.payments.length; idx++) {
            const leg = input.payments[idx]!;
            if (leg.method !== "CASH" && !leg.externalPaymentAttemptId && !leg.referenceNumber?.trim()) {
              refinement.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "externalPaymentAttemptId"],
                message: "أكّد الدفع الخارجي قبل إصدار سند القبض",
              });
            }
            if (leg.externalPaymentAttemptId != null && !leg.externalPaymentDeviceId) {
              refinement.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "externalPaymentDeviceId"],
                message: "جهاز محاولة الدفع مطلوب",
              });
            }
            if (
              leg.method === "CASH" &&
              (leg.externalPaymentAttemptId != null || leg.externalPaymentDeviceId != null)
            ) {
              refinement.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["payments", idx, "externalPaymentAttemptId"],
                message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
              });
            }
          }
          return;
        }
        if (!input.amount) {
          refinement.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["amount"],
            message: "المبلغ مطلوب",
          });
        }
        if (!input.paymentMethod) {
          refinement.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["paymentMethod"],
            message: "طريقة الدفع مطلوبة",
          });
        }
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertSafeAttachmentUrl(input.attachmentUrl);
      const assignedBranchId = ctx.user.branchId == null ? null : Number(ctx.user.branchId);
      // #3 (تدقيق التثبيت): كان input.branchId من العميل يمرّ كما هو لـcreateVoucher ⇒ محاسب/مدير
      // فرع A يُصدر سنداً على خزينة فرع B (تلويث تسوية/Z-report فرع لا ينتمي إليه، ويُخفى عنه في
      // القراءة المعزولة). نثبّت الفرع على فرع الفاعل لغير الأدمن (مرآة sale.create/expense.create).
      // م٤: الأدمن (عابرُ الفروع) يُصدر على الفرع الذي أرسله بقصدٍ صريح، وإلّا على فرعه المُسنَد؛
      // وأدمنٌ بلا فرعٍ مُسنَد يعمل على ما اختاره من القائمة الخادميّة (`<InferredBranchField>`)
      // — ولا يخترع أحدٌ فرعاً: غيابُ الاثنين معاً رفضٌ صريح لا «الفرع ١».
      const voucherBranchId =
        canCrossBranches(ctx.user) ? (input.branchId ?? assignedBranchId) : assignedBranchId;
      if (voucherBranchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن إصدار سند" });
      }
      // فرعُ الفاعل للأثر: المُسنَد إن وُجد، وإلّا فرعُ السند الذي اختاره الأدمن صراحةً.
      const actorBranchId = assignedBranchId ?? voucherBranchId;
      const derivedAmount =
        input.amount ??
        (input.payments && input.payments.length > 0
          ? input.payments
              .reduce((acc, l) => acc.plus(money(l.amount)), money(0))
              .toFixed(2)
          : "0.00");
      const derivedMethod =
        input.paymentMethod ?? input.payments?.[0]?.method ?? "CASH";
      const scopedInput = {
        ...input,
        branchId: voucherBranchId,
        amount: derivedAmount,
        paymentMethod: derivedMethod,
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await createVoucher(scopedInput, { userId: ctx.user.id, branchId: actorBranchId, role: ctx.user.role, isOwner: !!(ctx.user as any).isOwner });
          await logAudit(ctx, {
            action: input.voucherType === "RECEIPT" ? "voucher.receipt.create" : "voucher.payment.create",
            entityType: "receipt",
            entityId: res.receiptId,
            // تدقيق Codex (م٤): الأدمنُ عابرُ الفروع بلا فرعٍ مُسنَد يُصدر السندَ على `voucherBranchId`
            // الذي اختاره صراحةً، لكنّ `logAudit(ctx)` يشتقّ الفرعَ من `ctx.user.branchId` (= null)
            // ⇒ صفُّ تدقيقٍ بفرعٍ NULL يختفي من استعلامات التدقيق المفلترة بالفرع (auditRouter). نُثبّت
            // فرعَ السند صراحةً على الأثر كي يظهر في تدقيق الفرع الذي تحرّك فيه المال فعلاً.
            branchId: voucherBranchId,
            newValue: {
              voucherNumber: res.voucherNumber,
              amount: derivedAmount,
              partyType: input.partyType,
              partyId: input.partyId ?? null,
              approvalStatus: res.approvalStatus,
              voucherCategoryId: input.voucherCategoryId ?? null,
              invoiceId: input.invoiceId ?? null,
            },
          });
          // ن-٢-هـ: إشعار المُعتمِدين مركزيّاً داخل createVoucher عبر enqueuePostCommit
          // (راجع voucher/create.ts + tx.ts). الراوترُ لا يستدعي الـnotifier يدوياً بعد اليوم.
          return res;
        } catch (e: any) {
          if (isDupEntry(e)) { if (attempt < 2) continue; break; }
          if (e instanceof TRPCError) throw e;
          failOpaque(e, {
            op: "vouchers.create",
            userMessage: "تعذّر إنشاء السند",
            context: { userId: ctx.user.id },
          });
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر إنشاء السند (تكرار)" });
    }),

  /** اعتماد سند مُعلَّق — حساب مالكٍ نشط (قرار المالك ٣/٩/٢٦: لا اعتماد ثانٍ بعد المالك). */
  approve: treasuryManagerProcedure
    .input(
      z.object({
        receiptId: z.number().int().positive(),
        cashSourceOverride: z
          .object({
            mode: z.enum(["TREASURY", "DRAWER"]),
            shiftId: z.number().int().positive().nullish(),
            reason: z.string().trim().min(5).max(300),
          })
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن اعتماد سند" });
      }
      const res = await approveVoucher(
        input.receiptId,
        {
          userId: ctx.user.id,
          branchId: Number(ctx.user.branchId ?? 0),
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
        input.cashSourceOverride
          ? { cashSourceOverride: input.cashSourceOverride }
          : undefined,
      );
      if (!res.replayed) {
        await logAudit(ctx, {
          action: "voucher.approve",
          entityType: "receipt",
          entityId: input.receiptId,
          newValue: {
            voucherNumber: res.voucherNumber,
            signatureHash: res.signatureHash,
            approvalAuthority: "OWNER",
            ...(input.cashSourceOverride
              ? { cashSourceOverride: input.cashSourceOverride }
              : {}),
          },
        });
        // ن-٢-هـ: إشعار مُنشئ السند بأنّه اعتُمد — الخدمة تقرأ الحمولة بنفسها.
        // Codex P1 ٢٨/٨: لا SELECT في الراوتر (طبقة `services/` تملك الاستعلامات).
        void notifyApprovalDecisionByReceipt(
          input.receiptId,
          "APPROVED",
          ctx.user.id,
          undefined,
          undefined,
          ctx.user.name,
        );
      } else {
        noteIdempotentAuditReplay();
      }
      return res;
    }),

  /** رفض سند مُعلَّق — يَبقى في السجل ولا أثَر مالي (لم يُسجَّل أصلاً). */
  reject: treasuryManagerProcedure
    .input(z.object({ receiptId: z.number().int().positive(), reason: z.string().min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن رفض سند" });
      }
      const res = await rejectVoucher(input.receiptId, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      }, input.reason);
      await logAudit(ctx, {
        action: "voucher.reject",
        entityType: "receipt",
        entityId: input.receiptId,
        newValue: { voucherNumber: res.voucherNumber, reason: input.reason.slice(0, 200) },
      });
      // ن-٢-هـ: إشعار مُنشئ السند بالرفض + السبب — الخدمة تقرأ الحمولةَ بنفسها.
      // Codex P1 ٢٨/٨: لا SELECT في الراوتر.
      void notifyApprovalDecisionByReceipt(
        input.receiptId,
        "REJECTED",
        ctx.user.id,
        input.reason,
        undefined,
        ctx.user.name,
      );
      return res;
    }),

  /** إعادة إصدار محاولة تسوية استحقاق مرفوضة مع سبب وسلسلة A<n> ثابتة، دون تكرار الاعتراف. */
  resubmitExpensePayment: treasuryManagerProcedure
    .input(z.object({
      receiptId: z.number().int().positive(),
      priorReceiptId: z.number().int().positive(),
      reissueReason: z.string().trim().min(5).max(500),
      attachmentUrl: z.string().max(4_000_000).nullish(),
      note: z.string().trim().max(500).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      assertSafeAttachmentUrl(input.attachmentUrl);
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const res = await resubmitRejectedExpensePayment(input.receiptId, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      }, {
        attachmentUrl: input.attachmentUrl,
        note: input.note,
        priorReceiptId: input.priorReceiptId,
        reissueReason: input.reissueReason,
      });
      if (!res.replayed) {
        await logAudit(ctx, {
          action: "voucher.systemPayment.resubmit",
          entityType: "receipt",
          entityId: res.receiptId,
          newValue: {
            rejectedReceiptId: input.receiptId,
            priorReceiptId: input.priorReceiptId,
            reissueReason: input.reissueReason,
            voucherNumber: res.voucherNumber,
            rootReceiptId: res.rootReceiptId,
            attempt: res.attempt,
          },
        });
      } else {
        noteIdempotentAuditReplay();
      }
      return res;
    }),

  // إلغاء سند مستقلّ: الأصل REVERSED + إيصال تعويضي معاكس + قيد معاكس + عكس رصيد الطرف.
  cancel: treasuryManagerProcedure
    .input(z.object({ receiptId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null && !canCrossBranches(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم — لا يمكن إلغاء سند" });
      }
      const res = await cancelVoucher(input.receiptId, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      });
      await logAudit(ctx, {
        action: "voucher.cancel",
        entityType: "receipt",
        entityId: input.receiptId,
        newValue: {
          voucherNumber: res.voucherNumber,
          status: res.status,
          approvalReceiptId: res.approvalReceiptId ?? null,
        },
      });
      return res;
    }),

  list: treasuryManagerReadProcedure
    .input(
      voucherListFilters
        .extend({
          limit: z.number().int().positive().max(500).default(100),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      // IDOR (تدقيق ٢/٧): list كان يمرّر branchId العميل بلا عزل ⇒ مدير فرع يقرأ سندات كل الفروع
      // (بخلاف get الذي يفرض العزل). نُقيّد المدير المُسنَد لفرع بفرعه؛ الأدمن ومدير بلا فرع (عابر
      // الفروع) يمرّان كما هما — مطابقٌ لمنطق get.
      const restrict = !canCrossBranches(ctx.user) && ctx.user.branchId != null;
      const scoped = restrict ? { ...(input ?? {}), branchId: Number(ctx.user.branchId) } : (input ?? {});
      return listVouchers(scoped);
    }),

  /** مجاميع كامل النطاق المفلتر + count للترقيم — بطاقات الإجماليات كانت تجمع صفوف الصفحة
   *  الحالية فقط (مضلّلة فوق ١٠٠ سند). نفس عزل الفرع المطبَّق في list حرفياً. */
  aggregate: treasuryManagerReadProcedure
    .input(voucherListFilters.optional())
    .query(async ({ input, ctx }) => {
      const restrict = !canCrossBranches(ctx.user) && ctx.user.branchId != null;
      const scoped = restrict ? { ...(input ?? {}), branchId: Number(ctx.user.branchId) } : (input ?? {});
      return aggregateVouchers(scoped);
    }),

  get: treasuryManagerReadProcedure
    .input(z.object({ receiptId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const voucher = await getVoucher(input.receiptId);
      if (voucher && !canCrossBranches(ctx.user) && ctx.user.branchId != null && Number(voucher.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "هذا السند لفرع آخر" });
      }
      return voucher;
    }),

  /** السندات الأخيرة لنفس الطرف خلال نافذة (افتراضي ٧ أيام، ٥ سندات) — للتحذير من الازدواج. */
  recentForParty: treasuryManagerReadProcedure
    .input(z.object({
      partyType,
      partyId: z.number().int().positive().nullish(),
      counterpartyName: z.string().max(200).nullish(),
      branchId: z.number().int().positive().optional(),
      windowDays: z.number().int().positive().max(90).default(7),
      limit: z.number().int().positive().max(20).default(5),
    }))
    .query(async ({ input, ctx }) => {
      // IDOR (مراجعة أمنية): كان يمرّر input.branchId بلا عزل ⇒ مدير فرع يقرأ سندات فرع آخر
      // (بخلاف list/get اللذين يفرضان العزل). نُطبّق نفس منطق list: نُقيّد المدير المُسنَد لفرع
      // بفرعه (نتجاهل input.branchId)؛ الأدمن ومدير بلا فرع (عابر الفروع) يمرّان كما هما.
      const restrict = !canCrossBranches(ctx.user) && ctx.user.branchId != null;
      const branchId = restrict ? Number(ctx.user.branchId) : (input.branchId ?? null);
      return recentVouchersForParty({
        partyType: input.partyType,
        partyId: input.partyId ?? null,
        counterpartyName: input.counterpartyName ?? null,
        branchId,
        windowDays: input.windowDays,
        limit: input.limit,
      });
    }),

  /** قائمة جهات التوصيل المتاحة لسندات القبض والصرف بالفرع. */
  deliveryParties: treasuryManagerReadProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const restrict = !canCrossBranches(ctx.user) && ctx.user.branchId != null;
      const branchId = restrict ? Number(ctx.user.branchId) : (input?.branchId ?? undefined);
      return listVoucherDeliveryParties({ branchId });
    }),

  /** كشف ازدواج الرقم المرجعي الخارجي عبر السندات والمصروفات الفعّالة قبل إصدار السند. */
  checkDuplicateReference: treasuryManagerReadProcedure
    .input(
      z.object({
        referenceNumber: z.string().trim().min(2).max(100),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const restrict = !canCrossBranches(ctx.user) && ctx.user.branchId != null;
      const branchId = restrict ? Number(ctx.user.branchId) : (input.branchId ?? null);
      return findDuplicateExternalReference({
        referenceNumber: input.referenceNumber.trim(),
        branchId,
      });
    }),
});

/* ============================ فئات السندات (admin CRUD) ============================ */
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { charityDisbursements, customers, deliveryParties, expenses, invoices, receipts, suppliers, users, voucherCategories } from "../../drizzle/schema";
import { getDb } from "../db";
import { escLike } from "../lib/sqlLike";
import { localDayStart, localNextDayStart } from "../services/dateRange";

/** مجاميع السندات بSQL (SUM/COUNT على كامل النطاق المفلتر — لا جمع صفوف صفحة).
 *  ⚠️ شروط الفلترة مرآةُ listVouchers (services/voucher/queries.ts) حرفياً — أي فلتر جديد هناك
 *  يُضاف هنا وإلا انحرفت البطاقات عن الجدول. القبض/الصرف من المُعتمَد غير الملغى فقط
 *  (المعلّق والمرفوض بلا أثر مالي — لم يُسجَّل قيد أصلاً، والملغى عُكس أثره). */
async function aggregateVouchers(input: VoucherListFilters) {
  const empty = { count: 0, totalIn: "0.00", totalOut: "0.00", pendingTotal: "0.00", pendingCount: 0, reversedCount: 0 };
  const db = getDb();
  if (!db) return empty;
  const creator = alias(users, "voucherAggCreator");
  const partyCustomer = alias(customers, "voucherAggCustomer");
  const partySupplier = alias(suppliers, "voucherAggSupplier");
  const partyDelivery = alias(deliveryParties, "voucherAggDeliveryParty");
  const wheres: any[] = [isNotNull(receipts.voucherNumber)];
  if (input.status) wheres.push(eq(receipts.status, input.status));
  if (input.branchId) wheres.push(eq(receipts.branchId, input.branchId));
  if (input.voucherType) wheres.push(eq(receipts.direction, input.voucherType === "RECEIPT" ? "IN" : "OUT"));
  if (input.partyType === "DELIVERY_PARTY") {
    wheres.push(eq(receipts.partyType, "OTHER"), isNotNull(receipts.partyId), isNotNull(partyDelivery.id));
  } else if (input.partyType === "OTHER") {
    wheres.push(eq(receipts.partyType, "OTHER"), or(isNull(receipts.partyId), isNull(partyDelivery.id)));
  } else if (input.partyType) {
    wheres.push(eq(receipts.partyType, input.partyType));
  }
  if (input.partyId) wheres.push(eq(receipts.partyId, input.partyId));
  if (input.approvalStatus) wheres.push(eq(receipts.approvalStatus, input.approvalStatus));
  if (input.voucherCategoryId) wheres.push(eq(receipts.voucherCategoryId, input.voucherCategoryId));
  if (input.paymentMethod) wheres.push(eq(receipts.paymentMethod, input.paymentMethod));
  if (input.q?.trim()) {
    const like = `%${escLike(input.q.trim())}%`;
    wheres.push(or(
      sql`coalesce(${receipts.voucherNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.description}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.counterpartyName}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.referenceNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.checkNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${invoices.invoiceNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${creator.name}, ${creator.username}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partyCustomer.name}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partySupplier.name}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partyDelivery.name}, '') LIKE ${like} ESCAPE '!'`,
    ));
  }
  if (input.from) wheres.push(gte(receipts.createdAt, localDayStart(input.from)));
  if (input.to) wheres.push(lt(receipts.createdAt, localNextDayStart(input.to)));

  const row = (
    await db
      .select({
        count: sql<number>`COUNT(*)`,
        totalIn: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.status} <> 'REVERSED' AND ${receipts.approvalStatus} = 'APPROVED' AND ${receipts.direction} = 'IN' THEN CAST(${receipts.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
        totalOut: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.status} <> 'REVERSED' AND ${receipts.approvalStatus} = 'APPROVED' AND ${receipts.direction} = 'OUT' THEN CAST(${receipts.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
        pendingTotal: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.status} <> 'REVERSED' AND ${receipts.approvalStatus} = 'PENDING_APPROVAL' THEN CAST(${receipts.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
        pendingCount: sql<number>`COALESCE(SUM(CASE WHEN ${receipts.status} <> 'REVERSED' AND ${receipts.approvalStatus} = 'PENDING_APPROVAL' THEN 1 ELSE 0 END), 0)`,
        reversedCount: sql<number>`COALESCE(SUM(CASE WHEN ${receipts.status} = 'REVERSED' THEN 1 ELSE 0 END), 0)`,
      })
      .from(receipts)
      .leftJoin(creator, eq(receipts.createdBy, creator.id))
      .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
      .leftJoin(partyCustomer, and(eq(receipts.partyType, "CUSTOMER"), eq(receipts.partyId, partyCustomer.id)))
      .leftJoin(partySupplier, and(eq(receipts.partyType, "SUPPLIER"), eq(receipts.partyId, partySupplier.id)))
      .leftJoin(partyDelivery, and(eq(receipts.partyType, "OTHER"), eq(receipts.partyId, partyDelivery.id)))
      .where(and(...wheres))
  )[0];
  if (!row) return empty;
  return {
    count: Number(row.count ?? 0),
    totalIn: String(row.totalIn ?? "0.00"),
    totalOut: String(row.totalOut ?? "0.00"),
    pendingTotal: String(row.pendingTotal ?? "0.00"),
    pendingCount: Number(row.pendingCount ?? 0),
    reversedCount: Number(row.reversedCount ?? 0),
  };
}

async function findDuplicateExternalReference(input: {
  referenceNumber: string;
  branchId: number | null;
}) {
  const db = getDb();
  if (!db) {
    return {
      hasDuplicate: false,
      matches: [] as Array<{
        kind: "VOUCHER" | "EXPENSE";
        documentNumber: string;
        amount: string;
        createdAt: string;
      }>,
    };
  }
  const refNorm = input.referenceNumber.trim();
  const [voucherRows, expenseRows] = await Promise.all([
    db
      .select({
        id: receipts.id,
        voucherNumber: receipts.voucherNumber,
        amount: receipts.amount,
        createdAt: receipts.createdAt,
      })
      .from(receipts)
      .where(
        and(
          isNotNull(receipts.voucherNumber),
          ne(receipts.status, "REVERSED"),
          ne(receipts.status, "FAILED"),
          ne(receipts.approvalStatus, "REJECTED"),
          sql`TRIM(COALESCE(${receipts.referenceNumber}, '')) = ${refNorm}`,
          ...(input.branchId != null ? [eq(receipts.branchId, input.branchId)] : []),
        ),
      )
      .orderBy(desc(receipts.id))
      .limit(5),
    db
      .select({
        id: expenses.id,
        amount: expenses.amount,
        createdAt: expenses.createdAt,
      })
      .from(expenses)
      .where(
        and(
          ne(expenses.status, "CANCELLED"),
          ne(expenses.status, "REJECTED"),
          sql`TRIM(COALESCE(${expenses.referenceNumber}, '')) = ${refNorm}`,
          ...(input.branchId != null ? [eq(expenses.branchId, input.branchId)] : []),
        ),
      )
      .orderBy(desc(expenses.id))
      .limit(5),
  ]);

  const matches = [
    ...voucherRows.map((r) => ({
      kind: "VOUCHER" as const,
      documentNumber: r.voucherNumber ?? `#${r.id}`,
      amount: String(r.amount),
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    })),
    ...expenseRows.map((e) => ({
      kind: "EXPENSE" as const,
      documentNumber: `EXP-${e.id}`,
      amount: String(e.amount),
      createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : String(e.createdAt),
    })),
  ].slice(0, 5);

  return { hasDuplicate: matches.length > 0, matches };
}

import { createTtlCache } from "../lib/ttlCache";
import { financialCacheKey } from "../realtime/financialCache";

const voucherCategoriesCache = createTtlCache<string, any[]>({
  ttlMs: 60_000,
  maxEntries: 5,
});

export function invalidateVoucherCategoriesCache(): void {
  voucherCategoriesCache.clear();
}

async function fetchVoucherCategories(includeInactive: boolean) {
  const db = getDb();
  if (!db) return [];
  const wheres: any[] = [];
  if (!includeInactive) wheres.push(eq(voucherCategories.isActive, true));
  const [rows, counts] = await Promise.all([
    db.select().from(voucherCategories)
      .where(wheres.length ? and(...wheres) : undefined)
      .orderBy(asc(voucherCategories.sortOrder), asc(voucherCategories.id)),
    db
      .select({
        categoryId: receipts.voucherCategoryId,
        count: sql<number>`COUNT(*)`,
      })
      .from(receipts)
      .where(isNotNull(receipts.voucherCategoryId))
      .groupBy(receipts.voucherCategoryId),
  ]);
  const countById = new Map(
    counts.map((row) => [Number(row.categoryId), Number(row.count ?? 0)]),
  );
  return rows.map((row) => ({
    ...row,
    usedReceiptCount: countById.get(Number(row.id)) ?? 0,
  }));
}

export const voucherCategoryRouter = router({
  list: treasuryGlobalReadProcedure
    .input(z.object({ includeInactive: z.boolean().default(false) }).optional())
    .query(async ({ input }) => {
      const includeInactive = !!input?.includeInactive;
      const cacheKey = financialCacheKey(includeInactive ? "all" : "active");
      if (process.env.NODE_ENV === "test") {
        return fetchVoucherCategories(includeInactive);
      }
      return voucherCategoriesCache.get(cacheKey, () => fetchVoucherCategories(includeInactive));
    }),

  create: treasuryGlobalProcedure
    .input(z.object({
      name: z.string().trim().min(1, "اسم الفئة مطلوب").max(100),
      direction: voucherCategoryDirection.default("BOTH"),
      postingRole: voucherCategoryPostingRole,
      description: z.string().max(300).nullish(),
      sortOrder: z.number().int().default(0),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB غير مهيّأة" });
      const name = input.name.trim();
      assertVoucherCategoryDefinition({
        direction: input.direction,
        postingRole: input.postingRole,
        isActive: true,
        name,
      });
      try {
        // extractInsertId بدل الالتقاط اليدويّ: كان `Number(undefined)` يُنتج NaN بصمت فيعود
        // للواجهة معرّفٌ باطل (فتعذّر انتقاء الفئة المُنشأة فوراً) ويُكتب سجلّ تدقيق بلا كيان.
        const id = extractInsertId(
          await db.insert(voucherCategories).values({
            name,
            direction: input.direction,
            postingRole: input.postingRole,
            description: input.description?.trim() || null,
            sortOrder: input.sortOrder,
            isActive: true,
          }),
        );
        await logAudit(ctx, { action: "voucherCategory.create", entityType: "voucherCategory", entityId: id, newValue: { ...input, name } });
        invalidateVoucherCategoriesCache();
        // نُعيد الصفّ كاملاً كي تنتقيه شاشة السند فوراً بلا جولةِ قراءةٍ ثانية.
        return {
          id,
          name,
          direction: input.direction,
          postingRole: input.postingRole,
          isActive: true,
        };
      } catch (e: any) {
        if (isDupEntry(e)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `الفئة «${name}» موجودة مسبقاً — قد تكون معطّلة، فعّلها من قائمة الفئات بدل إنشاء نسخة ثانية.`,
          });
        }
        throw e;
      }
    }),

  /**
   * استعادة كتالوج الفئات الافتراضية — مخرج تشغيليّ حين تكون القائمة فارغة أو ناقصة (قاعدةٌ
   * بُنيت بـ`db:push`، أو فئاتٌ عُطّلت جماعياً) فيصير الحقل الإلزاميّ في سند «أخرى» بلا خيارات.
   * idempotent تماماً: يُدخل الناقص ويملأ الحساب المقابل الفارغ فقط، ولا يمسّ ما عيّنه المالك.
   */
  restoreDefaults: treasuryGlobalProcedure.mutation(async ({ ctx }) => {
    const result = await ensureDefaultVoucherCategories();
    if (result.inserted.length || result.mapped.length) {
      await logAudit(ctx, {
        action: "voucherCategory.restoreDefaults",
        entityType: "voucherCategory",
        newValue: {
          inserted: result.inserted,
          mapped: result.mapped,
          skipped: result.skipped,
        },
      });
    }
    invalidateVoucherCategoriesCache();
    return result;
  }),

  /**
   * مزامنة فئات المصروفات التشغيلية إلى فئات السندات — لردم الفجوة بين شاشة المصروفات وسندات الصرف.
   * idempotent: الفئات الموجودة مسبقاً تُترك كما هي، وتُضاف الفئات الناقصة مع تعيين حسابها المقابل الصحيح.
   */
  syncFromExpenseCategories: treasuryGlobalProcedure.mutation(async ({ ctx }) => {
    const result = await withTx((tx) => syncExpenseCategoriesToVouchersInTx(tx));
    if (result.inserted.length || result.mapped.length) {
      await logAudit(ctx, {
        action: "voucherCategory.syncFromExpenseCategories",
        entityType: "voucherCategory",
        newValue: {
          inserted: result.inserted,
          mapped: result.mapped,
          skipped: result.skipped,
          total: result.total,
        },
      });
    }
    invalidateVoucherCategoriesCache();
    return result;
  }),

  /**
   * مزامنة وتوفير فئات الإيرادات والأنشطة القياسية وتطهير فئات السندات من تصنيفات المنتجات.
   * idempotent: الفئات المعتمدة تُترك كما هي، وتُضاف الفئات الناقصة، وتُحذف أو تُعطّل فئات المنتجات المتسربة.
   */
  syncFromRevenueCategories: treasuryGlobalProcedure.mutation(async ({ ctx }) => {
    const result = await withTx((tx) => syncRevenueCategoriesToVouchersInTx(tx));
    if (
      result.inserted.length ||
      result.mapped.length ||
      result.deleted.length ||
      result.deactivated.length
    ) {
      await logAudit(ctx, {
        action: "voucherCategory.syncFromRevenueCategories",
        entityType: "voucherCategory",
        newValue: {
          inserted: result.inserted,
          mapped: result.mapped,
          skipped: result.skipped,
          deleted: result.deleted,
          deactivated: result.deactivated,
          total: result.total,
        },
      });
    }
    invalidateVoucherCategoriesCache();
    return result;
  }),

  update: treasuryGlobalProcedure
    .input(z.object({
      id: z.number().int().positive(),
      name: z.string().min(1).max(100).optional(),
      direction: voucherCategoryDirection.optional(),
      postingRole: voucherCategoryPostingRole.optional(),
      description: z.string().max(300).nullish(),
      sortOrder: z.number().int().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB غير مهيّأة" });
      try {
        const patch = await withTx(async (tx) => {
          const [current] = await tx
            .select()
            .from(voucherCategories)
            .where(eq(voucherCategories.id, input.id))
            .for("update")
            .limit(1);
          if (!current) {
            throw new TRPCError({ code: "NOT_FOUND", message: "فئة السند غير موجودة" });
          }
          const effectiveDirection = input.direction ?? current.direction;
          const effectiveRole = input.postingRole ?? current.postingRole;
          if (current.isActive) {
            assertVoucherCategoryDefinition({
              direction: effectiveDirection,
              postingRole: effectiveRole,
              isActive: true,
              name: input.name ?? current.name,
            });
          } else if (
            effectiveRole &&
            !isVoucherCategoryRoleCompatible(effectiveDirection, effectiveRole)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "الحساب المقابل لا يتوافق مع اتجاه الفئة",
            });
          }

          const directionChanged =
            input.direction != null && input.direction !== current.direction;
          const roleChanged =
            input.postingRole != null && input.postingRole !== current.postingRole;
          if (directionChanged || roleChanged) {
            const [used] = await tx
              .select({ id: receipts.id })
              .from(receipts)
              .where(eq(receipts.voucherCategoryId, input.id))
              .limit(1);
            if (used) {
              throw new TRPCError({
                code: "CONFLICT",
                message: directionChanged
                  ? "لا يمكن تغيير اتجاه فئة مرتبطة بسندات؛ أنشئ فئة جديدة ثم ادمج المتوافق فقط"
                  : "لا يمكن تغيير الحساب المقابل لفئة مرتبطة بأي سند؛ أنشئ فئة جديدة ثم ادمجها حفاظاً على أثر التدقيق",
              });
            }
          }

          const next: Record<string, unknown> = {};
          if (input.name !== undefined) next.name = input.name.trim();
          if (input.direction !== undefined) next.direction = input.direction;
          if (input.postingRole !== undefined) next.postingRole = input.postingRole;
          if (input.description !== undefined) next.description = input.description?.trim() || null;
          if (input.sortOrder !== undefined) next.sortOrder = input.sortOrder;
          if (Object.keys(next).length > 0) {
            await tx.update(voucherCategories).set(next).where(eq(voucherCategories.id, input.id));
          }
          return next;
        });
        await logAudit(ctx, { action: "voucherCategory.update", entityType: "voucherCategory", entityId: input.id, newValue: patch });
        invalidateVoucherCategoriesCache();
        return { ok: true };
      } catch (e: any) {
        if (isDupEntry(e)) {
          throw new TRPCError({ code: "CONFLICT", message: "اسم الفئة مُكرَّر" });
        }
        throw e;
      }
    }),

  setActive: treasuryGlobalProcedure
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB غير مهيّأة" });
      // عند التَعطيل: نَتحقّق أنّ لا سند نَشِط مَربوط بها — إن وُجد، تَعطيل سَلِس (الفئة تَختفي من
      // المُنتقيات الجَديدة لكن السندات القديمة تَحتفظ بربطها للتاريخ التَدقيقي).
      await withMysqlDeadlockRetry(() => withTx(async (tx) => {
        const [category] = await tx
          .select()
          .from(voucherCategories)
          .where(eq(voucherCategories.id, input.id))
          .for("update")
          .limit(1);
        if (!category) {
          throw new TRPCError({ code: "NOT_FOUND", message: "فئة السند غير موجودة" });
        }
        if (input.isActive) {
          assertVoucherCategoryDefinition({
            direction: category.direction,
            postingRole: category.postingRole,
            isActive: true,
            name: category.name,
          });
        }
        await tx
          .update(voucherCategories)
          .set({ isActive: input.isActive })
          .where(eq(voucherCategories.id, input.id));
      }));
      await logAudit(ctx, {
        action: input.isActive ? "voucherCategory.activate" : "voucherCategory.deactivate",
        entityType: "voucherCategory",
        entityId: input.id,
      });
      invalidateVoucherCategoriesCache();
      return { ok: true };
    }),

  /** دمج فئة في اخرى (للتنظيف): ينقل سندات A الى B ثم يعطل A. */
  merge: treasuryGlobalProcedure
    .input(z.object({ fromId: z.number().int().positive(), toId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      if (!canCrossBranches(ctx.user) && ctx.user.branchId != null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "دمج فئات السندات مقصور على الادارة العامة",
            why: "فئات السندات مشتركة على مستوى الشركة ودمجها يطال جميع الفروع",
            doThis: "نفذ الدمج بحساب مسؤول النظام او محاسب الادارة العامة غير المقيد بفرع واحد",
          }),
        });
      }
      if (input.fromId === input.toId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "لا يمكن دَمج فئة في نفسها" });
      }
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB غير مهيّأة" });
      // MERGE-TX (تدقيق ٢/٧): الكتابتان (نقل السندات + تعطيل الفئة) مترابطتان — كانتا على db الخام
      // بلا معاملة ⇒ فشلٌ بينهما يترك سندات منقولة وفئةً ما تزال مفعَّلة. نلفّهما في withTx ذرّية.
      await withMysqlDeadlockRetry(() => withTx(async (tx) => {
        // الترتيب موحّد مع اعتماد السند: receipt أولاً ثم category. قفل الصفوف
        // بترتيب id يجعل merge متزامنين serializable ويمنع دورة category→receipt.
        await tx
          .select({ id: receipts.id })
          .from(receipts)
          .where(eq(receipts.voucherCategoryId, input.fromId))
          .orderBy(asc(receipts.id))
          .for("update");
        const lockedCategories = await tx
          .select()
          .from(voucherCategories)
          .where(
            or(
              eq(voucherCategories.id, input.fromId),
              eq(voucherCategories.id, input.toId),
            ),
          )
          .orderBy(asc(voucherCategories.id))
          .for("update");
        const source = lockedCategories.find(
          (category) => Number(category.id) === input.fromId,
        );
        const target = lockedCategories.find(
          (category) => Number(category.id) === input.toId,
        );
        if (!source || !target) {
          throw new TRPCError({ code: "NOT_FOUND", message: "إحدى فئتي الدمج غير موجودة" });
        }
        if (!target.isActive) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "الفئة الهدف معطّلة" });
        }
        assertVoucherCategoryDefinition({
          direction: target.direction,
          postingRole: target.postingRole,
          isActive: true,
          name: target.name,
        });
        const targetSupportsSource =
          target.direction === "BOTH" || target.direction === source.direction;
        const roleCompatible =
          source.postingRole == null || source.postingRole === target.postingRole;
        if (!targetSupportsSource || !roleCompatible) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "الدمج المحاسبي يتطلب فئة هدف بنفس الحساب المقابل واتجاه يغطي الفئة المصدر",
          });
        }
        await tx.update(receipts).set({ voucherCategoryId: input.toId }).where(eq(receipts.voucherCategoryId, input.fromId));
        await tx.update(voucherCategories).set({ isActive: false }).where(eq(voucherCategories.id, input.fromId));
      }));
      await logAudit(ctx, {
        action: "voucherCategory.merge",
        entityType: "voucherCategory",
        entityId: input.fromId,
        newValue: { mergedInto: input.toId },
      });
      invalidateVoucherCategoriesCache();
      return { ok: true };
    }),

  /** قائمة معالجة صريحة للسندات اليدوية التاريخية التي سبقت إلزام التصنيف. */
  unclassifiedOther: treasuryManagerReadProcedure.query(async ({ ctx }) => {
    const db = getDb();
    if (!db) return [];
    const scope = [
      eq(receipts.partyType, "OTHER"),
      sql`${receipts.voucherCategoryId} IS NULL`,
      isNotNull(receipts.voucherNumber),
      sql`COALESCE(${receipts.voucherNumber}, '') NOT LIKE 'ADVREP-%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'ADVREP-%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'EMP-BONUS:%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'EMP-BONUS-RETURN:%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'EMP-LEAVE-ENC:%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'EMP-LEAVE-ENC-RETURN:%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'COMM-RUN-%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'EMP-ADV-%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'TERM-SETTLEMENT-%'`,
      sql`COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'TERM-RETURN-%'`,
      sql`NOT EXISTS (SELECT 1 FROM employeeAdvanceRepaymentRequests ear WHERE ear.receiptId = ${receipts.id})`,
      sql`NOT EXISTS (SELECT 1 FROM employeeSpotBonuses esb WHERE esb.voucherId = ${receipts.id} OR esb.returnReceiptId = ${receipts.id})`,
      sql`NOT EXISTS (SELECT 1 FROM employeeAdvances ea WHERE ea.receiptId = ${receipts.id})`,
      sql`NOT EXISTS (SELECT 1 FROM payrollAccountingEvents pae WHERE pae.receiptId = ${receipts.id})`,
    ];
    if (ctx.user.role !== "admin") {
      if (ctx.user.branchId == null) return [];
      scope.push(eq(receipts.branchId, Number(ctx.user.branchId)));
    }
    const [rows, charityRows] = await Promise.all([
      db
        .select({
          id: receipts.id,
          voucherNumber: receipts.voucherNumber,
          voucherDate: receipts.voucherDate,
          direction: receipts.direction,
          amount: receipts.amount,
          counterpartyName: receipts.counterpartyName,
          description: receipts.description,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
          referenceNumber: receipts.referenceNumber,
          internalNote: receipts.internalNote,
        })
        .from(receipts)
        .where(and(...scope))
        .orderBy(sql`${receipts.id} DESC`)
        .limit(500),
      db
        .select({ receiptId: charityDisbursements.receiptId })
        .from(charityDisbursements),
    ]);
    const charityReceiptIds = new Set(
      charityRows.map((r) => Number(r.receiptId)),
    );
    return rows.map((row) => {
      const isCharityReceipt =
        charityReceiptIds.has(Number(row.id)) ||
        Boolean(row.internalNote?.startsWith("CHARITY_DISBURSEMENT:"));
      const request = parseSystemPaymentRequest(row.internalNote);
      const canonicalSpecialized =
        request != null &&
        isCanonicalSystemPaymentRequest(request, row.referenceNumber);
      const reservedSystemEnvelope = hasSystemPaymentRequestEnvelope(
        row.internalNote,
      );
      const reservedSystemSource =
        isCharityReceipt ||
        reservedSystemEnvelope ||
        isSystemPaymentReference(row.referenceNumber);
      return {
        ...row,
        specialized: reservedSystemSource,
        remediationMessage: isCharityReceipt
          ? "سند صرف زكاة/صدقة موثّق بقيد تسوية مستقل ولا يُصنّف يدوياً"
          : canonicalSpecialized
            ? "يحتاج مساراً تخصصياً من الوحدة المصدرية"
            : reservedSystemSource
              ? "طلب نظامي غير canonical؛ يحتاج مراجعة تدقيق ولا يُصنّف يدوياً"
              : "يحتاج تعيين فئة وحساب مقابل",
      };
    });
  }),

  assignHistoricalCategory: treasuryManagerProcedure
    .input(
      z.object({
        receiptId: z.number().int().positive(),
        voucherCategoryId: z.number().int().positive(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const changed = await withTx(async (tx) => {
        const [receipt] = await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, input.receiptId))
          .for("update")
          .limit(1);
        if (!receipt || receipt.voucherNumber == null) {
          throw new TRPCError({ code: "NOT_FOUND", message: "السند التاريخي غير موجود" });
        }
        if (receipt.partyType !== "OTHER") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "المعالجة مخصصة لسندات OTHER فقط" });
        }
        if (ctx.user.branchId == null && ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
        }
        await assertBranchOwnership(
          tx,
          {
            userId: ctx.user.id,
            branchId: Number(ctx.user.branchId ?? receipt.branchId ?? 0),
            role: ctx.user.role,
          },
          receipt.branchId != null ? Number(receipt.branchId) : null,
          "سند تاريخي",
        );
        if (receipt.voucherCategoryId != null) {
          if (Number(receipt.voucherCategoryId) === input.voucherCategoryId) {
            return false;
          }
          throw new TRPCError({ code: "CONFLICT", message: "صُنّف السند بالفعل؛ لا يُعاد تصنيفه بعد الحفظ" });
        }
        const [charityDisbLink, hrSubledgerKind] = await Promise.all([
          tx
            .select({ id: charityDisbursements.id })
            .from(charityDisbursements)
            .where(eq(charityDisbursements.receiptId, Number(receipt.id)))
            .limit(1)
            .then((r) => r[0]),
          detectNonCancellableHrSubledgerReceiptTx(tx, receipt),
        ]);
        if (
          charityDisbLink != null ||
          hrSubledgerKind != null ||
          receipt.internalNote?.startsWith("CHARITY_DISBURSEMENT:") ||
          hasSystemPaymentRequestEnvelope(receipt.internalNote) ||
          isSystemPaymentReference(receipt.referenceNumber)
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تعيين فئة يدوية لهذا السند",
              why: "هذا سند نظامي يحتاج مساراً تخصصياً من وحدته المصدرية، ولا يُصنّف يدوياً",
              doThis:
                "اترك السند مرتبطاً بدفتره الفرعي المصدري (رواتب/سلف/مكافآت/مشتريات) دون تعيين فئة سند عامة",
            }),
          });
        }
        const [category] = await tx
          .select()
          .from(voucherCategories)
          .where(eq(voucherCategories.id, input.voucherCategoryId))
          .for("update")
          .limit(1);
        if (!category) {
          throw new TRPCError({ code: "NOT_FOUND", message: "فئة السند غير موجودة" });
        }
        assertVoucherCategoryDefinition({
          direction: category.direction,
          postingRole: category.postingRole,
          isActive: category.isActive,
          name: category.name,
        });
        if (
          receipt.direction !== "IN" &&
          receipt.direction !== "OUT"
        ) {
          throw new TRPCError({ code: "CONFLICT", message: "اتجاه السند التاريخي غير صالح" });
        }
        if (
          category.direction !== "BOTH" &&
          category.direction !== receipt.direction
        ) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "اتجاه الفئة لا يطابق اتجاه السند" });
        }
        await tx
          .update(receipts)
          .set({ voucherCategoryId: input.voucherCategoryId })
          .where(eq(receipts.id, input.receiptId));
        await logAuditTx(tx, ctx, {
          action: "voucherCategory.remediateHistorical",
          entityType: "receipt",
          entityId: input.receiptId,
          newValue: { voucherCategoryId: input.voucherCategoryId },
        });
        return true;
      });
      return { ok: true, changed };
    }),
});

// تَجنّب «var لم تُستعمل» — placeholder ne (مَستعمل في recentVouchersForParty عبر إعادة-تَصدير لاحقاً).
void ne;
