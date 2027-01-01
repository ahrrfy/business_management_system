import { loadWorkOrderDepositReceiptSet } from "./depositReceiptSet";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
// READY → DELIVERED: إنشاء فاتورة (sourceType=WORKORDER) + دفعة اختيارية + قيد SALE + تسوية الذمم.
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, like, notLike, or, sql } from "drizzle-orm";
import { customers, invoiceItems, invoices, productUnits, productVariants, products, receipts, shifts, workOrderEvents, workOrders } from "../../../drizzle/schema";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import { allocateCombinedPaymentLegs } from "@shared/checkoutCharges";
import { chargeRemaining, collectInvoiceChargesInTx } from "../fulfillment/charges";
import { assertCreditLimit } from "../../lib/credit";
import { isCreditSaleWithinCap } from "@shared/atomicPermissions";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { requiresFullPaymentAtHandover, COD_PICKUP_PAYMENT_ERROR_AR, type CodPaymentMode } from "@shared/codHandoverPolicy";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { adjustCustomerBalance, computeInvoiceStatus, postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import { assertPosPaymentMethodEnabled } from "../posPaymentPolicy";
import { readOpeningWindowState } from "../openingModeService";
import { appliedCollectionsForWorkOrder, linkSoleTargetCollectionsToInvoice } from "../deposits";
import type { Tx } from "../../db";
import { type Actor, withTx } from "../tx";
import { schedulePostDeliveryFeedbackForWorkOrder } from "../whatsapp";
import { assertNoLiveConsignment, assertWorkOrderBranch, loadWorkOrder, workOrderInvoiceSourceId, resolveDeliveryInvoiceNumber, stalePendingWorkOrderControlsTx } from "./helpers";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { logAuditTx } from "../auditService";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { closeWorkOrderDirectHandoverCustodyTx } from "../delivery/custody";
import { createPendingDeliveryRefundTx } from "../delivery/paymentRefunds";
import { refundHeldInvoiceFeeTx } from "../delivery/returns";
import {
  invoiceFeeHeldStatsTx,
  refundInvoiceCashFeeDirectTx,
  refundWorkOrderDeliveryFeeHeld,
  workOrderFeeHeldCashNet,
  workOrderFeeHeldNet,
  workOrderPendingFeeOutTotalTx,
} from "./deliveryFeeRefund";
import { resolveBranchCashShiftTx } from "../shiftService";
import { detachWorkOrderFromOpenFulfillmentRequestsTx } from "../fulfillment/itemLifecycle";
import {
  consumeConfirmedExternalPaymentAttemptTx,
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "../posExternalPayment";
import { assertSiblingsReady } from "./siblings";
import type { PaymentMethod } from "./types";
import { userNameSnapshot } from "../userSnapshot";
import { paymentAssetRole } from "../sale/paymentPosting";
import { mixedAwarePaymentMethod } from "../sale/payment";
import { lockMaterializedCashReceiptSourceForWrite } from "../cash/cashAvailability";
import Decimal from "decimal.js";
import { appErrorMessage } from "@shared/errors";
import { assertBaseProductUnitBinding,
  requireWorkOrderBaseSnapshot,
} from "./baseInventorySnapshot";
import {
  materializeWorkOrderInvoiceItemsInTx,
  repairWorkOrderBaseUnitSnapshotInTx,
} from "./materializeInvoiceItems";
import {
  buildWorkOrderAttributionPlan,
  recordInvoiceAttributionsInTx,
} from "../commissions/attribution";
import { getCommissionAttributionPolicy } from "../commissions/policies";
import { publishRealtimeEvent } from "../../realtime";
import {
  REALTIME_EVENT_TYPES,
  type WorkOrderStatusChangedPayload,
  type ReceptionQueueUpdatedPayload,
} from "@shared/realtimeEvents";

export interface DeliverWorkOrderPaymentLegInput {
  amount: string;
  method: PaymentMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface DeliverWorkOrderInput {
  workOrderId: number;
  payment?: DeliverWorkOrderPaymentLegInput | null;
  payments?: DeliverWorkOrderPaymentLegInput[] | null;
  clientRequestId?: string | null;
  /** إقرارُ تسليم جزءٍ من طلبٍ إخوتُه لم يجهزوا — يفشل مغلقاً بدونه (ش٥). */
  partialDispatchConfirmed?: boolean;
  /** إضافة المتبقي غير المستحصل إلى ذمة العميل (باعتماد مدير) */
  addToCustomerDebt?: boolean;
  /** معرّف المدير الذي اعتمد إضافة المتبقي إلى ذمة العميل */
  managerOverrideByUserId?: number | null;
  /** فرض التحقق من اعتماد الدين (إلزامي في راوتر التسليم والواجهات) */
  enforceDebtApproval?: boolean;
  /** عزل تقارير الوردية اليومية (Z-Report) عند جرد الرفّ لطلبات مسدّدة تاريخياً */
  skipShiftAttribution?: boolean;
  /** تحويل ذرّي من توصيل غير مُسنَد إلى استلام مباشر بالفرع داخل نفس معاملة التسليم */
  convertToDirectPickup?: boolean;
  /** تأكيد ردّ أمانة أجرة التوصيل عند التحويل للاستلام المباشر وقت التسليم */
  confirmFeeRefund?: boolean;
  /** درج ردّ أمانة الأجرة النقدية عند التحويل للاستلام المباشر */
  refundShiftId?: number | null;
  /** هوية المدير الثاني المعتمد لردّ الأمانة */
  approvedByManagerId?: number | null;
}

export type DeliverWorkOrderTxResult = {
  workOrderId: number;
  invoiceId: number;
  invoiceNumber: string;
  status: string;
  branchId: number;
  idempotentReplay?: true;
};

type DirectCreditApprovalMode = "CREDIT_CUSTOMER_WITHIN_LIMIT" | "MANAGER_OVERRIDE";

async function loadOptionalDeliverAuthorityTx(tx: Tx, userId: number) {
  try {
    return await loadCurrentOperationalAuthorityTx(tx, userId);
  } catch (err) {
    if (
      err instanceof TRPCError &&
      err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
    ) {
      return null;
    }
    throw err;
  }
}

async function authorizeDirectCreditHandoverTx(
  tx: Tx,
  params: {
    customerId: number;
    branchId: number;
    unpaidAmount: ReturnType<typeof money>;
    alreadyBookedAmount?: ReturnType<typeof money>;
    actor: Actor & { role?: string };
    isElevated: boolean;
    managerOverrideByUserId?: number | null;
  },
): Promise<DirectCreditApprovalMode> {
  const { customerId, branchId, unpaidAmount, alreadyBookedAmount, actor, isElevated, managerOverrideByUserId } = params;
  const openingActive = (await readOpeningWindowState(tx)).active;
  const hasManagerOverride = isElevated || managerOverrideByUserId != null;

  if (hasManagerOverride) {
    const [custRow] = await tx
      .select({ id: customers.id, isActive: customers.isActive, deletedAt: customers.deletedAt })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!custRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إتمام التسليم الآجل",
          why: "ملف العميل المربوط بأمر الشغل غير موجود",
          doThis: "تحقّق من بيانات العميل في ملف العملاء أو أتمم التحصيل نقداً",
        }),
      });
    }
    if (custRow.deletedAt != null || custRow.isActive === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر البيع الآجل للعميل",
          why: "حساب العميل معطّل أو محذوف ولا يُسمح بفتح ذمة ائتمانية جديدة عليه",
          doThis: "فعّل حساب العميل أولاً من ملف العملاء أو أتمم العملية نقداً لعميل فعّال",
        }),
      });
    }
    if (!openingActive) {
      const approverId = managerOverrideByUserId ?? actor.userId;
      const approverAuth = await loadOptionalDeliverAuthorityTx(tx, Number(approverId));
      const approverCaps = approverAuth?.explicitCaps;
      if (
        approverAuth &&
        !approverAuth.isOwner &&
        approverCaps?.maxCreditSaleLimitIqd !== undefined &&
        !isCreditSaleWithinCap(toDbMoney(unpaidAmount), approverCaps)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "مبلغ البيع الاجل يتجاوز سقف المدير المعتمد",
            why: `الذمة المتبقية (${unpaidAmount.toFixed(2)} د.ع) تتجاوز سقف البيع الاجل المسموح للمدير المعتمد`,
            doThis: "اطلب اعتماد مالك او مدير بسقف ائتماني اعلى او حصّل فرقا نقديا يغطي التجاوز",
          }),
        });
      }
    }
    return "MANAGER_OVERRIDE";
  }

  if (!openingActive) {
    try {
      await assertCreditLimit(tx, customerId, unpaidAmount, branchId, "CREDIT", {
        alreadyBookedAmount,
      });
    } catch (err) {
      if (err instanceof TRPCError && err.code === "FORBIDDEN") {
        const isCashOnly = err.message.includes("نقديٌّ فقط");
        const isDisabled = err.message.includes("معطّل أو محذوف");
        if (isDisabled) throw err;
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "اعتماد المدير مطلوب لإضافة المتبقي لذمة العميل",
            why: isCashOnly
              ? `العميل نقدي فقط ويلزم اعتماد مسؤول لتحويل ${unpaidAmount.toFixed(2)} د.ع لذمة العميل`
              : `المبلغ المتبقي (${unpaidAmount.toFixed(2)} د.ع) يتجاوز السقف الائتماني المتاح للعميل`,
            doThis: "أدخل اعتماد المدير لإتمام التسليم الآجل أو استوفِ كامل المبلغ المتبقي",
          }),
        });
      }
      throw err;
    }

    const sellerAuth = await loadOptionalDeliverAuthorityTx(tx, actor.userId);
    const sellerCaps = sellerAuth?.explicitCaps;
    if (
      sellerAuth &&
      !sellerAuth.isOwner &&
      sellerCaps?.maxCreditSaleLimitIqd !== undefined &&
      !isCreditSaleWithinCap(toDbMoney(unpaidAmount), sellerCaps)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "اعتماد المدير مطلوب لإضافة المتبقي لذمة العميل",
          why: `المبلغ المتبقي (${unpaidAmount.toFixed(2)} د.ع) يتجاوز سقف البيع الآجل المسموح لحسابك`,
          doThis: "أدخل اعتماد المدير لإتمام التسليم الآجل أو استوفِ كامل المبلغ المتبقي",
        }),
      });
    }
  } else {
    const [custRow] = await tx
      .select({ creditLimit: customers.creditLimit, isActive: customers.isActive, deletedAt: customers.deletedAt })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!custRow || custRow.deletedAt != null || custRow.isActive === false) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر البيع الآجل للعميل",
          why: "حساب العميل غير موجود أو معطّل ولا يُسمح بفتح ذمة جديدة عليه",
          doThis: "فعّل حساب العميل من ملف العملاء أولاً أو حصّل المبلغ نقداً",
        }),
      });
    }
    if (custRow.creditLimit != null && money(custRow.creditLimit).isZero()) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "اعتماد المدير مطلوب لإضافة المتبقي لذمة العميل",
          why: `العميل نقدي فقط ويلزم اعتماد مسؤول لتحويل ${unpaidAmount.toFixed(2)} د.ع لذمة العميل`,
          doThis: "أدخل اعتماد المدير لإتمام التسليم الآجل أو استوفِ كامل المبلغ المتبقي",
        }),
      });
    }
  }

  return "CREDIT_CUSTOMER_WITHIN_LIMIT";
}

