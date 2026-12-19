import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import { OperationalApprovalRequiredError } from "@shared/operationalDecision";
import { operationDecision } from "@shared/operationPermissions";
import type { PermissionMap } from "@shared/permissions";
import { purchaseReturnCartInputSchema } from "@shared/purchaseReturnCartInput";
import { maySeeDrawerCash } from "@shared/workOrderControlAuthority";
import { money } from "../services/money";
import type { Tx } from "../db";
import { canCrossBranches } from "../lib/branchAuthority";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { nonNegMoneyString } from "../lib/schemas";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../services/accounting/postingEngine";
import {
  auditMetadataFromContext,
  logAudit,
  logAuditTx,
  type AuditMetadata,
} from "../services/auditService";
import { assertCashOutAvailable } from "../services/cash/cashAvailability";
import { checkIdempotency, idempotencyHash } from "../services/idempotency";
import { postEntry } from "../services/ledgerService";
import { executeGovernedReturnCart } from "../services/purchase/returnCart";
import {
  recordSalesReturnCartReceipt,
  returnSaleAsOwner,
  returnSaleDirect,
  returnSaleInTx,
} from "../services/returnService";
import {
  RETURN_EXECUTED_AUDIT_ACTION,
  type ReturnExecutionMode,
} from "../services/returns/auditActions";
import {
  executeSalesReturnCartOperation,
  type CashDrawerRefundPostingParams,
  type SalesReturnCartAuditParams,
} from "../services/returns/cartReturnOperations";
import {
  forensicTraceInvoices,
  universalBarcodeScan,
} from "../services/returns/forensicTraceService";
import {
  createReturnRequest,
  listReturnRequests,
  loadApprovableRequestTx,
  markRequestApprovedTx,
  rejectReturnRequest,
  withdrawReturnRequest,
} from "../services/returns/requests";
import {
  getReturnableInvoiceDetail,
  getReturnRequestDetail,
  inspectInvoiceForSalesReturn,
  listSalesReturnEntries,
  listSalesReturnPerformers,
  loadReturnTargetInvoiceMeta,
  lookupCatalogItemForReturn,
} from "../services/returns/returnQueryOperations";
import { requestSalesControl } from "../services/sale/controlRequests";
import { getOpenShifts } from "../services/treasury/openShifts";
import { withTx } from "../services/tx";
import {
  canSeeCostForUser,
  returnInvoiceScopeForUser,
  returnsProcedure,
  returnsReadProcedure,
  router,
  salesManagerProcedure,
  workordersCashierProcedure,
  workordersExecProcedure,
} from "../trpc";

const method = z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"]);
const cashBucketSchema = z.enum(["DRAWER", "TREASURY"]).nullish();
const extraChargeLineSchema = z.object({
  chargeId: z.number().int().positive(),
  amount: nonNegMoneyString.optional(),
});
const walkInResolution = z.object({
  kind: z.literal("IMMEDIATE_REFUND"),
  method,
  amount: nonNegMoneyString,
  shiftId: z.number().int().positive().optional(),
  cashBucket: cashBucketSchema,
  reference: z.string().trim().min(1).max(100).optional(),
  reason: z
    .string()
    .trim()
    .min(3, "سبب المرتجع إلزامي (٣ أحرف على الأقل)")
    .max(500),
  disposition: z.enum(["RESTOCK", "DAMAGED"]),
});

const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

