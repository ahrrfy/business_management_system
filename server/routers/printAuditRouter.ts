import { appErrorMessage } from "@shared/errors";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  purchasesManagerProcedure,
  reportViewerProcedure,
  requireAtomicPermission,
  router,
  treasuryManagerReadProcedure,
} from "../trpc";
import { recordDocumentPrintOutcome, requestDocumentPrint } from "../services/printAuditService";

const channel = z.enum(["BROWSER", "PDF", "THERMAL", "SERVER_BRIDGE"]);
const commonRequest = {
  requestId: z.string().min(8).max(80),
  documentId: z.number().int().positive(),
  branchId: z.number().int().positive().nullable().optional(),
  channel,
  copies: z.number().int().min(1).max(20).default(1),
};
const outcomeInput = z.object({
  requestId: z.string().min(8).max(80),
  outcome: z.enum(["DIALOG_OPENED", "DISPATCHED", "FAILED"]),
  failureCode: z.string().max(80).optional(),
});

function actor(ctx: { user: { id: number; role?: string | null; isOwner?: boolean | null; branchId?: number | null } }) {
  const canCross = ctx.user.role === "admin" || ctx.user.isOwner === true;
  return {
    userId: ctx.user.id,
    branchId: canCross ? null : ctx.user.branchId == null ? null : Number(ctx.user.branchId),
  };
}

function resolvePrintAuditBranchId(
  ctx: { user: { role: string; branchId?: number | null; isOwner?: boolean | null } },
  requestedBranchId?: number | null,
): number | null {
  const canCross = ctx.user.role === "admin" || ctx.user.isOwner === true;
  if (canCross) return requestedBranchId ?? null;
  if (ctx.user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تسجيل طلب طباعة المستند",
        why: "حسابك غير مرتبط بفرع مُسنَد",
        doThis: "راجع الإدارة لإسناد فرع لحسابك ثم أعد المحاولة",
      }),
    });
  }
  const userBranchId = Number(ctx.user.branchId);
  if (requestedBranchId != null && Number(requestedBranchId) !== userBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تسجيل طلب طباعة المستند",
        why: "المستند المطلوب يخص فرعاً مختلفاً عن فرعك المُسنَد",
        doThis: "اطبع مستندات فرعك فقط أو استعن بحساب إداري مخوّل بعبور الفروع",
      }),
    });
  }
  return userBranchId;
}

export const printAuditRouter = router({
  requestPurchase: purchasesManagerProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(z.object({ ...commonRequest, documentType: z.literal("PURCHASE_RETURN") }))
    .mutation(({ input, ctx }) =>
      requestDocumentPrint({ ...input, branchId: resolvePrintAuditBranchId(ctx, input.branchId) }, actor(ctx)),
    ),
  outcomePurchase: purchasesManagerProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(outcomeInput)
    .mutation(({ input, ctx }) => recordDocumentPrintOutcome(input, actor(ctx))),

  requestTreasury: treasuryManagerReadProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(z.object({ ...commonRequest, documentType: z.enum(["EXCHANGE_TRANSACTION", "VOUCHER"]) }))
    .mutation(({ input, ctx }) =>
      requestDocumentPrint({ ...input, branchId: resolvePrintAuditBranchId(ctx, input.branchId) }, actor(ctx)),
    ),
  outcomeTreasury: treasuryManagerReadProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(outcomeInput)
    .mutation(({ input, ctx }) => recordDocumentPrintOutcome(input, actor(ctx))),

  requestReport: reportViewerProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(z.object({ ...commonRequest, documentType: z.enum(["CUSTOMER_STATEMENT", "SUPPLIER_STATEMENT"]) }))
    .mutation(({ input, ctx }) =>
      requestDocumentPrint({ ...input, branchId: resolvePrintAuditBranchId(ctx, input.branchId) }, actor(ctx)),
    ),
  outcomeReport: reportViewerProcedure
    .use(requireAtomicPermission("governance.print_audit.view"))
    .input(outcomeInput)
    .mutation(({ input, ctx }) => recordDocumentPrintOutcome(input, actor(ctx))),
});