function validateDeliverPaymentLegs(legs: readonly DeliverWorkOrderPaymentLegInput[]): void {
  const seenAttemptIds = new Set<number>();
  for (const leg of legs) {
    assertPosPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH") {
      if (
        leg.externalPaymentAttemptId != null ||
        leg.externalPaymentDeviceId?.trim()
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل دفعة التسليم النقدية",
            why: "الطلب يحمل محاولة دفع خارجية بينما الطريقة المختارة نقداً",
            doThis: "أزل ربط الجهاز عند الدفع النقدي أو اختر وسيلة الدفع غير النقدية المطابقة",
          }),
        });
      }
    } else if (
      (leg.externalPaymentAttemptId != null ||
        Boolean(leg.externalPaymentDeviceId?.trim())) &&
      (!leg.externalPaymentAttemptId ||
        !leg.externalPaymentDeviceId?.trim())
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "أكّد الدفع الخارجي على هذا الجهاز قبل تسجيل الدفعة",
          why: "بيانات محاولة الدفع الخارجي غير مكتملة (معرّف المحاولة أو الجهاز مفقود)",
          doThis: "أكّد العملية على جهاز الدفع ثم أعد إتمام التسليم",
        }),
      });
    } else if (leg.externalPaymentAttemptId != null) {
      const aid = Number(leg.externalPaymentAttemptId);
      if (seenAttemptIds.has(aid)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسليم أمر الشغل بدفعة مقسّمة",
            why: `محاولة الدفع الخارجي رقم ${aid} مكرّرة في أكثر من جزء`,
            doThis: "أكّد كل شق غير نقدي بمحاولة دفع مستقلة",
          }),
        });
      }
      seenAttemptIds.add(aid);
    }
  }
}

async function refundDeliverInvoiceFeeTx(
  tx: Tx,
  params: {
    workOrderId: number;
    invoiceId: number;
    branchId: number;
    amount: Decimal;
    actor: Actor & { role?: string };
    refundShiftId?: number | null;
    approvedByManagerId?: number | null;
    reason: string;
  },
) {
  const { workOrderId, invoiceId, branchId, amount, actor, refundShiftId, approvedByManagerId, reason } = params;
  const invStats = await invoiceFeeHeldStatsTx(tx, invoiceId, { lock: true });
  const toRefund = round2(Decimal.min(amount, invStats.remainingNet));
  if (!toRefund.gt(0)) return;
  const pendingWoOut = await workOrderPendingFeeOutTotalTx(tx, workOrderId);
  const cashNeed = round2(Decimal.min(toRefund, invStats.cashNet));
  const cashShift = cashNeed.gt(0)
    ? await resolveBranchCashShiftTx(tx, branchId, refundShiftId ?? null)
    : null;
  if (pendingWoOut.isZero()) {
    const [invRow] = await tx
      .select({ invoiceNumber: invoices.invoiceNumber })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    await refundHeldInvoiceFeeTx(
      tx,
      {
        invoiceId,
        workOrderId,
        branchId,
        sourceNumber: invRow?.invoiceNumber ?? String(invoiceId),
        reason,
        approvedByManagerId: approvedByManagerId ?? null,
        refundAmount: toRefund,
      },
      { userId: actor.userId, branchId, role: actor.role },
      cashShift ? { shiftId: cashShift.shiftId, cashBucket: "DRAWER" } : null,
    );
    return;
  }
  let refundedCash = money(0);
  if (cashNeed.gt(0) && cashShift) {
    await refundInvoiceCashFeeDirectTx(tx, {
      invoiceId,
      branchId,
      shiftId: cashShift.shiftId,
      amount: cashNeed,
      actorUserId: actor.userId,
      approvedByManagerId: approvedByManagerId ?? null,
      reason,
    });
    refundedCash = cashNeed;
  }
  const nonCashTarget = round2(Decimal.max(0, toRefund.minus(refundedCash)));
  if (nonCashTarget.gt(0)) {
    const [invRow] = await tx
      .select({ invoiceNumber: invoices.invoiceNumber, customerId: invoices.customerId })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    const invRows = await tx
      .select({ id: receipts.id, amount: receipts.amount, paymentMethod: receipts.paymentMethod })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, invoiceId),
          eq(receipts.referenceNumber, `DLV-FEE-INV-${invoiceId}`),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .orderBy(asc(receipts.id))
      .for("update");
    let rem = nonCashTarget;
    for (const src of invRows) {
      if (rem.lte(0)) break;
      if (src.paymentMethod === "CASH") continue;
      if (!["CARD", "TRANSFER", "WALLET", "CHECK"].includes(src.paymentMethod)) continue;
      const take = round2(Decimal.min(rem, money(src.amount)));
      if (take.lte(0)) continue;
      rem = round2(rem.minus(take));
      await createPendingDeliveryRefundTx(
        tx,
        {
          invoiceSource: {
            invoiceId,
            branchId,
            sourceNumber: invRow?.invoiceNumber ?? String(invoiceId),
          },
          kind: "FEE",
          method: src.paymentMethod as "CARD" | "TRANSFER" | "WALLET" | "CHECK",
          amount: toDbMoney(take),
          sourceReceiptIds: [Number(src.id)],
          customerId: invRow?.customerId != null ? Number(invRow.customerId) : null,
        },
        { userId: actor.userId, branchId, role: actor.role },
      );
    }
  }
}