async function postSalesReturnCartCashDrawerRefund(
  tx: Tx,
  params: CashDrawerRefundPostingParams,
): Promise<number> {
  const {
    actorBranchId,
    targetShiftId,
    returnTotalDec,
    effectivePayoutDec,
    splitDebtOffsetDec,
    returnNumber,
    customerName,
    customerId,
    matchedInvoiceId,
    ledgerCustomerId,
    userId,
    userNameSnapshot,
  } = params;

  await assertCashOutAvailable(tx, {
    branchId: actorBranchId,
    cashBucket: "DRAWER",
    shiftId: targetShiftId,
    amount: effectivePayoutDec,
    operation: `استرداد نقدي لمرتجع مبيعات [${returnNumber}]`,
  });

  const generatedReceiptId = await recordSalesReturnCartReceipt(tx, {
    branchId: actorBranchId,
    shiftId: targetShiftId,
    amount: effectivePayoutDec,
    returnNumber,
    customerName,
    customerId,
    invoiceId: matchedInvoiceId,
    userId,
  });

  const refundPostingSource = splitDebtOffsetDec.isZero()
    ? {
        roleDebits: { AR: returnTotalDec },
        roleCredits: { CASH: returnTotalDec },
      }
    : {
        roleDebits: { AR: effectivePayoutDec },
        roleCredits: { CASH: effectivePayoutDec },
      };

  await postEntry(tx, {
    entryType: "PAYMENT_OUT",
    branchId: actorBranchId,
    invoiceId: matchedInvoiceId,
    receiptId: generatedReceiptId,
    customerId: ledgerCustomerId,
    amount: effectivePayoutDec,
    notes: `صرف نقدي لمرتجع مبيعات [${returnNumber}] من درج #${targetShiftId}`,
    createdBy: userId,
    createdByNameSnapshot: userNameSnapshot,
    postingIntent: createPostingIntent(
      "PAYMENT_OUT_CUSTOMER_REFUND",
      "PAYMENT_OUT",
      [
        debitLine("AR", effectivePayoutDec),
        creditLine("CASH", effectivePayoutDec),
      ],
      refundPostingSource,
    ),
    postingSourceComponents: refundPostingSource,
  });

  return generatedReceiptId;
}

async function writeSalesReturnCartAudit(
  tx: Tx,
  audit: AuditMetadata,
  params: SalesReturnCartAuditParams,
): Promise<void> {
  await logAuditTx(tx, audit, {
    action: "sale.return_cart",
    entityType: "sale",
    entityId: params.matchedInvoiceId,
    newValue: {
      returnNumber: params.returnNumber,
      returnEntryId: params.returnEntryId,
      customerName: params.customerName,
      customerPhone: params.customerPhone,
      originalInvoiceNumber: params.originalInvoiceNumber,
      disposition: params.disposition,
      totalAmount: params.totalAmount,
      method: params.method,
      shiftId: params.shiftId,
      receiptId: params.receiptId,
      payoutAmount: params.payoutAmount,
      debtOffsetAmount: params.debtOffsetAmount,
      itemsCount: params.itemsCount,
      reason: params.reason,
      items: params.items,
    },
  });
}

