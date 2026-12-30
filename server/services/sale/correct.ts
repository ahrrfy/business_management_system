import { autoSettleCustomerAccountTx } from "../reconciliation/autoSettlementService";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  customerReceiptAllocatedAmountTx,
  loadHistoricalCreditAllocatedForInvoiceTx,
  transferCustomerReceiptAllocationsTx,
  transferHistoricalCreditAllocationOnCorrectionTx,
} from "../customerReceiptSettlement";
import { loadCustomerReceiptInvoicePayments, loadCustomerReceiptAllocationSources } from "../customerReceiptProjection";
import { withSupplierBookVoucherTx } from "../voucher/supplierSettlement";
// تصحيح فاتورة بيع مُثبَّتة (0168) — «عكسٌ كامل + إعادة إصدار» ذرّياً.
//
// الوثيقة الحاكمة: docs/invoice-correction-design-2026-08-10.md (مُعتمَدةٌ بقرارات المالك §١٠).
// المبدأ: الفاتورة المُثبَّتة لا تُعدَّل حرّاً (تحرّك الدفتر/المخزون/الذمم). «تصحيحها» =
//   ① عكسها كاملاً بمنطق المرتجع المُختبَر (returnSaleInTx، بلا ردٍّ نقديّ) ⇒ يُعكَس
//      الدفتر/COGS/المخزون/الأمانة/تقريب IQD، وترجع الذمّة كاملةً (−الإجمالي).
//   ② تصحيح الذمّة: نُعيد المدفوع (+paid) لأنّه لا يُردّ بل يُنقَل للفاتورة الجديدة ⇒ صافي عكس
//      الذمّة = −(الإجمالي − المدفوع)، مطابقٌ لإزالة مساهمة الأصل في AR.
//   ③ فصل إيصالات القبض عن الأصل (invoiceId ← NULL) ثم إعادة ختمها بالفاتورة الجديدة عبر
//      preCollected.receiptIds (append-only، لا إيصالٌ ثانٍ ولا نقدٌ جديد يدخل الدرج).
//   ④ إعادة الترحيل بالبيانات المصحّحة عبر createSaleInTx (كل حرّاسه: تسعير/ائتمان/تحت التكلفة/
//      مخزون) ⇒ فاتورةٌ جديدة، والأصل يصير SUPERSEDED مربوطاً بها.
//   ⑤ الفرق الزائد (overpay: المصحّح < المقبوض) هجينٌ بقرار الموظّف: رصيد دائن للعميل، أو استرداد
//      نقديّ من الدرج (قرار المالك §١٠). النقص (المصحّح > المقبوض) يُحصَّل الآن بـadditionalPayment.
//
// العمولة/التقارير تُشتقّ من الدفتر لا من حالة الفاتورة (commissions/base.ts:17-18) ⇒ تتعافى
// ذاتياً: قيود RETURN تعكس استحقاق الأصل، وقيد SALE الجديد يثبّت المصحّح.
//
// v1 (مؤجَّلٌ صريحاً، يُرفَض بأمان): المُرتجَعة (كلياً/جزئياً)، منشأ WORKORDER، الرقمية، التوصيل النشط.
import { TRPCError } from "@trpc/server";
import { assertNoActiveAftercareForInvoiceTx } from "../fulfillment/aftercareSources";
import { appErrorMessage } from "@shared/errors";
import { resolvePermissions, type PermissionMap, type RoleKey } from "@shared/permissions";
import { evaluateRefundOperationalDecision, OperationalApprovalRequiredError } from "@shared/operationalDecision";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  accountingEntries,
  deliveryConsignments,
  digitalSaleDetails,
  externalPaymentAttempts,
  invoiceItems,
  invoiceItemBundleComponents,
  invoiceItemServiceMaterials,
  invoices,
  onlineOrders,
  products,
  productVariants,
  promotions,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import type { CheckoutServiceCharge } from "../../../shared/checkoutCharges";