/** READY → DELIVERED داخل معاملة خارجية قائمة (يُستخدَم في التسليم الفردي وجرد الرفّ الذري). */
export async function deliverWorkOrderInTx(
  tx: Tx,
  input: DeliverWorkOrderInput,
  actor: Actor & { role?: string },
): Promise<DeliverWorkOrderTxResult> {
  // دفعة التسليم قبضٌ ذاتي من الموظف؛ نرفض غير النقدي قبل فحص idempotency وقفل الأمر.
  const rawLegs: DeliverWorkOrderPaymentLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments
      : input.payment
        ? [input.payment]
        : [];
  validateDeliverPaymentLegs(rawLegs);
  {
    const requestFingerprint = input.clientRequestId ? idempotencyHash(input) : null;
    // Idempotency: double-click / network-retry ⇒ return the already-created invoice.
    if (input.clientRequestId) {
      const existingId = await checkIdempotency(tx, "workOrder.deliver", input.clientRequestId, requestFingerprint);
      if (existingId != null) {
        const inv = (await tx.select({ invoiceNumber: invoices.invoiceNumber, status: invoices.status })
          .from(invoices).where(eq(invoices.id, existingId)).limit(1))[0];
        return {
          workOrderId: input.workOrderId,
          invoiceId: existingId,
          invoiceNumber: inv?.invoiceNumber ?? "",
          status: inv?.status ?? "PENDING",
          idempotentReplay: true as const,
          branchId: actor.branchId ?? 0,
        };
      }
    }
    if (input.confirmFeeRefund === true) {
      const [previewWo] = await tx
        .select({ branchId: workOrders.branchId, invoiceId: workOrders.invoiceId })
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1);
      if (previewWo) {
        const cashFeeNet =
          input.convertToDirectPickup === true
            ? await workOrderFeeHeldCashNet(tx, input.workOrderId)
            : money(0);
        const invCashFeeNet =
          previewWo.invoiceId != null
            ? (await invoiceFeeHeldStatsTx(tx, Number(previewWo.invoiceId))).cashNet
            : money(0);
        if (cashFeeNet.gt(0) || invCashFeeNet.gt(0)) {
          const cashShift = await resolveBranchCashShiftTx(
            tx,
            Number(previewWo.branchId),
            input.refundShiftId ?? null,
          );
          await lockMaterializedCashReceiptSourceForWrite(tx, {
            branchId: Number(previewWo.branchId),
            shiftId: cashShift.shiftId,
            cashBucket: "DRAWER",
            paymentMethod: "CASH",
            status: "COMPLETED",
            approvalStatus: "APPROVED",
          });
        }
      }
    }
    const wo = await loadWorkOrder(tx, input.workOrderId);
    assertWorkOrderBranch(wo, actor);
    if (input.clientRequestId) {
      const replayAfterLock = await checkIdempotency(tx, "workOrder.deliver", input.clientRequestId, requestFingerprint, { forUpdate: true });
      if (replayAfterLock != null) {
        const inv = (await tx.select({ invoiceNumber: invoices.invoiceNumber, status: invoices.status })
          .from(invoices).where(eq(invoices.id, replayAfterLock)).limit(1))[0];
        return {
          workOrderId: input.workOrderId,
          invoiceId: replayAfterLock,
          invoiceNumber: inv?.invoiceNumber ?? "",
          status: inv?.status ?? "PENDING",
          idempotentReplay: true as const,
          branchId: Number(wo.branchId),
        };
      }
    }
    if (wo.status !== "READY") throw new TRPCError({ code: "BAD_REQUEST", message: "الأمر ليس جاهزاً للتسليم" });
    // (حُذف حارسُ اعتماد التصميم — قرار المالك ١/٩/٢٦؛ التعليل في `lifecycle.startWorkOrder`.)
    // إخوةُ السلّة الواحدة: التسليمُ المباشر مخرجٌ ثالثٌ كان يفلت من حارس الإرسال الجزئيّ،
    // ومسوّدةٌ كلُّها أوامرُ شغل لا تصل إليه أصلاً (لا فاتورة بضاعةٍ لها).
    await assertSiblingsReady(tx, {
      draftId: wo.draftId,
      branchId: Number(wo.branchId),
      orderNumber: wo.orderNumber,
      excludeWorkOrderId: input.workOrderId,
      confirmed: input.partialDispatchConfirmed === true,
      action: "deliver",
    });
    // أمرٌ مخصّص للتوصيل لا يجوز إغلاقه من مسار الاستلام المباشر. هذا المسار لا ينشئ
    // deliveryConsignment؛ السماح به كان يحوّل الأمر إلى DELIVERED ثم يُسقطه من طابور
    // التوصيل بلا أي سجل يستطيع المندوب/الشركة رؤيته.
    if (wo.hasDelivery && input.convertToDirectPickup === true) {
      await assertNoLiveConsignment(tx, Number(wo.id), "deliver", wo.invoiceId);
      const feeHeld = await workOrderFeeHeldNet(tx, Number(wo.id));
      const invFeeStats =
        wo.invoiceId != null ? await invoiceFeeHeldStatsTx(tx, Number(wo.invoiceId), { lock: true }) : null;
      const invHeld = invFeeStats?.remainingNet ?? money(0);
      const totalFeeHeld = round2(feeHeld.plus(invHeld));
      if (totalFeeHeld.gt(0)) {
        if (input.confirmFeeRefund !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر تحويل الطلب للاستلام المباشر قبل ردّ أمانة أجرة التوصيل",
              why: `يوجد مبلغ أجرة توصيل مقبوض مقدّماً (${totalFeeHeld.toFixed(2)} د.ع) لم يُردّ للزبون بعد`,
              doThis: "أكّد ردّ أمانة أجرة التوصيل للزبون أو استردّها من نافذة تحويل طريقة الاستلام أولاً ثم سلّم الطلب",
            }),
          });
        }
        if (feeHeld.gt(0)) {
          await refundWorkOrderDeliveryFeeHeld(tx, {
            workOrderId: Number(wo.id),
            invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? input.managerOverrideByUserId ?? null,
            reason: "ردّ أمانة أجرة توصيل عند التحويل للاستلام المباشر وقت التسليم",
          });
        }
        if (invHeld.gt(0) && wo.invoiceId != null) {
          await refundDeliverInvoiceFeeTx(tx, {
            workOrderId: Number(wo.id),
            invoiceId: Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            amount: invHeld,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? input.managerOverrideByUserId ?? null,
            reason: "ردّ أمانة أجرة توصيل الفاتورة عند التحويل للاستلام المباشر وقت التسليم",
          });
        }
      }
      await tx
        .update(workOrders)
        .set({
          hasDelivery: false,
          deliveryCost: "0.00",
          deliveryFeeCollection: "COURIER",
        })
        .where(eq(workOrders.id, Number(wo.id)));
      if (wo.invoiceId != null) {
        await tx
          .update(invoices)
          .set({
            hasDelivery: false,
            deliveryAddress: null,
            deliveryPhone: null,
            deliveryGovernorate: null,
            plannedDeliveryFee: "0.00",
            deliveryFeeCollection: "COURIER",
          })
          .where(eq(invoices.id, Number(wo.invoiceId)));
      }
      wo.hasDelivery = false;
      wo.deliveryCost = "0.00";
      wo.deliveryFeeCollection = "COURIER";
      await recordWorkOrderEvent(tx, {
        workOrderId: Number(wo.id),
        eventType: "DELIVERY_RECLASSIFIED",
        actorUserId: actor.userId,
        branchId: Number(wo.branchId),
        seq: `pickup-${Date.now()}`,
        payload: { hasDelivery: false, convertedAtHandover: true, refundedFee: totalFeeHeld.toFixed(2) },
      });
    }
    if (wo.hasDelivery) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "هذا الطلب مخصّص للتوصيل — أسنده من «إدارة التوصيل» ولا تستخدم التسليم المباشر",
      });
    }
    await assertNoLiveConsignment(tx, Number(wo.id), "deliver", wo.invoiceId);
    await detachWorkOrderFromOpenFulfillmentRequestsTx(tx, {
      workOrderId: Number(wo.id),
      invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
      actorUserId: actor.userId,
      reason: "تسليم مباشر لأمر الشغل بالفرع",
    });

    // معالجة التسليم المباشر لأمر شغل سبق إصدار فاتورته عند الإسناد للتوصيل ثم أُلغي الإسناد
    // أو أُعيد الطرد إلى READY دون عكس البيع: نسوّي الفاتورة القائمة دون إنشاء فاتورة أو SALE ثانٍ.
    // الترتيب القياسي الصارم للأقفال: workOrders -> shifts -> cashSource -> customers -> invoices.
    const priorInvoicePreview =
      wo.invoiceId != null
        ? (
            await tx
              .select({
                id: invoices.id,
                status: invoices.status,
                customerId: invoices.customerId,
                total: invoices.total,
                returnedTotal: invoices.returnedTotal,
                paidAmount: invoices.paidAmount,
              })
              .from(invoices)
              .where(eq(invoices.id, Number(wo.invoiceId)))
              .limit(1)
          )[0] ?? null
        : null;
    if (wo.invoiceId != null && !priorInvoicePreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر تسليم الطلب — الفاتورة المرتبطة غير موجودة",
          why: `امر الشغل مرتبط بمعرف فاتورة (${Number(wo.invoiceId)}) غير موجود في السجلات`,
          doThis: "راجع سجل الفواتير المرتبطة بالطلب مع المدير قبل اعادة المحاولة",
        }),
      });
    }
    const hasLivePriorInvoice =
      priorInvoicePreview != null && !isDeadInvoiceStatus(priorInvoicePreview.status);

    if (hasLivePriorInvoice) {
      const invPreview = priorInvoicePreview!;
      const activeLegs = rawLegs.filter((leg) => !money(leg.amount ?? "0").isZero());
      for (const leg of rawLegs) {
        const legAmt = money(leg.amount ?? "0");
        if (legAmt.lt(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "المبلغ المدفوع لا يمكن أن يكون سالباً",
              why: `المبلغ المُرسَل (${legAmt.toFixed(2)}) أقل من الصفر`,
              doThis: "أدخل مبلغاً موجباً أو صفراً عند التسليم",
            }),
          });
        }
        if (
          legAmt.gt(0) &&
          leg.method !== "CASH" &&
          !leg.reference?.trim() &&
          leg.externalPaymentAttemptId == null
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "مرجع عملية البطاقة/التحويل مطلوب",
              why: "وسائل الدفع غير النقدية تتطلّب رقم مرجع لإثبات التحصيل",
              doThis: "أدخل رقم مرجع عملية البطاقة أو التحويل ثم أعد المحاولة",
            }),
          });
        }
      }
      const paidNow = round2(
        activeLegs.reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)),
      );
      const hasCashLeg = activeLegs.some((leg) => leg.method === "CASH");

      const receptionShiftRow =
        input.skipShiftAttribution && paidNow.isZero()
          ? undefined
          : (
              await tx
                .select({ id: shifts.id })
                .from(shifts)
                .where(
                  and(
                    eq(shifts.userId, actor.userId),
                    eq(shifts.branchId, Number(wo.branchId)),
                    eq(shifts.status, "OPEN"),
                    eq(shifts.shiftType, "RECEPTION"),
                  ),
                )
                .for("update")
                .limit(1)
            )[0];
      const deliveryShiftId = receptionShiftRow ? Number(receptionShiftRow.id) : null;
      if (hasCashLeg && paidNow.gt(0) && deliveryShiftId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر قبض دفعة التسليم نقداً بلا وردية استقبال مفتوحة",
            why: "لا يجوز إدخال نقد في درج الاستقبال (DRAWER) دون وردية RECEPTION مفتوحة للمستخدم الحالي",
            doThis: "افتح وردية RECEPTION أولاً ثم أعد تنفيذ التسليم والتحصيل",
          }),
        });
      }
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: Number(wo.branchId),
        shiftId: deliveryShiftId,
        cashBucket: hasCashLeg && paidNow.gt(0) ? "DRAWER" : null,
        paymentMethod: hasCashLeg ? "CASH" : (activeLegs[0]?.method ?? "CASH"),
        status: paidNow.gt(0) ? "COMPLETED" : "PENDING",
        approvalStatus: "APPROVED",
      });

      const previewEffectiveCustomerId =
        invPreview.customerId != null
          ? Number(invPreview.customerId)
          : wo.customerId != null
            ? Number(wo.customerId)
            : null;
      const previewCharges = await tx
        .select({
          amount: fulfillmentCharges.amount,
          paidAmount: fulfillmentCharges.paidAmount,
        })
        .from(fulfillmentCharges)
        .where(
          and(
            eq(fulfillmentCharges.invoiceId, Number(invPreview.id)),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
          ),
        );
      const previewExtraUnpaid = previewCharges.reduce(
        (sum, c) =>
          sum.plus(
            round2(money(c.amount).minus(money(c.paidAmount))).gt(0)
              ? round2(money(c.amount).minus(money(c.paidAmount)))
              : money(0),
          ),
        money(0),
      );
      const previewGoodsRemaining = round2(
        money(invPreview.total)
          .minus(money(invPreview.returnedTotal ?? "0"))
          .minus(money(invPreview.paidAmount ?? "0")),
      );
      const previewRemainingAfterPay = round2(
        (previewGoodsRemaining.gt(0) ? previewGoodsRemaining : money(0))
          .plus(previewExtraUnpaid)
          .minus(paidNow),
      );
      const woPaymentMode = (wo.paymentMode ?? "PREPAID") as CodPaymentMode;
      const isElevated = actor.role === "manager" || actor.role === "admin";
      // C-03: قفل الفاتورة قبل العميل (workOrder -> shift/cashSource -> invoice -> customer -> charges)
      // لمنع انقلاب ABBA مع مسارات تحصيل الفواتير والسندات التي تقفل الفاتورة قبل العميل.
      const [existingInv] = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, Number(wo.invoiceId)))
        .for("update")
        .limit(1);
      if (!existingInv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تسليم الطلب — الفاتورة المرتبطة غير موجودة",
            why: `أمر الشغل مرتبط بمعرّف فاتورة (${Number(wo.invoiceId)}) غير موجود في السجلات`,
            doThis: "راجع سجل الفواتير المرتبطة بالطلب مع المدير قبل إعادة المحاولة",
          }),
        });
      }
      if (isDeadInvoiceStatus(existingInv.status)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر التسليم المباشر على فاتورةٌ صادرة سلفاً بحالة منتهية",
            why: `الفاتورة المرتبطة ${existingInv.invoiceNumber} بحالة ${existingInv.status} (ملغاة أو مرتجعة)`,
            doThis: "راجع حالة الفاتورة المرتبطة بالطلب قبل محاولة التسليم المباشر",
          }),
        });
      }
      if (
        invPreview.customerId == null &&
        previewEffectiveCustomerId != null &&
        previewRemainingAfterPay.gt(0) &&
        !(await readOpeningWindowState(tx)).active
      ) {
        const hasCreditOverride = Boolean(
          input.addToCustomerDebt && (isElevated || input.managerOverrideByUserId != null),
        );
        if (!hasCreditOverride) {
          await assertCreditLimit(
            tx,
            previewEffectiveCustomerId,
            previewRemainingAfterPay,
            Number(wo.branchId),
            woPaymentMode,
          );
        }
      }
      if (previewEffectiveCustomerId != null) {
        await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, previewEffectiveCustomerId))
          .for("update")
          .limit(1);
      }

      const lockedCharges = (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(
            and(
              eq(fulfillmentCharges.invoiceId, Number(existingInv.id)),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .orderBy(asc(fulfillmentCharges.id))
          .for("update")
      ).filter((c) => money(chargeRemaining(c)).gt(0));
      const extraUnpaid = lockedCharges.reduce(
        (sum, c) => sum.plus(money(chargeRemaining(c))),
        money(0),
      );
      const goodsRemainingRaw = round2(
        money(existingInv.total)
          .minus(money(existingInv.returnedTotal ?? "0"))
          .minus(money(existingInv.paidAmount ?? "0")),
      );
      const goodsRemaining = goodsRemainingRaw.gt(0)
        ? goodsRemainingRaw
        : money(0);
      const existingRemaining = round2(goodsRemaining.plus(extraUnpaid));
      if (paidNow.gt(existingRemaining)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `دفعة التسليم (${paidNow.toFixed(2)}) تتجاوز المتبقي على الفاتورة ${existingInv.invoiceNumber} (${existingRemaining.toFixed(2)})`,
            why: `إجمالي الفاتورة ${money(existingInv.total).toFixed(2)} والمسدَّد سابقاً ${money(existingInv.paidAmount ?? "0").toFixed(2)}`,
            doThis: `أدخل مبلغاً لا يتجاوز المتبقي (${existingRemaining.toFixed(2)}) د.ع`,
          }),
        });
      }

      const remainingAfterPay = round2(existingRemaining.minus(paidNow));
      const effectiveCustomerId =
        existingInv.customerId != null
          ? Number(existingInv.customerId)
          : wo.customerId != null
            ? Number(wo.customerId)
            : null;
      if (
        effectiveCustomerId != null &&
        effectiveCustomerId !== previewEffectiveCustomerId
      ) {
        await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, effectiveCustomerId))
          .for("update")
          .limit(1);
      }

      let existingDebtApprovalMode: DirectCreditApprovalMode | null = null;
      if (remainingAfterPay.gt(0)) {
        if (!input.addToCustomerDebt) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن تسليم الطلب بمتبقٍ مالي غير مستحصل — لهذا الطلب فاتورةٌ صادرة سلفاً",
              why: `يوجد متبقٍ غير مدفوع بقيمة ${remainingAfterPay.toFixed(2)} د.ع على الفاتورة ${existingInv.invoiceNumber}`,
              doThis: "حصّل كامل المبلغ المتبقي عند التسليم أو فعّل خيار البيع الآجل",
            }),
          });
        }
        if (effectiveCustomerId == null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "طلب الخدمة الآجل يتطلب عميلاً محدداً",
              why: `يتبقّى مبلغ ${remainingAfterPay.toFixed(2)} د.ع ولا يوجد عميل مرتبط بالطلب أو الفاتورة`,
              doThis: "اربط أمر الشغل بعميل مسجّل أولاً أو حصّل كامل المتبقي عند التسليم",
            }),
          });
        }
        existingDebtApprovalMode = await authorizeDirectCreditHandoverTx(tx, {
          customerId: effectiveCustomerId,
          branchId: Number(wo.branchId),
          unpaidAmount: remainingAfterPay,
          alreadyBookedAmount: existingInv.customerId != null ? goodsRemaining : money(0),
          actor,
          isElevated,
          managerOverrideByUserId: input.managerOverrideByUserId,
        });
        if (
          requiresFullPaymentAtHandover(woPaymentMode, !!wo.hasDelivery, {
            allowCreditConversion: existingDebtApprovalMode != null,
          })
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: COD_PICKUP_PAYMENT_ERROR_AR(remainingAfterPay.toFixed(2)),
          });
        }
      }
      const nextExistingPaymentMode: CodPaymentMode =
        remainingAfterPay.gt(0) && input.addToCustomerDebt ? "CREDIT" : woPaymentMode;

      const splitPlan = paidNow.gt(0)
        ? allocateCombinedPaymentLegs({
            goodsDue: goodsRemaining,
            extraTotal: extraUnpaid,
            legs: activeLegs.map((leg) => ({
              method: leg.method,
              amount: toDbMoney(money(leg.amount)),
              reference: leg.reference?.trim() || null,
              externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
              externalPaymentDeviceId: leg.externalPaymentDeviceId ?? null,
            })),
          })
        : null;
      const goodsPaidNow = splitPlan
        ? money(splitPlan.split.upfrontGoods)
        : money(0);
      const extraPaidNow = splitPlan
        ? money(splitPlan.split.upfrontExtra)
        : money(0);

      const nextPaidAmount = round2(
        money(existingInv.paidAmount ?? "0").plus(goodsPaidNow),
      );
      const nextInvStatus = computeInvoiceStatus(
        String(existingInv.total),
        toDbMoney(nextPaidAmount),
        String(existingInv.returnedTotal ?? "0"),
      );

      if (paidNow.gt(0) && splitPlan) {
        const chargePendings = lockedCharges.map((ch) => ({
          ch,
          rem: money(chargeRemaining(ch)),
        }));
        let nextPaymentMethod: string | null = existingInv.paymentMethod ?? null;
        for (let idx = 0; idx < activeLegs.length; idx++) {
          const leg = activeLegs[idx]!;
          const alloc = splitPlan.allocations[idx]!;
          const legGoodsAmt = money(alloc.goodsAmount);
          const legExtraAmt = money(alloc.chargeAmount);
          const legTotalAmt = money(leg.amount);
          let legReference = leg.reference?.trim() || null;

          if (
            (input as { enforceExternalPaymentProof?: boolean })
              .enforceExternalPaymentProof &&
            leg.method !== "CASH" &&
            (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذر تسليم امر الشغل بدفعة غير نقدية غير موثقة",
                why: "التحصيل بوسيلة غير نقدية يتطلب تاكيد محاولة الدفع الخارجي اولا",
                doThis: "اكد عملية الدفع الخارجي ثم اعد تنفيذ التسليم",
              }),
            });
          }
          if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
            const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
              tx,
              {
                branchId: Number(wo.branchId),
                channel: "SALES_COLLECTION",
                method: leg.method,
                amount: toDbMoney(legTotalAmt),
                attemptId: leg.externalPaymentAttemptId,
                deviceId: leg.externalPaymentDeviceId ?? null,
              },
              actor,
            );
            legReference = lockedAttempt.externalReference;
          }
          const createdReceiptIds: number[] = [];
          if (legGoodsAmt.gt(0)) {
            const rRes = await tx.insert(receipts).values({
              branchId: Number(wo.branchId),
              shiftId: leg.method === "CASH" ? deliveryShiftId : null,
              direction: "IN",
              amount: toDbMoney(legGoodsAmt),
              paymentMethod: leg.method,
              cashBucket: leg.method === "CASH" ? "DRAWER" : null,
              status: "COMPLETED",
              approvalStatus: "APPROVED",
              referenceNumber: legReference,
              invoiceId: Number(existingInv.id),
              createdBy: actor.userId,
            });
            const goodsReceiptId = extractInsertId(rRes);
            createdReceiptIds.push(goodsReceiptId);
            const paymentRole = paymentAssetRole(
              leg.method,
              leg.method === "CASH" ? "DRAWER" : null,
              "IN",
            );
            const paymentPostingSource = {
              roleDebits: { [paymentRole]: legGoodsAmt },
              roleCredits: { AR: legGoodsAmt },
            };
            await postEntry(tx, {
              entryType: "PAYMENT_IN",
              branchId: Number(wo.branchId),
              invoiceId: Number(existingInv.id),
              receiptId: goodsReceiptId,
              customerId: effectiveCustomerId,
              amount: legGoodsAmt,
              paymentMethod: leg.method,
              postingIntent: createPostingIntent(
                "PAYMENT_IN_CUSTOMER",
                "PAYMENT_IN",
                [debitLine(paymentRole, legGoodsAmt), creditLine("AR", legGoodsAmt)],
                paymentPostingSource,
              ),
              postingSourceComponents: paymentPostingSource,
            });
          }
          if (legExtraAmt.gt(0)) {
            if (
              leg.method !== "CASH" &&
              leg.method !== "CARD" &&
              leg.method !== "TRANSFER" &&
              leg.method !== "WALLET"
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذّر تحصيل الأجور الإضافية بهذه الوسيلة",
                  why: "الوسيلة المختارة غير مفعلة لقبض الأجور المرتبطة بالفاتورة",
                  doThis: "اختر نقداً أو بطاقة أو تحويلاً أو محفظة إلكترونية",
                }),
              });
            }
            let remCharge = legExtraAmt;
            const chargeAllocs: Array<{ chargeId: number; amount: string }> = [];
            for (const item of chargePendings) {
              if (!remCharge.gt(0)) break;
              if (!item.rem.gt(0)) continue;
              const take = remCharge.lt(item.rem) ? remCharge : item.rem;
              chargeAllocs.push({ chargeId: item.ch.id, amount: toDbMoney(take) });
              item.rem = item.rem.minus(take);
              remCharge = remCharge.minus(take);
            }
            const chargeCollection = await collectInvoiceChargesInTx(
              tx,
              {
                branchId: Number(wo.branchId),
                invoiceId: Number(existingInv.id),
                customerId: existingInv.customerId ?? effectiveCustomerId,
                clientRequestId:
                  input.clientRequestId ?? `WO-DELIVER:${wo.id}:${existingInv.id}`,
                sourceHash: idempotencyHash({
                  workOrderId: wo.id,
                  invoiceId: existingInv.id,
                  clientRequestId: input.clientRequestId ?? null,
                  idx,
                }),
                paymentIndex: idx,
                tender: {
                  method: leg.method,
                  cashBucket: leg.method === "CASH" ? "DRAWER" : null,
                  shiftId: leg.method === "CASH" ? deliveryShiftId : null,
                  reference: legReference,
                  externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
                },
                allocations: chargeAllocs,
                skipCounterSettlement: true,
              },
              actor,
            );
            createdReceiptIds.push(chargeCollection.receiptId);
          }
          if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
            await consumeExternalReceiptAllocationsTx(
              tx,
              {
                branchId: Number(wo.branchId),
                channel: "SALES_COLLECTION",
                method: leg.method,
                amount: toDbMoney(legTotalAmt),
                attemptId: leg.externalPaymentAttemptId,
                deviceId: leg.externalPaymentDeviceId ?? null,
              },
              createdReceiptIds,
              actor,
            );
          }
          nextPaymentMethod = mixedAwarePaymentMethod(
            nextPaymentMethod,
            leg.method,
          );
        }

        if (goodsPaidNow.plus(extraPaidNow).gt(0)) {
          await tx
            .update(invoices)
            .set({
              paidAmount: toDbMoney(nextPaidAmount),
              status: nextInvStatus,
              paymentMethod: nextPaymentMethod,
              paymentDate: new Date(),
              ...(nextExistingPaymentMode === "CREDIT" && existingInv.paymentMode !== "CREDIT"
                ? { paymentMode: "CREDIT" as const }
                : {}),
              ...(existingInv.customerId == null && effectiveCustomerId != null
                ? { customerId: effectiveCustomerId }
                : {}),
              ...(existingInv.shiftId == null && deliveryShiftId != null
                ? { shiftId: deliveryShiftId }
                : {}),
            })
            .where(eq(invoices.id, Number(existingInv.id)));
        }

        const goodsRemAfter = round2(goodsRemaining.minus(goodsPaidNow));
        if (existingInv.customerId != null) {
          if (goodsPaidNow.gt(0)) {
            await adjustCustomerBalance(
              tx,
              Number(existingInv.customerId),
              goodsPaidNow.neg(),
            );
          }
        } else if (effectiveCustomerId != null && goodsRemAfter.gt(0)) {
          await adjustCustomerBalance(tx, effectiveCustomerId, goodsRemAfter);
        }
      } else if (
        (existingInv.customerId == null && effectiveCustomerId != null) ||
        (existingInv.shiftId == null && deliveryShiftId != null) ||
        (nextExistingPaymentMode === "CREDIT" && existingInv.paymentMode !== "CREDIT")
      ) {
        await tx
          .update(invoices)
          .set({
            ...(existingInv.customerId == null && effectiveCustomerId != null
              ? { customerId: effectiveCustomerId }
              : {}),
            ...(existingInv.shiftId == null && deliveryShiftId != null
              ? { shiftId: deliveryShiftId }
              : {}),
            ...(nextExistingPaymentMode === "CREDIT" && existingInv.paymentMode !== "CREDIT"
              ? { paymentMode: "CREDIT" as const }
              : {}),
          })
          .where(eq(invoices.id, Number(existingInv.id)));
        const goodsRemAfter = goodsRemaining;
        if (existingInv.customerId == null && effectiveCustomerId != null && goodsRemAfter.gt(0)) {
          await adjustCustomerBalance(tx, effectiveCustomerId, goodsRemAfter);
        }
      }

      const deliveredAt = new Date();
      await tx
        .update(receipts)
        .set({ invoiceId: Number(existingInv.id) })
        .where(
          and(
            eq(receipts.workOrderId, Number(wo.id)),
            eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
            isNull(receipts.invoiceId),
          ),
        );
      if (existingInv.hasDelivery) {
        const invFeeStatsOnDeliver = await invoiceFeeHeldStatsTx(tx, Number(existingInv.id), { lock: true });
        if (invFeeStatsOnDeliver.remainingNet.gt(0)) {
          if (input.confirmFeeRefund !== true) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر تسليم الطلب مباشرةً قبل ردّ أمانة أجرة توصيل الفاتورة",
                why: `على الفاتورة أمانة أجرة توصيل مقبوضة بقيمة ${invFeeStatsOnDeliver.remainingNet.toFixed(2)} د.ع`,
                doThis: "أكّد ردّ أمانة أجرة التوصيل للزبون أو حوّل الفاتورة لاستلام مباشر أولاً",
              }),
            });
          }
          await refundDeliverInvoiceFeeTx(tx, {
            workOrderId: Number(wo.id),
            invoiceId: Number(existingInv.id),
            branchId: Number(wo.branchId),
            amount: invFeeStatsOnDeliver.remainingNet,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? input.managerOverrideByUserId ?? null,
            reason: "ردّ أمانة أجرة توصيل الفاتورة عند التسليم المباشر",
          });
        }
        await tx
          .update(invoices)
          .set({
            hasDelivery: false,
            deliveryAddress: null,
            deliveryPhone: null,
            deliveryGovernorate: null,
            plannedDeliveryFee: "0.00",
            deliveryFeeCollection: "COURIER",
          })
          .where(eq(invoices.id, Number(existingInv.id)));
      }
      await tx
        .update(workOrders)
        .set({
          status: "DELIVERED",
          kanbanState: "NORMAL",
          blockedReason: null,
          deliveredAt,
          ...(nextExistingPaymentMode === "CREDIT" && wo.paymentMode !== "CREDIT"
            ? { paymentMode: "CREDIT" as const }
            : {}),
        })
        .where(eq(workOrders.id, Number(wo.id)));

      await recordWorkOrderEvent(tx, {
        workOrderId: Number(wo.id),
        eventType: "DELIVERED",
        fromStatus: wo.status,
        toStatus: "DELIVERED",
        payload: {
          invoiceId: Number(existingInv.id),
          invoiceNumber: existingInv.invoiceNumber,
          paidNow: toDbMoney(paidNow),
          reusedPriorInvoice: true,
          ...(existingDebtApprovalMode
            ? {
                paymentMode: nextExistingPaymentMode,
                debtApprovalMode: existingDebtApprovalMode,
                managerOverrideByUserId: input.managerOverrideByUserId ?? null,
              }
            : {}),
        },
        actorUserId: actor.userId,
        branchId: Number(wo.branchId),
        seq: Number(existingInv.id),
      });

      await closeWorkOrderDirectHandoverCustodyTx(tx, {
        workOrderId: Number(wo.id),
        branchId: Number(wo.branchId),
        invoiceId: Number(existingInv.id),
        actorUserId: actor.userId,
        operationId:
          input.clientRequestId ??
          `workOrder.deliver:${wo.id}:v${Number(wo.version ?? 0)}`,
      });

      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(wo.branchId) },
        {
          action: "workOrder.deliver",
          entityType: "workOrder",
          entityId: Number(wo.id),
          branchId: Number(wo.branchId),
          oldValue: { status: wo.status, invoiceId: Number(existingInv.id) },
          newValue: {
            status: "DELIVERED",
            invoiceId: Number(existingInv.id),
            invoiceNumber: existingInv.invoiceNumber,
            invoiceStatus: nextInvStatus,
            paidNow: toDbMoney(paidNow),
            reusedPriorInvoice: true,
          },
        },
      );

      await syncInvoiceSadaqahInTx(tx, Number(existingInv.id), actor.userId);

      if (input.clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "workOrder.deliver",
          input.clientRequestId,
          Number(existingInv.id),
          requestFingerprint,
        );
      }

      return {
        workOrderId: Number(wo.id),
        invoiceId: Number(existingInv.id),
        invoiceNumber: existingInv.invoiceNumber,
        status: nextInvStatus,
        branchId: Number(wo.branchId),
      };
    }

    await repairWorkOrderBaseUnitSnapshotInTx(tx, wo);

    const baseSnapshot = requireWorkOrderBaseSnapshot(wo as any);
    if (baseSnapshot) await assertBaseProductUnitBinding(tx, baseSnapshot);

    const salePrice = money(wo.salePrice);
    const materialsCost = money(wo.materialsCost);
    const laborCost = money(wo.laborCost);
    const costTotal = round2(materialsCost.plus(laborCost));

    const linkedChargeEvents = await tx
      .select({ payload: workOrderEvents.payload })
      .from(workOrderEvents)
      .where(
        and(
          eq(workOrderEvents.workOrderId, Number(wo.id)),
          eq(workOrderEvents.eventType, "CHECKOUT_CHARGES_LINKED"),
        ),
      );
    const linkedChargeIds: number[] = [];
    for (const ev of linkedChargeEvents) {
      let parsed: unknown = ev.payload;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = null;
        }
      }
      const rawIds =
        parsed && typeof parsed === "object" && Array.isArray((parsed as { chargeIds?: unknown }).chargeIds)
          ? (parsed as { chargeIds: unknown[] }).chargeIds
          : [];
      for (const rawId of rawIds) {
        const numId = Number(rawId);
        if (Number.isSafeInteger(numId) && numId > 0 && !linkedChargeIds.includes(numId)) {
          linkedChargeIds.push(numId);
        }
      }
    }
    // Credit-sale guard & shift lock first (workOrder -> shift/cashSource -> customer -> charges -> receipts -> invoice)
    const activeLegs = rawLegs.filter((leg) => !money(leg.amount ?? "0").isZero());
    for (const leg of rawLegs) {
      const legAmt = money(leg.amount ?? "0");
      if (legAmt.lt(0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "المبلغ المدفوع لا يمكن أن يكون سالباً" });
      }
      if (
        legAmt.gt(0) &&
        leg.method !== "CASH" &&
        !leg.reference?.trim() &&
        leg.externalPaymentAttemptId == null
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "مرجع عملية البطاقة/التحويل مطلوب" });
      }
    }
    const paidNow = round2(
      activeLegs.reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)),
    );
    const hasCashLeg = activeLegs.some((leg) => leg.method === "CASH");

    const receptionShiftRow =
      input.skipShiftAttribution && paidNow.isZero()
        ? undefined
        : (
            await tx
              .select({ id: shifts.id })
              .from(shifts)
              .where(and(
                eq(shifts.userId, actor.userId),
                eq(shifts.branchId, Number(wo.branchId)),
                eq(shifts.status, "OPEN"),
                eq(shifts.shiftType, "RECEPTION"),
              ))
              .for("update")
              .limit(1)
          )[0];
    const deliveryShiftId = receptionShiftRow ? Number(receptionShiftRow.id) : null;
    if (deliveryShiftId != null || !(hasCashLeg && paidNow.gt(0))) {
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: Number(wo.branchId),
        shiftId: deliveryShiftId,
        cashBucket: hasCashLeg && paidNow.gt(0) ? "DRAWER" : null,
        paymentMethod: hasCashLeg ? "CASH" : (activeLegs[0]?.method ?? "CASH"),
        status: paidNow.gt(0) ? "COMPLETED" : "PENDING",
        approvalStatus: "APPROVED",
      });
    }
    if (wo.customerId) {
      await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, Number(wo.customerId)))
        .for("update")
        .limit(1);
    }

    const lockedWoCharges = linkedChargeIds.length
      ? await tx
          .select()
          .from(fulfillmentCharges)
          .where(
            and(
              inArray(fulfillmentCharges.id, linkedChargeIds),
              isNull(fulfillmentCharges.invoiceId),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .orderBy(asc(fulfillmentCharges.id))
          .for("update")
      : [];
    const woUnpaidCharges = lockedWoCharges.filter((c) =>
      money(chargeRemaining(c)).gt(0),
    );
    const woExtraUnpaid = round2(
      woUnpaidCharges.reduce((sum, c) => sum.plus(money(chargeRemaining(c))), money(0)),
    );
    const depositPaid = round2(money(wo.deposit ?? "0"));
    const pendingDeferredRefunds = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          eq(receipts.workOrderId, Number(wo.id)),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          like(receipts.internalNote, "WORK_ORDER_CUSTOMER_REFUND:%:DEFERRED_APPLY%"),
          notLike(receipts.internalNote, "%:REPLACED_BY:%"),
          notLike(receipts.internalNote, "%:DISMISSED%"),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingDeferredRefunds.length > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسليم أمر الشغل قبل حسم رد العربون المعلّق",
          why: `يوجد طلب رد عربون غير نقدي معلّق (#${pendingDeferredRefunds[0]!.id}) على هذا الأمر بانتظار قرار المالك`,
          doThis: "اعتمد أو أغلق طلب رد العربون المعلّق أولاً ثم أعد تسليم الأمر",
        }),
      });
    }
    if (depositPaid.gt(salePrice)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسليم أمر الشغل — العربون يتجاوز سعر البيع",
          why: `العربون المقبوض (${depositPaid.toFixed(2)} د.ع) أكبر من سعر البيع (${salePrice.toFixed(2)} د.ع)`,
          doThis: "ردّ فرق العربون الزائد للعميل أولاً أو صحّح سعر البيع قبل التسليم",
        }),
      });
    }
    const appliedDepositParts = depositPaid.gt(0)
      ? await appliedCollectionsForWorkOrder(tx, Number(wo.id))
      : [];
    const appliedDepositTotal = round2(
      appliedDepositParts.reduce((sum, part) => sum.plus(money(part.amount)), money(0)),
    );
    const directDepositExpected = round2(depositPaid.minus(appliedDepositTotal));
    if (directDepositExpected.lt(0)) {
      throw new TRPCError({ code: "CONFLICT", message: "حصص العربون المطبقة تتجاوز عربون أمر الشغل" });
    }
    const appliedReceiptIds = Array.from(new Set(
      appliedDepositParts.map((part) => part.receiptId).filter((id): id is number => id != null),
    ));
    if (appliedDepositParts.some((part) => part.receiptId == null)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "عربون أمر الشغل يحتوي قبضاً قديماً بلا إيصال قابل لإثبات التنفيذ",
      });
    }
    const directDepositReceipts = await loadWorkOrderDepositReceiptSet(tx, wo, directDepositExpected.toFixed(2));
    let depositPaymentMethod: string | null = depositPaid.gt(0) ? (wo.paymentMethod ?? null) : null;
    for (const receipt of directDepositReceipts) depositPaymentMethod = mixedAwarePaymentMethod(depositPaymentMethod, receipt.paymentMethod);
    if (appliedReceiptIds.length) {
      const appliedReceipts = await tx
        .select({
          id: receipts.id,
          direction: receipts.direction,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
          paymentMethod: receipts.paymentMethod,
        })
        .from(receipts)
        .where(inArray(receipts.id, appliedReceiptIds))
        .for("update");
      const validIds = new Set(
        appliedReceipts
          .filter((receipt) => receipt.direction === "IN" && receipt.status === "COMPLETED" && receipt.approvalStatus === "APPROVED")
          .map((receipt) => Number(receipt.id)),
      );
      if (appliedReceiptIds.some((id) => !validIds.has(id))) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "لا يُحتسب عربون غير منفذ: يلزم إيصال IN بحالة COMPLETED واعتماد APPROVED",
        });
      }
      for (const receipt of appliedReceipts) {
        if (receipt.paymentMethod) {
          depositPaymentMethod = mixedAwarePaymentMethod(depositPaymentMethod, receipt.paymentMethod);
        }
      }
    }
    let effectiveInvoicePaymentMethod: string | null = depositPaymentMethod;
    for (const leg of activeLegs) {
      effectiveInvoicePaymentMethod = mixedAwarePaymentMethod(
        effectiveInvoicePaymentMethod,
        leg.method,
      );
    }
    const rawGoodsRemNew = salePrice.minus(depositPaid);
    const goodsRemainingNew = round2(
      rawGoodsRemNew.gt(0) ? rawGoodsRemNew : money(0),
    );
    const combinedTotalDue = round2(goodsRemainingNew.plus(woExtraUnpaid));
    if (paidNow.lt(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "المبلغ المدفوع لا يمكن أن يكون سالباً" });
    if (paidNow.gt(combinedTotalDue)) throw new TRPCError({ code: "BAD_REQUEST", message: "المبلغ المدفوع (مع العربون) يتجاوز إجمالي الأمر" });
    if (paidNow.lt(combinedTotalDue) && !wo.customerId)
      throw new TRPCError({ code: "BAD_REQUEST", message: "طلب الخدمة الآجل يتطلب عميلاً محدداً" });

    const newSplitPlan = paidNow.gt(0)
      ? allocateCombinedPaymentLegs({
          goodsDue: goodsRemainingNew,
          extraTotal: woExtraUnpaid,
          legs: activeLegs.map((leg) => ({
            method: leg.method,
            amount: toDbMoney(money(leg.amount)),
            reference: leg.reference?.trim() || null,
            externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: leg.externalPaymentDeviceId ?? null,
          })),
        })
      : null;
    const goodsPaidNow = newSplitPlan
      ? money(newSplitPlan.split.upfrontGoods)
      : money(0);
    const extraPaidNow = newSplitPlan
      ? money(newSplitPlan.split.upfrontExtra)
      : money(0);
    const totalPaid = round2(depositPaid.plus(goodsPaidNow));
    const unpaidPortion = round2(combinedTotalDue.minus(paidNow));
    const woPaymentMode = (wo.paymentMode ?? "PREPAID") as CodPaymentMode;
    const isDirectPickup = !wo.hasDelivery;
    const isElevated = actor.role === "manager" || actor.role === "admin";
    let newInvoiceDebtApprovalMode: DirectCreditApprovalMode | null = null;
    if (isDirectPickup && unpaidPortion.gt(0)) {
      if (input.addToCustomerDebt) {
        newInvoiceDebtApprovalMode = await authorizeDirectCreditHandoverTx(tx, {
          customerId: Number(wo.customerId),
          branchId: Number(wo.branchId),
          unpaidAmount: unpaidPortion,
          actor,
          isElevated,
          managerOverrideByUserId: input.managerOverrideByUserId,
        });
      } else if (requiresFullPaymentAtHandover(woPaymentMode, !!wo.hasDelivery)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: COD_PICKUP_PAYMENT_ERROR_AR(unpaidPortion.toFixed(2)),
        });
      } else if (input.enforceDebtApproval || input.addToCustomerDebt !== undefined) {
        if (!input.addToCustomerDebt) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا يمكن تسليم الطلب بمتبقٍ مالي غير مستحصل",
              why: `يوجد متبقٍ غير مدفوع بقيمة ${unpaidPortion.toFixed(2)} د.ع`,
              doThis: "استوفِ كامل المبلغ أو فعّل ترحيل المتبقي إلى ذمة العميل",
            }),
          });
        }
        if (!isElevated && !input.managerOverrideByUserId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "اعتماد المدير مطلوب لإضافة المتبقي لذمة العميل",
              why: `الموظف الحالي ليس مديراً ويلزم اعتماد مسؤول لتحويل ${unpaidPortion.toFixed(2)} د.ع لذمة العميل`,
              doThis: "أدخل بريد وكلمة مرور المدير لاعتماد العملية وإتمام التسليم",
            }),
          });
        }
      }
    }
    if (
      requiresFullPaymentAtHandover(woPaymentMode, !!wo.hasDelivery, {
        allowCreditConversion: newInvoiceDebtApprovalMode != null,
      }) &&
      unpaidPortion.gt(0)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: COD_PICKUP_PAYMENT_ERROR_AR(unpaidPortion.toFixed(2)),
      });
    }
    if (hasCashLeg && paidNow.gt(0) && deliveryShiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "افتح وردية RECEPTION قبل قبض دفعة أمر الشغل نقداً؛ لا يجوز DRAWER بلا وردية استقبال مقفلة",
      });
    }
    const effectiveInvoicePaymentMode: CodPaymentMode =
      isDirectPickup && unpaidPortion.gt(0) && input.addToCustomerDebt
        ? "CREDIT"
        : woPaymentMode;
    // ش١ (٥/٨): فاتورة التسليم تنتمي لوردية مُسلِّمها — كانت تُنشأ بلا shiftId فتسقط خارج
    // طابور فواتير المحطة (innerJoin shifts) وخارج نطاق reception.collectOnInvoice، بينما هي
    // **الحالة الأولى** لتسديد المتبقّي (عربونٌ مقبوض والباقي عند الاستلام). تُحلّ مبكراً وتُعاد
    // في إيصال الدفعة أدناه (نفس الوردية حتماً — لا انشطار درج).
    // مراجعة عدائية (٥/٨): الختم بوردية **RECEPTION حصراً** — openShiftIdTx المرن كان يلتقط
    // وردية RETAIL/PRINT_SERVICES الوحيدة فتسقط الفاتورة من طابور المحطة (innerJoin RECEPTION)
    // وتتضخّم Z تلك الوردية بمبيعاتٍ ليست لها. غيابها ⇒ null (سلوك ما قبل ش١، دلالة نظيفة).
    //
    // ⚠️ **موضعه هنا مُلزَمٌ بترتيب الأقفال** (فحص الحمل ٣٠/٨/٢٦ + مراجعة Codex على #901):
    // كان بعد العدّاد، ثم نُقل إلى ما بعد حارس الائتمان — وكلاهما خطأ لأنّ `assertCreditLimit`
    // **يقفل صفّ العميل**، فينتج ترتيب «عميل ← وردية» مقابل ترتيب البيع «وردية ← عميل»
    // (sale/create) ⇒ ABBA حين يتشارك بيعٌ وتسليمٌ متزامنان وردية الاستقبال نفسها والعميل نفسه.
    // الترتيب القانوني الوحيد: **وردية ← عميل ← عدّاد**، فيسبق هذا القفلُ كلَّ ما يمسّ العميل.
    // (أثرٌ جانبيّ مقصود: من لا وردية استقبالٍ له ويتجاوز سقف الائتمان معاً يرى رسالة الوردية
    // أوّلاً بدل رسالة الائتمان — كلتاهما حاجزٌ مشروع ولا أثر ماليّ للترتيب بينهما.)
    if (
      wo.customerId &&
      unpaidPortion.gt(0) &&
      newInvoiceDebtApprovalMode == null &&
      !(await readOpeningWindowState(tx)).active
    ) {
      const hasCreditOverride = Boolean(input.addToCustomerDebt && (isElevated || input.managerOverrideByUserId != null));
      if (!hasCreditOverride) {
        await assertCreditLimit(tx, Number(wo.customerId), unpaidPortion, Number(wo.branchId), effectiveInvoicePaymentMode);
      }
    }

    // Invoice number — collision-safe delivery invoice number inheriting unified tracking number
    const invoiceNumber = await resolveDeliveryInvoiceNumber(tx, wo.orderNumber, Number(wo.branchId));
    const status = computeInvoiceStatus(salePrice.toFixed(2), toDbMoney(totalPaid));
    const sourceId = workOrderInvoiceSourceId(wo);
    /**
     * **نسبة البيع لمنشئ الطلب لا للمُسلِّم** (١٩/٨ — قاعدة #638: «العمولة تتبع البائع
     * الأصليّ»). فاتورة أمر الشغل تُنشأ لحظة التسليم، وقد ينفّذه كاشيرٌ آخر عن الذي استقبل
     * الطلب وباعه فعلاً — فكان `createdBy = actor` ينسب البيعَ والعمولةَ للمُسلِّم، وتقارير
     * الموظفين تعرض اسمه، بينما البائع الحقيقيّ لا أثر له.
     *
     * وأثرُ المُسلِّم **يبقى كاملاً بلا عمودٍ جديد**: إيصال القبض بـ`createdBy = actor`،
     * والفاتورة تُختم بوردية المُسلِّم (`deliveryShiftId` أدناه) ⇒ النقد والدرج وZ كلّها
     * عليه — وهو الصحيح مالياً: النقد في درجه هو.
     */
    const sellerUserId = wo.createdBy != null ? Number(wo.createdBy) : actor.userId;
    const salespersonNameSnapshot = await userNameSnapshot(tx, sellerUserId);
    const invRes = await tx.insert(invoices).values({
      invoiceNumber,
      sourceType: "WORKORDER",
      sourceId,
      shiftId: deliveryShiftId,
      branchId: Number(wo.branchId),
      customerId: wo.customerId ?? null,
      priceTier: "RETAIL",
      subtotal: salePrice.toFixed(2),
      taxAmount: "0.00",
      discountAmount: "0.00",
      total: salePrice.toFixed(2),
      costTotal: costTotal.toFixed(2),
      status,
      paidAmount: toDbMoney(totalPaid),
      paymentMethod: effectiveInvoicePaymentMethod,
      // Codex #854 P2: نشرُ paymentMode من الأمر إلى الفاتورة عند التسليم — وعند الترحيل للذمة
      // يُرقَّى كلاهما إلى CREDIT ذرياً لمنع انقسام الهوية المالية.
      paymentMode: effectiveInvoicePaymentMode,
      paymentDate: totalPaid.gt(0) ? new Date() : null,
      notes: `أمر شغل ${wo.orderNumber}: ${wo.title}`,
      salespersonNameSnapshot,
      createdBy: sellerUserId,
      salesRepId: salespersonNameSnapshot ? sellerUserId : null,
      attributionMode: "DIRECT",
    });
    const invoiceId = extractInsertId(invRes);
    for (const ch of lockedWoCharges) {
      await tx
        .update(fulfillmentCharges)
        .set({ invoiceId, version: ch.version + 1 })
        .where(eq(fulfillmentCharges.id, ch.id));
    }
    if (sellerUserId > 0 && salespersonNameSnapshot != null) {
      const attrPolicy = await getCommissionAttributionPolicy(Number(wo.branchId), tx);
      const attributionPlan = buildWorkOrderAttributionPlan({
        branchId: Number(wo.branchId),
        receptionistUserId: sellerUserId,
        technicianUserId: wo.assignedTo != null ? Number(wo.assignedTo) : null,
        workOrderTechnicianPct: attrPolicy.workOrderTechnicianPct,
        baseAmount: salePrice,
      });
      await recordInvoiceAttributionsInTx(tx, {
        branchId: Number(wo.branchId),
        invoiceId,
        plan: attributionPlan,
      });
    }
    await materializeWorkOrderInvoiceItemsInTx(tx, {
      wo,
      invoiceId,
      baseSnapshot,
    });

    // Ledger: SALE entry (no stock movement here — already consumed at start).
    await postEntry(tx, {
      entryType: "SALE",
      dedupeKey: `SALE:${invoiceId}`, // حارس بنيوي: قيد SALE واحد لكل فاتورة
      branchId: Number(wo.branchId),
      invoiceId,
      customerId: wo.customerId ?? null,
      revenue: salePrice,
      cost: materialsCost,
      profit: round2(salePrice.minus(materialsCost)),
      amount: salePrice,
      createdBy: sellerUserId,
      createdByNameSnapshot: salespersonNameSnapshot,
      notes: `تكلفة أمر الشغل التحليلية=${toDbMoney(costTotal)}؛ مواد COGS/WIP=${toDbMoney(materialsCost)}؛ أجور تحليلية غير مرسملة=${toDbMoney(laborCost)} (تظهر في فاتورة/تقرير ربحية الأمر، والأجر الفعلي في قيود الرواتب/المصروف)`,
      postingIntent: createPostingIntent("SALE_SERVICE_FLEX", "SALE", [debitLine("AR", salePrice), creditLine("SALES_FLEX", salePrice), ...(materialsCost.isZero() ? [] : [debitLine("COGS", materialsCost), creditLine("WORK_IN_PROGRESS", materialsCost)]), ...(depositPaid.isZero() ? [] : [debitLine("OTHER_LIABILITY", depositPaid), creditLine("AR", depositPaid)])], { roleDebits: { AR: salePrice, OTHER_LIABILITY: depositPaid, COGS: materialsCost }, roleCredits: { SALES_FLEX: salePrice, WORK_IN_PROGRESS: materialsCost, AR: depositPaid } }),
      postingSourceComponents: { roleDebits: { AR: salePrice, OTHER_LIABILITY: depositPaid, COGS: materialsCost }, roleCredits: { SALES_FLEX: salePrice, WORK_IN_PROGRESS: materialsCost, AR: depositPaid } },
    });

    // AR if credit portion (المتبقّي بعد العربون + دفعة التسليم).
    if (wo.customerId) {
      const unpaid = round2(salePrice.minus(totalPaid));
      if (unpaid.gt(0)) await adjustCustomerBalance(tx, Number(wo.customerId), unpaid);
    }

    // A1 (١٩/٦/٢٦) — append-only:
    // - receipt.invoiceId يُحدَّث (المقبوضات قابلة للنقل: ليست قيوداً محاسبية).
    // - accountingEntries.invoiceId يبقى NULL على قيد العربون (الـPAYMENT_IN الأصلي) ⇒ append-only صارم.
    // الإقفال محاسبياً: deposit مُحتسَب في invoice.paidAmount عند التسليم (totalPaid). reconcileService
    // يستثني قيد العربون من voucherSum عبر فلتر receipt.workOrderId NOT NULL (لا يعتمد على entry.invoiceId).
    if (depositPaid.gt(0)) {
      // ش٠ (V3): هويّة إيصال العربون من عموده الصريح — الالتقاط القديم بـ`.limit(1)` على
      // (workOrderId, invoiceId NULL) كان يتصادم مع إيصال أجرة COUNTER (نفس البصمة) فقد يربط
      // إيصال الأجرة بالفاتورة بدل العربون. البديل الاحتياطي (أوامر قديمة قبل 0151 لم يلتقطها
      // backfill) يستثني إيصالات الأجرة صراحةً.
      for (const receipt of directDepositReceipts) {
        await tx.update(receipts).set({ invoiceId }).where(eq(receipts.id, Number(receipt.id)));
      }
      // ش٤: حصص العربون المقبوضة **سلفاً** (مسوّدة ⇒ orderPayments APPLICATION على هذا الأمر) —
      // إيصال القبض أحاديّ الهدف يُختم بفاتورة التسليم (نفس نمط append-only أعلاه)؛ المُشظّى
      // بين أهدافٍ يبقى بلا ختم وحقيقتُه في orderPayments (I4). depositReceiptId يحمل N وحده.
      await linkSoleTargetCollectionsToInvoice(tx, Number(wo.id), invoiceId);
    }
    await tx
      .update(receipts)
      .set({ invoiceId })
      .where(
        and(
          eq(receipts.workOrderId, Number(wo.id)),
          eq(receipts.referenceNumber, `DLV-FEE-WO-${wo.id}`),
          isNull(receipts.invoiceId),
        ),
      );

    // Optional payment receipt(s) + PAYMENT_IN entry.
    if (paidNow.gt(0) && newSplitPlan) {
      const chargePendings = woUnpaidCharges.map((ch) => ({
        ch,
        rem: money(chargeRemaining(ch)),
      }));
      for (let idx = 0; idx < activeLegs.length; idx++) {
        const leg = activeLegs[idx]!;
        const alloc = newSplitPlan.allocations[idx]!;
        const legGoodsAmt = money(alloc.goodsAmount);
        const legExtraAmt = money(alloc.chargeAmount);
        const legTotalAmt = money(leg.amount);
        let legReference = leg.reference?.trim() || null;

        if (
          (input as { enforceExternalPaymentProof?: boolean })
            .enforceExternalPaymentProof &&
          leg.method !== "CASH" &&
          (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر تسليم امر الشغل بدفعة غير نقدية غير موثقة",
              why: "التحصيل بوسيلة غير نقدية يتطلب تاكيد محاولة الدفع الخارجي اولا",
              doThis: "اكد عملية الدفع الخارجي ثم اعد تنفيذ التسليم",
            }),
          });
        }
        if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
          const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
            tx,
            {
              branchId: Number(wo.branchId),
              channel: "SALES_COLLECTION",
              method: leg.method,
              amount: toDbMoney(legTotalAmt),
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId ?? null,
            },
            actor,
          );
          legReference = lockedAttempt.externalReference;
        }
        const shiftId = leg.method === "CASH" ? deliveryShiftId : null;
        const createdReceiptIds: number[] = [];
        if (legGoodsAmt.gt(0)) {
          const rRes = await tx.insert(receipts).values({
            branchId: Number(wo.branchId),
            shiftId,
            direction: "IN",
            amount: toDbMoney(legGoodsAmt),
            paymentMethod: leg.method,
            cashBucket: leg.method === "CASH" ? "DRAWER" : null,
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            referenceNumber: legReference,
            invoiceId,
            createdBy: actor.userId,
          });
          const goodsReceiptId = extractInsertId(rRes);
          createdReceiptIds.push(goodsReceiptId);
          const paymentRole = paymentAssetRole(
            leg.method,
            leg.method === "CASH" ? "DRAWER" : null,
            "IN",
          );
          const paymentPostingSource = {
            roleDebits: { [paymentRole]: legGoodsAmt },
            roleCredits: { AR: legGoodsAmt },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_IN",
            branchId: Number(wo.branchId),
            invoiceId,
            receiptId: goodsReceiptId,
            customerId: wo.customerId ?? null,
            amount: legGoodsAmt,
            paymentMethod: leg.method,
            postingIntent: createPostingIntent(
              "PAYMENT_IN_CUSTOMER",
              "PAYMENT_IN",
              [debitLine(paymentRole, legGoodsAmt), creditLine("AR", legGoodsAmt)],
              paymentPostingSource,
            ),
            postingSourceComponents: paymentPostingSource,
          });
        }
        if (legExtraAmt.gt(0)) {
          if (
            leg.method !== "CASH" &&
            leg.method !== "CARD" &&
            leg.method !== "TRANSFER" &&
            leg.method !== "WALLET"
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر تحصيل الأجور الإضافية بهذه الوسيلة",
                why: "الوسيلة المختارة غير مفعلة لقبض الأجور المرتبطة بالفاتورة",
                doThis: "اختر نقداً أو بطاقة أو تحويلاً أو محفظة إلكترونية",
              }),
            });
          }
          let remCharge = legExtraAmt;
          const chargeAllocs: Array<{ chargeId: number; amount: string }> = [];
          for (const item of chargePendings) {
            if (!remCharge.gt(0)) break;
            if (!item.rem.gt(0)) continue;
            const take = remCharge.lt(item.rem) ? remCharge : item.rem;
            chargeAllocs.push({ chargeId: item.ch.id, amount: toDbMoney(take) });
            item.rem = item.rem.minus(take);
            remCharge = remCharge.minus(take);
          }
          const chargeCollection = await collectInvoiceChargesInTx(
            tx,
            {
              branchId: Number(wo.branchId),
              invoiceId,
              customerId: wo.customerId ?? null,
              clientRequestId:
                input.clientRequestId ?? `WO-DELIVER:${wo.id}:${invoiceId}`,
              sourceHash: idempotencyHash({
                workOrderId: wo.id,
                invoiceId,
                clientRequestId: input.clientRequestId ?? null,
                idx,
              }),
              paymentIndex: idx,
              tender: {
                method: leg.method,
                cashBucket: leg.method === "CASH" ? "DRAWER" : null,
                shiftId,
                reference: legReference,
                externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
              },
              allocations: chargeAllocs,
              skipCounterSettlement: true,
            },
            actor,
          );
          createdReceiptIds.push(chargeCollection.receiptId);
        }
        if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
          await consumeExternalReceiptAllocationsTx(
            tx,
            {
              branchId: Number(wo.branchId),
              channel: "SALES_COLLECTION",
              method: leg.method,
              amount: toDbMoney(legTotalAmt),
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId ?? null,
            },
            createdReceiptIds,
            actor,
          );
        }
      }
    }

    const deliveredAt = new Date();
    await tx
      .update(workOrders)
      .set({
        status: "DELIVERED",
        kanbanState: "NORMAL",
        blockedReason: null,
        invoiceId,
        deliveredAt,
        ...(effectiveInvoicePaymentMode === "CREDIT" && wo.paymentMode !== "CREDIT"
          ? { paymentMode: "CREDIT" as const }
          : {}),
      })
      .where(eq(workOrders.id, Number(wo.id)));

    await recordWorkOrderEvent(tx, {
      workOrderId: Number(wo.id),
      eventType: "DELIVERED",
      fromStatus: wo.status,
      toStatus: "DELIVERED",
      payload: {
        invoiceId,
        invoiceNumber,
        paidNow: toDbMoney(paidNow),
        ...(newInvoiceDebtApprovalMode
          ? {
              paymentMode: effectiveInvoicePaymentMode,
              debtApprovalMode: newInvoiceDebtApprovalMode,
              managerOverrideByUserId: input.managerOverrideByUserId ?? null,
            }
          : {}),
      },
      actorUserId: actor.userId,
      branchId: Number(wo.branchId),
      seq: invoiceId,
    });

    await closeWorkOrderDirectHandoverCustodyTx(tx, {
      workOrderId: Number(wo.id),
      branchId: Number(wo.branchId),
      invoiceId,
      actorUserId: actor.userId,
      operationId:
        input.clientRequestId ??
        `workOrder.deliver:${wo.id}:v${Number(wo.version ?? 0)}`,
    });

    await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId);
    await stalePendingWorkOrderControlsTx(
      tx,
      Number(wo.id),
      actor.userId,
      "تم تسليم أمر الشغل؛ أصبحت طلبات التحكم السابقة متقادمة",
    );

    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "workOrder.deliver", input.clientRequestId, invoiceId, requestFingerprint);
    }

    return {
      workOrderId: Number(wo.id),
      invoiceId,
      invoiceNumber,
      status,
      branchId: Number(wo.branchId),
    };
  }
}