export const returnRouter = router({
  create: returnsProcedure
    .input(
      z
        .object({
          invoiceId: z.number().int().positive(),
          lines: z.array(
            z.object({
              invoiceItemId: z.number().int().positive(),
              baseQuantity: z.number().int().positive(),
            }),
          ),
          extraChargeLines: z.array(extraChargeLineSchema).max(50).optional(),
          refund: z
            .object({
              amount: nonNegMoneyString,
              method,
              shiftId: z.number().int().positive().optional(),
              cashBucket: cashBucketSchema,
              reference: z.string().trim().min(1).max(100).optional(),
            })
            .optional(),
          resolution: walkInResolution.optional(),
          restock: z.boolean().optional(),
          deductDeliveryFee: z.boolean().optional(),
          reason: z.string().trim().min(3).max(500).optional(),
          clientRequestId: z.string().min(1).max(80).optional(),
          directExecution: z.boolean().optional(),
        })
        .refine(
          (v) => v.lines.length > 0 || (v.extraChargeLines?.length ?? 0) > 0,
          { message: "يجب تحديد صنف واحد أو أجر إضافي واحد على الأقل للإرجاع" },
        ),
    )
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null && ctx.user.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر إنشاء طلب المرتجع",
            why: "لا يوجد فرع مُسنَد لحسابك الحالي",
            doThis: "تواصل مع مدير النظام لإسناد الفرع التشغيلي لحسابك",
          }),
        });
      }
      const actorBranchId = Number(ctx.user.branchId ?? 0);
      const {
        invoiceId,
        clientRequestId,
        reason: explicitReason,
        directExecution: _directExecution,
        ...payload
      } = input;
      const rawReason = explicitReason || input.resolution?.reason;

      const shouldExecuteDirect =
        ctx.user.isOwner === true || input.directExecution !== false;

      if (shouldExecuteDirect && (!rawReason || rawReason.trim().length < 3)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "اكتب سبب المرتجع (٣ أحرف على الأقل) — المرتجع الفوريّ موثَّقٌ بسببه",
        });
      }
      const reason = (rawReason ?? "").trim();

      const invRow = await loadReturnTargetInvoiceMeta(invoiceId);
      if (!invRow) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            why: `الفاتورة #${invoiceId} غير موجودة`,
            doThis: "تحقّق من رقم الفاتورة ثم أعد المحاولة",
          }),
        });
      }
      if (
        ctx.user.role !== "admin" &&
        Number(invRow.branchId) !== actorBranchId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            why: "الفاتورة تنتمي إلى فرع آخر غير فرعك المسند",
            doThis: "سجّل المرتجع من الفرع المصدر أو اطلب من الإدارة إتمامه",
          }),
        });
      }

      if (invRow.sourceType === "WORKORDER") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تسجيل المرتجع",
            why: "فاتورة أمر الشغل لا تقبل المرتجع المباشر من مسار المبيعات",
            doThis: "توجّه إلى شاشة أمر الشغل ونفّذ عكس التسليم من هناك",
          }),
        });
      }

      let approvalDecision: OperationalApprovalRequiredError["decision"] | null =
        null;
      if (shouldExecuteDirect) {
        try {
          const executed =
            ctx.user.isOwner === true
              ? await returnSaleAsOwner(
                  {
                    ...payload,
                    ...(_directExecution !== undefined
                      ? { directExecution: _directExecution }
                      : {}),
                    invoiceId,
                    ownerReason: reason,
                    clientRequestId: clientRequestId ?? randomUUID(),
                  },
                  {
                    userId: ctx.user.id,
                    branchId: actorBranchId,
                    role: ctx.user.role,
                  },
                )
              : await retryOnDeadlock(() =>
                  returnSaleDirect(
                    {
                      ...payload,
                      invoiceId,
                      operatorReason: reason,
                      clientRequestId: clientRequestId ?? randomUUID(),
                    },
                    {
                      userId: ctx.user.id,
                      branchId: actorBranchId,
                      role: ctx.user.role,
                      isOwner: ctx.user.isOwner,
                      operationalCaps: ctx.user.resolvedOperationalCaps,
                    },
                  ),
                );

          const executionMode: ReturnExecutionMode =
            ctx.user.isOwner === true ? "OWNER_IMMEDIATE" : "DIRECT_EXECUTION";

          const isReplay =
            "idempotentReplay" in executed &&
            executed.idempotentReplay === true;
          if (!isReplay) {
            await logAudit(ctx, {
              action: RETURN_EXECUTED_AUDIT_ACTION,
              entityType: "invoice",
              entityId: invoiceId,
              newValue: {
                mode: executionMode satisfies ReturnExecutionMode,
                reason,
                lines: input.lines.length,
                returnedTotal: String(executed.returnedTotal ?? "0"),
                fullyReturned: !!executed.fullyReturned,
                refund:
                  input.refund?.amount ?? input.resolution?.amount ?? null,
                restock:
                  input.restock ?? input.resolution?.disposition ?? null,
              },
            });
          }
          return { ...executed, mode: "EXECUTED" as const, invoiceId };
        } catch (error) {
          if (!(error instanceof OperationalApprovalRequiredError)) throw error;
          approvalDecision = error.decision;
        }
      }

      if (clientRequestId) {
        const normalizedReason = reason.replace(/\s+/g, " ");
        const replayWithDirectFlag = {
          ...payload,
          directExecution: true,
          invoiceId,
          operatorReason: normalizedReason,
          clientRequestId,
        };
        const replayWithoutDirectFlag = {
          ...payload,
          invoiceId,
          operatorReason: normalizedReason,
          clientRequestId,
        };
        const replayCandidates =
          _directExecution === false
            ? [
                replayWithDirectFlag,
                { ...replayWithoutDirectFlag, directExecution: false },
                replayWithoutDirectFlag,
              ]
            : [replayWithDirectFlag, replayWithoutDirectFlag];
        const legacyReplay = await withTx(async (tx) => {
          let lastConflict: unknown = null;
          for (const candidate of replayCandidates) {
            try {
              const existingRefId = await checkIdempotency(
                tx,
                "sale.return",
                clientRequestId,
                idempotencyHash(candidate),
              );
              if (existingRefId == null) return null;
              return await returnSaleInTx(tx, candidate, {
                userId: ctx.user.id,
                branchId: actorBranchId,
                role: ctx.user.role,
              });
            } catch (err) {
              if (err instanceof TRPCError && err.code === "CONFLICT") {
                lastConflict = err;
                continue;
              }
              throw err;
            }
          }
          if (lastConflict) throw lastConflict;
          return null;
        });
        if (legacyReplay) {
          return { ...legacyReplay, mode: "EXECUTED" as const, invoiceId };
        }
      }

      const res = await requestSalesControl(
        {
          requestKey: clientRequestId ?? randomUUID(),
          invoiceId,
          requestType: "SALES_RETURN",
          reason,
          payload,
        },
        { userId: ctx.user.id, branchId: actorBranchId, role: ctx.user.role },
      );
      await logAudit(ctx, {
        action: "return.request",
        entityType: "invoice",
        entityId: invoiceId,
        newValue: {
          requestId: res.id,
          payloadHash: res.payloadHash,
          lines: input.lines.length,
          reason,
          decision: approvalDecision,
        },
      });
      const isApproved = res.status === "APPROVED";
      return {
        mode: isApproved ? ("EXECUTED" as const) : ("REQUESTED" as const),
        requestId: res.id,
        status: res.status,
        replayed: res.replayed,
        decision: approvalDecision,
      };
    }),

  request: workordersCashierProcedure
    .input(
      z
        .object({
          invoiceId: z.number().int().positive(),
          lines: z.array(
            z.object({
              invoiceItemId: z.number().int().positive(),
              baseQuantity: z.number().int().positive(),
            }),
          ),
          extraChargeLines: z.array(extraChargeLineSchema).max(50).optional(),
          reason: z.string().trim().min(3).max(500),
        })
        .refine(
          (v) => v.lines.length > 0 || (v.extraChargeLines?.length ?? 0) > 0,
          { message: "حدّد الأصناف أو الأجور الإضافية المُرجَعة" },
        ),
    )
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "طلب المرتجع من المحطة يتطلب إسناد الحساب لفرع تشغيلي محدد",
            doThis: "تواصل مع مدير النظام لإسناد الفرع التشغيلي لحسابك",
          }),
        });
      }
      const res = await createReturnRequest(input, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId),
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "return.request",
        entityType: "invoice",
        entityId: input.invoiceId,
        newValue: {
          requestId: res.requestId,
          reason: input.reason,
          lines: input.lines.length,
        },
      });
      return res;
    }),

  requests: workordersExecProcedure
    .input(
      z
        .object({
          status: z
            .enum(["PENDING_APPROVAL", "APPROVED", "REJECTED"])
            .optional(),
          mine: z.boolean().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const canApprove =
        ctx.user.role === "admin" || ctx.user.role === "manager";
      return listReturnRequests({
        branchId:
          ctx.user.role === "admin" ? null : Number(ctx.user.branchId ?? 0),
        status: input?.status,
        createdBy: !canApprove || input?.mine ? ctx.user.id : null,
      });
    }),

  withdrawRequest: returnsProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(480),
      }),
    )
    .mutation(({ input, ctx }) =>
      withdrawReturnRequest(input.requestId, input.reason, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId == null ? 0 : Number(ctx.user.branchId),
        role: ctx.user.role,
      }),
    ),

  getRequest: salesManagerProcedure
    .input(z.object({ requestId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getReturnRequestDetail(input.requestId, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
      }),
    ),

  approveRequest: salesManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        extraChargeLines: z.array(extraChargeLineSchema).max(50).optional(),
        refund: z
          .object({
            amount: nonNegMoneyString,
            method,
            shiftId: z.number().int().positive().optional(),
            cashBucket: cashBucketSchema,
            reference: z.string().trim().min(1).max(100).optional(),
          })
          .optional(),
        resolution: walkInResolution.optional(),
        restock: z.boolean().optional(),
        deductDeliveryFee: z.boolean().optional(),
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const isAdmin = ctx.user.role === "admin";
      if (ctx.user.branchId == null && !isAdmin) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "اعتماد طلب المرتجع لمدير الفرع يتطلب إسناد الحساب لفرع تشغيلي",
            doThis: "تواصل مع مدير النظام لإسناد الفرع التشغيلي لحسابك",
          }),
        });
      }
      const res = await retryOnDeadlock(() =>
        withTx(async (tx) => {
          const probe = {
            userId: ctx.user.id,
            branchId: ctx.user.branchId ?? null,
            role: ctx.user.role,
          } as never;
          const {
            request,
            lines,
            extraChargeLines: storedExtraLines,
            hasExplicitExtraSelection,
            invoiceId,
          } = await loadApprovableRequestTx(
            tx,
            input.requestId,
            probe,
          );
          const effectiveExtraChargeLines = hasExplicitExtraSelection
            ? storedExtraLines
            : input.extraChargeLines;
          const actor = {
            userId: ctx.user.id,
            branchId: Number(request.branchId),
            role: ctx.user.role,
          };
          const out = await returnSaleInTx(
            tx,
            {
              invoiceId,
              lines,
              ...(effectiveExtraChargeLines && effectiveExtraChargeLines.length > 0
                ? { extraChargeLines: effectiveExtraChargeLines }
                : {}),
              refund: input.refund,
              resolution: input.resolution,
              restock: input.restock,
              ...(input.deductDeliveryFee ? { deductDeliveryFee: true } : {}),
              clientRequestId:
                input.clientRequestId ?? `retreq-${input.requestId}`,
            },
            actor,
          );
          await markRequestApprovedTx(
            tx,
            input.requestId,
            ctx.user.id,
            invoiceId,
          );
          return { ...out, invoiceId };
        }),
      );
      const invoiceId = res.invoiceId;
      await logAudit(ctx, {
        action: RETURN_EXECUTED_AUDIT_ACTION,
        entityType: "invoice",
        entityId: invoiceId,
        newValue: {
          mode: "STATION_REQUEST_APPROVAL" satisfies ReturnExecutionMode,
          requestId: input.requestId,
          refund: input.refund?.amount ?? input.resolution?.amount ?? null,
          resolution: input.resolution?.kind ?? null,
          reason: input.resolution?.reason ?? null,
          disposition: input.resolution?.disposition ?? null,
        },
      });
      return { ...res, requestId: input.requestId };
    }),

  rejectRequest: salesManagerProcedure
    .input(
      z.object({
        requestId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await rejectReturnRequest(input.requestId, input.reason, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "return.rejectRequest",
        entityType: "returnRequest",
        entityId: input.requestId,
        newValue: { reason: input.reason },
      });
      return res;
    }),

  list: returnsReadProcedure
    .input(
      z
        .object({
          customerId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
          from: ymd.optional(),
          to: ymd.optional(),
          limit: z.number().int().positive().max(200).optional(),
          offset: z.number().int().nonnegative().optional(),
          q: z.string().trim().min(1).max(100).optional(),
          createdBy: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) =>
      listSalesReturnEntries(input, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
        invoiceScope: returnInvoiceScopeForUser(ctx.user, "returns.list"),
      }),
    ),

  performers: returnsReadProcedure
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(({ input, ctx }) =>
      listSalesReturnPerformers(input, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
      }),
    ),

  getInvoice: returnsProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getReturnableInvoiceDetail(input.invoiceId, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
        isOwner: Boolean(ctx.user.isOwner),
        permissionsOverride: ctx.user.permissionsOverride ?? null,
        resolvedOperationalCaps: ctx.user.resolvedOperationalCaps ?? null,
        canonicalUser: ctx.user as never,
        invoiceScope: returnInvoiceScopeForUser(
          ctx.user,
          "returns.getInvoice",
        ),
      }),
    ),

  inspectInvoiceForReturn: returnsProcedure
    .input(z.object({ invoiceNumber: z.string().trim().min(1) }))
    .query(({ input, ctx }) =>
      inspectInvoiceForSalesReturn(input.invoiceNumber, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
        invoiceScope: returnInvoiceScopeForUser(
          ctx.user,
          "returns.inspectInvoiceForReturn",
        ),
      }),
    ),

  forensicTrace: returnsProcedure
    .input(
      z.object({
        query: z.string().trim().min(1, "أدخل نص البحث"),
        mode: z.enum([
          "ITEM_BARCODE",
          "CARD_LAST4",
          "CUSTOMER_PHONE",
          "DATE_SHIFT",
        ]),
        days: z.number().int().min(1).max(180).optional(),
        shiftId: z.number().int().positive().optional(),
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      return forensicTraceInvoices(input, {
        userId: ctx.user.id,
        branchId:
          ctx.user.role === "admin" ? 0 : Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        invoiceScope: returnInvoiceScopeForUser(
          ctx.user,
          "returns.forensicTrace",
        ),
      });
    }),

  universalScan: returnsProcedure
    .input(z.object({ barcode: z.string().trim().min(1, "امسح الباركود") }))
    .query(async ({ input, ctx }) => {
      const invoiceScope = returnInvoiceScopeForUser(
        ctx.user,
        "returns.universalScan",
      );
      return universalBarcodeScan(input.barcode, {
        userId: ctx.user.id,
        branchId:
          ctx.user.role === "admin" ? 0 : Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        invoiceScope,
        canReadWorkOrders:
          invoiceScope !== "print" &&
          operationDecision(ctx.user, "workOrders.list").allowed,
        canReadDelivery: operationDecision(ctx.user, "delivery.listParties")
          .allowed,
        canReadPurchaseReturns: operationDecision(
          ctx.user,
          "purchaseReturns.list",
        ).allowed,
      });
    }),

  lookupItemForReturn: returnsProcedure
    .input(z.object({ barcode: z.string().trim().min(1, "امسح الباركود") }))
    .query(({ input, ctx }) =>
      lookupCatalogItemForReturn(input.barcode, {
        id: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
        invoiceScope: returnInvoiceScopeForUser(
          ctx.user,
          "returns.lookupItemForReturn",
        ),
        canSeeCost: canSeeCostForUser(ctx.user),
      }),
    ),

  getOpenRefundDrawers: returnsProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          neededAmount: nonNegMoneyString.optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const canCross = canCrossBranches(ctx.user);
      const userBranchId =
        (ctx as { scopedBranchId?: number | null }).scopedBranchId ??
        (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (!canCross && userBranchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر استعراض أدراج النقدية المفتوحة",
            why: "لا يوجد فرع مُسنَد لحسابك الحالي",
            doThis: "تواصل مع مدير النظام لإسناد الفرع التشغيلي لحسابك",
          }),
        });
      }
      if (
        !canCross &&
        input?.branchId != null &&
        userBranchId != null &&
        Number(input.branchId) !== Number(userBranchId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر استعراض أدراج النقدية المفتوحة",
            why: "لا يمكن قراءة أدراج فرع آخر غير فرعك المسند",
            doThis: "استعرض الأدراج المفتوحة ضمن فرعك المسند فقط",
          }),
        });
      }
      const effectiveScopedBranchId = canCross
        ? (input?.branchId ?? userBranchId ?? null)
        : userBranchId;
      if (!effectiveScopedBranchId) {
        return [];
      }
      const openShifts = await getOpenShifts(
        { branchId: effectiveScopedBranchId },
        {
          scopedBranchId: effectiveScopedBranchId,
          role:
            ctx.user.role === "admin" || ctx.user.role === "manager"
              ? ctx.user.role
              : "cashier",
          userId: ctx.user.id,
        },
      );
      const exposeCash =
        ctx.user.isOwner === true ||
        ctx.user.role === "admin" ||
        ctx.user.role === "manager" ||
        maySeeDrawerCash(
          ctx.user.role ?? "",
          (ctx.user.permissionsOverride ?? null) as PermissionMap | null,
        );
      return openShifts.map((s) => ({
        shiftId: s.shiftId,
        userId: s.userId,
        userName: s.userName,
        shiftType: s.shiftType,
        ...(exposeCash
          ? { expectedCash: s.expectedCash }
          : { expectedCash: null as string | null }),
        sufficient:
          input?.neededAmount != null
            ? money(s.expectedCash).gte(money(input.neededAmount))
            : true,
        isMine: Number(s.userId) === Number(ctx.user.id),
      }));
    }),

  executeSalesReturnCart: returnsProcedure
    .input(
      z
        .object({
          invoiceNumber: z.string().trim().max(64).nullish(),
          customer: z
            .object({
              customerId: z.number().int().positive().nullish(),
              name: z.string().trim().max(120).nullish(),
              phone: z.string().trim().max(40).nullish(),
            })
            .nullish(),
          disposition: z.enum(["RESTOCK", "DAMAGED"]).default("RESTOCK"),
          items: z.array(
            z.object({
              variantId: z.number().int().positive(),
              productUnitId: z.number().int().positive().optional(),
              invoiceItemId: z.number().int().positive().optional(),
              productName: z.string().min(1),
              barcode: z.string().nullish(),
              quantity: z.number().int().positive(),
              unitPrice: nonNegMoneyString,
            }),
          ),
          extraChargeLines: z.array(extraChargeLineSchema).max(50).optional(),
          settlement: z.object({
            method: z.enum(["CASH", "CARD", "SPLIT", "STORE_CREDIT", "CREDIT_OFFSET"]),
            totalAmount: nonNegMoneyString,
            cashAmount: nonNegMoneyString.optional(),
            cardAmount: nonNegMoneyString.optional(),
            shiftId: z.number().int().positive().nullish(),
            cashBucket: cashBucketSchema,
            reference: z.string().trim().max(120).nullish(),
          }),
          reason: z.string().trim().max(500).nullish(),
          clientRequestId: z.string().min(1).max(80).optional(),
        })
        .refine(
          (v) => v.items.length > 0 || (v.extraChargeLines?.length ?? 0) > 0,
          { message: "يجب تحديد صنف واحد أو أجر إضافي واحد على الأقل للإرجاع" },
        ),
    )
    .mutation(async ({ input, ctx }) => {
      const audit = auditMetadataFromContext(ctx);
      return executeSalesReturnCartOperation(
        input,
        {
          id: ctx.user.id,
          name: ctx.user.name ?? null,
          role: ctx.user.role,
          branchId: ctx.user.branchId ?? null,
          actorInvoiceScope: returnInvoiceScopeForUser(
            ctx.user,
            "returns.executeSalesReturnCart",
          ),
          audit,
        },
        {
          resolveOperationUserScope: (opUser) =>
            returnInvoiceScopeForUser(opUser, "returns.executeSalesReturnCart"),
          postCashDrawerRefund: postSalesReturnCartCashDrawerRefund,
          recordCartAudit: (tx, params) =>
            writeSalesReturnCartAudit(tx, audit, params),
        },
      );
    }),

  executePurchaseReturnCart: salesManagerProcedure
    .input(purchaseReturnCartInputSchema)
    .mutation(({ input, ctx }) =>
      executeGovernedReturnCart(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
      }),
    ),
});