import { createPostingIntent, creditLine, debitLine, signedPostingLines,
} from "../accounting/postingEngine";
import { chargeRemaining, createCheckoutServicesInTx } from "../fulfillment/charges";
import { assertCashOutAvailable, computeDrawerCashBalance, lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { assertOperationAuthorityTx } from "../authorization/operationAuthority";
import { findIdempotentRefId, recordIdempotencyKey } from "../idempotency";
import { adjustCustomerBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { returnSaleInTx } from "../returnService";
import { verifiedLedgerFeeDue } from "../delivery/fees";
import { lockEconomicInventoryScope, readEconomicVariant } from "../inventory/economicOwnership";
import { getBundleDefinitions, bundleDefinitionsFingerprint } from "../bundleService";
import { discoverServiceRecipeDefinitions, serviceRecipeDefinitionsFingerprint } from "../serviceRecipeConsumption";
import { reverseOnlineOrderLoyaltyPoints } from "../storeAdmin/loyaltyService";
import { openShiftIdTx, resolveBranchCashShiftTx } from "../shiftService";
import { loadRefundCaps } from "../returns/refundCaps";
import { type Actor } from "../tx";
import { extractInsertId } from "../../lib/insertId";
import { createSaleInTx } from "./create";
import { inheritAttributionsForCorrection } from "../commissions/attribution";
import { userNameSnapshot } from "../userSnapshot";
import { mixedAwarePaymentMethod, type PaymentSettlementLegInput } from "./payment";
import type { PriceTier } from "../pricing";
import type { SaleLineInput } from "./types";
import { assertInboundPaymentMethodEnabled } from "../inboundPaymentPolicy";
import { assertInvoiceReversalDeliverySafeTx } from "./invoiceCancellationGuard";
import { invoiceDeliveryAmendmentTx, rebindCorrectedInvoiceDeliveryTx, reverseInvoiceDeliveryExcessTx } from "../delivery/invoiceAmendment";
import { reverseAutoOffsetShopDeliveryFeeTx } from "../delivery/shopFeeAutoOffset";
import {
  assertExternalPaymentReplay,
  consumeConfirmedExternalPaymentAttemptTx,
  lockConfirmedExternalPaymentAttempt,
  type LockedExternalPaymentAttempt,
} from "../posExternalPayment";
import { assertNoActiveInstallmentPlanAfterInvoiceLockTx } from "../installment/guards";
import { assertPeriodOpen } from "../periodLockService";
import type { Tx } from "../../db";
import { assertLockedInvoiceControlSnapshotTx, type InvoiceControlSnapshot } from "./controlSnapshot";
import {
  allocateCorrectionRefunds,
  lockPriorPaymentShiftsTx,
  postReRecordedPaymentsTx,
  settlePriorPaymentsTx,
  type SettlementResult,
  type ShiftSettlementEffect,
} from "./correctionReceiptSettlement";

type CorrectionPayMethod = "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET";

export interface CorrectSaleInput {
  originalInvoiceId: number;
  // ── البيانات المصحّحة (نفس عقد البيع، الحقول القابلة للتصحيح فقط) ──
  customerId?: number | null;
  salesRepId?: number | null;
  contactName?: string | null;
  contactPhone?: string | null;
  priceTier?: PriceTier | null;
  lines: SaleLineInput[];
  invoiceDiscount?: string | null;
  deliveryFee?: string | null;
  deliveryFree?: boolean;
  deliveryWaivedAmount?: string | null;
  taxRatePercent?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  /** دفعةٌ إضافية تُحصَّل الآن حين يزيد المصحّح على المقبوض سلفاً (نقص). */
  additionalPayment?: { amount: string; method: CorrectionPayMethod; reference?: string | null;
    shiftId?: number | null;
    externalPaymentAttemptId?: number | null;
    externalPaymentDeviceId?: string | null;
  } | null;
  /** اختياري (LM-01): الإبقاء على النقد المقبوض فعلياً بيد المندوب كعهدة وقيد الفرق رصيداً للعميل بدلاً من تخفيض عهدة المندوب غير المورّدة. */
  retainCourierPhysicalCustody?: boolean;
  /** دفعات إضافية مقسّمة (CASH / CARD / SPLIT) لتحصيل فرق التصحيح. */
  additionalPayments?: Array<PaymentSettlementLegInput & { shiftId?: number | null }> | null;
  /** أجور خدمات إضافية جديدة تُقيَّد على الفاتورة البديلة عند الاستبدال/التصحيح. */
  extraCharges?: CheckoutServiceCharge[] | null;
  /**
   * كم استُلم **فعلاً** من المقبوض المسجَّل على الأصل (قرار المالك ٣/١٠/٢٦). غيابه = كله استُلم
   * (السلوك السابق). أقلّ من المسجَّل ⇒ الفرق يُعكَس من الوردية الأصلية (مفتوحة أو مغلقة) لأنّه
   * سُجِّل خطأً ولم يدخل الدرج. انظر correctionReceiptSettlement.ts.
   */
  priorPaymentReceivedAmount?: string | null;
  /** معالجة الفرق الزائد (المصحّح < المقبوض) — قرار الموظّف الهجين (§١٠). */
  overpayHandling?: "CREDIT" | "CASH_REFUND";
  /** درج الاسترداد النقديّ للفرق الزائد عند تعدّد الدرج المفتوح. */
  overpayRefundShiftId?: number | null;
  /** تجاوز حدّ الائتمان إن أنشأ التصحيح تعرّضاً آجلاً (يمرّره الراوتر بعد التحقّق). */
  creditApproved?: boolean;
  creditApprovalId?: number;
  managerOverrideByUserId?: number;
  /** موافقة على بيعٍ تحت التكلفة في السطور المصحّحة (يضبطها الراوتر). */
  priceOverrideApproved?: boolean;
  clientRequestId?: string | null;
  /** لقطة طلب التحكم؛ لا تُقبل من الراوتر العام وتُطابَق بعد قفل الأصل. */
  controlExpectedSnapshot?: InvoiceControlSnapshot | null;
  /** Server-only: enforce current cashier authority, refund limits and own drawer. */
  enforceOperationalDecision?: boolean;
  /** Server-only: verified salesControlRequests requester whose confirmed card attempt is consumed on approval. */
  authorizedExternalPaymentOwnerUserId?: number | null;
}

export interface CorrectSaleResult {
  originalInvoiceId: number;
  correctedInvoiceId: number;
  correctedInvoiceNumber: string;
  total: string;
  /** الفرق الزائد المُعالَج (رصيد/استرداد) — صفر إن لم يكن. */
  overpay: string;
  overpayHandled?: "CREDIT" | "CASH_REFUND";
  /** أثر تسوية مقبوضات الأصل حين تغيّر العميل أو لم يُستلم المسجَّل كاملاً. */
  settlement?: {
    mode: "REASSIGN";
    carriedAmount: string;
    notReceivedAmount: string;
    reversedReceiptIds: number[];
    compensatingReceiptIds: number[];
    reRecordedReceiptIds: number[];
    shiftEffects: ShiftSettlementEffect[];
  };
  idempotentReplay?: boolean;
}

export async function correctSale(input: CorrectSaleInput, actor: Actor & { role?: string },
): Promise<CorrectSaleResult> {
  return withSupplierBookVoucherTx(async tx => (await customerReceiptAllocatedAmountTx(tx, input.originalInvoiceId)).gt(0), tx => correctSaleInTx(tx, input, actor));
}

/** جسم إعادة الإصدار/الاستبدال داخل معاملة قائمة لضمان ذرية الاعتماد مع سجل التحكم. */
export async function correctSaleInTx(
  tx: Tx,
  input: CorrectSaleInput,
  actor: Actor & { role?: string },
): Promise<CorrectSaleResult> {
  const rawAdditionalInputLegs: Array<{
    amount: string;
    method: CorrectionPayMethod;
    reference?: string | null;
    shiftId?: number | null;
    externalPaymentAttemptId?: number | null;
    externalPaymentDeviceId?: string | null;
  }> = input.additionalPayments?.length
    ? input.additionalPayments.map((leg) => ({
        amount: leg.amount,
        method: leg.method as CorrectionPayMethod,
        reference: leg.reference ?? null,
        shiftId: leg.shiftId ?? input.additionalPayment?.shiftId ?? null,
        externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
        externalPaymentDeviceId: leg.externalPaymentDeviceId ?? null,
      }))
    : input.additionalPayment
      ? [input.additionalPayment]
      : [];
  const additionalLegs = rawAdditionalInputLegs.filter((leg) =>
    round2(money(leg.amount)).gt(0),
  );
  if (rawAdditionalInputLegs.length > 0 && additionalLegs.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الدفعة الإضافية يجب أن يكون أكبر من صفر",
        why: "أُرسلت دفعة تحصيل فرق تصحيح بقيمة صفرية",
        doThis: "أدخل مبلغ الفرق الفعلي المراد قبضه أو اترك الدفعة الإضافية فارغة إن كان الفرق آجلاً",
      }),
    });
  }
  const seenAdditionalAttemptIds = new Set<number>();
  for (const leg of additionalLegs) {
    assertInboundPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH") {
      if (
        leg.externalPaymentAttemptId != null ||
        leg.externalPaymentDeviceId?.trim()
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
        });
      }
    } else if (
      !leg.externalPaymentAttemptId ||
      !leg.externalPaymentDeviceId?.trim()
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أكّد الدفع الخارجي قبل تحصيل فرق التصحيح",
      });
    } else {
      const attId = Number(leg.externalPaymentAttemptId);
      if (seenAdditionalAttemptIds.has(attId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "لا يمكن استعمال محاولة دفع خارجية واحدة لأكثر من دفعة",
        });
      }
      seenAdditionalAttemptIds.add(attId);
    }
  }
  if (additionalLegs.length > 0 && input.overpayHandling) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تنفيذ تعديل الفاتورة",
        why: "الطلب جمع بين تحصيل فرق إضافي ومعالجة مبلغ زائد",
        doThis: "حدّث المقارنة واختر معالجة واحدة مطابقة للفرق النهائي",
      }),
    });
  }

  const currentOperationalAuthority = input.enforceOperationalDecision
    ? await loadCurrentOperationalAuthorityTx(tx, actor.userId)
    : null;
  if (currentOperationalAuthority) {
    if (
      currentOperationalAuthority.role !== actor.role ||
      (
        currentOperationalAuthority.role !== "admin" &&
        !currentOperationalAuthority.isOwner &&
        Number(currentOperationalAuthority.branchId) !== Number(actor.branchId)
      )
    ) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذر تثبيت تفويض تعديل الفاتورة", why: "تغير دور الحساب أو فرعه أثناء التنفيذ",
        doThis: "حدث الصفحة وأعد التعديل بصلاحيات الحساب الحالية",
      }) });
    }
    await assertOperationAuthorityTx(tx, actor, "sales.reissue", (current) => {
      const permissions = resolvePermissions(current.role as RoleKey, current.permissionsOverride as PermissionMap | null);
      return current.isOwner === true || current.role === "admin" || (
        (permissions.products === "READ" || permissions.products === "FULL" || permissions.pos === "FULL") &&
        (permissions.sales === "FULL" || permissions.workorders === "FULL" || permissions.pos === "FULL")
      );
    });
  }

    // ── ٠) idempotency: إعادة التشغيل بنفس المفتاح تُعيد التصحيح الأوّل (refId = الفاتورة الجديدة) ──
    if (input.clientRequestId) {
      const existingNewId = await findIdempotentRefId(tx, "sale.correct", input.clientRequestId,
      );
      if (existingNewId != null) {
        const nrow = (await tx
          .select({ id: invoices.id, number: invoices.invoiceNumber, total: invoices.total,
              branchId: invoices.branchId,
              correctionOf: invoices.correctionOfInvoiceId,
            })
          .from(invoices).where(eq(invoices.id, Number(existingNewId))).limit(1))[0];
        if (!nrow) throw new TRPCError({ code: "CONFLICT", message: "تعارض idempotency: تصحيحٌ مُسجَّلٌ بلا فاتورة",
          });
        if (Number(nrow.correctionOf) !== Number(input.originalInvoiceId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "تعارض idempotency: المفتاح يخص تصحيح فاتورة أخرى",
          });
        }
        const linkedExternalAttempt = (
          await tx
            .select({ id: externalPaymentAttempts.id })
            .from(externalPaymentAttempts)
            .where(
              and(
                eq(externalPaymentAttempts.invoiceId, Number(nrow.id)),
                eq(externalPaymentAttempts.channel, "SALES_COLLECTION"),
              ),
            )
            .limit(1)
        )[0];
        const replayNonCashLegs = additionalLegs.filter(
          (leg) => leg.method !== "CASH",
        );
        if (linkedExternalAttempt && replayNonCashLegs.length === 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "تعارض idempotency: التصحيح الأصلي قبض فرقاً غير نقدي بمحاولة مؤكدة",
          });
        }
        for (const leg of replayNonCashLegs) {
          await assertExternalPaymentReplay(
            tx,
            Number(nrow.id),
            {
              branchId: Number(nrow.branchId),
              channel: "SALES_COLLECTION",
              method: leg.method as Exclude<CorrectionPayMethod, "CASH">,
              amount: leg.amount,
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId,
              authorizedAttemptOwnerUserId:
                input.authorizedExternalPaymentOwnerUserId,
            },
            actor,
          );
        }
        return {
          originalInvoiceId: Number(nrow.correctionOf ?? input.originalInvoiceId,
          ),
          correctedInvoiceId: Number(nrow.id),
          correctedInvoiceNumber: nrow.number,
          total: nrow.total,
          overpay: "0.00",
          idempotentReplay: true,
        };
      }
    }

    // ── ٠.٥) قفل درج الاسترداد **قبل** قفل الفاتورة ──
    //    ترتيب القفل الحاكم في كل مسارات المال: المصدر (الدرج) ← الطرف ← المستند. `returnSaleInTx`
    //    يقفل الدرج أولاً؛ فلو أخّرناه هنا إلى ما بعد قفل الفاتورة لتعاكس المسارانِ على نفس الدرج
    //    والفاتورة ⇒ deadlock. يُقفَل فقط لطلب CASH_REFUND صريح: المساواة في الإجمالي لا
    //    تحتاج درجاً، والزبون العابر الذي لم يحدد المخرج يُرفض لاحقاً ذرّياً إن ظهر فائض.
    const invPreview = (
      await tx.select({ branchId: invoices.branchId, shiftId: invoices.shiftId,
          customerId: invoices.customerId, paidAmount: invoices.paidAmount, shiftType: shifts.shiftType,
        })
        .from(invoices).leftJoin(shifts, eq(shifts.id, invoices.shiftId))
        .where(eq(invoices.id, input.originalInvoiceId)).limit(1)
    )[0];
    if (!invPreview) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة",
      });
    const isCompanyWideAdmin = actor.role === "admin" || actor.isOwner === true;
    if (
      !isCompanyWideAdmin &&
      (Number(invPreview.branchId) !== Number(actor.branchId) ||
        (currentOperationalAuthority != null && (
          currentOperationalAuthority.branchId == null ||
          Number(invPreview.branchId) !== Number(currentOperationalAuthority.branchId)
        )))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "الفاتورة لا تخصّ فرعك",
      });
    }
    const mayNeedCashRefund = additionalLegs.length === 0
      && input.overpayHandling === "CASH_REFUND";
    let prelockedOverpayShift: { shiftId: number } | null = null;
    let prelockedOverpayAccount: Awaited<ReturnType<typeof lockCashSourceForUpdate>> | null = null;
    if (mayNeedCashRefund) {
      if (currentOperationalAuthority) {
        const shiftId = await openShiftIdTx(tx, actor.userId, Number(invPreview.branchId), invPreview.shiftType ?? "RETAIL");
        if (shiftId != null) {
          const [ownShift] = await tx.select({ userId: shifts.userId, branchId: shifts.branchId, status: shifts.status })
            .from(shifts).where(eq(shifts.id, shiftId)).limit(1);
          if (ownShift?.status === "OPEN" && Number(ownShift.userId) === Number(actor.userId) &&
            Number(ownShift.branchId) === Number(invPreview.branchId)) {
            prelockedOverpayShift = { shiftId };
          }
        }
      } else {
        prelockedOverpayShift = await resolveBranchCashShiftTx(
          tx,
          Number(invPreview.branchId),
          input.overpayRefundShiftId ?? null,
        );
      }
      if (prelockedOverpayShift) {
        prelockedOverpayAccount = await lockCashSourceForUpdate(tx, {
          branchId: Number(invPreview.branchId),
          cashBucket: "DRAWER",
          shiftId: prelockedOverpayShift.shiftId,
        });
      }
    }

    // درج فرق التصحيح يُقفَل قبل جهة التوصيل والفاتورة، ويأتي من الوردية التي حدّدها
    // طالب التعديل. لا نكتب نقداً على وردية الأصل لمجرّد أنها كانت قناة الإصدار.
    let addPayShiftId: number | null = null;
    const cashAdditionalLeg = additionalLegs.find((leg) => leg.method === "CASH");
    if (cashAdditionalLeg) {
      const resolved = await resolveBranchCashShiftTx(
        tx,
        Number(invPreview.branchId),
        cashAdditionalLeg.shiftId ?? input.additionalPayment?.shiftId ?? null,
      );
      addPayShiftId = resolved.shiftId;
    }

    // محاولة القبض غير النقدي مصدرٌ ماليّ أيضاً؛ تُقفل قبل الفاتورة/التوصيل كي لا ينفّذ
    // التصحيح كلّه ثم يكتشف أن المحاولة استهلكها كاتب آخر. الربط النهائي يبقى بعد إنشاء
    // الإيصال وفي المعاملة نفسها عبر consumeConfirmedExternalPaymentAttemptTx.
    const lockedAttemptByLegIndex = new Map<number, LockedExternalPaymentAttempt>();
    const nonCashIndexed = additionalLegs
      .map((leg, idx) => ({ leg, idx }))
      .filter((entry) => entry.leg.method !== "CASH")
      .sort(
        (a, b) =>
          Number(a.leg.externalPaymentAttemptId ?? 0) -
          Number(b.leg.externalPaymentAttemptId ?? 0),
      );
    for (const { leg, idx } of nonCashIndexed) {
      const locked = await lockConfirmedExternalPaymentAttempt(
        tx,
        {
          branchId: Number(invPreview.branchId),
          channel: "SALES_COLLECTION",
          method: leg.method as Exclude<CorrectionPayMethod, "CASH">,
          amount: leg.amount,
          attemptId: leg.externalPaymentAttemptId,
          deviceId: leg.externalPaymentDeviceId,
          authorizedAttemptOwnerUserId:
            input.authorizedExternalPaymentOwnerUserId,
        },
        actor,
      );
      lockedAttemptByLegIndex.set(idx, locked);
    }

    // إن لم يوجد فرق نقدي، احتفظ بقناة الأصل على وردية مفتوحة فقط. يأتي هذا القفل بعد
    // محاولة الدفع الخارجية (نفس ترتيب البيع العادي) وقبل المستند، منعاً لانقلاب الأقفال.
    // الوردية المغلقة حدٌّ محاسبي: ننتقل إلى أحدث وردية مفتوحة من النوع نفسه.
    let channelShiftId: number | null = null;
    if (invPreview.shiftId != null) {
      const sourceShiftQuery = tx
          .select({ id: shifts.id, branchId: shifts.branchId, userId: shifts.userId, status: shifts.status, shiftType: shifts.shiftType })
          .from(shifts)
          .where(eq(shifts.id, Number(invPreview.shiftId)))
          .limit(1);
      // Direct cashier corrections only read the source channel. Locking a peer's
      // historical drawer after our own can invert concurrent cashier lock order.
      const originalShift = (await (currentOperationalAuthority
        ? sourceShiftQuery
        : sourceShiftQuery.for("update")))[0];
      if (originalShift && Number(originalShift.branchId) === Number(invPreview.branchId)) {
        if (addPayShiftId != null) {
          const paymentShift = (
            await tx.select({ shiftType: shifts.shiftType })
              .from(shifts)
              .where(eq(shifts.id, addPayShiftId))
              .limit(1)
          )[0];
          if (paymentShift?.shiftType !== originalShift.shiftType) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر تنفيذ تعديل الفاتورة",
                why: "وردية قبض الفرق لا تطابق قناة وردية الفاتورة الأصلية",
                doThis: `اختر وردية مفتوحة من نوع ${originalShift.shiftType} ثم أعد الاعتماد`,
              }),
            });
          }
        } else if (originalShift.status === "OPEN" && !currentOperationalAuthority) {
          channelShiftId = Number(originalShift.id);
        } else {
          const currentSameChannel = (
            await tx
              .select({ id: shifts.id })
              .from(shifts)
              .where(and(
                eq(shifts.branchId, Number(invPreview.branchId)),
                eq(shifts.shiftType, originalShift.shiftType),
                eq(shifts.status, "OPEN"),
                currentOperationalAuthority ? eq(shifts.userId, actor.userId) : undefined,
              ))
              .orderBy(desc(shifts.id))
              .for("update")
              .limit(1)
          )[0];
          if (!currentSameChannel) {
            if (currentOperationalAuthority) {
              throw new OperationalApprovalRequiredError({
                result: "APPROVAL_REQUIRED",
                reason: "التعديل يحتاج وردية مفتوحة من قناة الأصل تخص منفذ العملية",
                approvalOperation: "salesControl.requestReissue",
              });
            }
            if (
              originalShift.shiftType === "RECEPTION" ||
              originalShift.shiftType === "PRINT_SERVICES"
            )
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: "تعذّر تنفيذ تعديل الفاتورة",
                  why: `وردية الأصل من نوع ${originalShift.shiftType} مغلقة ولا توجد وردية مفتوحة بديلة من النوع نفسه`,
                  doThis: "افتح وردية القناة نفسها ثم أعد اعتماد طلب التعديل؛ لم يتغير المال أو المخزون",
                }),
              });
          }
          channelShiftId = currentSameChannel ? Number(currentSameChannel.id) : null;
        }
      }
    }

    // ورديات مقبوضات الأصل مصدرٌ ماليّ أيضاً حين قد تلزم تسويتها (تغيّر العميل أو مقبوضٌ لم يُستلم):
    // تُقفَل هنا قبل جهة التوصيل والفاتورة، حفاظاً على ترتيب الأقفال المصدر ← المستند.
    const previewOriginalCustomerId = invPreview.customerId != null ? Number(invPreview.customerId) : null;
    const previewTargetCustomerId = input.customerId === undefined
      ? previewOriginalCustomerId
      : input.customerId != null ? Number(input.customerId) : null;
    const previewPaid = round2(money(invPreview.paidAmount ?? "0"));
    const mayNeedSettlement = previewPaid.gt(0) && (
      previewTargetCustomerId !== previewOriginalCustomerId
      || (input.priorPaymentReceivedAmount != null
        && round2(money(input.priorPaymentReceivedAmount)).lt(previewPaid))
    );
    const lockedPriorShiftIds = mayNeedSettlement
      ? await lockPriorPaymentShiftsTx(tx, input.originalInvoiceId)
      : new Set<number>();

    // Preserve delivery history under party→consignment→invoice locks. The
    // composite amendment carries proved collections and adjusts only live COD;
    // returns/write-offs still require their own governed document route.
    await assertInvoiceReversalDeliverySafeTx(tx, {
      invoiceId: input.originalInvoiceId,
      expectedBranchId: Number(invPreview.branchId),
      mode: "CORRECT",
      allowAtomicAmendment: true,
    });

    // ── ١) تحميل الأصل تحت قفل الصفّ + الحرّاس ──
    const inv = (await tx.select().from(invoices).where(eq(invoices.id, input.originalInvoiceId)).for("update").limit(1))[0];
    if (inv) await assertNoActiveAftercareForInvoiceTx(tx, inv.id);
    if (!inv) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة",
      });
    if (Number(inv.branchId) !== Number(invPreview.branchId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر فرع الفاتورة أثناء التصحيح؛ أعد المحاولة",
      });
    }
    await assertLockedInvoiceControlSnapshotTx(tx, inv, input.controlExpectedSnapshot);
    // دفاعٌ إضافي قبل أي نقل للإيصالات أو وسم SUPERSEDED؛ returnSaleInTx يعيد
    // الفحص أيضاً كي تبقى كل مسارات المرتجع محمية من تعديل شهر مقفل.
    await assertPeriodOpen(tx, inv.invoiceDate);
    await assertNoActiveInstallmentPlanAfterInvoiceLockTx(tx, {
      invoiceId: input.originalInvoiceId,
      operationLabel: "تصحيح الفاتورة وإعادة إصدارها",
    });
    if (
      inv.status === "CANCELLED" || inv.status === "RETURNED" || inv.status === "SUPERSEDED") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا تُصحَّح فاتورة ملغاة/مرتجعة/مُستبدَلة سلفاً",
      });
    }
    // عزل الفرع (مرآة returnService): مدير فرعٍ لا يصحّح فاتورة فرعٍ آخر (يمسّ دفتره/درجه).
    if (actor.role !== "admin" && Number(inv.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الفاتورة لا تخصّ فرعك",
      });
    }
    if (inv.sourceType === "WORKORDER") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "فاتورة أمر الشغل تُصحَّح من تدفّق أمر الشغل، لا من هنا (المتغيّر الأساس لم يدخل المخزون فعلاً)",
      });
    }
    if (round2(money(inv.returnedTotal ?? "0")).gt(0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا تُصحَّح فاتورةٌ عليها مرتجعٌ سابق — عالِجها عبر المرتجعات",
      });
    }
    // البطاقات الرقمية: عكسها بقرارٍ إداريّ عبر digitalCards.reversal (الكرت صدر من جهاز المزوّد).
    const digital = await tx.select({ id: digitalSaleDetails.id }).from(digitalSaleDetails).where(eq(digitalSaleDetails.invoiceId, input.originalInvoiceId)).limit(1);
    if (digital.length) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا تُصحَّح فاتورةٌ فيها كروتٌ رقمية — استعمل «عكس بيع الكروت»",
      });
    }

    const originalPaid = round2(money(inv.paidAmount));
    const deliveryAmendment = await invoiceDeliveryAmendmentTx(tx, input.originalInvoiceId);
    const deliveryPaid = deliveryAmendment?.settled ?? money(0);
    // ⭐ قرار المالك (١٧/٨/٢٦): **المقبوض يُنتقل للفاتورة المصحّحة كما هو**.
    //
    // كان هنا حظرٌ شاملٌ لأي فاتورةٍ عليها مقبوضات، بحجّة أنّ «نقل سند قبضٍ مكتمل يعيد كتابة
    // الحقيقة التاريخية للدرج/وسيلة الدفع». وهو حظرٌ أوسع ممّا يبرّره التنفيذ فعلاً: خطوة ④ لا
    // تمسّ الإيصال إلّا في مؤشّره (`invoiceId ← NULL` ثمّ ختمه بالجديدة عبر `preCollected.receiptIds`،
    // و`createSaleInTx` يكتب `.set({ invoiceId })` **وحده** تحت شرط `invoiceId IS NULL`). فالدرج
    // والطريقة والتاريخ والمبلغ تبقى كما هي حرفياً — وهو عين ما قرّره المالك.
    // والخطر الحقيقيّ الذي خشيه الكاتب (تمويلُ `paidAmount` من عربونٍ غير مختومٍ بهذه الفاتورة)
    // يحرسه **حارس النقل الماليّ** أدناه (`detachedSum === originalPaid`) رفضاً نظيفاً قبل أي كتابة.
    //
    // أثرُ الحظر عملياً: **كل** فاتورة استقبالٍ عليها عربون ⇒ لا تُعدَّل أبداً (بلاغ المالك:
    // «لا يمكن التحكم فيها والتعديل عليها»). والفرق الزائد الناتج يُعالَج في خطوة ⑨ أدناه.
    const originalCustomerId = inv.customerId != null ? Number(inv.customerId) : null;

    // ── حارس النقل الماليّ (ذكاءٌ حاكمٌ يمنع الخطأ بالبناء) ──
    //    التصحيح ينقل المقبوض للفاتورة الجديدة عبر إيصالات القبض القابلة للفصل (IN مكتمل، عدا
    //    أمانة أجرة التوصيل). لكن `paidAmount` قد يُموَّل من عربونٍ (orderPayments) إيصالُ أمّه
    //    غير مختومٍ بهذه الفاتورة (عربونٌ متعدّد الأهداف/على أمر شغل/مرتجَع جزئياً — راجع
    //    reception/deposits.ts + returnService.ts). حينها detachedSum < paidAmount، فيُعيد
    //    الترحيلُ تحميلَ الفرق ذمّةً وهميّةً على العميل. الحلّ: لا نُصحّح إن اختلّ المجموع — بل
    //    نوجّه لإلغاءٍ كامل ثمّ إعادة بيع. (المجموع محسوبٌ قبل أيّ تعديل ⇒ رفضٌ فاشلٌ نظيف.)
    // حارس أمانة أجرة التوصيل المعلّقة: لا نُصحّح فاتورة عليها طلب رد أجرة غير نقدي قيد اعتماد المالك.
    const [pendingFeeRefund] = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, input.originalInvoiceId),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          sql`${receipts.internalNote} LIKE '%"kind":"FEE"%'`,
        ),
      )
      .limit(1);
    if (pendingFeeRefund) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تصحيح الفاتورة",
          why: "يوجد طلب رد أمانة أجرة توصيل معلّق بانتظار اعتماد المالك على هذه الفاتورة",
          doThis: "احسم طلب رد الأجرة من شاشة الاعتمادات أولاً ثم أعد تصحيح الفاتورة",
        }),
      });
    }
    const directPayRcpts = await tx.select().from(receipts).where(and(
      eq(receipts.invoiceId, input.originalInvoiceId),
      eq(receipts.direction, "IN"),
      eq(receipts.status, "COMPLETED"),
      eq(receipts.approvalStatus, "APPROVED"),
      sql`NOT EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType IN ('DELIVERY_FEE_HELD', 'DELIVERY_FEE'))`,
      sql`NOT EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
    ),
      ).for("update");
    const allocatedAmount = await customerReceiptAllocatedAmountTx(tx, input.originalInvoiceId);
    const payRcpts = [...directPayRcpts, ...await loadCustomerReceiptAllocationSources(tx, input.originalInvoiceId)];
    // Only native receipt IDs move. A generic source keeps all of its other targets.
    const detachedIds = directPayRcpts.map((r) => Number(r.id));
    const priorRefunds = await tx.select()
      .from(receipts).where(and(
        eq(receipts.invoiceId, input.originalInvoiceId), eq(receipts.direction, "OUT"),
        eq(receipts.status, "COMPLETED"), eq(receipts.approvalStatus, "APPROVED"),
        sql`(${receipts.internalNote} IS NULL OR ${receipts.internalNote} NOT LIKE 'SALE_CORRECTION_REVERSAL:%')`,
        sql`NOT EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId=${receipts.id} AND ae.entryType IN ('DELIVERY_FEE_HELD', 'DELIVERY_FEE'))`,
        sql`NOT EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
      )).for("update");
    const refundAllocation = allocateCorrectionRefunds(
      payRcpts,
      priorRefunds,
      deliveryAmendment?.goodsGrossSettled ?? deliveryAmendment?.grossSettled ?? money(0),
    );
    const priorRefundAmount = refundAllocation.receiptRefundAmount;
    // Historical IN/OUT keep their amounts, shifts and actors. Only their net
    // paid pool is carried; a previous actual refund must never be paid twice.
    const detachedSum = round2(payRcpts.reduce((s, r) => s.plus(money(r.amount)), money(0)).minus(priorRefundAmount));
    const histCreditPaid = await loadHistoricalCreditAllocatedForInvoiceTx(tx, input.originalInvoiceId);
    if (!detachedSum.plus(deliveryPaid).plus(histCreditPaid).equals(originalPaid)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `تعذّر التصحيح: المدفوع المسجَّل (${originalPaid.toFixed(2)}) لا يطابق إيصالات القبض القابلة للنقل (${detachedSum.toFixed(2)}) — قد يكون بعضه من عربونٍ مرتبطٍ بغير هذه الفاتورة. عالِجها بإلغاءٍ كامل ثمّ إعادة بيع.`,
      });
    }
    // Capture the proven remaining rails before reversal/rebinding moves receipts.
    const provenSourceRefundCaps = await loadRefundCaps(tx, input.originalInvoiceId, { lock: true });
    const operationalRefundCaps = currentOperationalAuthority ? provenSourceRefundCaps : null;
    // ⚠️ `undefined` = «الحقل لم يُرسَل ⇒ بلا تغيير»، بخلاف `null` = «أزِل العميل صراحةً».
    //    نُطابق الاشتقاق حرفياً لما تمرّره خطوة ⑦ لإعادة الترحيل.
    const targetCustomerId = input.customerId === undefined
      ? originalCustomerId
      : input.customerId != null ? Number(input.customerId) : null;
    // قرار المالك (٣/١٠/٢٦): لا حظر لتغيير العميل على فاتورةٍ مقبوضة. المقبوض إمّا:
    //   · KEEP — العميل نفسه وكل المسجَّل استُلم ⇒ النقل الحرفيّ للإيصالات كما كان (بلا أثر نقد).
    //   · REASSIGN — تغيّر العميل أو لم يُستلم المسجَّل كاملاً ⇒ عكسٌ بإيصالات تعويضية على الوردية
    //     الأصلية + إعادة قيد المستلَم فعلاً باسم الطرف الجديد (correctionReceiptSettlement.ts).
    const receivedPrior = input.priorPaymentReceivedAmount == null
      ? originalPaid
      : round2(money(input.priorPaymentReceivedAmount));
    if (receivedPrior.lt(deliveryPaid) || receivedPrior.gt(originalPaid)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تنفيذ تعديل الفاتورة",
          why: `المبلغ المستلَم فعلاً (${receivedPrior.toFixed(2)}) خارج المقبوض المسجَّل (${originalPaid.toFixed(2)}) أو أقل من تحصيل التوصيل الموثق (${deliveryPaid.toFixed(2)})`,
          doThis: "حدّث شاشة التعديل ليُعاد احتساب المقبوض ثم أعد الحفظ",
        }),
      });
    }
    const customerChanged = Number(targetCustomerId ?? 0) !== Number(originalCustomerId ?? 0);
    // نقل مقبوضٍ إلى عميلٍ آخر قرارٌ ماليّ لا يُستنتَج من الصمت: المستدعي (الشاشة/الطلب) يجب أن
    // يُعلن المستلَم فعلاً. بلا إعلان يبقى الحظر التاريخيّ — لا نفترض أنّ المال استُلم ولا العكس.
    if (originalPaid.gt(0) && customerChanged && input.priorPaymentReceivedAmount == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يُغيَّر العميل في هذا التصحيح بعد",
          why: "الفاتورة تحمل مقبوضات ولم يُحدَّد كم استُلم منها فعلاً",
          doThis: "افتح التصحيح الكامل من شاشة الفاتورة ليُحدَّد المستلَم فعلاً ثم احفظ",
        }),
      });
    }
    const needsSettlement = detachedSum.gt(0) && (
      customerChanged
      || receivedPrior.minus(deliveryPaid).lt(detachedSum)
    );
    if ((allocatedAmount.gt(0) && needsSettlement) || (customerChanged && histCreditPaid.gt(0))) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر نقل مقبوض الفاتورة إلى حساب آخر", why: "سند القبض موزع على عدة فواتير للعميل الأصلي", doThis: "اعكس سند القبض الأصلي أولاً ثم أعد تخصيص المقبوض لصاحب الحساب الصحيح" }) });
    }
    const originalCharges = await tx
      .select()
      .from(fulfillmentCharges)
      .where(
        and(
          eq(fulfillmentCharges.invoiceId, input.originalInvoiceId),
          inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
        ),
      )
      .for("update");
    const draftCharges = await tx
      .select()
      .from(fulfillmentCharges)
      .where(
        and(
          eq(fulfillmentCharges.invoiceId, input.originalInvoiceId),
          eq(fulfillmentCharges.status, "DRAFT"),
        ),
      )
      .for("update");
    const unboundChargePayRcpts = await tx
      .select({
        receiptId: receipts.id,
        kind: fulfillmentChargePayments.kind,
        amount: fulfillmentChargePayments.amount,
      })
      .from(fulfillmentChargePayments)
      .innerJoin(receipts, eq(fulfillmentChargePayments.receiptId, receipts.id))
      .innerJoin(
        fulfillmentCharges,
        eq(fulfillmentChargePayments.chargeId, fulfillmentCharges.id),
      )
      .where(
        and(
          eq(receipts.invoiceId, input.originalInvoiceId),
          isNull(fulfillmentCharges.invoiceId),
          inArray(fulfillmentChargePayments.kind, ["COLLECTION", "REFUND"]),
        ),
      )
      .for("update");
    const unboundChargeReceiptIds = Array.from(
      new Set(unboundChargePayRcpts.map((r) => Number(r.receiptId))),
    );
    const unboundExtraPaidNet = round2(
      Decimal.max(
        0,
        unboundChargePayRcpts.reduce(
          (sum, r) =>
            r.kind === "COLLECTION"
              ? sum.plus(money(r.amount))
              : sum.minus(money(r.amount)),
          money(0),
        ),
      ),
    );
    const unpaidChargesTotal = round2(
      originalCharges.reduce(
        (sum, row) => sum.plus(money(chargeRemaining(row))),
        money(0),
      ),
    );
    const chargesPaidNet = round2(
      originalCharges
        .reduce(
          (sum, row) =>
            sum.plus(
              Decimal.max(0, money(row.paidAmount).minus(money(row.refundedAmount))),
            ),
          money(0),
        )
        .plus(unboundExtraPaidNet),
    );
    const chargesTotalNet = round2(
      originalCharges
        .reduce(
          (sum, row) =>
            sum.plus(
              Decimal.max(0, money(row.amount).minus(money(row.refundedAmount))),
            ),
          money(0),
        )
        .plus(unboundExtraPaidNet),
    );
    const requestedNewServicesTotal = round2(
      (input.extraCharges ?? []).reduce(
        (sum, svc) => sum.plus(Decimal.max(0, money(svc.amount ?? "0"))),
        money(0),
      ),
    );
    const totalUnpaidWithNewServices = round2(
      unpaidChargesTotal.plus(requestedNewServicesTotal),
    );
    const totalChargesWithNewServices = round2(
      chargesTotalNet.plus(requestedNewServicesTotal),
    );
    const newServiceUnpaidExposure = round2(
      (customerChanged ? unpaidChargesTotal : money(0)).plus(
        requestedNewServicesTotal,
      ),
    );
    if (
      targetCustomerId == null &&
      (requestedNewServicesTotal.gt(0) ||
        (customerChanged &&
          unpaidChargesTotal.gt(0) &&
          !deliveryAmendment &&
          inv.paymentMode !== "COD"))
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تقييد أجور إضافية غير مدفوعة على زبون عابر",
          why: `توجد أجور إضافية غير مدفوعة بقيمة ${totalUnpaidWithNewServices.toFixed(2)} د.ع على الفاتورة ولا يوجد عميل مسجّل أو توصيل نشط`,
          doThis: "أبقِ العميل محدداً أو حصّل الأجور الإضافية قبل إتمام التصحيح",
        }),
      });
    }
    // A physical OUT cannot be split or reassigned as two invented receipts.
    // Retain store refunds with their original IN/compensation; only wholly
    // courier-funded refunds follow the collection's consignment.
    const retainedRefundIds = needsSettlement ? priorRefunds.filter(row => {
      const courierPortion = refundAllocation.courierRefunds.get(Number(row.id)) ?? money(0);
      if (courierPortion.gt(0) && courierPortion.lt(money(row.amount))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: "تعذّر نقل مقبوض الفاتورة إلى عميل آخر",
          why: `إيصال الاسترداد ${row.id} يجمع قبض المتجر وتحصيل التوصيل في مستند واحد`,
          doThis: "طابق توزيع مستند الاسترداد بين المصدرين قبل إعادة التخصيص؛ لم يتغير المال أو المخزون",
        }) });
      }
      return courierPortion.isZero();
    }).map(row => Number(row.id)) : [];
    if (needsSettlement && !mayNeedSettlement) {
      // المعاينة قبل القفل لم تتوقّع التسوية (تغيّرت الفاتورة بين القراءتين) ⇒ ورديات غير مقفلة.
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تنفيذ تعديل الفاتورة",
          why: "تغيّرت الفاتورة أثناء التعديل",
          doThis: "حدّث الفاتورة وأعد التعديل؛ لم يتغيّر المال أو المخزون",
        }),
      });
    }

    // ── ٢) العكس الكامل عبر منطق المرتجع المُختبَر (كل البنود، بلا ردٍّ نقديّ, مع إعادة للمخزون) ──
    const items = await tx.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, input.originalInvoiceId));
    if (!items.length) throw new TRPCError({ code: "BAD_REQUEST", message: "الفاتورة بلا بنودٍ لتصحيحها",
      });
    // Reserve both legs before reversal takes variant locks. Reposting requires product X locks.
    const itemIds = items.map(item => Number(item.id));
    const savedComponents = await tx.select({ id: invoiceItemBundleComponents.componentVariantId })
      .from(invoiceItemBundleComponents).where(inArray(invoiceItemBundleComponents.invoiceItemId, itemIds));
    const savedMaterials = await tx.select({ id: invoiceItemServiceMaterials.materialVariantId })
      .from(invoiceItemServiceMaterials).where(inArray(invoiceItemServiceMaterials.invoiceItemId, itemIds));
    const replacementIds = Array.from(new Set(input.lines.map(line => line.variantId)));
    const replacementKinds = replacementIds.length ? await tx.select({ id: productVariants.id,
      isBundle: products.isBundle, isService: products.isService })
      .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(productVariants.id, replacementIds)) : [];
    const bundleIds = replacementKinds.filter(row => row.isBundle).map(row => row.id);
    const serviceIds = replacementKinds.filter(row => !row.isBundle && row.isService).map(row => row.id);
    const discoveredBundles = await getBundleDefinitions(tx, bundleIds);
    const discoveredServices = await discoverServiceRecipeDefinitions(tx, serviceIds);
    const selectedReplacementMaterialIds = input.lines
      .flatMap((line) => (line.recipeSelections ?? []).map((sel) => Number(sel.variantId)))
      .filter((id) => Number.isInteger(id) && id > 0);
    const scope = await lockEconomicInventoryScope(tx, [
      ...items.map(item => Number(item.variantId)), ...savedComponents.map(row => row.id),
      ...savedMaterials.map(row => row.id), ...replacementIds,
      ...selectedReplacementMaterialIds,
      ...Array.from(discoveredBundles.values()).flatMap(rows => rows.map(row => row.componentVariantId)),
      ...Array.from(discoveredServices.values()).flatMap(definition => definition.lines.map(line => line.inputVariantId)),
    ], { productLock: "update" });
    const definitionChanged = () => new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر تثبيت نطاق أصناف التصحيح", why: "تغيّر تصنيف المنتج أو تعريف مكوّناته أثناء انتظار الأقفال",
      doThis: "حدّث الفاتورة وتعريفات الأصناف ثم أعد محاولة التصحيح",
    }) });
    for (const discovered of replacementKinds) {
      const current = await readEconomicVariant(tx, scope, discovered.id);
      if (current.product.isBundle !== discovered.isBundle || current.product.isService !== discovered.isService)
        throw definitionChanged();
    }
    const currentBundles = await getBundleDefinitions(tx, bundleIds, { lock: true });
    const currentServices = await discoverServiceRecipeDefinitions(tx, serviceIds, { lock: true });
    if (bundleDefinitionsFingerprint(discoveredBundles) !== bundleDefinitionsFingerprint(currentBundles) ||
      serviceRecipeDefinitionsFingerprint(discoveredServices) !== serviceRecipeDefinitionsFingerprint(currentServices))
      throw definitionChanged();
    // ١٨/٨ — رُفع حارسُ «لا تُعكس فاتورة خدمة»: علّته زالت من جذرها. كان يُرفَض لأنّ العكس
    // يكتب حركة مخزونٍ لصنفٍ بلا رصيد (مخزونٌ وهميّ)؛ والآن `returnSaleInTx` يتخطّى
    // `applyMovement` لأصناف الخدمة صراحةً فالعكس ماليٌّ بحت. أثرُ الرفع: **فواتير خدمات
    // الطباعة صارت قابلةً للتصحيح** — وهي نصف سلّة الاستقبال وكانت بلا أيّ مسار تصحيحٍ رغم
    // أنّ الواجهة تُعلن حاجز WORKORDER وحده (بلاغ المالك: «شاشة التصحيح بدائية ولا تعمل»).
    // returnedTotal=0 مضمونٌ أعلاه ⇒ المتبقّي القابل للعكس = كامل الكمية الأساس.
    const grandfatheredRestrictedLineCaps = new Map<string, number>();
    for (const it of items) {
      if (it.productUnitId != null) {
        const key = `${Number(it.variantId)}:${Number(it.productUnitId)}`;
        grandfatheredRestrictedLineCaps.set(
          key,
          (grandfatheredRestrictedLineCaps.get(key) ?? 0) + Number(it.baseQuantity),
        );
      }
    }
    const reverseLines = items.map((it) => ({ invoiceItemId: Number(it.id), baseQuantity: Number(it.baseQuantity),
    }));
    await returnSaleInTx(tx, { invoiceId: input.originalInvoiceId, lines: reverseLines, refund: null, restock: true, clientRequestId: null, internalCorrectionReversal: true,
      }, actor,
    );

    // ── ٣) تصحيح الذمّة: العكس خصم −الإجمالي من AR (كأنّ المدفوع يُردّ رصيداً)؛ لكنّه لا يُردّ بل
    //    يُنقَل للجديدة ⇒ نعيده (+المدفوع) فيصير صافي عكس الأصل = −(الإجمالي − المدفوع). ──
    if (originalCustomerId != null && originalPaid.gt(0)) {
      await adjustCustomerBalance(tx, originalCustomerId, originalPaid);
    }

    // ── ٤) نقل المقبوض: KEEP = فصل الإيصالات وإعادة ختمها حرفياً؛ REASSIGN = عكسٌ تعويضيّ + إعادة قيد ──
    //    في المسارين يبقى ③ صحيحاً: KEEP ينقل القبض للجديدة، وREASSIGN يكتب PAYMENT_OUT بطرف الأصل
    //    بالمبلغ نفسه (المال «يُعاد» للأصل دفترياً ثم يُقيَّد المستلَم فعلاً على الطرف الجديد).
    let settlement: SettlementResult | null = null;
    let carriedIds: number[] = [...detachedIds, ...priorRefunds.map(row => Number(row.id))];
    let carriedSum = detachedSum.plus(deliveryPaid).plus(histCreditPaid);
    if (needsSettlement) {
      settlement = await settlePriorPaymentsTx(tx, {
        invoiceId: input.originalInvoiceId,
        invoiceNumber: inv.invoiceNumber,
        branchId: Number(inv.branchId),
        originalCustomerId,
        targetCustomerId,
        recordedAmount: detachedSum,
        priorRefundAmount,
        priorRefundByReceiptId: refundAllocation.receiptRefunds,
        receivedAmount: receivedPrior.minus(deliveryPaid),
        lockedShiftIds: lockedPriorShiftIds,
      }, actor);
      carriedIds = settlement.reRecorded.map((r) => r.receiptId);
      carriedSum = settlement.carriedAmount.plus(deliveryPaid).plus(histCreditPaid);
    } else if (carriedIds.length) {
      await tx.update(receipts).set({ invoiceId: null }).where(inArray(receipts.id, carriedIds));
    }

    // ── ٥) وسم الأصل SUPERSEDED وتصفيره (لم يُرتجَع، بل استُبدِل) ──
    await tx.update(invoices).set({ status: "SUPERSEDED", paidAmount: "0", returnedTotal: "0" }).where(eq(invoices.id, input.originalInvoiceId));
    await syncInvoiceSadaqahInTx(tx, input.originalInvoiceId, actor.userId);

    // ── ٧) إعادة الترحيل بالبيانات المصحّحة (المدفوع مُرحَّلٌ سلفاً؛ الفائض يُقصَر بـallowPreCollectedOverpay) ──
    const correctionReqId = input.clientRequestId ? `${input.clientRequestId}:corr` : null;
    const originalBaseCandidate = inv.invoiceNumber
      ? String(inv.invoiceNumber)
          .trim()
          .replace(/^(INV|WO|PO|ORD|DRF|RET|PAY|REC|CSN|CN|QT|EXP|ADJ|SHF|TRF|GFT|PRD)-/i, "")
          .split("-")[0]
      : "";
    const inheritedTrackingNumber =
      /^\d+$/.test(originalBaseCandidate) && Number(originalBaseCandidate) >= 100000
        ? originalBaseCandidate
        : undefined;
    const origFreeShipPromo =
      inv.freeShippingPromotionId != null
        ? (
            await tx
              .select({
                id: promotions.id,
                applicationMode: promotions.applicationMode,
              })
              .from(promotions)
              .where(eq(promotions.id, Number(inv.freeShippingPromotionId)))
              .limit(1)
          )[0] ?? null
        : null;
    const isAutoFreeShippingPromo =
      origFreeShipPromo?.applicationMode === "AUTO" &&
      inv.sourceType !== "ONLINE";
    const activeAmendedCn =
      deliveryAmendment && deliveryAmendment.cn.status !== "CANCELLED"
        ? deliveryAmendment.cn
        : null;
    const preserveManualShopFree =
      !isAutoFreeShippingPromo &&
      inv.freeShippingPromotionId == null &&
      inv.deliveryFree === true &&
      (inv.deliveryFeeCollection === "SHOP" ||
        activeAmendedCn?.feeCollection === "SHOP") &&
      input.deliveryFree !== false;
    const effectiveRepostDeliveryFree = isAutoFreeShippingPromo
      ? false
      : input.deliveryFree === true || preserveManualShopFree;
    const baselineAmendedFeeCollection = activeAmendedCn
      ? ((activeAmendedCn.feeCollection === "SHOP" &&
        inv.deliveryFree &&
        !preserveManualShopFree
          ? "COURIER"
          : activeAmendedCn.feeCollection) as
          | "COURIER"
          | "COUNTER"
          | "SHOP"
          | null)
      : null;
    const resolvedAdditionalPayments = additionalLegs.map((leg, idx) => ({
      amount: leg.amount,
      method: leg.method,
      reference:
        lockedAttemptByLegIndex.get(idx)?.externalReference ??
        leg.reference ??
        null,
    }));
    const repostActor = preserveManualShopFree
      ? { ...actor, canWaiveShipping: true }
      : actor;
    const repost = await createSaleInTx(tx, {
      branchId: Number(inv.branchId),
      trackingNumber: inheritedTrackingNumber,
      shiftId: addPayShiftId ?? channelShiftId,
      allowNonRetailShift: true,
      sourceType: inv.sourceType as "POS" | "ONLINE" | "ORDER",
      customerId: input.customerId === undefined ? originalCustomerId : input.customerId,
      contactName: input.contactName === undefined ? (inv.contactName ?? null) : input.contactName,
      contactPhone: input.contactPhone === undefined ? (inv.contactPhone ?? null) : input.contactPhone,
      priceTier: input.priceTier ?? null,
      lines: input.lines,
      invoiceDiscount: input.invoiceDiscount ?? null,
      deliveryFee: input.deliveryFee ?? null,
      deliveryFree: effectiveRepostDeliveryFree,
      deliveryWaivedAmount:
        !isAutoFreeShippingPromo && effectiveRepostDeliveryFree
          ? (input.deliveryWaivedAmount ?? inv.deliveryWaivedAmount ?? null)
          : null,
      freeShippingPromotionId:
        !isAutoFreeShippingPromo && input.deliveryFree === true && inv.deliveryFree
          ? (inv.freeShippingPromotionId == null ? null : Number(inv.freeShippingPromotionId))
          : null,
      ...(activeAmendedCn && inv.sourceType !== "ONLINE"
        ? {
            externalDeliveryContext: {
              partyId: Number(activeAmendedCn.partyId),
              fee: String(activeAmendedCn.deliveryFee ?? "0"),
              feeCollection: baselineAmendedFeeCollection,
              governorate:
                inv.deliveryGovernorate ?? activeAmendedCn.governorate ?? null,
            } as NonNullable<
              Parameters<typeof createSaleInTx>[1]["externalDeliveryContext"]
            >,
          }
        : {}),
      taxRatePercent: input.taxRatePercent ?? null,
      dueDate: input.dueDate ?? null,
      notes: input.notes ?? null,
      ...(resolvedAdditionalPayments.length > 1
        ? { payments: resolvedAdditionalPayments, payment: null }
        : { payment: resolvedAdditionalPayments[0] ?? null }),
      preCollected: carriedSum.gt(0) || carriedIds.length > 0 ? { amount: carriedSum.toFixed(2), receiptIds: carriedIds } : null,
      allowPreCollectedOverpay: true,
      grandfatheredRestrictedLineCaps,
      deferCustomerSettlement: allocatedAmount.gt(0),
      ...(deliveryAmendment
        ? { codDispatchPending: true, paymentMode: "COD" as const }
        : inv.paymentMode === "COD"
          ? {
              receptionDeferredAuthorized: !requestedNewServicesTotal.gt(0),
              paymentMode: "COD" as const,
            }
          : (input.customerId === undefined ? originalCustomerId : input.customerId) != null
            ? { paymentMode: "CREDIT" as const }
            : {}),
      extraChargeExposure:
        totalUnpaidWithNewServices.gt(0) || totalChargesWithNewServices.gt(0)
          ? {
              totalUnpaid: toDbMoney(totalUnpaidWithNewServices),
              newServiceUnpaid: toDbMoney(newServiceUnpaidExposure),
              totalCharges: toDbMoney(totalChargesWithNewServices),
              totalPaidUpfront: toDbMoney(chargesPaidNet),
            }
          : null,
      // حفظ منشئ البيع الأصلي؛ خطة المشاركين والأدوار تُورَّث كاملةً بعد الإنشاء أدناه.
      // هويّة المصحِّح محفوظةٌ في auditLogs (`sale.correctReissue`).
      attributeToUserId: inv.createdBy ?? null,
      creditApproved: input.creditApproved,
      creditApprovalId: input.creditApprovalId,
      managerOverrideByUserId: input.managerOverrideByUserId,
      priceApprovedBy: input.priceOverrideApproved
        ? (input.managerOverrideByUserId ?? actor.userId)
        : undefined,
      priceOverrideApproved: input.priceOverrideApproved,
      clientRequestId: correctionReqId,
    }, repostActor,
    );
    const newId = repost.invoiceId;
    // نقل أمانة أجرة التوصيل (DELIVERY_FEE_HELD) للفاتورة المصحّحة مع حفظ رقم المرجع الأصلي غير القابل للتعديل.
    if (Number(input.originalInvoiceId) !== Number(newId)) {
      await tx
        .update(receipts)
        .set({ invoiceId: newId })
        .where(
          and(
            eq(receipts.invoiceId, input.originalInvoiceId),
            sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType IN ('DELIVERY_FEE_HELD', 'DELIVERY_FEE'))`,
          ),
        );
      await tx
        .update(accountingEntries)
        .set({ invoiceId: newId })
        .where(
          and(
            eq(accountingEntries.invoiceId, input.originalInvoiceId),
            inArray(accountingEntries.entryType, ["DELIVERY_FEE_HELD", "DELIVERY_FEE"]),
          ),
        );
    }
    // نفس وعاء createSaleInTx: الصافي التجاري، دون الهدايا أو الضريبة أو الشحن.
    const [replacement] = await tx.select({
      subtotal: invoices.subtotal,
      discountAmount: invoices.discountAmount,
    }).from(invoices).where(eq(invoices.id, newId)).for("update").limit(1);
    const attribution = await inheritAttributionsForCorrection(tx, {
      originalInvoiceId: input.originalInvoiceId,
      newInvoiceId: newId,
      branchId: Number(inv.branchId),
      newBaseAmount: money(replacement!.subtotal).minus(replacement!.discountAmount),
      fallbackUserId: inv.createdBy,
      originalPrimaryUserId: inv.salesRepId,
      originalAttributionMode: inv.attributionMode,
    });
    await tx.update(invoices).set({
      createdBy: inv.createdBy,
      salesRepId: attribution?.primaryUserId ?? null,
      attributionMode: attribution?.attributionMode ?? inv.attributionMode,
      salespersonNameSnapshot: attribution == null
        ? inv.salespersonNameSnapshot
        : inv.salesRepId === attribution.primaryUserId && inv.salespersonNameSnapshot != null
          ? inv.salespersonNameSnapshot
          : await userNameSnapshot(tx, attribution.primaryUserId),
      ...(inv.hasDelivery || activeAmendedCn != null
        ? {
            hasDelivery: true,
            deliveryAddress: inv.deliveryAddress ?? null,
            deliveryPhone: inv.deliveryPhone ?? inv.contactPhone ?? null,
            deliveryGovernorate: inv.deliveryGovernorate ?? null,
            plannedDeliveryFee: activeAmendedCn
              ? toDbMoney(money(activeAmendedCn.deliveryFee ?? inv.plannedDeliveryFee ?? "0"))
              : toDbMoney(money(inv.plannedDeliveryFee ?? "0")),
            deliveryFeeCollection: (baselineAmendedFeeCollection ??
              inv.deliveryFeeCollection ??
              "COURIER") as "COURIER" | "COUNTER" | "SHOP",
          }
        : {}),
    }).where(eq(invoices.id, newId));
    const newTotal = round2(money(repost.total));
    if (allocatedAmount.gt(0)) {
      const cashRefund = input.overpayHandling === "CASH_REFUND";
      const nativeGross = directPayRcpts.reduce((sum, r) => sum.plus(r.amount), money(0));
      // Retain gross portions behind actual refunds. A credited price difference
      // becomes tracked advance; an actual cash refund stays in the invoice pool.
      const capacity = cashRefund ? allocatedAmount : Decimal.max(0, newTotal.minus(deliveryPaid).minus(nativeGross).plus(priorRefundAmount));
      await transferCustomerReceiptAllocationsTx(tx, input.originalInvoiceId, newId, capacity, {
        actor,
        requestKey: input.clientRequestId ?? `correct-${input.originalInvoiceId}`,
        unwindInterbranchReleased: !cashRefund,
      });
    }
    if (deliveryAmendment) {
      const rawExcess = round2(Decimal.max(0, carriedSum.minus(newTotal)));
      const excessToReverse = input.retainCourierPhysicalCustody
        ? Decimal.min(rawExcess, deliveryAmendment.shortfall)
        : rawExcess;
      const reversedExcess = excessToReverse.gt(0)
        ? await reverseInvoiceDeliveryExcessTx(
            tx,
            deliveryAmendment,
            excessToReverse,
            actor,
            input.clientRequestId ?? `correct-${input.originalInvoiceId}`,
          )
        : money(0);
      carriedSum = round2(carriedSum.minus(reversedExcess));
    }
    const totalAddAmt = round2(
      additionalLegs.reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)),
    );
    if (
      currentOperationalAuthority &&
      targetCustomerId != null &&
      (!deliveryAmendment || requestedNewServicesTotal.gt(0))
    ) {
      const originalOutstanding = deliveryAmendment
        ? money(0)
        : Decimal.max(0, money(inv.total).minus(originalPaid));
      const transferredExtraCredit = deliveryAmendment
        ? requestedNewServicesTotal
        : newServiceUnpaidExposure;
      const goodsReplacementOutstanding = deliveryAmendment
        ? money(0)
        : Decimal.max(0, newTotal.minus(carriedSum).minus(totalAddAmt));
      const replacementOutstanding = goodsReplacementOutstanding.plus(
        transferredExtraCredit,
      );
      const creditCap = currentOperationalAuthority.caps.maxCreditSaleLimitIqd;
      // Reducing an existing debt is allowed. New credit must fit today's cashier
      // authority even though the carried receipt used the preCollected path.
      if (
        replacementOutstanding.gt(originalOutstanding) &&
        creditCap != null &&
        replacementOutstanding.gt(money(creditCap))
      ) {
        throw new OperationalApprovalRequiredError({
          result: "APPROVAL_REQUIRED",
          reason: `ذمة الفاتورة بعد التعديل ${replacementOutstanding.toFixed(2)} د.ع تتجاوز سقف البيع الآجل ${money(creditCap).toFixed(2)} د.ع`,
          approvalOperation: "salesControl.requestReissue",
        });
      }
    }
    if (settlement && settlement.reRecorded.length) {
      await postReRecordedPaymentsTx(tx, {
        reRecorded: settlement.reRecorded,
        newInvoiceId: newId,
        branchId: Number(inv.branchId),
        targetCustomerId,
        invoiceNumber: inv.invoiceNumber,
      });
    }

    // حارس: الدفعة الإضافية لا تتجاوز الفرق المستحقّ (النقص) — الزائد لن يُردّ (createSaleInTx يقصر
    //    المدفوع بالإجمالي فيُبتَلع الفائض بلا استرداد). حصِّل الفرق فقط. (الرفض هنا يُرجِع الترحيل ذرّياً.)
    if (additionalLegs.length > 0) {
      const shortfall = round2(Decimal.max(new Decimal(0), newTotal.minus(carriedSum)),
      );
      if (totalAddAmt.gt(shortfall)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `الدفعة الإضافية (${totalAddAmt.toFixed(2)}) تتجاوز الفرق المستحقّ (${shortfall.toFixed(2)}) — حصِّل الفرق فقط.`,
        });
      }
    }

    if (nonCashIndexed.length > 0) {
      const carriedIdSet = new Set(carriedIds.map((id) => Number(id)));
      const candidateReceipts = (
        await tx
          .select({
            id: receipts.id,
            amount: receipts.amount,
            paymentMethod: receipts.paymentMethod,
            referenceNumber: receipts.referenceNumber,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.invoiceId, newId),
              eq(receipts.direction, "IN"),
            ),
          )
          .orderBy(asc(receipts.id))
      ).filter((r) => !carriedIdSet.has(Number(r.id)));
      const consumedReceiptIds = new Set<number>();
      for (const { leg, idx } of additionalLegs
        .map((l, i) => ({ leg: l, idx: i }))
        .filter((entry) => entry.leg.method !== "CASH")) {
        const lockedAttempt = lockedAttemptByLegIndex.get(idx);
        const receipt = candidateReceipts.find(
          (r) =>
            !consumedReceiptIds.has(Number(r.id)) &&
            r.paymentMethod === leg.method &&
            money(r.amount).eq(money(leg.amount)) &&
            (r.referenceNumber?.trim() || null) ===
              (lockedAttempt?.externalReference.trim() || null),
        );
        if (!receipt || !lockedAttempt) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "لم يُنشأ إيصال مطابق لمحاولة دفع فرق التصحيح — تراجع التصحيح بالكامل",
          });
        }
        consumedReceiptIds.add(Number(receipt.id));
        await consumeConfirmedExternalPaymentAttemptTx(
          tx,
          {
            branchId: Number(inv.branchId),
            channel: "SALES_COLLECTION",
            method: leg.method as Exclude<CorrectionPayMethod, "CASH">,
            amount: leg.amount,
            attemptId: leg.externalPaymentAttemptId,
            deviceId: leg.externalPaymentDeviceId,
            authorizedAttemptOwnerUserId:
              input.authorizedExternalPaymentOwnerUserId,
          },
          actor,
          async (attempt) => {
            if (Number(attempt.id) !== Number(lockedAttempt.id)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "تغيّرت محاولة دفع فرق التصحيح",
              });
            }
            return {
              invoiceId: newId,
              receiptId: Number(receipt.id),
              value: undefined,
            };
          },
        );
      }
    }

    // `preCollected` يعيد ختم الإيصالات التاريخية بعد إنشاء الفاتورة؛ لذلك لا تكفي طريقة
    // الدفعة الإضافية التي رآها createSaleInTx. اطوِ الطرق الفعلية المثبّتة على البديلة كي
    // تبقى الفلاتر والطباعة صحيحة (نقدي/بطاقة/مختلط) من دون إعادة كتابة أي إيصال تاريخي.
    const transferredPaymentMethods = await tx
      .select({ method: receipts.paymentMethod })
      .from(receipts)
      .where(and(
        eq(receipts.invoiceId, newId),
        eq(receipts.direction, "IN"),
        eq(receipts.status, "COMPLETED"),
      ))
      .orderBy(receipts.id);
    const allocatedMethods = await loadCustomerReceiptInvoicePayments(tx, newId);
    transferredPaymentMethods.push(...allocatedMethods.filter(row => row.direction === "IN" && row.status === "COMPLETED").map(row => ({ method: row.paymentMethod })));
    const displayedPaymentMethod = transferredPaymentMethods.reduce<string | null>(
      (current, row) => mixedAwarePaymentMethod(current, row.method),
      deliveryPaid.gt(0) ? "CASH" : null,
    );
    await tx.update(invoices).set({ paymentMethod: displayedPaymentMethod }).where(eq(invoices.id, newId));

    // ── ٨) ربط الفاتورتين (نسب التصحيح ثنائية الاتجاه) + وراثة خطة ومحافظة التوصيل ──
    const inheritedDeliveryGovernorate =
      inv.deliveryGovernorate ?? deliveryAmendment?.cn.governorate ?? null;
    await tx
      .update(invoices)
      .set({
        correctionOfInvoiceId: input.originalInvoiceId,
        ...(inv.hasDelivery || deliveryAmendment
          ? {
              hasDelivery: true,
              deliveryAddress:
                inv.deliveryAddress ?? deliveryAmendment?.cn.deliveryAddress ?? null,
              deliveryPhone:
                inv.deliveryPhone ?? deliveryAmendment?.cn.recipientPhone ?? null,
              deliveryGovernorate: inheritedDeliveryGovernorate,
              plannedDeliveryFee:
                inv.plannedDeliveryFee ?? deliveryAmendment?.cn.deliveryFee ?? null,
              deliveryFeeCollection:
                inv.deliveryFeeCollection ?? deliveryAmendment?.cn.feeCollection ?? null,
            }
          : {}),
      })
      .where(eq(invoices.id, newId));
    await tx.update(invoices).set({ correctedByInvoiceId: newId }).where(eq(invoices.id, input.originalInvoiceId));

    if (inv.sourceType === "ONLINE") {
      await tx
        .update(onlineOrders)
        .set({ invoiceId: newId })
        .where(eq(onlineOrders.invoiceId, input.originalInvoiceId));
    }

    if (inv.sourceType === "ONLINE") {
      const linkedOnlineOrders = await tx
        .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, newId))
        .for("update");
      if (linkedOnlineOrders.length > 0) {
        const newInvRow = (
          await tx
            .select({
              total: invoices.total,
              returnedTotal: invoices.returnedTotal,
              deliveryFee: invoices.deliveryFee,
            })
            .from(invoices)
            .where(eq(invoices.id, newId))
            .limit(1)
        )[0];
        const remainingNetMerchandise = Decimal.max(
          0,
          money(newInvRow?.total ?? newTotal)
            .minus(money(newInvRow?.returnedTotal ?? "0"))
            .minus(money(newInvRow?.deliveryFee ?? "0")),
        );
        for (const ord of linkedOnlineOrders) {
          await reverseOnlineOrderLoyaltyPoints(tx, {
            onlineOrderId: Number(ord.id),
            remainingNetMerchandiseIqd: remainingNetMerchandise,
            idempotencyKey: `rev:order:${ord.id}:corr:${newId}`,
            reasonLabel: `استرداد فرق نقاط لتصحيح فاتورة الطلب ${ord.orderNumber}`,
          });
        }
      }
    }

    // ── ٩) الفرق الزائد (overpay): المقبوض سلفاً > مستحقّ المصحّح ⇒ يُردّ نقداً أو يُرصَّد ──
    //    `createSaleInTx` يقصُر `paidNow` على الإجمالي الجديد (allowPreCollectedOverpay) فيبقى
    //    الفرقُ **مالاً دفعه الزبون بلا مقابل** — ولا يجوز أن «يُبتلَع» بصمت. المبدأ المالي الحاكم:
    //    «لا دينار يضيع بصمت… ومالٌ محتجَز يلزمه مسار خروجٍ ممكنٌ دائماً».
    const overpay = round2(Decimal.max(new Decimal(0), carriedSum.minus(newTotal)),
    );
    let overpayHandled: "CREDIT" | "CASH_REFUND" | undefined = undefined;
    if (overpay.gt(0)) {
      // الزبون العابر لا يحمل رصيداً دائناً ⇒ النقد مخرجه الوحيد. ومع عميلٍ مسجَّل الافتراضُ
      // رصيدٌ دائن (لا نُخرج نقداً من الدرج بلا طلبٍ صريح).
      const handling: "CREDIT" | "CASH_REFUND" =
        input.overpayHandling ?? (targetCustomerId != null ? "CREDIT" : "CASH_REFUND");

      if (handling === "CREDIT") {
        if (targetCustomerId == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "لا يمكن ترصيد الفرق الزائد لزبونٍ عابر بلا حساب — اختر الاسترداد النقديّ أو اربط الفاتورة بعميل",
          });
        }
        // رصيدٌ دائن: الرصيد سالبٌ = له عندنا. لا نقد يتحرّك، والأثر ظاهرٌ في كشف حسابه.
        await adjustCustomerBalance(tx, targetCustomerId, overpay.neg());
        overpayHandled = "CREDIT";
      } else {
        // استردادٌ نقديّ من الدرج المُقفَل سلفاً (خطوة ٠.٥) — الترتيب المصدر←المستند محفوظ.
        const provenCashNet = round2(provenSourceRefundCaps.netByMethod.get("CASH") ?? money(0));
        if (overpay.gt(provenCashNet)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يجوز صرف فرق تعديل/خصم الفاتورة نقداً من درج الوردية",
              why: provenCashNet.gt(0)
                ? `صافي النقد المقبوض فعلياً على الفاتورة الأصلية (${provenCashNet.toFixed(2)} د.ع) أقل من فرق التعديل المطلوب صرفه نقداً (${overpay.toFixed(2)} د.ع)`
                : "الفاتورة الأصلية مدفوعة بوسيلة غير نقدية (بطاقة/حوالة) ولم يدخل درج النقد منها أي مبلغ",
              doThis:
                targetCustomerId != null
                  ? "اختر «الزبون دفع الصافي بعد التعديل/الخصم فقط» لتصحيح الإيصال بلا خروج نقدي، أو اختر «رصيد دائن لحساب العميل»"
                  : "اختر «الزبون دفع الصافي بعد التعديل/الخصم فقط» لتصحيح مبلغ الإيصال، أو اربط الفاتورة بعميل لترصيد الفرق",
            }),
          });
        }
        if (currentOperationalAuthority && operationalRefundCaps) {
          const drawerHasFunds = prelockedOverpayShift != null && prelockedOverpayAccount != null &&
            (await computeDrawerCashBalance(tx, prelockedOverpayShift.shiftId,
              prelockedOverpayAccount.openingBalance ?? "0")).gte(overpay);
          const decision = evaluateRefundOperationalDecision({
            operationAllowed: true,
            sameBranch: Number(inv.branchId) === Number(currentOperationalAuthority.branchId),
            cashSourceReady: prelockedOverpayShift != null,
            accountingPeriodOpen: true,
            hasDownstreamEffects: false,
            hasSourceDocument: true,
            refundAmountIqd: overpay.toFixed(2),
            sourcePaidAmountIqd: operationalRefundCaps.pool.toFixed(2),
            maxRefundAmountIqd: currentOperationalAuthority.caps.maxRefundAmountIqd,
            refundMethod: "CASH",
            originalPaymentMethods: Array.from(operationalRefundCaps.netByMethod.entries())
              .filter(([, amount]) => amount.gt(0)).map(([method]) => method),
            originalPaymentAmounts: Object.fromEntries(Array.from(operationalRefundCaps.netByMethod.entries())
              .map(([method, amount]) => [method, Decimal.min(operationalRefundCaps.pool, amount).toFixed(2)])),
            drawerHasFunds,
            approvalOperation: "sales.reissue",
          });
          if (decision.result === "APPROVAL_REQUIRED") throw new OperationalApprovalRequiredError(decision);
          if (decision.result === "DENY") throw new TRPCError({ code: "FORBIDDEN", message: decision.reason });
        }
        if (!prelockedOverpayShift) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "الاسترداد النقديّ للفرق الزائد يتطلّب تحديده قبل الحفظ (لم يُقفل درجٌ لهذه العملية) — أعد المحاولة باختيار «استرداد نقديّ».",
          });
        }
        // حدّ الدرج: لا يُسحَب أكثر ممّا فيه **الآن** (نمط cashDropService/returnService) — كي لا
        // يُطلَب من الكاشير تسليم نقدٍ لا يملكه فيُكتشَف العجز عند الإغلاق فقط.
        await assertCashOutAvailable(tx, {
          branchId: Number(inv.branchId),
          cashBucket: "DRAWER",
          shiftId: prelockedOverpayShift.shiftId,
          amount: overpay,
          operation: "ردّ الفرق الزائد عند تصحيح الفاتورة",
        });
        const refundRes = await tx.insert(receipts).values({
          invoiceId: newId,
          branchId: Number(inv.branchId),
          shiftId: prelockedOverpayShift.shiftId,
          cashBucket: "DRAWER", // يخرج من الدرج ⇒ يظهر في Z-report وتسوية النقد
          direction: "OUT",
          amount: toDbMoney(overpay),
          paymentMethod: "CASH",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          description: `ردّ فرقٍ زائد بتصحيح الفاتورة ${inv.invoiceNumber} ← ${repost.invoiceNumber}`,
          partyType: targetCustomerId ? "CUSTOMER" : "OTHER",
          partyId: targetCustomerId,
          createdBy: actor.userId,
        });
        const refundReceiptId = extractInsertId(refundRes);
        const refundSource = { roleDebits: { AR: overpay }, roleCredits: { CASH: overpay },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          branchId: Number(inv.branchId),
          invoiceId: newId,
          receiptId: refundReceiptId,
          customerId: targetCustomerId,
          amount: overpay,
          notes: `ردّ فرق تصحيح الفاتورة ${inv.invoiceNumber}`,
          postingIntent: createPostingIntent(
            "PAYMENT_OUT_CUSTOMER_REFUND",
            "PAYMENT_OUT",
            [debitLine("AR", overpay), creditLine("CASH", overpay)],
            refundSource,
          ),
          postingSourceComponents: refundSource,
        });
        // لا `adjustCustomerBalance` هنا: المال خرج فعلاً فلا يبقى له رصيدٌ دائن (وإلّا استفاد مرّتين).
        overpayHandled = "CASH_REFUND";
      }
    }

    if (histCreditPaid.gt(0)) {
      const histOverpay = round2(Decimal.min(histCreditPaid, overpay));
      const histCarried = round2(Decimal.max(0, histCreditPaid.minus(histOverpay)));
      const histReleasedToCredit = overpayHandled === "CREDIT" ? histOverpay : money(0);
      await transferHistoricalCreditAllocationOnCorrectionTx(tx, {
        fromInvoiceId: input.originalInvoiceId,
        toInvoiceId: newId,
        customerId: originalCustomerId,
        branchId: Number(inv.branchId),
        carriedAmount: histCarried,
        releasedToCreditAmount: histReleasedToCredit,
        actor,
        requestKey: input.clientRequestId ?? `correct-${input.originalInvoiceId}`,
      });
    }

    if (draftCharges.length > 0) {
      for (const draftRow of draftCharges) {
        await tx
          .update(fulfillmentCharges)
          .set({
            invoiceId: newId,
            ...(customerChanged ? { customerId: targetCustomerId } : {}),
            version: draftRow.version + 1,
          })
          .where(eq(fulfillmentCharges.id, draftRow.id));
      }
    }

    const boundChargeReceiptIds: number[] = [];
    let storeBoundPaidNet = money(0);
    if (originalCharges.length > 0) {
      for (const row of originalCharges) {
        await tx
          .update(fulfillmentCharges)
          .set({
            invoiceId: newId,
            ...(customerChanged ? { customerId: targetCustomerId } : {}),
            version: row.version + 1,
          })
          .where(eq(fulfillmentCharges.id, row.id));
      }
      const chargePayRcpts = await tx
        .select({
          receiptId: fulfillmentChargePayments.receiptId,
          kind: fulfillmentChargePayments.kind,
          amount: fulfillmentChargePayments.amount,
        })
        .from(fulfillmentChargePayments)
        .where(
          inArray(
            fulfillmentChargePayments.chargeId,
            originalCharges.map((c) => c.id),
          ),
        );
      let rawStoreColl = money(0);
      let rawStoreRef = money(0);
      for (const r of chargePayRcpts) {
        if (r.receiptId != null) {
          boundChargeReceiptIds.push(Number(r.receiptId));
          if (r.kind === "COLLECTION") rawStoreColl = rawStoreColl.plus(money(r.amount));
          else if (r.kind === "REFUND") rawStoreRef = rawStoreRef.plus(money(r.amount));
        }
      }
      storeBoundPaidNet = round2(Decimal.max(0, rawStoreColl.minus(rawStoreRef)));
      if (customerChanged) {
        if (originalCustomerId != null && unpaidChargesTotal.gt(0)) {
          await adjustCustomerBalance(
            tx,
            originalCustomerId,
            unpaidChargesTotal.neg(),
          );
        }
        if (targetCustomerId != null && unpaidChargesTotal.gt(0)) {
          await adjustCustomerBalance(tx, targetCustomerId, unpaidChargesTotal);
        }
        const reclassChargeArTotal = round2(
          unpaidChargesTotal.plus(storeBoundPaidNet),
        );
        if (reclassChargeArTotal.gt(0)) {
          for (const [suffix, cid, targetInvId, signed, noteText] of [
            [
              "FROM",
              originalCustomerId,
              input.originalInvoiceId,
              reclassChargeArTotal.neg(),
              `نقل ذمة الأجور الإضافية من الفاتورة ${inv.invoiceNumber} بالتصحيح الموثق`,
            ],
            [
              "TO",
              targetCustomerId,
              newId,
              reclassChargeArTotal,
              `قيد ذمة الأجور الإضافية على الفاتورة البديلة ${repost.invoiceNumber} بالتصحيح الموثق`,
            ],
          ] as const) {
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: Number(inv.branchId),
              invoiceId: targetInvId,
              customerId: cid,
              amount: signed,
              createdBy: actor.userId,
              dedupeKey: `CHARGE_CORRECTION_CUSTOMER_RECLASS:${input.originalInvoiceId}:${newId}:${suffix}`,
              notes: noteText,
              postingIntent: createPostingIntent(
                "ADJUST_AR",
                "ADJUST",
                signedPostingLines("AR", "OPENING_EQUITY", signed),
              ),
            });
          }
        }
        if (storeBoundPaidNet.gt(0)) {
          const payFromSource = {
            roleDebits: { AR: toDbMoney(storeBoundPaidNet) },
            roleCredits: { CASH: toDbMoney(storeBoundPaidNet) },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId: Number(inv.branchId),
            customerId: originalCustomerId,
            amount: storeBoundPaidNet,
            paymentMethod: "CASH",
            createdBy: actor.userId,
            dedupeKey: `CHARGE_CORRECTION_PAY_RECLASS:${input.originalInvoiceId}:${newId}:FROM`,
            notes: `عكس نسبة قبض الأجور الإضافية من الفاتورة ${inv.invoiceNumber} لتغيّر العميل بالتصحيح`,
            postingIntent: createPostingIntent(
              "PAYMENT_OUT_CUSTOMER_REFUND",
              "PAYMENT_OUT",
              [debitLine("AR", storeBoundPaidNet), creditLine("CASH", storeBoundPaidNet)],
              payFromSource,
            ),
            postingSourceComponents: payFromSource,
          });
          const payToSource = {
            roleDebits: { CASH: toDbMoney(storeBoundPaidNet) },
            roleCredits: { AR: toDbMoney(storeBoundPaidNet) },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_IN",
            branchId: Number(inv.branchId),
            customerId: targetCustomerId,
            amount: storeBoundPaidNet,
            paymentMethod: "CASH",
            createdBy: actor.userId,
            dedupeKey: `CHARGE_CORRECTION_PAY_RECLASS:${input.originalInvoiceId}:${newId}:TO`,
            notes: `إثبات نسبة قبض الأجور الإضافية على الفاتورة البديلة ${repost.invoiceNumber} لتغيّر العميل بالتصحيح`,
            postingIntent: createPostingIntent(
              "PAYMENT_IN_CUSTOMER",
              "PAYMENT_IN",
              [debitLine("CASH", storeBoundPaidNet), creditLine("AR", storeBoundPaidNet)],
              payToSource,
            ),
            postingSourceComponents: payToSource,
          });
        }
      }
    }
    const uniqueBoundReceiptIds = Array.from(new Set(boundChargeReceiptIds));
    const boundIdSet = new Set(uniqueBoundReceiptIds);
    const pureUnboundReceiptIds = unboundChargeReceiptIds.filter(
      (id) => !boundIdSet.has(id),
    );
    if (
      customerChanged &&
      unboundChargeReceiptIds.some((id) => boundIdSet.has(id))
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تغيير عميل الفاتورة",
          why: "أحد إيصالات الأجور الإضافية يجمع أجراً مرتبطاً بالفاتورة مع مطالبة مستقلة للعميل الأصلي",
          doThis: "عالج المطالبة المستقلة أولاً أو ألغِ الفاتورة وأعد إصدارها؛ لم يتغير المال أو المخزون",
        }),
      });
    }
    if (uniqueBoundReceiptIds.length > 0) {
      await tx
        .update(receipts)
        .set({
          invoiceId: newId,
          ...(customerChanged
            ? {
                partyType:
                  targetCustomerId != null ? ("CUSTOMER" as const) : ("OTHER" as const),
                partyId: targetCustomerId,
              }
            : {}),
        })
        .where(
          and(
            inArray(receipts.id, uniqueBoundReceiptIds),
            eq(receipts.invoiceId, input.originalInvoiceId),
          ),
        );
    }
    if (pureUnboundReceiptIds.length > 0) {
      await tx
        .update(receipts)
        .set({ invoiceId: customerChanged ? null : newId })
        .where(
          and(
            inArray(receipts.id, pureUnboundReceiptIds),
            eq(receipts.invoiceId, input.originalInvoiceId),
          ),
        );
    }

    if (input.extraCharges?.length) {
      await createCheckoutServicesInTx(
        tx,
        {
          branchId: Number(inv.branchId),
          customerId: targetCustomerId,
          invoiceId: newId,
          immediateGuest: false,
          clientRequestId: `${input.clientRequestId ?? `correct-${input.originalInvoiceId}`}:xchg-svc`,
          services: input.extraCharges,
        },
        actor,
      );
    }

    if (deliveryAmendment) {
      if (
        !["DELIVERED", "PARTIAL", "RETURNED", "CANCELLED"].includes(
          deliveryAmendment.cn.status,
        ) &&
        deliveryAmendment.cn.parcelStatus !== "DELIVERED" &&
        deliveryAmendment.cn.feeCollection !== "COUNTER"
      ) {
        const [newDeliveryRow] = await tx
          .select({ deliveryFree: invoices.deliveryFree })
          .from(invoices)
          .where(eq(invoices.id, newId))
          .limit(1);
        const existingEarnedFeeDue = await verifiedLedgerFeeDue(tx, {
          id: Number(deliveryAmendment.cn.id),
          partyId: Number(deliveryAmendment.cn.partyId),
          branchId: Number(deliveryAmendment.cn.branchId),
        });
        if (
          !newDeliveryRow?.deliveryFree &&
          inv.deliveryFree &&
          deliveryAmendment.cn.feeCollection === "SHOP" &&
          existingEarnedFeeDue.isZero()
        ) {
          await reverseAutoOffsetShopDeliveryFeeTx(tx, {
            consignmentId: Number(deliveryAmendment.cn.id),
            actor,
            operationKey: `correct-unfree-${newId}`,
            reason: `سقوط التوصيل المجاني بالتصحيح ${repost.invoiceNumber}`,
          });
          await tx
            .update(deliveryConsignments)
            .set({ feeCollection: "COURIER", feeSettledAt: null })
            .where(eq(deliveryConsignments.id, Number(deliveryAmendment.cn.id)));
          deliveryAmendment.cn.feeCollection = "COURIER";
        } else if (
          newDeliveryRow?.deliveryFree &&
          deliveryAmendment.cn.feeCollection === "COURIER" &&
          !deliveryAmendment.cn.feeSettledAt
        ) {
          await tx
            .update(deliveryConsignments)
            .set({ feeCollection: "SHOP" })
            .where(eq(deliveryConsignments.id, Number(deliveryAmendment.cn.id)));
          deliveryAmendment.cn.feeCollection = "SHOP";
        }
      }
      await rebindCorrectedInvoiceDeliveryTx(tx, deliveryAmendment, newId, actor,
        input.clientRequestId ?? `correct-${input.originalInvoiceId}`, retainedRefundIds);
    }

    await syncInvoiceSadaqahInTx(tx, newId, actor.userId);

    if (allocatedAmount.gt(0) && targetCustomerId != null) {
      await autoSettleCustomerAccountTx(tx, targetCustomerId, actor);
    }

    // ── ١٠) تسجيل مفتاح idempotency (refId = الفاتورة الجديدة) ──
    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "sale.correct", input.clientRequestId, newId,
      );
    }

    return {
      originalInvoiceId: input.originalInvoiceId,
      correctedInvoiceId: newId,
      correctedInvoiceNumber: repost.invoiceNumber,
      total: repost.total,
      overpay: overpay.toFixed(2),
      overpayHandled,
      ...(settlement
        ? {
            settlement: {
              mode: "REASSIGN" as const,
              carriedAmount: settlement.carriedAmount.toFixed(2),
              notReceivedAmount: settlement.notReceivedAmount.toFixed(2),
              reversedReceiptIds: settlement.reversedReceiptIds,
              compensatingReceiptIds: settlement.compensatingReceiptIds,
              reRecordedReceiptIds: settlement.reRecorded.map((r) => r.receiptId),
              shiftEffects: settlement.shiftEffects,
            },
          }
        : {}),
    };
}
