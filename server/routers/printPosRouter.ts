import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { OperationalApprovalRequiredError } from "@shared/operationalDecision";
import { requestSalesControl } from "../services/sale/controlRequests";
import {
  checkoutChargesFields,
  chargeOnlyCheckoutSchema,
  createChargeOnlyCheckout,
  checkoutChargeOptionsSchema,
  hasCheckoutCharges,
  listCheckoutChargeOptions,
} from "../services/checkoutCharges";
import { loadInvoiceExtraCharges } from "../services/invoiceExtraChargesRead";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import {
  customers,
  invoiceItems,
  invoices,
  shifts,
} from "../../drizzle/schema";
import { recipeSelectionsSchema, type RecipeLineSelectionWithMeta } from "@shared/recipeVariantSelection";
import { loadLineRecipeSelections } from "../services/serviceRecipeConsumption";
import { collectOnReceptionInvoice } from "../services/reception/collect";
import { logger } from "../logger";
import { logAudit } from "../services/auditService";
import { listPrintServices } from "../services/catalogService";
import { createPrintSale } from "../services/printSaleService";
import { cancelSale } from "../services/sale/cancel";
import { correctSale } from "../services/sale/correct";
import { isDeadInvoice } from "@shared/predicates";
import { money, round2 } from "../services/money";
import { verifyManagerApproval } from "./saleRouter";
import { managerApprovalSchema } from "@shared/managerApproval";
import { posCashierProcedure, returnsProcedure, router } from "../trpc";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import { pauseIfRetryableDbError } from "../lib/retryDup";
import { confirmExternalPaymentAttempt, initiateExternalPaymentAttempt, type PosExternalPaymentMethod } from "../services/posExternalPayment";
import { POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE } from "@shared/posPaymentPolicy";
import { publishRealtimeEvent } from "../realtime";
import { REALTIME_EVENT_TYPES } from "../../shared/realtimeEvents";

const tier = z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]);
const method = z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM"]);
const externalMethod = z.enum(["CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM"]);
const lineSchema = z.object({
  variantId: z.number().int().positive(),
  productUnitId: z.number().int().positive(),
  // كمية الخدمة (صفحات/صور/خدمات) — عدد صحيح موجب.
  quantity: z.string().regex(/^\d+(\.\d{1,3})?$/, "كمية غير صالحة"),
  // السعر اليدوي (سعر الخدمة قابل للتعديل من الكاشير) — nonNegMoneyString المركزية.
  unitPriceOverride: nonNegMoneyString.optional(),
  discountPercent: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  recipeSelections: recipeSelectionsSchema.optional(),
});

