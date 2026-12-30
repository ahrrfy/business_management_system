import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import { logAudit } from "../services/auditService";
import {
  assertOfficialDocumentAccess,
  downloadOfficialDocumentPdf,
  enqueueOfficialDocumentWhatsApp,
  getDocumentDeliveryReadiness,
  getDocumentOutboxStatus,
  loadOfficialDocumentSnapshot,
} from "../services/documentDeliveryService";
import { invoiceViewProcedure, invoiceViewScopeForUser, requireAtomicPermission, router } from "../trpc";
import type { OperationUser } from "@shared/operationPermissions";

const documentRef = z.object({
  kind: z.enum(["INVOICE", "QUOTATION"]),
  documentId: z.number().int().positive(),
});

async function loadForUser(
  input: z.infer<typeof documentRef>,
  ctx: { user: OperationUser; scopedBranchId: number | null; scopedOwnerId: number | null },
  path: string,
) {
  const invoiceScope = invoiceViewScopeForUser(ctx.user, path);
  if (input.kind === "QUOTATION" && invoiceScope !== "sales") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر الوصول لعرض السعر",
        why: "نطاق صلاحية حسابك يخص فواتير محطة الكاشير فقط ولا يشمل عروض الأسعار",
        doThis: "اطلب من الإدارة صلاحية المبيعات أو عروض الأسعار",
      }),
    });
  }
  const document = await loadOfficialDocumentSnapshot(input.kind, input.documentId);
  assertOfficialDocumentAccess(document, { ...ctx, invoiceScope });
  return document;
}

export const documentDeliveryRouter = router({
  readiness: invoiceViewProcedure
    .use(requireAtomicPermission("delivery.document_delivery.view"))
    .input(documentRef.extend({ phone: z.string().trim().max(30).nullish() }))
    .query(async ({ input, ctx }) => {
      const document = await loadForUser(input, ctx, "documentDelivery.readiness");
      return getDocumentDeliveryReadiness(document, input.phone);
    }),

  downloadPdf: invoiceViewProcedure
    .use(requireAtomicPermission("delivery.document_delivery.dispatch"))
    .input(documentRef)
    .mutation(async ({ input, ctx }) => {
      const document = await loadForUser(input, ctx, "documentDelivery.downloadPdf");
      return downloadOfficialDocumentPdf(document);
    }),

  sendWhatsAppPdf: invoiceViewProcedure
    .use(requireAtomicPermission("delivery.document_delivery.dispatch"))
    .input(documentRef.extend({
      phone: z.string().trim().min(8).max(30).nullish(),
      caption: z.string().trim().max(1024).nullish(),
      clientRequestId: z.string().uuid(),
    }))
    .mutation(async ({ input, ctx }) => {
      const document = await loadForUser(input, ctx, "documentDelivery.sendWhatsAppPdf");
      const result = await enqueueOfficialDocumentWhatsApp({
        document,
        phoneOverride: input.phone,
        caption: input.caption,
        clientRequestId: input.clientRequestId,
        createdBy: Number(ctx.user.id),
      });
      await logAudit(ctx, {
        action: "document.sendWhatsAppPdf",
        entityType: input.kind === "INVOICE" ? "invoice" : "quotation",
        entityId: input.documentId,
        newValue: {
          outboxId: result.outboxId,
          mode: result.mode,
          phone: result.phone,
          filename: result.filename,
        },
      });
      return result;
    }),

  sendStatus: invoiceViewProcedure
    .use(requireAtomicPermission("delivery.document_delivery.view"))
    .input(z.object({ outboxId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getDocumentOutboxStatus(input.outboxId, ctx.scopedBranchId, ctx.scopedOwnerId ?? null),
    ),
});
