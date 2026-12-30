import { z } from "zod";
import { canViewDrawerCash } from "@shared/workOrderControlAuthority";
import { positiveMoneyString, positiveRateString } from "../lib/schemas";
import { listActiveBranches } from "../services/branchService";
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
  withdrawSupplierPaymentRefundRequest,
  withdrawSupplierPaymentRequest,
  SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
} from "../services/purchase/supplierPayments";
import {
  purchasesManagerProcedure,
  router,
  supplierPaymentsSharedQueueProcedure,
  supplierPaymentsSharedSourcesProcedure,
  treasuryManagerProcedure,
} from "../trpc";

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
  branchId: z.number().int().positive().optional(),
  supplierId: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(200).default(100),
} as const;

async function resolveGovernanceReadBranchId(
  inputBranchId: number | undefined,
  ctx: {
    user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null };
  },
): Promise<number | null> {
  if (inputBranchId != null && inputBranchId > 0) return inputBranchId;
  if (ctx.user.branchId != null && Number(ctx.user.branchId) > 0) {
    return Number(ctx.user.branchId);
  }
  const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner);
  if (!elevated) return 0;
  const activeBranches = await listActiveBranches();
  return activeBranches[0]?.id != null ? Number(activeBranches[0].id) : null;
}

export const supplierPaymentsRouter = router({
  cashSources: supplierPaymentsSharedQueueProcedure
    .input(z.object({ branchId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listSupplierPaymentCashSources(input.branchId, actor(ctx), {
        includeBalances: canViewDrawerCash(ctx.user),
      }),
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
  withdrawPayment: purchasesManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(({ input, ctx }) =>
      withdrawSupplierPaymentRequest(input, actor(ctx)),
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
  withdrawRefund: purchasesManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(({ input, ctx }) =>
      withdrawSupplierPaymentRefundRequest(input, actor(ctx)),
    ),
  pendingPayments: supplierPaymentsSharedQueueProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }))
    .query(async ({ input, ctx }) => {
      const branchId = await resolveGovernanceReadBranchId(input.branchId, ctx);
      if (branchId === null) return [];
      return listPendingSupplierPaymentRequests(branchId, actor(ctx));
    }),
  pendingRefunds: supplierPaymentsSharedQueueProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        cursor: z
          .object({
            requestedAt: z.coerce.date(),
            id: z.number().int().positive(),
          })
          .optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = await resolveGovernanceReadBranchId(input.branchId, ctx);
      if (branchId === null) return { rows: [], nextCursor: null };
      return listPendingSupplierPaymentRefundRequests(
        { ...input, branchId },
        actor(ctx),
      );
    }),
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
    .query(async ({ input, ctx }) => {
      const branchId = await resolveGovernanceReadBranchId(input.branchId, ctx);
      if (branchId === null) return { rows: [], total: 0, nextCursor: null };
      return listSupplierPaymentSources({ ...input, branchId }, actor(ctx));
    }),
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
    .query(async ({ input, ctx }) => {
      const branchId = await resolveGovernanceReadBranchId(input.branchId, ctx);
      if (branchId === null) return { rows: [], total: 0, nextCursor: null };
      return listSupplierPaymentRefundSources(
        { ...input, branchId },
        actor(ctx),
      );
    }),
});