export const printPosRouter = router({
  checkoutChargeOptions: posCashierProcedure
    .input(checkoutChargeOptionsSchema)
    .query(({ input, ctx }) =>
      listCheckoutChargeOptions(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? input.branchId,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        "printPos.createSale",
      ),
    ),
  checkoutCharges: posCashierProcedure
    .input(chargeOnlyCheckoutSchema)
    .mutation(({ input, ctx }) => {
      const branchId =
        ctx.user.role === "admin" ? input.branchId : ctx.user.branchId;
      if (branchId == null)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر قبض الأجور",
            why: "لا فرع مسند للحساب",
            doThis: "اطلب إسناد الفرع من الإدارة",
          }),
        });
      return createChargeOnlyCheckout(
        { ...input, branchId },
        {
          userId: ctx.user.id,
          branchId,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        "PRINT_POS",
      );
    }),
  /** بلاطات الخدمات (مبوّبة بالفئة) — للكاشير فأعلى، بلا كلفة/مواد. */
  services: posCashierProcedure
    .input(z.object({ tier: tier.default("RETAIL") }).optional())
    .query(({ input }) => listPrintServices(input?.tier ?? "RETAIL")),

  /** يسجّل محاولة مستقلة أولاً؛ لا فاتورة/إيصال/ذمّة قبل تأكيدها واستهلاكها. */
  initiateExternalPayment: posCashierProcedure
    .input(z.object({
      branchId: z.number().int().positive(),
      channel: z.enum(["PRINT_POS", "SALES_COLLECTION"]).optional(),
      method: externalMethod,
      amount: positiveMoneyString,
      reference: z.string().trim().min(1).max(100),
      requestId: z.string().trim().min(1).max(80),
      deviceId: z.string().trim().min(1).max(64),
    }))
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا الكاشير" });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      return initiateExternalPaymentAttempt(
        { ...input, method: input.method as PosExternalPaymentMethod, branchId, channel: input.channel ?? "PRINT_POS" },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  confirmExternalPayment: posCashierProcedure
    .input(z.object({
      branchId: z.number().int().positive(),
      channel: z.enum(["PRINT_POS", "SALES_COLLECTION"]).optional(),
      attemptId: z.number().int().positive(),
      deviceId: z.string().trim().min(1).max(64),
    }))
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا الكاشير" });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      return confirmExternalPaymentAttempt(
        { attemptId: input.attemptId, branchId, channel: input.channel ?? "PRINT_POS", deviceId: input.deviceId },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  /** تحصيل المتبقي على فاتورة طباعة محجوزة أو أمانة أجرة توصيلها عبر نفس محرك التحصيل المحمي. */
  collectHeldSale: posCashierProcedure
    .input(
      z
        .object({
          invoiceId: z.number().int().positive(),
          amount: nonNegMoneyString.optional(),
          method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET", "TELECOM"]).optional(),
          reference: z.string().trim().max(100).nullish(),
          externalPaymentAttemptId: z.number().int().positive().nullish(),
          externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
          includeDeliveryFeeAmount: positiveMoneyString.optional(),
          confirmDeliveryNow: z.boolean().optional(),
          payments: z
            .array(
              z.object({
                amount: nonNegMoneyString,
                method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET", "TELECOM"]),
                reference: z.string().trim().max(100).nullish(),
                externalPaymentAttemptId: z.number().int().positive().nullish(),
                externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
              }),
            )
            .min(1)
            .max(10)
            .optional(),
          clientRequestId: z.string().trim().min(1).max(80),
        })
        .superRefine((input, refinement) => {
          const hasFeeIncluded = money(input.includeDeliveryFeeAmount ?? "0").gt(0);
          if (input.payments && input.payments.length > 0) {
            for (let idx = 0; idx < input.payments.length; idx++) {
              const leg = input.payments[idx]!;
              const allowZeroFeeOnly =
                input.payments.length === 1 &&
                hasFeeIncluded &&
                money(leg.amount).isZero();
              if (!allowZeroFeeOnly && money(leg.amount).lte(0)) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "amount"],
                  message: "المبلغ يجب أن يكون أكبر من صفر",
                });
              }
              if (leg.method !== "CASH" && !leg.externalPaymentAttemptId) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentAttemptId"],
                  message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
                });
              }
              if (
                leg.method === "CASH" &&
                (leg.externalPaymentAttemptId != null ||
                  leg.externalPaymentDeviceId != null)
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
          if (!input.amount && !hasFeeIncluded) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ مطلوب",
            });
          } else if (
            input.amount != null &&
            money(input.amount).lte(0) &&
            !hasFeeIncluded
          ) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ يجب أن يكون أكبر من صفر",
            });
          }
          if (!input.method) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["method"],
              message: "طريقة الدفع مطلوبة",
            });
            return;
          }
          if (input.method !== "CASH" && !input.externalPaymentAttemptId) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
            });
          }
          if (
            input.method === "CASH" &&
            (input.externalPaymentAttemptId != null ||
              input.externalPaymentDeviceId != null)
          ) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
            });
          }
        }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تحصيل الطلب المحجوز",
            why: "لا يوجد فرع مُسنَد لحساب الكاشير الحالي",
            doThis: "اطلب من الإدارة إسناد حسابك إلى الفرع قبل التحصيل",
          }),
        });
      }
      const branchId = ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
      const res = await collectOnReceptionInvoice(
        input,
        { userId: ctx.user.id, branchId, role: ctx.user.role } as never,
      );
      if (branchId != null) {
        publishRealtimeEvent(
          REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
          {
            heldOrderId: input.invoiceId,
            branchId,
            action: "RESUMED",
            lockedByUserId: null,
          },
          { branchId },
        );
      }
      return res;
    }),

  /** بيع خدمات الطباعة: فاتورة + خصم مواد بصمت + قيد + ذمم — ذرّياً (createPrintSale). */
  createSale: posCashierProcedure
    .input(
      z.object({
          ...checkoutChargesFields,
          branchId: z.number().int().positive(),
        shiftId: z.number().int().positive().optional(),
        customerId: z.number().int().positive().optional(),
        contactName: z.string().trim().max(255).optional(),
        contactPhone: z.string().trim().max(32).optional(),
        channel: z.enum(["WALK_IN", "WHATSAPP", "TELEGRAM", "PHONE"]).optional(),
        isReservation: z.boolean().optional(),
        priceTier: tier.optional(),
        lines: z.array(lineSchema).min(1),
        invoiceDiscount: nonNegMoneyString.optional(),
        payment: z.object({ amount: nonNegMoneyString, method, externalPaymentAttemptId: z.number().int().positive().optional() }).optional(),
        payments: z.array(z.object({ amount: nonNegMoneyString, method, externalPaymentAttemptId: z.number().int().positive().optional() })).min(1).max(10).optional(),
        deviceId: z.string().trim().min(1).max(64).optional(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)").optional(),
        cashRoundIQD: z.boolean().optional(),
        paymentMode: z.enum(["COD", "CREDIT", "PREPAID"]).optional(),
        clientRequestId: z.string().optional(),
        notes: z.string().optional(),
        creditApprovalId: z.number().int().positive().optional(),
        managerApproval: managerApprovalSchema.optional(),
      }).superRefine((input, ctx) => {
        const payAmt = Number(input.payment?.amount || 0);
        if (input.payment && payAmt > 0 && input.payment.method !== "CASH" && !input.payment.externalPaymentAttemptId) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payment", "externalPaymentAttemptId"], message: "أكّد الدفع الخارجي قبل إتمام البيع" });
        }
        if (input.payment?.method === "CASH" && input.payment.externalPaymentAttemptId != null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payment", "externalPaymentAttemptId"], message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
        }
        const legs = input.payments ?? [];
        const allowsZeroGoodsLeg = hasCheckoutCharges(input);
        for (let idx = 0; idx < legs.length; idx++) {
          const leg = legs[idx]!;
          const legChargeAmt = input.chargePayments?.find((cp) => cp.paymentIndex === idx)?.amount ?? "0";
          const legCombined = money(leg.amount).plus(money(legChargeAmt));
          if (!allowsZeroGoodsLeg && !money(leg.amount).gt(0)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "amount"], message: "مبلغ الدفعة يجب أن يكون موجباً" });
          } else if (!legCombined.gt(0)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "amount"], message: "مبلغ الدفعة يجب أن يكون موجباً" });
          }
          if (leg.method !== "CASH" && legCombined.gt(0) && !leg.externalPaymentAttemptId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "externalPaymentAttemptId"], message: "أكّد الدفع الخارجي قبل إتمام البيع" });
          if (leg.method === "CASH" && leg.externalPaymentAttemptId != null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "externalPaymentAttemptId"], message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
        }
        if (input.paymentMode === "COD" && input.isReservation !== true) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["paymentMode"],
            message: "الدفع عند الاستلام (COD) في نقطة الطباعة متاح لطلبات الحجز فقط",
          });
        }
      })
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا فرع مُسنَد لهذا الكاشير",
        });
      }
      const effectiveBranchId = elevated ? input.branchId : Number(ctx.user.branchId);
      const actor = { userId: ctx.user.id, branchId: effectiveBranchId, role: ctx.user.role };
      let approvedBy: number | null = null;
      const { managerApproval, creditApprovalId, ...saleInput } = input;
      // AUTHZ-1: مرّر effectiveBranchId لـverifyManagerApproval ⇒ مدير فرع آخر لا يَعتمد بيع هذا الفرع
      // (كان يُستدعى بلا branchId ⇒ IDOR اعتماد عبر الفروع على قناة الطباعة — كان مُصلَحاً في saleRouter فقط).
      if (managerApproval) approvedBy = await verifyManagerApproval(managerApproval, ctx, effectiveBranchId);
      // SALES-01/02: سلطة البيع تحت التكلفة (مدير/أدمن ذاتياً، الكاشير بموافقة مدير مُتحقَّقة).
      const managerial = elevated || ctx.user.role === "manager";
      const priceOverrideApprovedBy: number | null = approvedBy ?? (managerial ? ctx.user.id : null);
      // B5 + A4: مرّر creditApprovalId أو managerOverrideByUserId مع creditApproved ليتم التحقق والاستهلاك ذرّياً داخل printSaleService.
      const effectiveInput = {
        ...saleInput,
        branchId: effectiveBranchId,
        paymentMode:
          input.isReservation === true
            ? ("COD" as const)
            : input.paymentMode === "PREPAID"
              ? ("PREPAID" as const)
              : input.customerId != null
                ? ("CREDIT" as const)
                : undefined,
        enforceRouterCodContext: true,
        creditApproved: approvedBy != null || creditApprovalId != null,
        creditApprovalId: creditApprovalId ?? undefined,
        managerOverrideByUserId: approvedBy ?? undefined,
        priceApprovedBy: approvedBy ?? null,
        priceOverrideApproved: priceOverrideApprovedBy != null,
        requireExternalPaymentAttempt: true,
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await createPrintSale(effectiveInput, actor);
          await logAudit(ctx, { action: "printPos.sale", entityType: "invoice", entityId: (res as { invoiceId?: number })?.invoiceId, newValue: { lines: input.lines.length, creditApprovedBy: approvedBy, creditApprovalId: creditApprovalId ?? null } });
          if (approvedBy != null || creditApprovalId != null) await logAudit(ctx, { action: "printPos.creditOverride", entityType: "invoice", entityId: (res as { invoiceId?: number })?.invoiceId, newValue: { approvedByManagerId: approvedBy, creditApprovalId: creditApprovalId ?? null } });
          // SALES-01/02: أثر تدقيقي صريح للبيع تحت التكلفة على قناة الطباعة.
          if (res.priceOverride) await logAudit(ctx, { action: "printPos.priceOverride", entityType: "invoice", entityId: res.invoiceId, newValue: { approvedByUserId: priceOverrideApprovedBy, byRole: ctx.user.role } });
          if (input.isReservation && (res as any)?.invoiceId) {
            publishRealtimeEvent(
              REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
              {
                heldOrderId: (res as any).invoiceId,
                branchId: effectiveBranchId,
                action: "HELD",
                lockedByUserId: null,
              },
              {
                branchId: effectiveBranchId,
              },
            );
          }
          return res;
        } catch (e: any) {
          if (attempt < 2 && (await pauseIfRetryableDbError(e, attempt))) continue;
          if (e instanceof TRPCError) throw e;
          // لا نبتلع السبب الجذري — نُسجّله كاملاً قبل رسالة عامة (درس ١٢/٦).
          logger.error(
            { err: { message: e?.message, code: e?.code, sqlMessage: e?.sqlMessage, sql: e?.sql }, userId: actor.userId, branchId: actor.branchId, lines: input.lines.length },
            "printPos.createSale فشل بخطأ غير متوقّع (السبب الجذري أدناه)"
          );
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذّر إتمام البيع" });
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر توليد رقم فاتورة فريد" });
    }),

  /** فواتير الطباعة المحجوزة/المعلقة للفرع الحالي (status IN ('PENDING', 'PARTIALLY_PAID')). */
  listHeldSales: posCashierProcedure
    .input(z.object({
      branchId: z.number().int().positive().optional(),
      limit: z.number().int().positive().max(500).optional(),
    }).optional())
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      const elevated = ctx.user.role === "admin" || ctx.user.isOwner === true;
      if (!elevated && ctx.user.branchId == null) return [];
      const effectiveBranchId = elevated
        ? (input?.branchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : null))
        : Number(ctx.user.branchId);
      const limit = Math.min(Math.max(input?.limit ?? 150, 1), 500);

      const rows = await db
        .select({
          id: invoices.id,
          branchId: invoices.branchId,
          sourceId: invoices.sourceId,
          correctionOfInvoiceId: invoices.correctionOfInvoiceId,
          invoiceNumber: invoices.invoiceNumber,
          status: invoices.status,
          total: invoices.total,
          discountAmount: invoices.discountAmount,
          paidAmount: invoices.paidAmount,
          paymentMethod: invoices.paymentMethod,
          createdAt: invoices.createdAt,
          notes: invoices.notes,
          contactName: invoices.contactName,
          contactPhone: invoices.contactPhone,
          customerId: invoices.customerId,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(${customers.phone}, ${customers.whatsapp})`,
          hasDelivery: invoices.hasDelivery,
          deliveryAddress: invoices.deliveryAddress,
          deliveryPhone: invoices.deliveryPhone,
          deliveryGovernorate: invoices.deliveryGovernorate,
          plannedDeliveryFee: invoices.plannedDeliveryFee,
          deliveryFeeCollection: invoices.deliveryFeeCollection,
          deliveryFee: invoices.deliveryFee,
          deliveryFree: invoices.deliveryFree,
          deliveryWaivedAmount: invoices.deliveryWaivedAmount,
          heldDeliveryFee: sql<string>`COALESCE((
            SELECT SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
            FROM receipts r
            WHERE r.invoiceId = ${invoices.id}
              AND (r.referenceNumber LIKE 'DLV-FEE-INV-%' OR r.referenceNumber LIKE 'DLV-FEE-WO-%')
              AND r.receiptStatus = 'COMPLETED'
              AND r.receiptApprovalStatus = 'APPROVED'
          ), 0.00)`,
        })
        .from(invoices)
        .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .where(
          and(
            effectiveBranchId != null ? eq(invoices.branchId, effectiveBranchId) : sql`1=1`,
            or(
              inArray(invoices.status, ["PENDING", "PARTIALLY_PAID"]),
              and(
                eq(invoices.status, "PAID"),
                eq(invoices.hasDelivery, true),
                eq(invoices.deliveryFeeCollection, "COUNTER"),
                sql`CAST(${invoices.plannedDeliveryFee} AS DECIMAL(15,2)) > COALESCE((
                  SELECT SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
                  FROM receipts r
                  WHERE r.invoiceId = ${invoices.id}
                    AND (r.referenceNumber LIKE 'DLV-FEE-INV-%' OR r.referenceNumber LIKE 'DLV-FEE-WO-%')
                    AND r.receiptStatus = 'COMPLETED'
                    AND r.receiptApprovalStatus = 'APPROVED'
                ), 0)`,
                sql`NOT EXISTS (
                  SELECT 1 FROM deliveryConsignments dc
                  WHERE dc.invoiceId = ${invoices.id}
                    AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
                )`,
              ),
              and(
                eq(invoices.status, "PAID"),
                sql`EXISTS (
                  SELECT 1 FROM fulfillmentCharges fc
                  WHERE fc.invoiceId = ${invoices.id}
                    AND fc.status IN ('ACTIVE', 'SETTLED')
                    AND CAST(fc.amount AS DECIMAL(15,2)) - CAST(COALESCE(fc.refundedAmount, 0) AS DECIMAL(15,2)) > COALESCE((
                      SELECT SUM(CAST(fcp.amount AS DECIMAL(15,2)))
                      FROM fulfillmentChargePayments fcp
                      WHERE fcp.chargeId = fc.id AND fcp.kind IN ('COLLECTION', 'COURIER_COLLECTION')
                    ), 0)
                )`,
              ),
            ),
            eq(invoices.sourceType, "POS"),
            or(
              eq(shifts.shiftType, "PRINT_SERVICES"),
              and(
                sql`${invoices.shiftId} IS NULL`,
                sql`EXISTS (
                  SELECT 1 FROM invoiceItems ii
                  INNER JOIN productVariants pv ON pv.id = ii.variantId
                  INNER JOIN products p ON p.id = pv.productId
                  WHERE ii.invoiceId = ${invoices.id} AND p.isService = 1
                )`,
              ),
            ),
          ),
        )
        .orderBy(desc(invoices.id))
        .limit(limit);

      if (rows.length === 0) return [];

      const invIds = rows.map((r) => r.id);
      const items = await db
        .select({
          invoiceId: invoiceItems.invoiceId,
          id: invoiceItems.id,
          variantId: invoiceItems.variantId,
          productUnitId: invoiceItems.productUnitId,
          quantity: invoiceItems.quantity,
          unitPrice: invoiceItems.unitPrice,
          discountPercent: invoiceItems.discountPercent,
          total: invoiceItems.total,
          itemNameSnapshot: invoiceItems.itemNameSnapshot,
          recipeSelections: invoiceItems.recipeSelections,
        })
        .from(invoiceItems)
        .where(inArray(invoiceItems.invoiceId, invIds));

      const itemsWithVariant = items.filter(
        (item): item is (typeof items)[number] & { variantId: number } =>
          item.variantId != null,
      );
      const selectionsByItem = await loadLineRecipeSelections(db, itemsWithVariant);
      const itemsByInv = new Map<
        number,
        Array<Omit<(typeof items)[number], "recipeSelections"> & { recipeSelections?: RecipeLineSelectionWithMeta[] }>
      >();
      for (const { recipeSelections: _rawSelections, ...baseItem } of items) {
        const arr = itemsByInv.get(baseItem.invoiceId) ?? [];
        const selections = selectionsByItem.get(Number(baseItem.id));
        arr.push(selections?.length ? { ...baseItem, recipeSelections: selections } : baseItem);
        itemsByInv.set(baseItem.invoiceId, arr);
      }

      const extraChargesByInv = new Map(
        await Promise.all(
          rows.map(async (r) => {
            const extra = await loadInvoiceExtraCharges(db, {
              id: Number(r.id),
              branchId: Number(r.branchId),
              sourceId: r.sourceId,
              correctionOfInvoiceId: r.correctionOfInvoiceId,
            });
            return [r.id, extra] as const;
          }),
        ),
      );

      return rows.map((r) => {
        const extraCharges = extraChargesByInv.get(r.id) ?? null;
        const extraTotalD = extraCharges
          ? round2(
              money(extraCharges.total).minus(
                money(extraCharges.refundedTotal ?? "0"),
              ),
            )
          : money(0);
        const extraPaidD = extraCharges
          ? round2(
              money(
                extraCharges.paidAmount ??
                  extraCharges.payments?.reduce(
                    (s, p) => s.plus(money(p.amount)),
                    money(0),
                  ) ??
                  extraTotalD,
              ),
            )
          : money(0);
        const extraUnpaidD = extraCharges
          ? round2(
              money(
                extraCharges.unpaidAmount ??
                  (extraTotalD.minus(extraPaidD).gt(0)
                    ? extraTotalD.minus(extraPaidD)
                    : money(0)),
              ),
            )
          : money(0);
        const goodsRemD = round2(money(r.total).minus(money(r.paidAmount)));
        const remainingD = round2(
          (goodsRemD.gt(0) ? goodsRemD : money(0)).plus(
            extraUnpaidD.gt(0) ? extraUnpaidD : money(0),
          ),
        );
        return {
          ...r,
          customerDisplayName: r.customerName || r.contactName || "زبون عابر",
          customerDisplayPhone: r.customerPhone || r.contactPhone || "",
          remainingAmount: remainingD.gt(0) ? remainingD.toFixed(2) : "0.00",
          extraTotal: (extraTotalD.gt(0) ? extraTotalD : money(0)).toFixed(2),
          extraPaid: (extraPaidD.gt(0) ? extraPaidD : money(0)).toFixed(2),
          extraUnpaid: (extraUnpaidD.gt(0) ? extraUnpaidD : money(0)).toFixed(2),
          extraCharges,
          lines: itemsByInv.get(r.id) ?? [],
        };
      });
    }),

  /** جلب فاتورة برقمها أو بالباركود للبحث أو التسليم/التعديل السريع (محصور بورديات خدمات الطباعة). */
  getSaleByNumber: posCashierProcedure
    .input(z.object({ orderNumber: z.string().trim().min(1) }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return null;
      const elevated = ctx.user.role === "admin" || ctx.user.isOwner === true;
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر جلب فاتورة خدمات الطباعة",
            why: "حسابك غير مرتبط بفرع مُسنَد",
            doThis: "راجع الإدارة لإسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const branchId = elevated ? null : Number(ctx.user.branchId);
      const raw = input.orderNumber.trim();
      const stripped = raw.replace(/^INV-/i, "");
      const isNumeric = /^\d+$/.test(raw);

      const invSelect = {
        id: invoices.id,
        sourceId: invoices.sourceId,
        correctionOfInvoiceId: invoices.correctionOfInvoiceId,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        total: invoices.total,
        discountAmount: invoices.discountAmount,
        paidAmount: invoices.paidAmount,
        branchId: invoices.branchId,
        shiftId: invoices.shiftId,
        customerId: invoices.customerId,
        contactName: invoices.contactName,
        contactPhone: invoices.contactPhone,
        notes: invoices.notes,
        priceTier: invoices.priceTier,
        createdAt: invoices.createdAt,
        customerName: customers.name,
        customerPhone: sql<string | null>`COALESCE(${customers.phone}, ${customers.whatsapp})`,
      };
      const numberMatch = or(
        eq(invoices.invoiceNumber, raw),
        eq(invoices.invoiceNumber, `INV-${stripped}`),
        eq(invoices.invoiceNumber, stripped),
        isNumeric ? eq(invoices.id, Number(raw)) : sql`0=1`,
      );
      let [inv] = await db
        .select(invSelect)
        .from(invoices)
        .innerJoin(shifts, eq(invoices.shiftId, shifts.id))
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .where(
          and(
            eq(shifts.shiftType, "PRINT_SERVICES"),
            branchId != null ? eq(invoices.branchId, branchId) : sql`1=1`,
            numberMatch,
          ),
        )
        .limit(1);
      if (!inv) {
        [inv] = await db
          .select(invSelect)
          .from(invoices)
          .leftJoin(customers, eq(invoices.customerId, customers.id))
          .where(
            and(
              sql`${invoices.shiftId} IS NULL`,
              eq(invoices.sourceType, "POS"),
              sql`EXISTS (
                SELECT 1 FROM invoiceItems ii
                INNER JOIN productVariants pv ON pv.id = ii.variantId
                INNER JOIN products p ON p.id = pv.productId
                WHERE ii.invoiceId = ${invoices.id} AND p.isService = 1
              )`,
              branchId != null ? eq(invoices.branchId, branchId) : sql`1=1`,
              numberMatch,
            ),
          )
          .limit(1);
      }

      if (!inv) return null;

      const rawLines = await db
        .select({
          id: invoiceItems.id,
          variantId: invoiceItems.variantId,
          productUnitId: invoiceItems.productUnitId,
          quantity: invoiceItems.quantity,
          unitPrice: invoiceItems.unitPrice,
          discountPercent: invoiceItems.discountPercent,
          total: invoiceItems.total,
          itemNameSnapshot: invoiceItems.itemNameSnapshot,
          recipeSelections: invoiceItems.recipeSelections,
        })
        .from(invoiceItems)
        .where(eq(invoiceItems.invoiceId, inv.id));

      const rawLinesWithVariant = rawLines.filter(
        (line): line is (typeof rawLines)[number] & { variantId: number } =>
          line.variantId != null,
      );
      const selectionsByItem = await loadLineRecipeSelections(db, rawLinesWithVariant);
      const lines = rawLines.map(({ recipeSelections: _rawSelections, ...baseLine }) => {
        const selections = selectionsByItem.get(Number(baseLine.id));
        return selections?.length ? { ...baseLine, recipeSelections: selections } : baseLine;
      });

      const extraCharges = await loadInvoiceExtraCharges(db, {
        id: Number(inv.id),
        branchId: Number(inv.branchId),
        sourceId: inv.sourceId,
        correctionOfInvoiceId: inv.correctionOfInvoiceId,
      });
      const extraTotalD = extraCharges
        ? round2(
            money(extraCharges.total).minus(
              money(extraCharges.refundedTotal ?? "0"),
            ),
          )
        : money(0);
      const extraPaidD = extraCharges
        ? round2(
            money(
              extraCharges.paidAmount ??
                extraCharges.payments?.reduce(
                  (s, p) => s.plus(money(p.amount)),
                  money(0),
                ) ??
                extraTotalD,
            ),
          )
        : money(0);
      const extraUnpaidD = extraCharges
        ? round2(
            money(
              extraCharges.unpaidAmount ??
                (extraTotalD.minus(extraPaidD).gt(0)
                  ? extraTotalD.minus(extraPaidD)
                  : money(0)),
            ),
          )
        : money(0);
      const goodsRemD = round2(money(inv.total).minus(money(inv.paidAmount)));
      const remainingD = round2(
        (goodsRemD.gt(0) ? goodsRemD : money(0)).plus(
          extraUnpaidD.gt(0) ? extraUnpaidD : money(0),
        ),
      );

      return {
        ...inv,
        customerDisplayName: inv.customerName || inv.contactName || "زبون عابر",
        customerDisplayPhone: inv.customerPhone || inv.contactPhone || "",
        remainingAmount: remainingD.gt(0) ? remainingD.toFixed(2) : "0.00",
        extraTotal: (extraTotalD.gt(0) ? extraTotalD : money(0)).toFixed(2),
        extraPaid: (extraPaidD.gt(0) ? extraPaidD : money(0)).toFixed(2),
        extraUnpaid: (extraUnpaidD.gt(0) ? extraUnpaidD : money(0)).toFixed(2),
        extraCharges,
        lines,
      };
    }),

  /** إلغاء فاتورة محجوزة/معلقة: إرجاع المخزون ورد العربون إن وُجد بسند صرف رسمي من الدرج. */
  cancelHeldSale: returnsProcedure
    .input(z.object({
      invoiceId: z.number().int().positive(),
      reason: z.string().trim().min(3, "اكتب سبب الإلغاء").max(500),
      cancelRefundMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "MIXED"]).optional(),
      refundPaymentMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "MIXED"]).optional(),
      reference: z.string().trim().min(1).max(100).optional(),
      clientRequestId: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء الفاتورة",
            why: "لا يوجد فرع مُسنَد لحساب الكاشير الحالي",
            doThis: "تأكّد من تسجيل الدخول بحساب كاشير مرتبط بفرع",
          }),
        });
      }
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير مهيأة" });

      const [inv] = await db.select().from(invoices).where(eq(invoices.id, input.invoiceId)).limit(1);
      if (!inv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر العثور على الفاتورة",
            why: "معرّف الفاتورة المطلوب إلغاؤها غير موجود",
            doThis: "تحقّق من صحة رقم الفاتورة أو امسح الباركود مجدداً",
          }),
        });
      }
      if (!elevated && Number(inv.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء الفاتورة",
            why: "الفاتورة تتبع فرعاً آخر لا يطابق فرعك الحالي",
            doThis: "سجّل الدخول إلى الفرع المعني لإلغاء الفاتورة",
          }),
        });
      }
      if (isDeadInvoice(inv.status) || inv.status === "RETURNED") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
            why:
              inv.status === "RETURNED"
                ? "الفاتورة مُرتجَعة بالكامل — لا يمكن إلغاؤها"
                : `الفاتورة بحالة (${inv.status}) ولا يمكن إلغاؤها`,
            doThis: "راجع سجل المبيعات أو المرتجعات للتحقق من حالة الفاتورة",
          }),
        });
      }
      if (money(inv.returnedTotal ?? "0").gt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
            why: `الفاتورة لها حركات مرتجعات سابقة بقيمة (${money(inv.returnedTotal ?? "0").toFixed(2)} د.ع)`,
            doThis: "لا يمكن إلغاء فاتورة لها مرتجعات سابقة من شاشة الكاشير؛ راجع الإدارة المالية",
          }),
        });
      }
      if (inv.status !== "PENDING" && inv.status !== "PARTIALLY_PAID") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إلغاء الفاتورة من شاشة الكاشير",
            why: "الإلغاء السريع محصور بالطلبات المحجوزة والمعلقة غير المكتملة",
            doThis: "استخدم شاشة المرتجعات لمعالجة الفواتير المسددة بالكامل",
          }),
        });
      }
      const [origShift] =
        inv.shiftId != null
          ? await db
              .select({ shiftType: shifts.shiftType })
              .from(shifts)
              .where(eq(shifts.id, Number(inv.shiftId)))
              .limit(1)
          : [];
      let isShiftlessPrintService = false;
      if (inv.shiftId == null && inv.sourceType === "POS") {
        const svcRes = await db.execute(sql`
          SELECT 1 AS hit FROM invoiceItems ii
          INNER JOIN productVariants pv ON pv.id = ii.variantId
          INNER JOIN products p ON p.id = pv.productId
          WHERE ii.invoiceId = ${inv.id} AND p.isService = 1
          LIMIT 1
        `);
        const svcRows = (((svcRes as unknown as [unknown[]])[0] ?? svcRes) as unknown[]) ?? [];
        isShiftlessPrintService = svcRows.length > 0;
      }
      if (inv.sourceType !== "POS" || (origShift?.shiftType !== "PRINT_SERVICES" && !isShiftlessPrintService)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء الفاتورة من شاشة خدمات الطباعة",
            why: "هذه الفاتورة لا تنتمي إلى قناة خدمات الطباعة (PRINT_SERVICES)",
            doThis: "عالج الفاتورة من شاشة الفواتير أو القناة التي أصدرتها",
          }),
        });
      }

      const effectiveBranchId = Number(inv.branchId);
      const actor = {
        userId: ctx.user.id,
        branchId: effectiveBranchId,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      };

      const requestedCancelMethod = input.refundPaymentMethod ?? input.cancelRefundMethod;
      const defaultInvMethod: "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET" | "MIXED" =
        inv.paymentMethod === "MIXED" ||
        inv.paymentMethod === "CARD" ||
        inv.paymentMethod === "CHECK" ||
        inv.paymentMethod === "TRANSFER" ||
        inv.paymentMethod === "WALLET"
          ? inv.paymentMethod
          : "CASH";
      const effectiveCancelMethod =
        requestedCancelMethod == null
          ? defaultInvMethod
          : inv.paymentMethod === "MIXED" && requestedCancelMethod === "CASH"
            ? "MIXED"
            : requestedCancelMethod;

      const cancelPayload = {
        invoiceId: input.invoiceId,
        refundPaymentMethod: effectiveCancelMethod,
        reference: input.reference ?? null,
        reason: input.reason,
        clientRequestId: input.clientRequestId,
      };
      try {
        const res = await cancelSale(
          { ...cancelPayload, enforceOperationalDecision: true },
          actor,
        );

        await logAudit(ctx, {
          action: "printPos.cancelHeldSale",
          entityType: "invoice",
          entityId: input.invoiceId,
          newValue: { refundAmount: res.refundAmount, reason: input.reason },
        });

        publishRealtimeEvent(
          REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
          {
            heldOrderId: input.invoiceId,
            branchId: effectiveBranchId,
            action: "RELEASED",
            lockedByUserId: null,
          },
          {
            branchId: effectiveBranchId,
          },
        );

        return { ...res, approvalRequired: false as const, requestId: null as number | null };
      } catch (error) {
        if (!(error instanceof OperationalApprovalRequiredError)) throw error;
        const controlReq = await requestSalesControl(
          {
            requestKey: input.clientRequestId ?? randomUUID(),
            invoiceId: input.invoiceId,
            requestType: "SALES_CANCEL",
            reason: input.reason,
            payload: {
              refundPaymentMethod: effectiveCancelMethod,
              reference: input.reference ?? null,
            },
          },
          actor,
        );
        await logAudit(ctx, {
          action: "printPos.cancelHeldSale.request",
          entityType: "invoice",
          entityId: input.invoiceId,
          newValue: {
            requestId: controlReq.id,
            reason: input.reason,
            decision: error.decision,
          },
        });
        return {
          approvalRequired: true as const,
          requestId: Number(controlReq.id),
          invoiceId: input.invoiceId,
          invoiceNumber: inv.invoiceNumber,
          cancelledAt: new Date(),
          refundAmount: "0.00",
          refundVoucherNumber: null,
          pendingRefundAmount: "0.00",
          idempotentReplay: false,
        };
      }
    }),

  /** تعديل فاتورة محجوزة/معلقة: عكس الأصل، ترحيل العربون سلفاً، إصدار فاتورة جديدة معتمدة (SUPERSEDED). */
  correctHeldSale: posCashierProcedure
    .input(z.object({
      originalInvoiceId: z.number().int().positive(),
      customerId: z.number().int().positive().nullish(),
      contactName: z.string().trim().max(255).nullish(),
      contactPhone: z.string().trim().max(32).nullish(),
      priceTier: tier.nullish(),
      lines: z.array(lineSchema).min(1),
      invoiceDiscount: nonNegMoneyString.optional(),
      notes: z.string().max(5000).nullish(),
      reason: z.string().trim().min(3, "اكتب سبب التعديل").max(500),
      additionalPayment: z.object({
        amount: positiveMoneyString,
        method: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"]),
        reference: z.string().trim().min(1).max(100).nullish(),
        shiftId: z.number().int().positive().nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
      }).nullish(),
      overpayHandling: z.enum(["CREDIT", "CASH_REFUND"]).optional(),
      overpayRefundShiftId: z.number().int().positive().nullish(),
      priorPaymentReceivedAmount: nonNegMoneyString.nullish(),
      clientRequestId: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تعديل الفاتورة",
            why: "لا يوجد فرع مُسنَد لحساب الكاشير الحالي",
            doThis: "تأكّد من تسجيل الدخول بحساب كاشير مرتبط بفرع",
          }),
        });
      }
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير مهيأة" });

      const [inv] = await db.select().from(invoices).where(eq(invoices.id, input.originalInvoiceId)).limit(1);
      if (!inv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر العثور على الفاتورة الأصلية",
            why: "معرّف الفاتورة المطلوب تعديلها غير موجود",
            doThis: "تحقّق من رقم الفاتورة وحاول مجدداً",
          }),
        });
      }
      if (!elevated && Number(inv.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تعديل الفاتورة",
            why: "الفاتورة تتبع فرعاً آخر لا يطابق فرعك الحالي",
            doThis: "سجّل الدخول إلى الفرع المعني لتعديل الفاتورة",
          }),
        });
      }
      if (inv.status !== "PENDING" && inv.status !== "PARTIALLY_PAID") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر التعديل المباشر للفاتورة",
            why: "التعديل السريع في كاشير الطباعة محصور بالطلبات المحجوزة والمعلقة",
            doThis: "الفواتير المسددة بالكامل تخضع للتعديل أو المرتجع من شاشة الفواتير",
          }),
        });
      }
      const [origShift] =
        inv.shiftId != null
          ? await db
              .select({ shiftType: shifts.shiftType })
              .from(shifts)
              .where(eq(shifts.id, Number(inv.shiftId)))
              .limit(1)
          : [];
      let isShiftlessPrintService = false;
      if (inv.shiftId == null && inv.sourceType === "POS") {
        const svcRes = await db.execute(sql`
          SELECT 1 AS hit FROM invoiceItems ii
          INNER JOIN productVariants pv ON pv.id = ii.variantId
          INNER JOIN products p ON p.id = pv.productId
          WHERE ii.invoiceId = ${inv.id} AND p.isService = 1
          LIMIT 1
        `);
        const svcRows = (((svcRes as unknown as [unknown[]])[0] ?? svcRes) as unknown[]) ?? [];
        isShiftlessPrintService = svcRows.length > 0;
      }
      if (inv.sourceType !== "POS" || (origShift?.shiftType !== "PRINT_SERVICES" && !isShiftlessPrintService)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تعديل الفاتورة من شاشة خدمات الطباعة",
            why: "هذه الفاتورة لا تنتمي إلى قناة خدمات الطباعة (PRINT_SERVICES)",
            doThis: "عالج الفاتورة من شاشة الفواتير أو القناة التي أصدرتها",
          }),
        });
      }

      const effectiveBranchId = Number(inv.branchId);
      const actor = {
        userId: ctx.user.id,
        branchId: effectiveBranchId,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner === true,
      };
      const correctionPayload = {
        customerId: input.customerId ?? inv.customerId ?? undefined,
        contactName: input.contactName ?? inv.contactName ?? undefined,
        contactPhone: input.contactPhone ?? inv.contactPhone ?? undefined,
        priceTier: input.priceTier ?? (inv.priceTier as "RETAIL" | "WHOLESALE" | "GOVERNMENT") ?? "RETAIL",
        lines: input.lines.map((l) => ({
          variantId: l.variantId,
          productUnitId: l.productUnitId,
          quantity: l.quantity,
          unitPriceOverride: l.unitPriceOverride,
          ...(l.discountPercent != null ? { discountPercent: l.discountPercent } : {}),
          ...(l.recipeSelections?.length ? { recipeSelections: l.recipeSelections } : {}),
        })),
        invoiceDiscount: input.invoiceDiscount ?? undefined,
        notes: [input.reason ? `[سبب التعديل: ${input.reason}]` : null, input.notes?.trim() ?? inv.notes ?? null].filter(Boolean).join(" - ") || undefined,
        additionalPayment: input.additionalPayment,
        overpayHandling: input.overpayHandling,
        overpayRefundShiftId: input.overpayRefundShiftId ?? undefined,
        ...(input.priorPaymentReceivedAmount !== undefined
          ? { priorPaymentReceivedAmount: input.priorPaymentReceivedAmount }
          : {}),
      };

      try {
        const res = await correctSale(
          {
            originalInvoiceId: input.originalInvoiceId,
            ...correctionPayload,
            clientRequestId: input.clientRequestId,
            enforceOperationalDecision: true,
          },
          actor,
        );

        await logAudit(ctx, {
          action: "printPos.correctHeldSale",
          entityType: "invoice",
          entityId: input.originalInvoiceId,
          newValue: { correctedInvoiceId: res.correctedInvoiceId, correctedInvoiceNumber: res.correctedInvoiceNumber, reason: input.reason },
        });

        publishRealtimeEvent(
          REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
          {
            heldOrderId: input.originalInvoiceId,
            branchId: effectiveBranchId,
            action: "RESUMED",
            lockedByUserId: null,
          },
          {
            branchId: effectiveBranchId,
          },
        );

        return { ...res, approvalRequired: false as const, requestId: null as number | null };
      } catch (error) {
        if (!(error instanceof OperationalApprovalRequiredError)) throw error;
        const controlReq = await requestSalesControl(
          {
            requestKey: input.clientRequestId ?? randomUUID(),
            invoiceId: input.originalInvoiceId,
            requestType: "SALES_REISSUE",
            reason: input.reason,
            payload: correctionPayload,
          },
          actor,
        );
        await logAudit(ctx, {
          action: "printPos.correctHeldSale.request",
          entityType: "invoice",
          entityId: input.originalInvoiceId,
          newValue: {
            requestId: controlReq.id,
            reason: input.reason,
            decision: error.decision,
          },
        });
        publishRealtimeEvent(
          REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
          {
            heldOrderId: input.originalInvoiceId,
            branchId: effectiveBranchId,
            action: "RELEASED",
            lockedByUserId: null,
          },
          {
            branchId: effectiveBranchId,
          },
        );
        return {
          approvalRequired: true as const,
          requestId: Number(controlReq.id),
          originalInvoiceId: input.originalInvoiceId,
          correctedInvoiceId: 0,
          correctedInvoiceNumber: inv.invoiceNumber,
          total: String(inv.total),
          overpay: "0.00",
          idempotentReplay: false,
        };
      }
    }),
});
