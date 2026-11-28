import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import {
  hasOperationPolicy,
  operationDecision,
  type OperationUser,
} from "@shared/operationPermissions";
import {
  hasModuleAccess,
  moduleAccessAllowed,
  type AccessLevel,
} from "@shared/permissions";
import { positiveMoneyString, positiveRateString } from "../lib/schemas";
import {
  decideSupplierPayment,
  decideSupplierPaymentRefund,
  listPendingSupplierPaymentRefundRequests,
  listPendingSupplierPaymentRequests,
  listSupplierPaymentRefundSources,
  listSupplierPaymentSources,
  listSupplierPaymentCashSources,
  requestSupplierPayment,
  requestSupplierPaymentRefund,
  SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
} from "../services/purchase/supplierPayments";
import {
  assertSessionSecurityReady,
  branchScopedProcedure,
  purchasesManagerProcedure,
  router,
  treasuryManagerProcedure,
} from "../trpc";

const supplierPaymentsSharedQueueProcedure = branchScopedProcedure.use(
  async ({ ctx, next, path }) => {
    const opUser = ctx.user as OperationUser;
    if (ctx.user.role === "admin" || ctx.user.isOwner) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (hasOperationPolicy(opUser)) {
      const allowed =
        operationDecision(opUser, path).allowed ||
        operationDecision(opUser, "supplierPayments.decidePayment").allowed ||
        operationDecision(opUser, "supplierPayments.decideRefund").allowed;
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر الوصول لطابور دفعات الموردين",
            why: "لا يحمل حسابك تفويض اعداد دفعات المشتريات ولا تفويض مراجعة الخزينة",
            doThis: "اطلب من مسؤول النظام تفعيل صلاحية المشتريات او صلاحية اعتماد الخزينة",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const purchasesAllowed = moduleAccessAllowed(
      ctx.user.role,
      override,
      "purchases",
      "FULL",
      ["manager", "purchasing"],
    );
    const treasuryAllowed = moduleAccessAllowed(
      ctx.user.role,
      override,
      "treasury",
      "FULL",
      ["manager", "accountant"],
    );
    if (!purchasesAllowed && !treasuryAllowed) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر الوصول لطابور دفعات الموردين",
          why: "يتطلب الاجراء صلاحية المشتريات الكاملة او صلاحية الخزينة الكاملة للمحاسب والمدير",
          doThis: "راجع مسؤول النظام لمنحك صلاحية المشتريات او الخزينة المناسبة",
        }),
      });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  },
);

const supplierPaymentsSharedSourcesProcedure = branchScopedProcedure.use(
  async ({ ctx, next, path }) => {
    const opUser = ctx.user as OperationUser;
    if (ctx.user.role === "admin" || ctx.user.isOwner) {
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    if (hasOperationPolicy(opUser)) {
      const allowed =
        operationDecision(opUser, path).allowed ||
        operationDecision(opUser, "supplierPayments.decidePayment").allowed ||
        operationDecision(opUser, "supplierPayments.decideRefund").allowed;
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر قراءة مصادر دفعات الموردين",
            why: "حسابك غير مفوض بقراءة فواتير وسندات سداد الموردين",
            doThis: "اطلب صلاحية قراءة المشتريات او مراجعة دفعات الموردين من مسؤول النظام",
          }),
        });
      }
      assertSessionSecurityReady(ctx.user, path);
      return next({ ctx: { ...ctx, user: ctx.user } });
    }
    const override = (ctx.user.permissionsOverride ?? null) as Record<string, AccessLevel> | null;
    const purchasesRead = hasModuleAccess(ctx.user.role, override, "purchases", "READ");
    const treasuryFull = moduleAccessAllowed(
      ctx.user.role,
      override,
      "treasury",
      "FULL",
      ["manager", "accountant"],
    );
    if (!purchasesRead && !treasuryFull) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر قراءة مصادر دفعات الموردين",
          why: "يتطلب الاجراء صلاحية قراءة المشتريات او صلاحية الخزينة الكاملة",
          doThis: "اطلب منح صلاحية قراءة المشتريات او الخزينة من مسؤول النظام",
        }),
      });
    }
    assertSessionSecurityReady(ctx.user, path);
    return next({ ctx: { ...ctx, user: ctx.user } });
  },
);

const actor = (ctx: {
  user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null };
}) => ({
  userId: ctx.user.id,
  branchId: Number(ctx.user.branchId ?? 0),
  role: ctx.user.role,
  isOwner: Boolean(ctx.user.isOwner),
});
const key = z.string().trim().min(1).max(120);
const reason = z.string().trim().min(3).max(500);
const method = z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]);
const cashSource = z
  .object({
    mode: z.enum(["DRAWER", "TREASURY"]),
    shiftId: z.number().int().positive().nullish(),
  })
  .strict()
  .nullish();