export function publishWorkOrderDeliveredRealtime(
  result: Pick<DeliverWorkOrderTxResult, "workOrderId" | "branchId" | "idempotentReplay">,
  actorUserId: number,
): void {
  if (result.idempotentReplay) return;
  try {
    publishRealtimeEvent<WorkOrderStatusChangedPayload>(
      REALTIME_EVENT_TYPES.WORK_ORDER_STATUS_CHANGED,
      {
        workOrderId: result.workOrderId,
        branchId: result.branchId,
        previousStatus: "READY",
        newStatus: "DELIVERED",
        updatedBy: actorUserId,
      },
      { branchId: result.branchId },
    );
    publishRealtimeEvent<ReceptionQueueUpdatedPayload>(
      REALTIME_EVENT_TYPES.RECEPTION_QUEUE_UPDATED,
      {
        orderId: result.workOrderId,
        branchId: result.branchId,
        status: "DELIVERED",
        readyForPickup: false,
      },
      { branchId: result.branchId },
    );
  } catch {
    // fail-safe
  }
}

/** READY → DELIVERED: create invoice (sourceType=WORKORDER) + optional payment + SALE entry + AR adjust. */
export async function deliverWorkOrder(input: DeliverWorkOrderInput, actor: Actor & { role?: string }) {
  const rawLegs: DeliverWorkOrderPaymentLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments
      : input.payment
        ? [input.payment]
        : [];
  validateDeliverPaymentLegs(rawLegs);
  const result = await withTx((tx) => deliverWorkOrderInTx(tx, input, actor));
  publishWorkOrderDeliveredRealtime(result, actor.userId);
  if (!result.idempotentReplay) {
    void schedulePostDeliveryFeedbackForWorkOrder(result.workOrderId);
  }

  return {
    workOrderId: result.workOrderId,
    invoiceId: result.invoiceId,
    invoiceNumber: result.invoiceNumber,
    status: result.status,
    ...(result.idempotentReplay ? { idempotentReplay: true as const } : {}),
  };
}
