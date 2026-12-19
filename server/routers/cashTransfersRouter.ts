// راوتر التحويلات النقدية بين الفروع. managerProcedure (تأثير مالي مباشر).
import { TRPCError } from "@trpc/server";
import { failOpaque } from "../lib/opaqueFailure";
import { z } from "zod";
import { logAudit } from "../services/auditService";
import {
  cancelTransfer,
  listTransfers,
  receiveTransfer,
  sendTransfer,
} from "../services/cashTransferService";
import { router, treasuryManagerProcedure, treasuryManagerReadProcedure } from "../trpc";
import { isDupEntry } from "@shared/errorMap.ar";

const moneyStr = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح (موجب، منزلتان عشريتان كحدّ أقصى)");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

export const cashTransfersRouter = router({
  send: treasuryManagerProcedure
    .input(
      z.object({
        fromBranchId: z.number().int().positive(),
        toBranchId: z.number().int().positive(),
        amount: moneyStr,
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner);
      if (ctx.user.branchId == null && !elevated) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد" });
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await sendTransfer(input, {
            userId: ctx.user.id,
            branchId: ctx.user.branchId == null ? input.fromBranchId : Number(ctx.user.branchId),
            role: ctx.user.role,
            isOwner: Boolean(ctx.user.isOwner),
          });
          await logAudit(ctx, {
            action: "cashTransfer.send",
            entityType: "cashTransfer",
            entityId: res.transferId,
            newValue: {
              transferNumber: res.transferNumber,
              fromBranchId: input.fromBranchId,
              toBranchId: input.toBranchId,
              amount: input.amount,
            },
          });
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          if (e instanceof TRPCError) throw e;
          failOpaque(e, {
            op: "cashTransfers.send",
            userMessage: "تعذّر إرسال التحويل",
            context: { userId: ctx.user.id, amount: input.amount },
          });
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر إرسال التحويل (تكرار)" });
    }),

  receive: treasuryManagerProcedure
    .input(z.object({ transferId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await receiveTransfer(input.transferId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId == null ? 0 : Number(ctx.user.branchId),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      });
      await logAudit(ctx, {
        action: "cashTransfer.receive",
        entityType: "cashTransfer",
        entityId: input.transferId,
      });
      return res;
    }),

  cancel: treasuryManagerProcedure
    .input(
      z.object({
        transferId: z.number().int().positive(),
        reason: z.string().min(3).max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await cancelTransfer(input.transferId, input.reason, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId == null ? 0 : Number(ctx.user.branchId),
        role: ctx.user.role,
        isOwner: Boolean(ctx.user.isOwner),
      });
      await logAudit(ctx, {
        action: "cashTransfer.cancel",
        entityType: "cashTransfer",
        entityId: input.transferId,
        newValue: { reason: input.reason },
      });
      return res;
    }),

  list: treasuryManagerReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          direction: z.enum(["INCOMING", "OUTGOING", "ALL"]).default("ALL"),
          status: z.enum(["IN_TRANSIT", "RECEIVED", "CANCELLED"]).optional(),
          from: ymd.optional(),
          to: ymd.optional(),
          limit: z.number().int().min(1).max(200).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const scopedBranchId = elevated ? null : Number(ctx.user.branchId);
      return listTransfers(input ?? { direction: "ALL", limit: 50, offset: 0 }, scopedBranchId);
    }),
});
