import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import {
  nonNegMoneyString,
  positiveRateString,
  unitPriceString,
} from "../lib/schemas";
import {
  checkSupplierExternalInvoiceDuplicate,
  decideSupplierInvoiceApproval,
  getSupplierInvoice,
  listPendingSupplierInvoiceApprovals,
  listSupplierInvoices,
  matchSupplierInvoiceDraft,
  requestSupplierInvoiceApproval,
  updateSupplierInvoiceDraft,
  voidSupplierInvoiceDraft,
  withdrawSupplierInvoiceApproval,
} from "../services/purchase/supplierInvoices";
import { canSeeCostForUser, purchasesManagerProcedure, purchasesReadProcedure, requireAtomicPermission, router, supplierInvoiceApprovalProcedure } from "../trpc";

const actor = (ctx: { user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null } }) => ({
  userId: ctx.user.id,
  branchId: Number(ctx.user.branchId ?? 0),
  role: ctx.user.role,
  isOwner: Boolean(ctx.user.isOwner),
});
const key = z.string().trim().min(1).max(120);
const reason = z.string().trim().min(3).max(500);
const evidenceTypeSchema = z.enum([
  "DOCUMENT_IMAGE",
  "PDF",
  "EMAIL",
  "SIGNED_APPROVAL",
  "OTHER",
]);
const draftEvidenceTypeSchema = z.enum([
  "DOCUMENT_IMAGE",
  "PDF",
  "EMAIL",
  "EDI",
  "OTHER",
]);

const draftDocumentSchema = z.object({
  externalInvoiceNumber: z.string().trim().min(1).max(160),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  agreedRate: positiveRateString.nullish(),
  taxAmount: nonNegMoneyString.optional(),
  discountAmount: nonNegMoneyString.optional(),
  evidenceType: draftEvidenceTypeSchema,
  evidenceReference: z.string().trim().min(1).max(500),
  lines: z
    .array(
      z.object({
        purchaseOrderRevisionItemId: z.number().int().positive(),
        description: z.string().trim().min(1).max(500),
        invoicedBaseQuantity: z.number().int().positive(),
        unitPrice: unitPriceString,
      }),
    )
    .min(1),
});

