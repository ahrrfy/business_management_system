import { z } from "zod";
import {
  decideGoodsReceiptReversal,
  getGoodsReceipt,
  listGoodsReceipts,
  listPendingGoodsReceiptReversals,
  recreateGoodsReceiptAfterReversal,
  requestGoodsReceiptReversal,
  withdrawGoodsReceiptReversal,
} from "../services/purchase/goodsReceipts";
import { canSeeCostForUser, purchasesManagerProcedure, purchasesReadProcedure, requireAtomicPermission, router } from "../trpc";

const actor = (ctx: { user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null } }) => ({
  userId: ctx.user.id,
  branchId: Number(ctx.user.branchId ?? 0),
  role: ctx.user.role,
  isOwner: Boolean(ctx.user.isOwner),
});
const key = z.string().trim().min(1).max(120);
const reason = z.string().trim().min(3).max(500);

export const goodsReceiptReversalRouter = router({
  list: purchasesReadProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.view"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        purchaseOrderId: z.number().int().positive().optional(),
        limit: z.number().int().positive().max(200).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listGoodsReceipts(input, actor(ctx));
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((row) => ({
        ...row,
        totalAmount: null,
        subtotalAmount: "subtotalAmount" in row ? null : undefined,
        taxAmount: "taxAmount" in row ? null : undefined,
      }));
    }),
  get: purchasesReadProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.view"))
    .input(z.object({ goodsReceiptId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const res = await getGoodsReceipt(input.goodsReceiptId, actor(ctx));
      if (canSeeCostForUser(ctx.user)) return res;
      return {
        ...res,
        totalAmount: null,
        items: res.items.map((item) => ({
          ...item,
          unitCost: "unitCost" in item ? null : undefined,
          lineTotal: "lineTotal" in item ? null : undefined,
        })),
      };
    }),
  requestReversal: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.create"))
    .input(
      z.object({
        goodsReceiptId: z.number().int().positive(),
        expectedReceiptVersion: z.number().int().positive(),
        requestKey: key,
        reason,
        lines: z
          .array(
            z.object({
              goodsReceiptItemId: z.number().int().positive(),
              baseQuantity: z.number().int().positive(),
              reason: z.string().trim().max(500).nullish(),
            }),
          )
          .min(1),
      }),
    )
    .mutation(({ input, ctx }) => requestGoodsReceiptReversal(input, actor(ctx))),
  decideReversal: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.approve"))
    .input(
      z.object({
        requestId: z.number().int().positive(),
        decisionKey: key,
        action: z.enum(["APPROVE", "REJECT"]),
        reviewReason: reason,
      }),
    )
    .mutation(({ input, ctx }) => decideGoodsReceiptReversal(input, actor(ctx))),
  withdrawReversal: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.create"))
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(({ input, ctx }) => withdrawGoodsReceiptReversal(input, actor(ctx))),
  recreateAfterReversal: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.create"))
    .input(
      z.object({
        purchaseOrderId: z.number().int().positive(),
        clientRequestId: key,
        supplierDeliveryNote: z.string().trim().max(160).nullish(),
        notes: z.string().trim().max(500).nullish(),
        lines: z
          .array(
            z.object({
              purchaseOrderItemId: z.number().int().positive(),
              acceptedBaseQuantity: z.number().int().nonnegative(),
              rejectedBaseQuantity: z.number().int().nonnegative().optional(),
              rejectionReason: z.string().trim().max(500).nullish(),
            }),
          )
          .optional(),
      }),
    )
    .mutation(({ input, ctx }) => recreateGoodsReceiptAfterReversal(input, actor(ctx))),
  pendingReversals: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.goods_receipt_reversal.view"))
    .input(z.object({ branchId: z.number().int().positive() }))
    .query(({ input, ctx }) => listPendingGoodsReceiptReversals(input.branchId, actor(ctx))),
});