const sourcePageCommon = {
  branchId: z.number().int().positive(),
  supplierId: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(200).default(100),
} as const;

export const supplierPaymentsRouter = router({
  cashSources: supplierPaymentsSharedQueueProcedure
    .input(z.object({ branchId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listSupplierPaymentCashSources(input.branchId, actor(ctx), { includeBalances: true }),
    ),
  requestPayment: purchasesManagerProcedure
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        requestKey: key,
        currency: z.enum(["IQD", "USD"]),
        exchangeRate: positiveRateString.nullish(),
        amount: positiveMoneyString,
        currencyAmount: positiveMoneyString,
        paymentMethod: method,
        cashSource,
        externalReference: z.string().trim().max(160).nullish(),
        evidenceType: z.enum([
          "PAYMENT_ORDER",
          "BANK_ADVICE",
          "TRANSFER_RECEIPT",
          "CASH_ACKNOWLEDGEMENT",
          "DOCUMENT_IMAGE",
          "PDF",
          "OTHER",
        ]),
        evidenceReference: z.string().trim().min(1).max(500),
        reason,
        allocations: z
          .array(
            z.object({
              supplierInvoiceId: z.number().int().positive(),
              invoiceVersion: z.number().int().positive(),
              amount: positiveMoneyString,
              currencyAmount: positiveMoneyString,
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(({ input, ctx }) => requestSupplierPayment(input, actor(ctx))),
  decidePayment: treasuryManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        decisionKey: key,
        action: z.enum(["APPROVE", "REJECT"]),
        reviewReason: reason,
      }),
    )
    .mutation(({ input, ctx }) =>
      decideSupplierPayment(
        input,
        actor(ctx),
        SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
      ),
    ),
  requestRefund: purchasesManagerProcedure
    .input(
      z.object({
        supplierPaymentId: z.number().int().positive(),
        expectedPaymentVersion: z.number().int().positive(),
        requestKey: key,
        refundMethod: method,
        cashSource,
        externalReference: z.string().trim().max(160).nullish(),
        evidenceType: z.enum([
          "SUPPLIER_ACKNOWLEDGEMENT",
          "BANK_ADVICE",
          "TRANSFER_RECEIPT",
          "CASH_RECEIPT",
          "DOCUMENT_IMAGE",
          "PDF",
          "OTHER",
        ]),
        evidenceReference: z.string().trim().min(1).max(500),
        reason,
        allocations: z
          .array(
            z.object({
              supplierPaymentAllocationId: z.number().int().positive(),
              amount: positiveMoneyString,
              currencyAmount: positiveMoneyString,
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      requestSupplierPaymentRefund(input, actor(ctx)),
    ),
  decideRefund: treasuryManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        decisionKey: key,
        action: z.enum(["APPROVE", "REJECT"]),
        reviewReason: reason,
      }),
    )
    .mutation(({ input, ctx }) =>
      decideSupplierPaymentRefund(
        input,
        actor(ctx),
        SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
      ),
    ),
  pendingPayments: supplierPaymentsSharedQueueProcedure
    .input(z.object({ branchId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listPendingSupplierPaymentRequests(input.branchId, actor(ctx)),
    ),
  pendingRefunds: supplierPaymentsSharedQueueProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        limit: z.number().int().min(1).max(200).default(50),
        cursor: z
          .object({
            requestedAt: z.coerce.date(),
            id: z.number().int().positive(),
          })
          .optional(),
      }),
    )
    .query(({ input, ctx }) =>
      listPendingSupplierPaymentRefundRequests(input, actor(ctx)),
    ),
  paymentSources: supplierPaymentsSharedSourcesProcedure
    .input(
      z.object({
        ...sourcePageCommon,
        purchaseOrderId: z.number().int().positive().optional(),
        cursor: z
          .object({
            invoiceDate: z.string().date(),
            id: z.number().int().positive(),
          })
          .optional(),
      }),
    )
    .query(({ input, ctx }) => listSupplierPaymentSources(input, actor(ctx))),
  refundSources: supplierPaymentsSharedSourcesProcedure
    .input(
      z.object({
        ...sourcePageCommon,
        cursor: z
          .object({
            postedAt: z.coerce.date(),
            id: z.number().int().positive(),
          })
          .optional(),
      }),
    )
    .query(({ input, ctx }) =>
      listSupplierPaymentRefundSources(input, actor(ctx)),
    ),
});