export const supplierInvoiceApprovalRouter = router({
  list: purchasesReadProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.view"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        supplierId: z.number().int().positive().optional(),
        status: z.enum(["DRAFT", "ON_HOLD", "MATCHED", "POSTED", "REVERSED"]).optional(),
        settlementType: z.enum(["CASH", "CREDIT"]).optional(),
        q: z.string().trim().min(1).optional(),
        limit: z.number().int().positive().max(200).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await listSupplierInvoices(input, actor(ctx));
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({
        ...r,
        agreedRate: null as unknown as typeof r.agreedRate,
        subtotal: null as unknown as typeof r.subtotal,
        taxAmount: null as unknown as typeof r.taxAmount,
        discountAmount: null as unknown as typeof r.discountAmount,
        totalAmount: null as unknown as typeof r.totalAmount,
        legacySettledAmount: null as unknown as typeof r.legacySettledAmount,
        usdTotal: null as unknown as typeof r.usdTotal,
      }));
    }),
  get: purchasesReadProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.view"))
    .input(z.object({ supplierInvoiceId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const res = await getSupplierInvoice(input.supplierInvoiceId, actor(ctx));
      if (!res || canSeeCostForUser(ctx.user)) return res;
      return {
        ...res,
        invoice: {
          ...res.invoice,
          agreedRate: null as unknown as typeof res.invoice.agreedRate,
          subtotal: null as unknown as typeof res.invoice.subtotal,
          taxAmount: null as unknown as typeof res.invoice.taxAmount,
          discountAmount: null as unknown as typeof res.invoice.discountAmount,
          documentTaxAmount: null as unknown as typeof res.invoice.documentTaxAmount,
          documentDiscountAmount: null as unknown as typeof res.invoice.documentDiscountAmount,
          totalAmount: null as unknown as typeof res.invoice.totalAmount,
          legacySettledAmount: null as unknown as typeof res.invoice.legacySettledAmount,
          usdTotal: null as unknown as typeof res.invoice.usdTotal,
        },
        lines: res.lines.map((l) => ({
          ...l,
          unitPriceIqd: null as unknown as typeof l.unitPriceIqd,
          netAmount: null as unknown as typeof l.netAmount,
          taxAmount: null as unknown as typeof l.taxAmount,
          totalAmount: null as unknown as typeof l.totalAmount,
          usdUnitPrice: null as unknown as typeof l.usdUnitPrice,
          usdTotal: null as unknown as typeof l.usdTotal,
        })),
      };
    }),
  checkDuplicateExternalNumber: purchasesReadProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.view"))
    .input(
      z.object({
        branchId: z.number().int().positive(),
        supplierId: z.number().int().positive(),
        externalInvoiceNumber: z.string().trim().min(1).max(160),
        excludeSupplierInvoiceId: z.number().int().positive().nullish(),
      }),
    )
    .query(({ input, ctx }) =>
      checkSupplierExternalInvoiceDuplicate(input, actor(ctx)),
    ),
  updateDraft: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.audit"))
    .input(
      z.object({
        supplierInvoiceId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        requestKey: key,
        reason,
        document: draftDocumentSchema,
      }),
    )
    .mutation(({ input, ctx }) => {
      if (!canSeeCostForUser(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تعديل مسودة فاتورة المورد",
            why: "حسابك لا يملك صلاحية رؤية التكلفة اللازمة لعرض وتعديل الأسعار والضرائب والخصومات",
            doThis: "اطلب من مخوّل يملك صلاحية رؤية التكلفة تعديل المسودة أو اعتمادها",
          }),
        });
      }
      return updateSupplierInvoiceDraft(input, actor(ctx));
    }),
  voidDraft: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.audit"))
    .input(
      z.object({
        supplierInvoiceId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        requestKey: key,
        reason,
      }),
    )
    .mutation(({ input, ctx }) => voidSupplierInvoiceDraft(input, actor(ctx))),
  runThreeWayMatch: supplierInvoiceApprovalProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.audit"))
    .input(
      z.object({
        supplierInvoiceId: z.number().int().positive(),
        expectedInvoiceVersion: z.number().int().positive(),
        matchKey: key,
        allocations: z
          .array(
            z.object({
              supplierInvoiceLineId: z.number().int().positive(),
              goodsReceiptItemId: z.number().int().positive(),
              matchedBaseQuantity: z.number().int().positive(),
            }),
          )
          .optional(),
      }),
    )
    .mutation(({ input, ctx }) => matchSupplierInvoiceDraft(input, actor(ctx))),
  requestApproval: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.audit"))
    .input(
      z.object({
        supplierInvoiceId: z.number().int().positive(),
        expectedInvoiceVersion: z.number().int().positive(),
        requestKey: key,
        kind: z.enum(["POST_INVOICE", "REVERSE_INVOICE"]),
        matchRunId: z.number().int().positive().nullish(),
        reason,
        evidenceType: evidenceTypeSchema.nullish(),
        evidenceReference: z.string().trim().max(500).nullish(),
      }),
    )
    .mutation(({ input, ctx }) => requestSupplierInvoiceApproval(input, actor(ctx))),
  decideApproval: supplierInvoiceApprovalProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.approve"))
    .input(
      z.object({
        requestId: z.number().int().positive(),
        decisionKey: key,
        action: z.enum(["APPROVE", "REJECT"]),
        reviewReason: reason,
      }),
    )
    .mutation(({ input, ctx }) => decideSupplierInvoiceApproval(input, actor(ctx))),
  withdrawApproval: purchasesManagerProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.audit"))
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(({ input, ctx }) => withdrawSupplierInvoiceApproval(input, actor(ctx))),
  pendingApprovals: supplierInvoiceApprovalProcedure
    .use(requireAtomicPermission("purchasing.supplier_invoice_approval.view"))
    .input(z.object({ branchId: z.number().int().positive() }))
    .query(({ input, ctx }) => listPendingSupplierInvoiceApprovals(input.branchId, actor(ctx))),
});
