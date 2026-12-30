/**
 * التثبيت المالي للبيع الرقميّ (ش٨) — **معاملة واحدة، لا حالة وسطية**.
 *
 * الثابت الحاكم (معيار خروج ش٨): بين الفاتورة والتسوية والتفاصيل لا توجد حالة وسطية. أي فشلٍ في
 * أيّ خطوة يُرجِع كل شيء: الفاتورة والقبض وحركة المحفظة وذمّة المزوّد وسجلّ التفاصيل ولقطة بيانات الطالب.
 *
 * المعالجة المحاسبية (§٦):
 *   • قيد `SALE` الاعتيادي بـ revenue = سعر البيع، cost = حصة المزوّد، profit = الهامش —
 *     يتحقّق بتمرير `unitCostOverride` لنواة البيع (§١٠.٣)، لا بتعديل `costPrice`.
 *   • **PREPAID:** خصم المحفظة + قيد `DIGITAL_WALLET_CONSUMPTION` **بصفر أثر P&L** (حركة أصل).
 *   • **POSTPAID:** قيد `PURCHASE` **يتيم** بصفر أثر P&L يرفع `suppliers.currentBalance`،
 *     **مُجمَّعٌ مرّةً واحدة لكل (فاتورة × مزوّد)** مهما تعدّدت كروته (§٦.٣).
 *
 * الأسعار والتكاليف تُقرأ من **النيّة المقفولة** في القاعدة حصراً — لا رقم من العميل.
 */
import { TRPCError } from "@trpc/server";
import { assertOperationAuthorityTx, routeOperationAuthority, type ServiceOperationActor } from "../authorization/operationAuthority";
import { resolveApprovalActor } from "../approval/ownerGate";
import { and, asc, desc, eq, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  branches,
  customers,
  deliveryConsignments,
  deliveryParties,
  digitalOfferingBranches,
  digitalOfferings,
  digitalProviders,
  digitalSaleDetails,
  digitalSaleIntentItems,
  digitalSaleIntents,
  digitalWalletReservations,
  digitalWalletTransactions,
  digitalWallets,
  invoices,
  invoiceItems,
  productUnits,
  products,
  suppliers,
  users,
} from "../../../drizzle/schema";
import { fulfillmentRequestItems, fulfillmentRequests } from "../../../drizzle/fulfillmentSchema";
import { DIGITAL_BASKET_REFERENCE_LABEL, digitalOfferingDescription, digitalSaleReferenceLabel, normalizeDigitalSaleReference } from "../../../shared/digitalSale";
import { appErrorMessage } from "../../../shared/errors";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { normalizeIraqPhoneE164, phoneSuffix10 } from "../../lib/phone";
import { adjustSupplierBalance, postEntry } from "../ledgerService";
import { createApproval } from "../creditApprovalService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { dispatchInvoiceInTx, resolveEffectiveGovernorate } from "../delivery/dispatchInvoice";
import {
  prelockDeliveryFeeTenderTx,
  recordDeliveryFeeHeldInTx,
  type DeliveryFeeTender,
  type PrelockedDeliveryFeeTender,
} from "../delivery/feeHeld";
import { normalizeExternalTrackingRef } from "../delivery/trackingRefPolicy";
import { idempotencyHash } from "../idempotency";
import { money, round2, sumMoney, toDbMoney } from "../money";
import { DIGITAL_SALE_CAPABILITY, VERIFIED_DIGITAL_CREDIT_PREFLIGHT } from "../sale/create";
import type { PaymentMethod } from "../sale/types";
import { requireDb as requireServiceDb, withTx, type Actor } from "../tx";
import {
  assertDigitalIntentScope,
  digitalIntentCanRecover,
  DIGITAL_REVIEW_PARENT,
  loadDigitalIntentScopeTx,
  type DigitalIntentActor,
} from "./intentOperationScope";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { assertExternalPaymentReplay, createConfirmedPosSaleInTx } from "../posExternalPayment";
import { checkoutSnapshotToSaleLines } from "./mixedCartService";
import { digitalPaymentChannel, parseReceptionSource, receptionIntentTotal } from "./receptionSource";
import { digitalIntentSettlements } from "../../../drizzle/digitalSettlementSchema";
import {
  consumeIntentInventory,
  intentInventoryExemptions,
  releaseIntentInventory,
} from "./inventoryReservationService";
import {
  assertInvoiceFullPayment,
  assertInvoiceSourceEnvelope,
  computeInvoiceIntentTotal, retainedInvoicePayload,
  parseInvoiceSourcePayload,
  type InvoiceSourcePayload,
} from "./intentSchemas";

export interface FinalizeInput {
  intentId: number;
  /** مفتاح idempotency للفاتورة — إعادةُ نفسه تُعيد الفاتورة نفسها بلا أثرٍ ثانٍ. */
  clientRequestId: string;
  /** المبلغ المقبوض فعلاً؛ يساوي الإجمالي للنقد/البطاقة وصفر للآجل الكامل. */
  paymentAmount: string;
  paymentMethod: PaymentMethod | "CREDIT";
  externalPaymentAttemptId?: number | null;
  deviceId?: string | null;
  customerId?: number | null;
}

/** Never accepted from an API payload; the resolution service supplies this capability. */
export const DIGITAL_SETTLEMENT_FINALIZATION = Symbol("DIGITAL_SETTLEMENT_FINALIZATION");

/** لقطة كرتٍ للطباعة (§١٢.١) — **بلا حصة مزوّد ولا ربح ولا رصيد**؛ الحقول ببساطة غير موجودة. */
export interface DigitalPrintDetail {
  invoiceItemId: number;
  lineName: string;
  offeringType: string;
  faceValue: string | null;
  subscriptionDurationDays: number | null;
  providerBasketKey: string | null;
  referenceLabel: string;
  providerReference: string | null;
  studentName: string | null;
  studentPhone: string | null;
  guardianPhone: string | null;
  studentAddress: string | null;
  fulfillmentStatus?: "ISSUED" | "REVERSED" | "LOSS_REFUND_PENDING" | "LOSS_REFUND";
  createdAt?: Date | string | null;
}

export interface FinalizeResult {
  intentId: number;
  invoiceId: number;
  invoiceNumber: string;
  total: string;
  idempotentReplay: boolean;
  /** §١٢.٣: الخادم مصدر حقيقة الطباعة — يعود جاهزاً فلا يبني العميل الإيصال من حالته. */
  printDetails: DigitalPrintDetail[];
  receiptLines: DigitalReceiptLine[];
  customerId: number | null;
  shiftId: number | null;
  paymentMethod: PaymentMethod | "CREDIT";
  paidAmount: string;
  cashRoundingAdjustment: string;
  returnedTotal: string;
  invoiceStatus: string;
  settledCapture: {capturedAmount:string;refundAmount:string} | null;
  consignmentId?: number | null;
  consignmentNumber?: string | null;
}

export interface DigitalReceiptLine {
  invoiceItemId: number;
  name: string;
  unitName: string | null;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  total: string;
  isGift: boolean;
}

async function auditLog(tx: Tx, actor: Actor, action: string, entityId: number, details: unknown): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalSaleIntent",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort
  }
}

export async function finalize(
  tx: Tx,
  input: FinalizeInput,
  actor: Actor,
  authorizationActor: DigitalIntentActor = actor,
  settlementAuthorization?: { capability: typeof DIGITAL_SETTLEMENT_FINALIZATION; settlementId: number },
): Promise<FinalizeResult> {
  const authority = await loadDigitalIntentScopeTx(tx, authorizationActor, "digitalCards.sales.finalize", [
    "digitalCards.sales.recover", DIGITAL_REVIEW_PARENT,
  ]);
  /* ١. قفل النيّة وبنودها. */
  const [intent] = await tx
    .select()
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.id, input.intentId))
    .for("update");
  if (!intent) throw new TRPCError({ code: "NOT_FOUND", message: "النيّة غير موجودة" });

  // التفويض يخصّ المعتمِد الفعلي؛ إسناد البيع المحاسبي يبقى لمنشئ النيّة الأصلي.
  assertDigitalIntentScope(authority, intent);
  if (input.paymentMethod !== intent.paymentMethod) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "طريقة الدفع تغيّرت بعد إعداد الكروت — ألغِ النيّة قبل الإصدار وابدأ من جديد",
    });
  }
  let checkout = intent.checkoutSnapshot ?? null;
  const [storedSettlement] = await tx.select().from(digitalIntentSettlements)
    .where(eq(digitalIntentSettlements.intentId, input.intentId)).for("update").limit(1);
  const settlement = settlementAuthorization?.capability === DIGITAL_SETTLEMENT_FINALIZATION
    && storedSettlement?.id === settlementAuthorization.settlementId && storedSettlement.status === "REQUESTED"
    && storedSettlement.approvedBy != null && storedSettlement.collectionReceiptId != null ? storedSettlement : null;
  if (settlementAuthorization && !settlement) throw new TRPCError({ code: "FORBIDDEN", message: "تفويض تسوية القبض لا يطابق القرار المعتمد" });
  if (storedSettlement && intent.status !== "FINALIZED" && !settlement) throw new TRPCError({ code: "CONFLICT", message: "للنيّة تخصيص قبض محفوظ؛ أكمل قرار تسويته دون مسار قبض جديد" });
  if (settlement?.regularDisposition === "RELEASE" && checkout) {
    await releaseIntentInventory(tx, input.intentId);
    checkout = { ...checkout, regularLines: [], expectedSubtotal: "0.00", inventoryReservations: [] };
  }
  const receptionSource = checkout?.sourceType === "RECEPTION"
    ? parseReceptionSource(checkout.sourcePayload, intent.paymentMethod) : null;
  const invoicePayload: InvoiceSourcePayload | null =
    checkout?.sourceType === "INVOICE"
      ? parseInvoiceSourcePayload(checkout.sourcePayload)
      : null;
  const boundCustomerId = checkout ? checkout.customerId : input.customerId ?? null;
  if (checkout && (input.customerId ?? null) !== boundCustomerId) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر تثبيت السلة المختلطة",
      why: "العميل تغيّر بعد إعداد الكروت",
      doThis: "استعد النيّة المحفوظة بعميلها الأصلي؛ لا تُعِد إصدار الكروت",
    }) });
  }
  const intentShiftId = intent.shiftId == null ? null : Number(intent.shiftId);
  const isReceptionCod = receptionSource?.paymentMode === "COD";
  const expectedUpfrontPayment =
    input.paymentMethod === "CREDIT"
      ? "0.00"
      : isReceptionCod
        ? toDbMoney(money(receptionSource?.depositAmount ?? "0"))
        : intent.expectedTotal;
  if (input.paymentMethod === "CREDIT" && !money(input.paymentAmount).eq(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تثبيت فاتورة الكروت الآجلة",
      why: "طلب التثبيت يحمل مبلغاً مقبوضاً مع أن كامل الإجمالي ذمّة",
      doThis: "أعد التثبيت بمقبوض صفر، أو غيّر شروط الدفع إلى نقد أو بطاقة قبل إصدار الكروت",
    }) });
  }
  if (input.paymentMethod !== "CREDIT" && !money(input.paymentAmount).eq(money(expectedUpfrontPayment))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: isReceptionCod
        ? "المقبوض لا يطابق عربون الاستقبال المحفوظ لطلب الكروت"
        : "المقبوض لا يطابق إجمالي الكروت المحفوظ",
      why: `المبلغ المطلوب تحصيله الآن ${expectedUpfrontPayment} د.ع بينما المرسل ${input.paymentAmount} د.ع`,
      doThis: "حصّل المبلغ المحفوظ للنيّة قبل التثبيت، ولا تُعد تمرير البطاقة إن تم قبض المبلغ",
    }) });
  }
  const boundExternalAttemptId = intent.externalPaymentAttemptId == null ? null : Number(intent.externalPaymentAttemptId);
  const boundExternalDeviceId = intent.externalPaymentDeviceId ?? null;
  if (invoicePayload) {
    assertInvoiceSourceEnvelope(invoicePayload, {
      branchId: Number(intent.branchId),
      shiftId: intentShiftId,
      customerId: checkout?.customerId ?? null,
      priceTier: checkout?.priceTier ?? null,
      clientRequestId: intent.clientRequestId,
    });
    if (input.paymentMethod !== "CREDIT") {
      assertInvoiceFullPayment(invoicePayload, {
        paymentMethod: input.paymentMethod,
        paymentAmount: intent.expectedTotal,
        externalPaymentAttemptId: boundExternalAttemptId,
        externalPaymentDeviceId: boundExternalDeviceId,
      });
    } else if (invoicePayload.payment != null) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: "تعذّر تثبيت الفاتورة الآجلة",
        why: "الحمولة تحمل قبضاً نقدياً أو خارجياً مع أن كامل الإجمالي ذمّة",
        doThis: "أزل بيانات القبض وثبّت الفاتورة بمقبوض صفر، أو أنشئ عملية دفع جديدة قبل إصدار الكروت",
      }) });
    }
  }
  if (input.paymentMethod === "CARD") {
    if (input.externalPaymentAttemptId != null && input.externalPaymentAttemptId !== boundExternalAttemptId) {
      throw new TRPCError({ code: "CONFLICT", message: "محاولة دفع البطاقة لا تطابق النيّة الرقمية" });
    }
    // لا نُصنّع تأكيداً تاريخياً. الفاتورة القديمة المثبّتة تُقرأ فقط، أمّا أي نيّة CARD
    // غير مثبّتة قبل 0183 فتحتاج مسار مراجعة/دفع مؤكّد ولا يجوز أن تنشئ إيصالاً جديداً.
    if (intent.status !== "FINALIZED" && boundExternalAttemptId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "نيّة البطاقة لا تحمل محاولة دفع خارجية مؤكدة — أوقف التثبيت وراجِع العملية",
      });
    }
  } else if (input.externalPaymentAttemptId != null) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تثبيت فاتورة الكروت",
      why: "الدفع النقدي أو الآجل مرتبط بمحاولة دفع خارجية لا تخص طريقة الدفع المختارة",
      doThis: "ألغِ محاولة الدفع الخارجية ثم أعد التثبيت بالطريقة المختارة",
    }) });
  }

  /* ٢. إعادة الفاتورة القائمة إن كانت مُثبَّتة (idempotency). */
  if (intent.status === "FINALIZED") {
    if (intent.invoiceId == null) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "نيّة مُثبَّتة بلا فاتورة — راجِع الدعم" });
    }
    const [inv] = await tx
      .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, total: invoices.total,
        customerId: invoices.customerId, shiftId: invoices.shiftId, cashRoundingAdjustment: invoices.cashRoundingAdjustment,
        paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal, status: invoices.status })
      .from(invoices)
      .where(eq(invoices.id, Number(intent.invoiceId)))
      .limit(1);
    if (!inv || (inv.customerId ?? null) !== boundCustomerId) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّرت إعادة الفاتورة المثبّتة",
        why: "الفاتورة غير موجودة أو لا تخص العميل المحفوظ",
        doThis: "افتح الفاتورة من قائمة المبيعات وراجِع العملية قبل أي بيع جديد",
      }) });
    }
    if (boundExternalAttemptId != null) {
      await assertExternalPaymentReplay(tx, Number(intent.invoiceId), {
        branchId: Number(intent.branchId),
        channel: digitalPaymentChannel(checkout?.sourceType),
        method: input.paymentMethod,
        amount: input.paymentAmount,
        attemptId: boundExternalAttemptId,
        deviceId: boundExternalDeviceId,
        digitalSaleIntentId: input.intentId,
      }, actor);
    }
    const [replayConsignment] = await tx
      .select({ id: deliveryConsignments.id, consignmentNumber: deliveryConsignments.consignmentNumber })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.invoiceId, Number(intent.invoiceId)))
      .limit(1);
    return {
      intentId: input.intentId,
      invoiceId: Number(intent.invoiceId),
      invoiceNumber: inv?.invoiceNumber ?? "",
      total: inv?.total ?? intent.expectedTotal,
      idempotentReplay: true,
      printDetails: await buildPrintDetails(tx, Number(intent.invoiceId)),
      receiptLines: await buildReceiptLines(tx, Number(intent.invoiceId)),
      customerId: inv.customerId ?? null,
      shiftId: inv.shiftId ?? null,
      paymentMethod: input.paymentMethod,
      paidAmount: inv.paidAmount,
      cashRoundingAdjustment: inv.cashRoundingAdjustment ?? "0.00",
      returnedTotal: inv.returnedTotal ?? "0.00", invoiceStatus: inv.status,
      settledCapture: storedSettlement?.status === "COMPLETED" ? {capturedAmount:storedSettlement.capturedAmount,refundAmount:storedSettlement.refundAmount} : null,
      consignmentId: replayConsignment ? Number(replayConsignment.id) : null,
      consignmentNumber: replayConsignment?.consignmentNumber ?? null,
    };
  }

  /* ٣. رفض نيّة من فرع/وردية/مستخدم غير صحيح، أو حالةٍ لا تقبل التثبيت. */
  if (intent.status !== "EXECUTED" && intent.status !== "NEEDS_REVIEW") {
    throw new TRPCError({
      code: "CONFLICT",
      message: `لا تُثبَّت نيّة حالتها ${intent.status} — يجب أن تنجح كل الكروت أوّلاً`,
    });
  }
  const inventoryExemptions = await intentInventoryExemptions(
    tx,
    input.intentId,
    checkout,
  );

  const allItems = await tx
    .select()
    .from(digitalSaleIntentItems)
    .where(eq(digitalSaleIntentItems.intentId, input.intentId))
    .orderBy(asc(digitalSaleIntentItems.id))
    .for("update");
  const items = settlement ? allItems.filter((item) => settlement.issuedItemIds.includes(Number(item.id))) : allItems;
  if (!items.length && !(settlement && (checkout?.regularLines.length ?? 0) > 0)) throw new TRPCError({ code: "BAD_REQUEST", message: "النيّة بلا بنود صادرة قابلة للفوترة" });
  if (settlement && (allItems.some((item) => !["SUCCESS", "FAILED"].includes(item.fulfillmentStatus))
    || allItems.filter((item) => item.fulfillmentStatus === "SUCCESS").length !== items.length
    || items.length !== settlement.issuedItemIds.length)) {
    throw new TRPCError({ code: "CONFLICT", message: "لم تُحسم نتيجة كل كرت حسب قرار التسوية؛ النتيجة المجهولة تبقى للمراجعة" });
  }

  /* ٤. رفض أيّ بند غير SUCCESS (حارسٌ ثانٍ فوق حالة النيّة). */
  const notSuccess = items.filter((i) => i.fulfillmentStatus !== "SUCCESS");
  if (notSuccess.length) {
    throw new TRPCError({ code: "CONFLICT", message: `${notSuccess.length} كرت لم ينجح تنفيذه — لا تُنشأ فاتورة` });
  }

  const digitalSellTotalD = sumMoney(items.map((i) => i.sellPriceSnapshot));
  let expectedTotal = money(receptionIntentTotal(toDbMoney(digitalSellTotalD.plus(money(checkout?.expectedSubtotal ?? "0"))), receptionSource));
  if (!invoicePayload && !money(settlement?.saleAmount ?? intent.expectedTotal).eq(expectedTotal)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({ what: "تعذّر تثبيت إجمالي السلة", why: "إجمالي النيّة لا يطابق لقطات بنودها", doThis: "أوقف التثبيت وراجِع العملية مع مسؤول النظام دون إعادة إصدار الكروت" }),
    });
  }
  if (isReceptionCod && !settlement) {
    if (boundCustomerId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تثبيت بيع الكروت بالدفع عند الاستلام",
          why: "الفاتورة لا تحمل عميلاً مسجّلاً لمتابعة ذمّة التوصيل",
          doThis: "راجِع العملية مع مسؤول النظام دون إعادة إصدار الكروت",
        }),
      });
    }
    if (money(input.paymentAmount).lt(digitalSellTotalD)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "عربون الطلب أقل من قيمة الكروت والاشتراكات الصادرة",
          why: `إجمالي سعر بيع الكروت (${toDbMoney(digitalSellTotalD)} د.ع) والمقبوض مقدماً (${input.paymentAmount} د.ع)`,
          doThis: "يجب أن يغطي العربون المدفوع مقدماً قيمة الكروت بالكامل قبل التثبيت بالدفع عند الاستلام",
        }),
      });
    }
  }

  /* معلومات العروض والمزوّدين والمحافظ (من القاعدة، لا من العميل). */
  const meta = new Map<
    number,
    {
      providerId: number;
      settlementMode: string;
      walletId: number | null;
      branchWalletId: number | null;
      variantId: number;
      productUnitId: number;
      offeringType: string;
      faceValue: string | null;
      subscriptionDurationDays: number | null;
    }
  >();
  for (const it of allItems) {
    if (meta.has(Number(it.offeringId))) continue;
    const [row] = await tx
      .select({
        variantId: digitalOfferings.variantId,
        productUnitId: digitalOfferings.productUnitId,
        offeringType: digitalOfferings.offeringType,
        faceValue: digitalOfferings.faceValue,
        subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
        branchWalletId: digitalOfferingBranches.walletId,
      })
      .from(digitalOfferings)
      .leftJoin(
        digitalOfferingBranches,
        and(
          eq(digitalOfferingBranches.offeringId, digitalOfferings.id),
          eq(digitalOfferingBranches.branchId, Number(intent.branchId)),
        ),
      )
      .where(eq(digitalOfferings.id, Number(it.offeringId)))
      .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "بطاقة غير موجودة" });
    meta.set(Number(it.offeringId), {
      providerId: Number(it.providerId),
      settlementMode: "UNKNOWN",
      walletId: null,
      branchWalletId: row.branchWalletId != null ? Number(row.branchWalletId) : null,
      variantId: Number(row.variantId),
      productUnitId: Number(row.productUnitId),
      offeringType: row.offeringType,
      faceValue: row.faceValue,
      subscriptionDurationDays: row.subscriptionDurationDays,
    });
  }

  let invoicePricing: ReturnType<typeof computeInvoiceIntentTotal> | null = null;
  if (invoicePayload) {
    invoicePricing = computeInvoiceIntentTotal({
      regularSubtotal: checkout?.expectedSubtotal ?? "0",
      sourcePayload: settlement ? retainedInvoicePayload(invoicePayload, new Set(items.map(item => item.lineKey)), settlement.regularDisposition === "SELL") : invoicePayload,
      digitalLines: items.map((item) => {
        const offering = meta.get(Number(item.offeringId))!;
        return {
          lineKey: item.lineKey,
          variantId: offering.variantId,
          productUnitId: offering.productUnitId,
          sellPrice: item.sellPriceSnapshot,
        };
      }),
    });
    expectedTotal = money(invoicePricing.total);
    if (!money(settlement?.saleAmount ?? intent.expectedTotal).eq(expectedTotal)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تثبيت إجمالي فاتورة الكروت",
          why: "خصومات أو بنود الفاتورة الدائمة لا تطابق إجمالي النيّة المحفوظ",
          doThis:
            "أوقف التثبيت وراجع العملية من طابور الكروت دون إعادة إصدار أو قبض",
        }),
      });
    }
  }

  /* ٥. قفل المحافظ وحجوزاتها بترتيب walletId والتحقّق أنها ACTIVE وكافية. */
  const reservations = await tx
    .select()
    .from(digitalWalletReservations)
    .where(eq(digitalWalletReservations.intentId, input.intentId))
    .orderBy(asc(digitalWalletReservations.walletId))
    .for("update");
  if (reservations.some((r) => r.status !== "ACTIVE")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "حجز المحفظة لهذه النيّة عولج مسبقاً — لا تُنشأ فاتورة ثانية",
    });
  }
  if (intent.status === "NEEDS_REVIEW" && !digitalIntentCanRecover(authority, intent)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "إكمال نيّة المراجعة قرارٌ مديريّ" });
  }

  const lockedWallets = new Map<number, { name: string; currentBalance: string; reservedBalance: string; providerId: number }>();
  const walletsByProvider = new Map<number, number[]>();
  for (const r of reservations) {
    const walletId = Number(r.walletId);
    const [w] = await tx
      .select({
        id: digitalWallets.id,
        name: digitalWallets.name,
        providerId: digitalWallets.providerId,
        branchId: digitalWallets.branchId,
        isActive: digitalWallets.isActive,
        currentBalance: digitalWallets.currentBalance,
        reservedBalance: digitalWallets.reservedBalance,
      })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!w) throw new TRPCError({ code: "NOT_FOUND", message: "المحفظة غير موجودة" });
    if (Number(w.branchId) !== Number(intent.branchId)) {
      throw new TRPCError({ code: "CONFLICT", message: "حجز محفظة من فرع آخر — أوقف التثبيت وراجع الربط" });
    }
    lockedWallets.set(walletId, {
      name: w.name,
      currentBalance: w.currentBalance,
      reservedBalance: w.reservedBalance,
      providerId: Number(w.providerId),
    });
    const providerWallets = walletsByProvider.get(Number(w.providerId)) ?? [];
    providerWallets.push(walletId);
    walletsByProvider.set(Number(w.providerId), providerWallets);
  }
  for (const [offeringId, m] of Array.from(meta)) {
    const providerWallets = walletsByProvider.get(m.providerId) ?? [];
    const walletId =
      m.branchWalletId != null && lockedWallets.has(m.branchWalletId)
        ? m.branchWalletId
        : providerWallets.length === 1
          ? providerWallets[0]!
          : null;
    if (providerWallets.length > 1 && walletId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تحديد محفظة البطاقة الرقمية عند التثبيت",
          why: `المزود رقم ${m.providerId} مرتبط بأكثر من محفظة محجوزة وتغير ربط البطاقة عن المحافظ المقفولة`,
          doThis: "أوقف التثبيت وراجع ربط المحفظة الفرعية للبطاقة قبل المتابعة",
        }),
      });
    }
    meta.set(offeringId, {
      ...m,
      settlementMode: walletId == null ? "POSTPAID" : "PREPAID",
      walletId,
    });
  }
  for (const r of reservations) {
    const walletId = Number(r.walletId);
    const w = lockedWallets.get(walletId)!;
    const requiredShare = settlement
      ? sumMoney(
          items
            .filter((item) => meta.get(Number(item.offeringId))?.walletId === walletId)
            .map((item) => item.providerShareSnapshot),
        )
      : money(r.amount);
    if (money(w.currentBalance).lt(requiredShare) || money(w.reservedBalance).lt(r.amount)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `رصيد «${w.name}» لم يعد يكفي للاستهلاك المحجوز`,
          why: "تغير الرصيد الفعلي أو المحجوز للمحفظة قبل تثبيت الفاتورة",
          doThis: "أوقف التثبيت وراجع حركات المحفظة قبل المتابعة",
        }),
      });
    }
  }

  /* ٦. نواة البيع داخل المعاملة نفسها — بيانات الطالب لقطة بيع فقط، بلا عقد أو ملف تشغيلي. */
  let sale: any;
  const invoiceItemByIntentItem = new Map<string, number>();
  const creditPreflight = checkout?.creditLimitPreflight;
  // Admission was checked before irreversible issuance. Bind its exact scope again;
  // a later receivable must not strand an already issued card without its invoice.
  const admittedCredit = input.paymentMethod === "CREDIT" &&
    checkout?.creditApprovalId == null &&
    creditPreflight != null &&
    creditPreflight.customerId === boundCustomerId &&
    creditPreflight.branchId === Number(intent.branchId) &&
    money(creditPreflight.amount).eq(expectedTotal) &&
    expectedTotal.gt(0);
  const hasPositivePayment = input.paymentMethod !== "CREDIT" && !settlement && money(input.paymentAmount).gt(0);
  const recoveryPostingShiftId =
    settlement && intent.checkoutSnapshot?.captureRecovery?.postingShiftId != null
      ? Number(intent.checkoutSnapshot.captureRecovery.postingShiftId)
      : null;
  const effectiveSaleShiftId = recoveryPostingShiftId ?? intentShiftId;
  const salePayload = {
    branchId: Number(intent.branchId),
    ...(effectiveSaleShiftId != null ? { shiftId: effectiveSaleShiftId } : {}),
    ...(receptionSource ? { allowNonRetailShift: true } : {}),
    customerId: checkout?.customerId ?? null,
    salesRepId: invoicePayload?.salesRepId,
    contactName: receptionSource?.contactName ?? null,
    contactPhone: receptionSource?.contactPhone ?? null,
    couponCode: null,
    priceTier: checkout?.priceTier ?? null,
    priceOverrideApproved: checkout?.priceOverrideApproved === true,
    // شاشة الفاتورة المتقدمة تبقى قناة بيع تجزئة؛ ORDER كانت تصنّفها خطأً كاستقبال.
    sourceType: "POS",
    cashRoundIQD: receptionSource?.cashRoundIQD ?? false,
    clientRequestId: `DIGITAL_INTENT:${input.intentId}`,
    creditApproved: checkout?.creditApprovalId != null,
    creditApprovalId: checkout?.creditApprovalId ?? undefined,
    ...(isReceptionCod ? { paymentMode: "COD" as const } : {}),
    ...(receptionSource?.delivery ? {
      codDispatchPending: true,
      externalDeliveryContext: {
        partyId: receptionSource.delivery.partyId ?? null,
        fee: receptionSource.delivery.fee ?? null,
        feeCollection: receptionSource.delivery.feeCollection ?? "COURIER",
        deliveryFeeHeld: receptionSource.deliveryFeeHeld ?? null,
      },
    } : {}),
    ...(admittedCredit ? {
      digitalCreditPreflight: {
        capability: VERIFIED_DIGITAL_CREDIT_PREFLIGHT,
        intentId: input.intentId,
        customerId: creditPreflight!.customerId,
        branchId: creditPreflight!.branchId,
        amount: creditPreflight!.amount,
      },
    } : {}),
    payment: hasPositivePayment ? {
      amount: input.paymentAmount,
      method: input.paymentMethod,
      externalPaymentAttemptId: boundExternalAttemptId,
      externalPaymentIntentId: input.intentId,
    } : undefined,
    requireExternalPaymentAttempt: input.paymentMethod === "CARD" && hasPositivePayment,
    preCollected: settlement ? { amount: settlement.saleAmount, receiptIds: [], method: intent.paymentMethod as "CASH" | "CARD" } : undefined,
    formalReservationExemptions: inventoryExemptions,
    deviceId: boundExternalDeviceId,
    invoiceDiscount: invoicePayload?.invoiceDiscount,
    deliveryFee: invoicePayload?.deliveryFee,
    deliveryFree: invoicePayload?.deliveryFree,
    deliveryWaivedAmount: invoicePayload?.deliveryWaivedAmount,
    taxRatePercent: invoicePayload?.taxRatePercent,
    dueDate: invoicePayload?.dueDate ?? checkout?.dueDate ?? null,
    notes: invoicePayload?.notes ?? checkout?.notes ?? null,
    lines: [
      ...checkoutSnapshotToSaleLines(checkout),
      ...items.map((it) => {
        const m = meta.get(Number(it.offeringId))!;
        const source = invoicePricing?.digitalSourceLines.get(it.lineKey);
        return {
          variantId: m.variantId,
          productUnitId: m.productUnitId,
          quantity: "1",
          unitPriceOverride: it.sellPriceSnapshot,
          discountPercent: source?.discountPercent,
          discountAmount: source?.discountAmount,
          isGift: source?.isGift === true,
          unitCostOverride: it.providerShareSnapshot,
          internalLineToken: String(it.id),
        };
      }),
    ],
  };

  const canWaiveShopShipping =
    actor.canWaiveShipping === true ||
    (actor.canWaiveShipping !== false &&
      (actor.isOwner === true || actor.role === "admin" || actor.role === "manager")) ||
    checkout?.priceOverrideApproved === true;
  if (
    receptionSource?.delivery &&
    !settlement &&
    receptionSource.delivery.feeCollection === "SHOP" &&
    !canWaiveShopShipping
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "التوصيل على حساب المكتبة يتطلب صلاحية الإعفاء أو اعتماد مدير",
        why: "لا يملك حسابك صلاحية إعفاء أجرة التوصيل (delivery.fee.waive_shipping) ولم يُرفق اعتماد مدير",
        doThis: "اطلب اعتماد المدير قبل تثبيت خطة التوصيل على حساب المكتبة، أو غيّر التحصيل إلى على المندوب",
      }),
    });
  }

  const receptionFeeHeldD =
    receptionSource?.delivery && !settlement
      ? round2(money(receptionSource.deliveryFeeHeld ?? "0"))
      : money(0);
  let receptionFeeTender: DeliveryFeeTender | null = null;
  let prelockedReceptionFeeTender: PrelockedDeliveryFeeTender | null = null;
  if (receptionFeeHeldD.gt(0)) {
    const rawFeeTender =
      receptionSource?.deliveryFeeTender ??
      (input.paymentMethod === "CASH" ? { method: "CASH" as const } : null);
    if (!rawFeeTender) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر توثيق أمانة أجرة التوصيل",
          why: "وسيلة قبض أجرة التوصيل غير محددة ولا يمكن تسجيلها نقداً تلقائياً مع دفع بالبطاقة",
          doThis: "حدّد وسيلة قبض أجرة التوصيل الفعلية وإثباتها ثم أعد العملية",
        }),
      });
    }
    if (
      rawFeeTender.externalPaymentAttemptId != null &&
      boundExternalAttemptId != null &&
      Number(rawFeeTender.externalPaymentAttemptId) === Number(boundExternalAttemptId)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر توثيق أمانة أجرة التوصيل",
          why: "لا يمكن مشاركة إثبات الدفع نفسه بين قيمة الكروت وأمانة أجرة التوصيل دون إثبات منفصل للأجرة",
          doThis: "سجّل إثبات دفع منفصل لأمانة أجرة التوصيل أو اقبضها نقداً بوسيلتها الصريحة",
        }),
      });
    }
    const feeChannel = digitalPaymentChannel(checkout?.sourceType);
    const feeTenderObj: DeliveryFeeTender = {
      method: rawFeeTender.method,
      shiftId:
        rawFeeTender.method === "CASH"
          ? (rawFeeTender.shiftId ?? intentShiftId)
          : null,
      reference: rawFeeTender.reference ?? null,
      externalPaymentAttemptId: rawFeeTender.externalPaymentAttemptId ?? null,
      externalPaymentDeviceId: rawFeeTender.externalPaymentDeviceId ?? null,
      channel: feeChannel,
    };
    receptionFeeTender = feeTenderObj;
    prelockedReceptionFeeTender = await prelockDeliveryFeeTenderTx(tx, {
      branchId: Number(intent.branchId),
      amount: receptionFeeHeldD,
      tender: feeTenderObj,
      actor: { ...actor, branchId: Number(intent.branchId) },
      defaultChannel: feeChannel,
      preferredShiftType: "RECEPTION",
      requireDrawer: feeTenderObj.method === "CASH",
    });
  }

  sale = await createConfirmedPosSaleInTx(
    tx,
    salePayload as any,
    { ...actor, canWaiveShipping: canWaiveShopShipping },
    DIGITAL_SALE_CAPABILITY,
    digitalPaymentChannel(checkout?.sourceType),
  );
  if (!money(sale.total).eq(expectedTotal)) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تراجعت الفاتورة بالكامل",
      why: "إجمالي الفاتورة المحسوب لا يطابق إجمالي النيّة المحفوظة",
      doThis: "راجِع العملية دون إعادة إصدار الكروت أو قبض المبلغ ثانيةً",
    }) });
  }
  for (const line of sale.createdLineItems ?? []) {
    if (line.lineToken) {
      invoiceItemByIntentItem.set(line.lineToken, line.invoiceItemId);
    }
  }

  if (invoiceItemByIntentItem.size !== items.length) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "عدد بنود الفاتورة لا يطابق بنود النيّة" });
  }

  // حركات الفاتورة استعملت إعفاء النية نفسها. لا نُنقص reservationStock قبل نجاحها؛
  // الاستهلاك هنا في المعاملة ذاتها، وأي فشل لاحق يعيد الفاتورة والحجز معاً.
  await consumeIntentInventory(tx, input.intentId);

  let createdConsignmentId: number | null = null;
  let createdConsignmentNumber: string | null = null;
  if (receptionSource?.delivery && !settlement) {
    const dlv = receptionSource.delivery;
    if (receptionFeeHeldD.gt(0) && receptionFeeTender && prelockedReceptionFeeTender) {
      await recordDeliveryFeeHeldInTx(tx, {
        branchId: Number(intent.branchId),
        shiftId: prelockedReceptionFeeTender.shiftId,
        invoiceId: sale.invoiceId,
        amount: receptionFeeHeldD,
        actorUserId: actor.userId,
        tender: receptionFeeTender,
        prelockedTender: prelockedReceptionFeeTender,
        description: "أجرة توصيل مقبوضة أمانةً للمندوب — طلب استقبال كروت",
      });
    }
    const effectiveGovernorate = resolveEffectiveGovernorate(
      dlv.governorate ?? null,
      null,
      dlv.address ?? null,
    );
    const plannedFeeD = round2(money(dlv.fee ?? "0"));
    const plannedFeeCollection = dlv.feeCollection ?? "COURIER";
    await tx
      .update(invoices)
      .set({
        hasDelivery: true,
        deliveryAddress: dlv.address?.trim() || null,
        deliveryPhone: (dlv.recipientPhone ?? receptionSource.contactPhone ?? "").trim() || null,
        deliveryGovernorate: effectiveGovernorate,
        plannedDeliveryFee: toDbMoney(plannedFeeD),
        deliveryFeeCollection: plannedFeeCollection,
        ...(plannedFeeCollection === "SHOP"
          ? {
              deliveryFree: true,
              ...(plannedFeeD.gt(0) ? { deliveryWaivedAmount: toDbMoney(plannedFeeD) } : {}),
            }
          : {}),
      })
      .where(eq(invoices.id, sale.invoiceId));

    const assignedPartyId = dlv.partyId != null && Number(dlv.partyId) > 0 ? Number(dlv.partyId) : null;
    const [selectedPartyRow] = assignedPartyId != null
      ? await tx
          .select({ id: deliveryParties.id, partyType: deliveryParties.partyType, defaultFee: deliveryParties.defaultFee })
          .from(deliveryParties)
          .where(eq(deliveryParties.id, assignedPartyId))
          .limit(1)
      : [];
    const normalizedTracking = normalizeExternalTrackingRef(dlv.externalTrackingRef ?? null);
    const deferCompanyWithoutWaybill = selectedPartyRow?.partyType === "COMPANY" && normalizedTracking == null;
    if (assignedPartyId == null || deferCompanyWithoutWaybill) {
      const recipientName = (dlv.recipientName ?? receptionSource.contactName ?? "مستلم غير محدد").trim() || "مستلم غير محدد";
      const recipientPhone = (dlv.recipientPhone ?? receptionSource.contactPhone ?? "-").trim() || "-";
      const deliveryAddress = (dlv.address ?? "يُحدد عند الإسناد").trim() || "يُحدد عند الإسناد";
      const fallbackPartyDefD = round2(money(selectedPartyRow?.defaultFee ?? "0"));
      const reqFee = plannedFeeD.gt(0)
        ? plannedFeeD
        : plannedFeeCollection === "SHOP" && fallbackPartyDefD.gt(0)
          ? fallbackPartyDefD
          : plannedFeeD;
      const frClientReqId = `DIG-INT-${input.intentId}-fr`.slice(0, 80);
      const requestId = extractInsertId(
        await tx.insert(fulfillmentRequests).values({
          branchId: Number(intent.branchId),
          customerId: boundCustomerId,
          requestNumber: `FR-INV-${sale.invoiceId}`,
          status: "READY",
          recipientName,
          recipientPhone,
          deliveryAddress,
          partyId: assignedPartyId,
          deliveryFee: toDbMoney(reqFee),
          feeCollection: plannedFeeCollection,
          notes: `INV:${sale.invoiceId}`,
          createdBy: actor.userId,
          clientRequestId: frClientReqId,
          sourceHash: idempotencyHash({
            invoiceId: sale.invoiceId,
            partyId: assignedPartyId,
            recipientName,
            recipientPhone,
            deliveryAddress,
            deliveryFee: toDbMoney(reqFee),
            feeCollection: plannedFeeCollection,
          }),
        }),
      );
      await tx.insert(fulfillmentRequestItems).values([
        { requestId, invoiceId: sale.invoiceId, status: "READY" as const, isActive: true },
      ]);
    } else {
      await assertOperationAuthorityTx(tx, actor, "delivery.dispatchInvoice", true);
      const dispatched = await dispatchInvoiceInTx(
        tx,
        {
          invoiceId: sale.invoiceId,
          partyId: assignedPartyId,
          assignedUserId: dlv.assignedUserId ?? null,
          deliveryFee: dlv.fee ?? "0",
          feeCollection: plannedFeeCollection,
          recipientName: dlv.recipientName ?? receptionSource.contactName ?? null,
          recipientPhone: dlv.recipientPhone ?? receptionSource.contactPhone ?? null,
          deliveryAddress: dlv.address ?? null,
          governorate: effectiveGovernorate,
          externalTrackingRef: dlv.externalTrackingRef ?? null,
          clientRequestId: `DIG-INT-${input.intentId}-dispatch`.slice(0, 80),
        },
        {
          userId: actor.userId,
          branchId: Number(intent.branchId),
          role: actor.role ?? "reception",
          isOwner: actor.isOwner === true,
          canWaiveShipping: canWaiveShopShipping,
        },
      );
      createdConsignmentId = dispatched.consignmentId;
      createdConsignmentNumber = dispatched.consignmentNumber;
    }
  }

  /* ٩. استهلاك الحجوزات: خصم PREPAID، أو رفع ذمّة المزوّد للآجل. */
  const walletTxByWallet = new Map<number, number>();
  for (const r of reservations) {
    const walletId = Number(r.walletId);
    const w = lockedWallets.get(walletId)!;
    const consumed = settlement ? sumMoney(items.filter((item) => meta.get(Number(item.offeringId))?.walletId === walletId).map((item) => item.providerShareSnapshot)) : money(r.amount);

    if (consumed.isZero()) {
      await tx.update(digitalWallets).set({ reservedBalance: toDbMoney(money(w.reservedBalance).minus(r.amount)) }).where(eq(digitalWallets.id, walletId));
      await tx.update(digitalWalletReservations).set({ status: "RELEASED", releasedAt: new Date() }).where(eq(digitalWalletReservations.id, Number(r.id)));
      continue;
    }

    const txRes = await tx.insert(digitalWalletTransactions).values({
      walletId,
      branchId: Number(intent.branchId),
      type: "SALE_CONSUMPTION",
      direction: "OUT",
      amount: toDbMoney(consumed),
      balanceAfter: toDbMoney(money(w.currentBalance).minus(consumed)),
      transactionNumber: `DWT-${sale.invoiceId}-${walletId}`,
      // idempotency على مستوى المحفظة: إعادة تشغيلٍ لنفس النيّة لا تُنشئ حركةً ثانية.
      clientRequestId: `FIN:${input.intentId}:${walletId}`,
      invoiceId: sale.invoiceId,
      createdBy: actor.userId,
      notes: `استهلاك بيع كروت — فاتورة ${sale.invoiceNumber}`,
    });
    walletTxByWallet.set(walletId, extractInsertId(txRes));

    await tx
      .update(digitalWallets)
      .set({
        currentBalance: toDbMoney(money(w.currentBalance).minus(consumed)),
        reservedBalance: toDbMoney(
          money(w.reservedBalance).minus(r.amount),
        ),
      })
      .where(eq(digitalWallets.id, walletId));

    await tx
      .update(digitalWalletReservations)
      .set({ status: "CONSUMED", consumedAt: new Date() })
      .where(and(eq(digitalWalletReservations.id, Number(r.id)), eq(digitalWalletReservations.status, "ACTIVE")));

    // حركة أصل: صفر أثر على P&L (§٥.١٢) — لا تدخل تقارير الإيراد ولا المصروف.
    await postEntry(tx, {
      entryType: "DIGITAL_WALLET_CONSUMPTION",
      branchId: Number(intent.branchId),
      invoiceId: sale.invoiceId,
      digitalWalletId: walletId,
      amount: consumed,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:WCONS:${sale.invoiceId}:${walletId}`,
      notes: "استهلاك محفظة كروت",
      createdBy: actor.userId,
      postingIntent: createPostingIntent(
        "DIGITAL_WALLET_CONSUMPTION_SALE",
        "DIGITAL_WALLET_CONSUMPTION",
        [debitLine("INVENTORY", consumed), creditLine("DIGITAL_WALLET", consumed)],
      ),
    });
  }

  // POSTPAID: استحقاق **مُجمَّع مرّةً واحدة لكل (فاتورة × مزوّد)** مهما تعدّدت كروته (§٦.٣).
  const postpaidByProvider = new Map<number, ReturnType<typeof money>>();
  for (const it of items) {
    const m = meta.get(Number(it.offeringId))!;
    if (m.settlementMode !== "POSTPAID") continue;
    const prev = postpaidByProvider.get(m.providerId) ?? money(0);
    postpaidByProvider.set(m.providerId, prev.plus(money(it.providerShareSnapshot)));
  }
  // ترتيب supplierId تصاعدياً — منع deadlock (نفس اصطلاح بضاعة الأمانة).
  const providerIds = Array.from(postpaidByProvider.keys()).sort((a, b) => a - b);
  for (const providerId of providerIds) {
    const amount = postpaidByProvider.get(providerId)!;
    if (amount.lte(0)) continue;
    const [prov] = await tx
      .select({ supplierId: digitalProviders.supplierId })
      .from(digitalProviders)
      .where(eq(digitalProviders.id, providerId))
      .limit(1);
    if (!prov) throw new TRPCError({ code: "NOT_FOUND", message: "المزوّد غير موجود" });
    const supplierId = Number(prov.supplierId);

    await postEntry(tx, {
      entryType: "PURCHASE",
      supplierId,
      invoiceId: sale.invoiceId,
      branchId: Number(intent.branchId),
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:AP:${sale.invoiceId}:${providerId}`,
      notes: "استحقاق مزوّد كروت",
      createdBy: actor.userId,
      postingIntent: createPostingIntent(
        "PURCHASE_DIGITAL",
        "PURCHASE",
        [debitLine("INVENTORY", amount), creditLine("AP", amount)],
      ),
    });
    await adjustSupplierBalance(tx, supplierId, amount);
  }

  /* ٨ (تتمّة). كتابة digitalSaleDetails بعد توفّر حركة المحفظة. */
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const m = meta.get(Number(it.offeringId))!;
    const invoiceItemId = invoiceItemByIntentItem.get(String(it.id));
    if (invoiceItemId == null) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذّر ربط كرت ببند فاتورته" });
    }
    const walletTxId = m.settlementMode === "PREPAID" && m.walletId != null
      ? walletTxByWallet.get(m.walletId) ?? null
      : null;
    if (m.settlementMode === "PREPAID" && walletTxId == null) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "بيعٌ مسبق الدفع بلا حركة محفظة" });
    }

    // Freeze the human description on the invoice row so later catalog edits cannot
    // change the card value/type/duration printed on this sale's receipt.
    const [invoiceLine] = await tx.select({
      name: invoiceItems.itemNameSnapshot,
      total: invoiceItems.total,
      lineCost: invoiceItems.lineCost,
    }).from(invoiceItems)
      .where(eq(invoiceItems.id, invoiceItemId)).limit(1);
    if (!invoiceLine) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "تعذّر قراءة لقطة بند الكرت بعد إنشاء الفاتورة",
      });
    }
    if (!money(invoiceLine.lineCost).eq(money(it.providerShareSnapshot))) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          "تكلفة بند الكرت في الفاتورة لا تطابق حصة المزوّد الموثقة — تراجعت المعاملة",
      });
    }
    const description = digitalOfferingDescription(m);
    // Product name (<=255) plus the bounded descriptor fits the 512-char snapshot;
    // never shorten the course/card identity to make room for display metadata.
    const name = invoiceLine?.name ?? "بطاقة رقمية";
    await tx.update(invoiceItems).set({ itemNameSnapshot: `${name} — ${description}` })
      .where(eq(invoiceItems.id, invoiceItemId));

    await tx.insert(digitalSaleDetails).values({
      invoiceId: sale.invoiceId,
      invoiceItemId,
      intentItemId: Number(it.id),
      offeringId: Number(it.offeringId),
      providerId: m.providerId,
      priceVersionId: Number(it.priceVersionId),
      settlementModeSnapshot: m.settlementMode as "PREPAID" | "POSTPAID",
      // مبلغ البيع/الاسترداد هو صافي سطر الفاتورة فعلاً (بعد خصم السطر أو الهدية)، لا سعر
      // القائمة في النيّة. حصة المزوّد تبقى مستقلة، والربح التحليلي = الصافي − الحصة.
      sellPriceSnapshot: invoiceLine.total,
      providerShareSnapshot: it.providerShareSnapshot,
      profitSnapshot: toDbMoney(
        money(invoiceLine.total).minus(money(it.providerShareSnapshot)),
      ),
      providerReference: it.providerReference,
      fulfillmentStatus: "ISSUED",
      studentCustomerId: null,
      studentNameSnapshot: it.studentNameSnapshot,
      studentPhoneSnapshot: it.studentPhoneSnapshot,
      guardianPhoneSnapshot: it.guardianPhoneSnapshot,
      studentAddressSnapshot: it.studentAddressSnapshot,
      subscriptionDurationDaysSnapshot: m.subscriptionDurationDays ?? null,
      walletTransactionId: walletTxId,
    });

  }

  /* ١٠. ربط النيّة بالفاتورة وجعلها FINALIZED. */
  await tx
    .update(digitalSaleIntents)
    .set({ status: "FINALIZED", invoiceId: sale.invoiceId })
    .where(eq(digitalSaleIntents.id, input.intentId));

  await auditLog(tx, actor, "digitalCards.intent.finalized", input.intentId, {
    invoiceId: sale.invoiceId,
    total: toDbMoney(expectedTotal),
    items: items.length,
    priceApprovedBeforeIssuance: checkout?.priceOverrideApproved === true,
    priceApprovedBy: checkout?.priceApprovedBy ?? null,
    creditLimitApprovedBeforeIssuance: admittedCredit,
    // true مع غياب اعتماد مدير يعني أن WAVG/مرجع السعر تغيّر بعد prepare؛ نُكمل الكرت
    // الصادر تحت قدرة النيّة الموثقة ونترك أثراً واضحاً بدلاً من خلق بيع ضائع.
    commitPricingGateTriggered: sale.priceOverride === true,
  });

  /* ١١. بيانات الطباعة من الخادم (§١٢.٣). */
  const [receiptInvoice] = await tx.select({ cashRoundingAdjustment: invoices.cashRoundingAdjustment, paidAmount: invoices.paidAmount,
    returnedTotal: invoices.returnedTotal, status: invoices.status })
    .from(invoices).where(eq(invoices.id, sale.invoiceId)).limit(1);
  return {
    intentId: input.intentId,
    invoiceId: sale.invoiceId,
    invoiceNumber: sale.invoiceNumber,
    total: sale.total,
    idempotentReplay: false,
    printDetails: await buildPrintDetails(tx, sale.invoiceId),
    receiptLines: await buildReceiptLines(tx, sale.invoiceId),
    customerId: boundCustomerId,
    shiftId: intentShiftId,
    paymentMethod: input.paymentMethod,
    paidAmount: receiptInvoice!.paidAmount,
    cashRoundingAdjustment: receiptInvoice?.cashRoundingAdjustment ?? "0.00",
    returnedTotal: receiptInvoice!.returnedTotal ?? "0.00", invoiceStatus: receiptInvoice!.status,
    settledCapture: settlement ? {capturedAmount:settlement.capturedAmount,refundAmount:settlement.refundAmount} : null,
    consignmentId: createdConsignmentId,
    consignmentNumber: createdConsignmentNumber,
  };
}

/**
 * إكمال نيّة كل كروتها SUCCESS لكنها انتقلت للمراجعة بسبب انقطاع/إغلاق الواجهة.
 * القيم المالية وطريقة الدفع تُقرأ من النيّة؛ لا يختار المدير أرقاماً جديدة أثناء الإنقاذ.
 */
export async function recoverNeedsReview(tx: Tx, intentId: number, actor: Actor & ServiceOperationActor): Promise<FinalizeResult> {
  const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.recover", [DIGITAL_REVIEW_PARENT],
    actor.role === "admin" || actor.role === "manager");
  // Bind the nested financial step to the checked parent even for direct service callers.
  const recoveryManager = { ...actor, operationAuthority: actor.operationAuthority ??
    routeOperationAuthority({ ...authority.current, id: actor.userId }, authority.path) };
  const [intent] = await tx
    .select({
      clientRequestId: digitalSaleIntents.clientRequestId,
      branchId: digitalSaleIntents.branchId,
      createdBy: digitalSaleIntents.createdBy,
      expectedTotal: digitalSaleIntents.expectedTotal,
      paymentMethod: digitalSaleIntents.paymentMethod,
      externalPaymentAttemptId: digitalSaleIntents.externalPaymentAttemptId,
      externalPaymentDeviceId: digitalSaleIntents.externalPaymentDeviceId,
      checkoutSnapshot: digitalSaleIntents.checkoutSnapshot,
    })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.id, intentId))
    .limit(1);
  if (!intent) throw new TRPCError({ code: "NOT_FOUND", message: "النيّة غير موجودة" });
  assertDigitalIntentScope(authority, intent);
  if (intent.paymentMethod !== "CASH" && intent.paymentMethod !== "CARD" && intent.paymentMethod !== "CREDIT") {
    throw new TRPCError({ code: "CONFLICT", message: "طريقة دفع النيّة غير قابلة للاسترداد" });
  }
  if (intent.paymentMethod === "CREDIT") {
    const checkoutSnapshot = intent.checkoutSnapshot;
    if (checkoutSnapshot == null || checkoutSnapshot.customerId == null) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر إكمال نيّة البيع الآجل",
        why: "لقطة النيّة لا تحتوي عميلاً مسجّلاً تُحمَّل عليه الذمّة",
        doThis: "لا تُصدر أو تقبض مرة ثانية؛ راجع النيّة مع مسؤول النظام لتصحيح بيانات العميل",
      }) });
    }
    const customerId = checkoutSnapshot.customerId;
    const approvalActor = await resolveApprovalActor(tx, actor, { current: true });
    if (Number(intent.createdBy) === Number(actor.userId) && !approvalActor.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر اعتماد استرداد نيّة البيع الآجل",
          why: "منشئ النيّة لا يستطيع اعتماد تجاوز الائتمان لنفس العملية",
          doThis: "اطلب من مدير آخر في الفرع اعتماد إكمال النيّة",
        }),
      });
    }
    const [saleCreator] = await tx
      .select({ role: users.role, isOwner: users.isOwner })
      .from(users)
      .where(eq(users.id, Number(intent.createdBy)))
      .limit(1);
    if (!saleCreator) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر إكمال نيّة البيع الآجل",
        why: "حساب منفّذ النيّة الأصلية غير موجود فلا يمكن إسناد الفاتورة إليه",
        doThis: "لا تُصدر أو تقبض مرة ثانية؛ راجع مسؤول النظام لاستعادة حساب المنفّذ ثم أعد الإكمال",
      }) });
    }
    // الاعتماد الأول قد ينتهي أثناء نافذة إصدار المزوّد، وقد يتغيّر رصيد العميل بعد الإعداد.
    // قرار الاسترداد المديري ينشئ تفويضاً جديداً ضيقاً بالمبلغ والعميل ويُستهلك فوراً داخل
    // المعاملة نفسها؛ لا تبقى نافذة تجاوز عامة ولا تُترك الكروت الصادرة بلا فاتورة.
    const approval = await createApproval(tx, {
      customerId,
      branchId: Number(intent.branchId),
      maxAmount: intent.expectedTotal,
      approvedBy: actor.userId,
      ttlMinutes: 5,
      notes: "manager-approved digital credit recovery after provider issuance",
    });
    const recoveredSnapshot = { ...checkoutSnapshot, creditApprovalId: approval.id };
    await tx
      .update(digitalSaleIntents)
      .set({ checkoutSnapshot: recoveredSnapshot })
      .where(eq(digitalSaleIntents.id, intentId));
    intent.checkoutSnapshot = recoveredSnapshot;
    await auditLog(tx, actor, "digitalCards.intent.credit_recovery_approved", intentId, {
      customerId,
      amount: intent.expectedTotal,
      approvalId: approval.id,
      originalOperatorId: intent.createdBy,
    });
    // المدير يصدر قرار التجاوز، ومنشئ النيّة الأصلي يظل منفّذ البيع محاسبياً؛ وبذلك
    // يُحفظ فصل المهام ولا تُنسب الفاتورة إلى المدير الذي أنقذ العملية.
    actor = {
      userId: Number(intent.createdBy),
      branchId: Number(intent.branchId),
      role: saleCreator.role,
      isOwner: saleCreator.isOwner,
    };
  } else {
    const [saleCreator] = await tx
      .select({ role: users.role, isOwner: users.isOwner })
      .from(users)
      .where(eq(users.id, Number(intent.createdBy)))
      .limit(1);
    if (saleCreator) {
      actor = {
        userId: Number(intent.createdBy),
        branchId: Number(intent.branchId),
        role: saleCreator.role,
        isOwner: saleCreator.isOwner,
      };
    }
  }
  const recoveredReception =
    intent.checkoutSnapshot?.sourceType === "RECEPTION" && intent.checkoutSnapshot.sourcePayload
      ? parseReceptionSource(intent.checkoutSnapshot.sourcePayload, intent.paymentMethod)
      : null;
  const recoveredPaymentAmount =
    intent.paymentMethod === "CREDIT"
      ? "0"
      : recoveredReception?.paymentMode === "COD" && recoveredReception.depositAmount != null
        ? recoveredReception.depositAmount
        : intent.expectedTotal;
  return finalize(
    tx,
    {
      intentId,
      clientRequestId: intent.clientRequestId,
      paymentAmount: recoveredPaymentAmount,
      paymentMethod: intent.paymentMethod,
      externalPaymentAttemptId: intent.externalPaymentAttemptId == null ? null : Number(intent.externalPaymentAttemptId),
      deviceId: intent.externalPaymentDeviceId,
      customerId: intent.checkoutSnapshot?.customerId ?? null,
    },
    actor,
    recoveryManager,
  );
}

/** Receipt prices/names come from committed invoice rows, never browser state or costs. */
async function buildReceiptLines(runner: DB | Tx, invoiceId: number): Promise<DigitalReceiptLine[]> {
  const rows = await runner.select({
    invoiceItemId: invoiceItems.id,
    name: invoiceItems.itemNameSnapshot,
    unitName: productUnits.unitName,
    quantity: invoiceItems.quantity,
    unitPrice: invoiceItems.unitPrice,
    discountAmount: invoiceItems.discountAmount,
    total: invoiceItems.total,
    isGift: invoiceItems.isGift,
  }).from(invoiceItems)
    .leftJoin(productUnits, eq(invoiceItems.productUnitId, productUnits.id))
    .where(eq(invoiceItems.invoiceId, invoiceId)).orderBy(asc(invoiceItems.id));
  return rows.map((line) => ({ ...line, invoiceItemId: Number(line.invoiceItemId),
    name: line.name ?? "صنف", discountAmount: line.discountAmount ?? "0.00", isGift: line.isGift === true }));
}

/**
 * لقطات الطباعة لفاتورة — تُقرأ من `digitalSaleDetails` المثبَّتة، لا من مدخلات العميل.
 * الإسقاط يستبعد عمداً `providerShareSnapshot`/`profitSnapshot` (§١٢.٢).
 */
async function buildPrintDetails(runner: DB | Tx, invoiceId: number, branchId?: number | null): Promise<DigitalPrintDetail[]> {
  await assertInvoiceBranch(runner, invoiceId, branchId);
  const rows = await runner
    .select({
      invoiceItemId: digitalSaleDetails.invoiceItemId,
      lineName: products.name,
      offeringType: digitalOfferings.offeringType,
      faceValue: digitalOfferings.faceValue,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      providerBasketKey: digitalSaleIntentItems.providerBasketKey,
      providerReference: digitalSaleDetails.providerReference,
      studentName: digitalSaleDetails.studentNameSnapshot,
      studentPhone: digitalSaleDetails.studentPhoneSnapshot,
      guardianPhone: digitalSaleDetails.guardianPhoneSnapshot,
      studentAddress: digitalSaleDetails.studentAddressSnapshot,
      fulfillmentStatus: digitalSaleDetails.fulfillmentStatus,
      createdAt: digitalSaleDetails.createdAt,
    })
    .from(digitalSaleDetails)
    .innerJoin(invoices, eq(digitalSaleDetails.invoiceId, invoices.id))
    .innerJoin(digitalSaleIntentItems, eq(digitalSaleDetails.intentItemId, digitalSaleIntentItems.id))
    .innerJoin(digitalOfferings, eq(digitalSaleDetails.offeringId, digitalOfferings.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .where(and(
      eq(digitalSaleDetails.invoiceId, invoiceId),
      ...(branchId == null ? [] : [eq(invoices.branchId, branchId)]),
    ))
    .orderBy(asc(digitalSaleDetails.id));
  return rows.map((r) => ({
    invoiceItemId: Number(r.invoiceItemId),
    lineName: r.lineName,
    offeringType: r.offeringType,
    faceValue: r.faceValue,
    subscriptionDurationDays: r.subscriptionDurationDays,
    providerBasketKey: r.providerBasketKey,
    referenceLabel: r.providerBasketKey ? DIGITAL_BASKET_REFERENCE_LABEL : digitalSaleReferenceLabel(r.offeringType),
    providerReference: r.providerReference,
    studentName: r.studentName,
    studentPhone: r.studentPhone,
    guardianPhone: r.guardianPhone,
    studentAddress: r.studentAddress,
    fulfillmentStatus: r.fulfillmentStatus,
    createdAt: r.createdAt,
  }));
}

/** إعادة الطباعة من الخادم (§١٢.١-٤): نفس اللقطات لأي فاتورة مثبَّتة. */
export async function reprintDetails(db: DB, invoiceId: number, branchId?: number | null): Promise<DigitalPrintDetail[]> {
  return buildPrintDetails(db, invoiceId, branchId);
}

/** تفاصيل البيع الرقميّ لفاتورة — للطباعة والتقارير. */
export async function getSaleDetails(
  db: DB,
  invoiceId: number,
  branchId?: number | null,
  options?: { includeCost?: boolean },
) {
  await assertInvoiceBranch(db, invoiceId, branchId);
  const rows = await db
    .select({
      id: digitalSaleDetails.id,
      invoiceItemId: digitalSaleDetails.invoiceItemId,
      offeringId: digitalSaleDetails.offeringId,
      offeringName: products.name,
      offeringType: digitalOfferings.offeringType,
      settlementMode: digitalSaleDetails.settlementModeSnapshot,
      sellPrice: digitalSaleDetails.sellPriceSnapshot,
      providerShare: digitalSaleDetails.providerShareSnapshot,
      profit: digitalSaleDetails.profitSnapshot,
      providerReference: digitalSaleDetails.providerReference,
      fulfillmentStatus: digitalSaleDetails.fulfillmentStatus,
      studentName: digitalSaleDetails.studentNameSnapshot,
      studentPhone: digitalSaleDetails.studentPhoneSnapshot,
      subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
      createdAt: digitalSaleDetails.createdAt,
      walletTransactionId: digitalSaleDetails.walletTransactionId,
    })
    .from(digitalSaleDetails)
    .innerJoin(invoices, eq(digitalSaleDetails.invoiceId, invoices.id))
    .innerJoin(digitalOfferings, eq(digitalSaleDetails.offeringId, digitalOfferings.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .where(and(
      eq(digitalSaleDetails.invoiceId, invoiceId),
      ...(branchId == null ? [] : [eq(invoices.branchId, branchId)]),
    ))
    .orderBy(asc(digitalSaleDetails.id));
  if (options?.includeCost === false) {
    return rows.map((row) => ({
      ...row,
      providerShare: null,
      profit: null,
    }));
  }
  return rows;
}

async function assertInvoiceBranch(runner: DB | Tx, invoiceId: number, branchId?: number | null): Promise<void> {
  if (branchId == null) return;
  const [invoice] = await runner
    .select({ branchId: invoices.branchId })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  if (!invoice) throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة" });
  if (Number(invoice.branchId) !== branchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الفاتورة تخص فرعاً آخر" });
  }
}

/** ثابت التحقّق: Σ(حصة المزوّد + الربح) = Σ(سعر البيع) لفاتورة. */
export async function assertDetailsBalanced(db: DB, invoiceId: number): Promise<boolean> {
  const [row] = await db
    .select({
      sell: sql<string>`COALESCE(SUM(${digitalSaleDetails.sellPriceSnapshot}), 0)`,
      share: sql<string>`COALESCE(SUM(${digitalSaleDetails.providerShareSnapshot}), 0)`,
      profit: sql<string>`COALESCE(SUM(${digitalSaleDetails.profitSnapshot}), 0)`,
    })
    .from(digitalSaleDetails)
    .where(eq(digitalSaleDetails.invoiceId, invoiceId));
  if (!row) return true;
  return money(row.share).plus(money(row.profit)).eq(money(row.sell));
}

function isDuplicateKeyErr(error: unknown): boolean {
  const err = error as { code?: string; errno?: number; cause?: { code?: string; errno?: number } };
  return (
    err?.code === "ER_DUP_ENTRY" ||
    err?.errno === 1062 ||
    err?.cause?.code === "ER_DUP_ENTRY" ||
    err?.cause?.errno === 1062
  );
}

/**
 * تعديل غير مالي لبيانات المشترك أو الرقم المرجعي للبطاقة/الاشتراك بعد البيع.
 * لا يمس الفاتورة ولا قيود الأستاذ ولا المحفظة، ويحافظ على قيد الفرادة (refKey) وسجل التدقيق.
 */
export async function updateDetailMetadata(
  tx: Tx,
  input: {
    detailId: number;
    invoiceId: number;
    studentName?: string | null;
    studentPhone?: string | null;
    providerReference?: string | null;
    reason: string;
  },
  actor: Actor,
  scopedBranchId?: number | null,
): Promise<{ ok: true }> {
  await assertInvoiceBranch(tx, input.invoiceId, scopedBranchId);
  const [row] = await tx
    .select({
      id: digitalSaleDetails.id,
      invoiceId: digitalSaleDetails.invoiceId,
      intentItemId: digitalSaleDetails.intentItemId,
      offeringId: digitalSaleDetails.offeringId,
      providerId: digitalSaleDetails.providerId,
      fulfillmentStatus: digitalSaleDetails.fulfillmentStatus,
      providerReference: digitalSaleDetails.providerReference,
      studentName: digitalSaleDetails.studentNameSnapshot,
      studentPhone: digitalSaleDetails.studentPhoneSnapshot,
      requiresStudentData: digitalOfferings.requiresStudentData,
      referencePolicy: digitalProviders.referencePolicy,
    })
    .from(digitalSaleDetails)
    .innerJoin(digitalOfferings, eq(digitalSaleDetails.offeringId, digitalOfferings.id))
    .innerJoin(digitalProviders, eq(digitalSaleDetails.providerId, digitalProviders.id))
    .where(
      and(
        eq(digitalSaleDetails.id, input.detailId),
        eq(digitalSaleDetails.invoiceId, input.invoiceId),
      ),
    )
    .for("update")
    .limit(1);

  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "سجل البطاقة الرقمية غير موجود في هذه الفاتورة",
        why: `تعذّر العثور على سجل البطاقة #${input.detailId} ضمن الفاتورة #${input.invoiceId}`,
        doThis: "حدّث تفاصيل الفاتورة وتحقق من البطاقة المطلوبة قبل التعديل",
      }),
    });
  }
  if (row.fulfillmentStatus === "REVERSED") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن تعديل بيانات بطاقة أو اشتراك معكوس",
        why: "حالة البطاقة الحالية معكوسة نهائياً في السجل المالي",
        doThis: "أصدر بطاقة أو اشتراكاً جديداً بالبيانات الصحيحة عند الحاجة",
      }),
    });
  }

  let nextStudentName = row.studentName;
  let nextStudentPhone = row.studentPhone;
  if (input.studentName !== undefined || input.studentPhone !== undefined) {
    if (!row.requiresStudentData && (input.studentName?.trim() || input.studentPhone?.trim())) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ بيانات المشترك على هذه البطاقة",
          why: "هذه البطاقة ليست اشتراكاً يتطلّب بيانات طالب أو مشترك",
          doThis: "اترك حقول المشترك فارغة واكتفِ بتعديل الرقم المرجعي عند الحاجة",
        }),
      });
    }
    if (row.requiresStudentData) {
      const cleanName = (input.studentName ?? row.studentName ?? "").trim();
      if (!cleanName) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "اسم الطالب/المشترك مطلوب",
            why: "الاشتراك التعليمي يتطلّب حفظ اسم المشترك الفعلي",
            doThis: "أدخل اسم الطالب أو المشترك ثم أعد حفظ التعديل",
          }),
        });
      }
      const normalizedPhone = normalizeIraqPhoneE164(input.studentPhone ?? row.studentPhone ?? "");
      if ((phoneSuffix10(normalizedPhone) ?? "").length < 10) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "هاتف الطالب غير صالح",
            why: "رقم الهاتف المدخل لا يطابق صيغة رقم الموبايل العراقي المعتمد",
            doThis: "أدخل رقماً عراقياً كاملاً يبدأ بـ 07 أو +9647 ثم أعد الحفظ",
          }),
        });
      }
      nextStudentName = cleanName;
      nextStudentPhone = normalizedPhone;
    } else {
      nextStudentName = null;
      nextStudentPhone = null;
    }
  }

  let nextProviderRef = row.providerReference;
  if (input.providerReference !== undefined) {
    const policy = row.referencePolicy ?? "REQUIRED";
    const cleanRef = policy === "NONE" ? "" : normalizeDigitalSaleReference(input.providerReference ?? "");
    if (policy === "REQUIRED" && !cleanRef) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الرقم المرجعي لعملية المزوّد مطلوب",
          why: "سياسة المزوّد تلزم بوجود رقم مرجعي فريد ولا تسمح بتفريغه",
          doThis: "أدخل الرقم المرجعي الظاهر في إيصال جهاز المزوّد ثم أعد الحفظ",
        }),
      });
    }
    if (cleanRef.length > 120) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الرقم المرجعي طويل جداً",
          why: `طول الرقم المرجعي (${cleanRef.length}) يتجاوز الحد الأقصى المسموح (120 محرفاً)`,
          doThis: "أدخل الرقم المرجعي الصحيح دون نصوص إضافية ثم أعد الحفظ",
        }),
      });
    }
    nextProviderRef = cleanRef || null;
  }

  if (row.intentItemId != null) {
    const [intentItem] = await tx
      .select({
        id: digitalSaleIntentItems.id,
        intentId: digitalSaleIntentItems.intentId,
        providerBasketKey: digitalSaleIntentItems.providerBasketKey,
        referenceOwnerItemId: digitalSaleIntentItems.referenceOwnerItemId,
      })
      .from(digitalSaleIntentItems)
      .where(eq(digitalSaleIntentItems.id, Number(row.intentItemId)))
      .for("update")
      .limit(1);

    if (intentItem) {
      const ownerId = intentItem.referenceOwnerItemId != null ? Number(intentItem.referenceOwnerItemId) : Number(intentItem.id);
      if (nextProviderRef !== row.providerReference && nextProviderRef) {
        const [dup] = await tx
          .select({ id: digitalSaleIntentItems.id })
          .from(digitalSaleIntentItems)
          .where(
            and(
              eq(digitalSaleIntentItems.providerId, Number(row.providerId)),
              eq(digitalSaleIntentItems.providerReference, nextProviderRef),
              ne(digitalSaleIntentItems.id, ownerId),
              ...(intentItem.providerBasketKey
                ? [
                    or(
                      ne(digitalSaleIntentItems.intentId, Number(intentItem.intentId)),
                      sql`${digitalSaleIntentItems.providerBasketKey} IS NULL`,
                      ne(digitalSaleIntentItems.providerBasketKey, intentItem.providerBasketKey),
                    ),
                  ]
                : []),
            ),
          )
          .limit(1);
        if (dup) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "الرقم المرجعي مستخدم مسبقاً",
              why: `الرقم المرجعي «${nextProviderRef}» مسجّل مسبقاً لدى المزوّد نفسه`,
              doThis: "تحقق من رقم العملية الفعلي في إيصال جهاز المزوّد ثم أعد المحاولة",
            }),
          });
        }
      }
      try {
        if (intentItem.providerBasketKey) {
          const basketItemRows = await tx
            .select({ id: digitalSaleIntentItems.id })
            .from(digitalSaleIntentItems)
            .where(
              and(
                eq(digitalSaleIntentItems.intentId, Number(intentItem.intentId)),
                eq(digitalSaleIntentItems.providerBasketKey, intentItem.providerBasketKey),
              ),
            );
          const basketItemIds = Array.from(
            new Set([ownerId, ...basketItemRows.map((bi) => Number(bi.id))]),
          );
          await tx
            .update(digitalSaleIntentItems)
            .set({ providerReference: nextProviderRef })
            .where(eq(digitalSaleIntentItems.id, ownerId));
          await tx
            .update(digitalSaleIntentItems)
            .set({ providerReference: nextProviderRef })
            .where(
              and(
                eq(digitalSaleIntentItems.intentId, Number(intentItem.intentId)),
                eq(digitalSaleIntentItems.providerBasketKey, intentItem.providerBasketKey),
                ne(digitalSaleIntentItems.id, ownerId),
              ),
            );
          await tx
            .update(digitalSaleDetails)
            .set({ providerReference: nextProviderRef })
            .where(
              and(
                eq(digitalSaleDetails.invoiceId, input.invoiceId),
                inArray(digitalSaleDetails.intentItemId, basketItemIds),
              ),
            );
        } else {
          await tx
            .update(digitalSaleIntentItems)
            .set({
              providerReference: nextProviderRef,
              studentNameSnapshot: nextStudentName,
              studentPhoneSnapshot: nextStudentPhone,
            })
            .where(eq(digitalSaleIntentItems.id, Number(intentItem.id)));
        }
        if (intentItem.providerBasketKey) {
          await tx
            .update(digitalSaleIntentItems)
            .set({
              studentNameSnapshot: nextStudentName,
              studentPhoneSnapshot: nextStudentPhone,
            })
            .where(eq(digitalSaleIntentItems.id, Number(intentItem.id)));
        }
      } catch (error) {
        if (isDuplicateKeyErr(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "الرقم المرجعي مستخدم مسبقاً",
              why: `الرقم المرجعي «${nextProviderRef}» مسجّل مسبقاً لدى المزوّد نفسه`,
              doThis: "تحقق من رقم العملية الفعلي في إيصال جهاز المزوّد ثم أعد المحاولة",
            }),
          });
        }
        throw error;
      }
    }
  }

  await tx
    .update(digitalSaleDetails)
    .set({
      providerReference: nextProviderRef,
      studentNameSnapshot: nextStudentName,
      studentPhoneSnapshot: nextStudentPhone,
    })
    .where(eq(digitalSaleDetails.id, input.detailId));

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: actor.branchId },
    {
      action: "digitalCards.detail.metadataUpdated",
      entityType: "digitalSaleDetail",
      entityId: String(input.detailId),
      oldValue: {
        invoiceId: input.invoiceId,
        providerReference: row.providerReference,
        studentName: row.studentName,
        studentPhone: row.studentPhone,
      },
      newValue: {
        invoiceId: input.invoiceId,
        providerReference: nextProviderRef,
        studentName: nextStudentName,
        studentPhone: nextStudentPhone,
        reason: input.reason.trim(),
      },
    },
  );

  return { ok: true };
}

export async function updateDetailMetadataWithTx(
  input: Parameters<typeof updateDetailMetadata>[1],
  actor: Actor,
  scopedBranchId?: number | null,
): Promise<{ ok: true }> {
  return withTx((tx) => updateDetailMetadata(tx, input, actor, scopedBranchId));
}

export async function listSubscriptionsWithDb(
  input: Parameters<typeof listSubscriptions>[1],
): Promise<DigitalSubscriptionLogRow[]> {
  return listSubscriptions(requireServiceDb(), input);
}

export type SubscriptionLifecycleStatus = "ACTIVE" | "EXPIRING_SOON" | "EXPIRED" | "REVERSED";

export interface DigitalSubscriptionLogRow {
  detailId: number;
  invoiceId: number;
  invoiceNumber: string;
  branchId: number;
  branchName: string;
  customerId: number | null;
  customerName: string | null;
  offeringId: number;
  offeringName: string;
  offeringType: string;
  providerId: number;
  providerName: string;
  sellPrice: string;
  providerReference: string | null;
  studentName: string | null;
  studentPhone: string | null;
  subscriptionDurationDays: number | null;
  issuedAt: string;
  expiresAt: string | null;
  daysRemaining: number | null;
  status: SubscriptionLifecycleStatus;
}

export async function listSubscriptions(
  db: DB,
  input: {
    branchId?: number | null;
    status?: SubscriptionLifecycleStatus | "ALL";
    subscriptionsOnly?: boolean;
    q?: string | null;
    limit?: number;
  },
): Promise<DigitalSubscriptionLogRow[]> {
  const conds = [];
  if (input.branchId != null) {
    conds.push(eq(invoices.branchId, input.branchId));
  }
  if (input.subscriptionsOnly !== false) {
    conds.push(
      sql`(${digitalOfferings.offeringType} = 'EDUCATIONAL_SUBSCRIPTION' OR ${digitalSaleDetails.subscriptionDurationDaysSnapshot} IS NOT NULL OR ${digitalSaleDetails.studentNameSnapshot} IS NOT NULL)`,
    );
  }
  const needle = (input.q ?? "").trim();
  if (needle) {
    const escaped = `%${needle.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conds.push(
      sql`(
        COALESCE(${digitalSaleDetails.providerReference}, '') LIKE ${escaped}
        OR COALESCE(${digitalSaleDetails.studentNameSnapshot}, '') LIKE ${escaped}
        OR COALESCE(${digitalSaleDetails.studentPhoneSnapshot}, '') LIKE ${escaped}
        OR COALESCE(${customers.name}, '') LIKE ${escaped}
        OR COALESCE(${invoices.invoiceNumber}, '') LIKE ${escaped}
        OR COALESCE(${products.name}, '') LIKE ${escaped}
        OR COALESCE(${suppliers.name}, '') LIKE ${escaped}
      )`,
    );
  }
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const soonCutoff = new Date(nowMs + 7 * 86_400_000);
  const reversedStatuses = ["REVERSED", "LOSS_REFUND", "LOSS_REFUND_PENDING"] as const;
  const baseDateSql = sql`COALESCE(${digitalSaleDetails.createdAt}, ${invoices.invoiceDate})`;
  const expiresAtSql = sql`DATE_ADD(${baseDateSql}, INTERVAL ${digitalSaleDetails.subscriptionDurationDaysSnapshot} DAY)`;
  if (input.status === "REVERSED") {
    conds.push(inArray(digitalSaleDetails.fulfillmentStatus, [...reversedStatuses]));
  } else if (input.status === "EXPIRED") {
    conds.push(
      notInArray(digitalSaleDetails.fulfillmentStatus, [...reversedStatuses]),
      sql`${digitalSaleDetails.subscriptionDurationDaysSnapshot} IS NOT NULL AND ${digitalSaleDetails.subscriptionDurationDaysSnapshot} > 0`,
      sql`${expiresAtSql} <= ${nowDate}`,
    );
  } else if (input.status === "EXPIRING_SOON") {
    conds.push(
      notInArray(digitalSaleDetails.fulfillmentStatus, [...reversedStatuses]),
      sql`${digitalSaleDetails.subscriptionDurationDaysSnapshot} IS NOT NULL AND ${digitalSaleDetails.subscriptionDurationDaysSnapshot} > 0`,
      sql`${expiresAtSql} > ${nowDate}`,
      sql`${expiresAtSql} <= ${soonCutoff}`,
    );
  } else if (input.status === "ACTIVE") {
    conds.push(
      notInArray(digitalSaleDetails.fulfillmentStatus, [...reversedStatuses]),
      sql`(${digitalSaleDetails.subscriptionDurationDaysSnapshot} IS NULL OR ${digitalSaleDetails.subscriptionDurationDaysSnapshot} <= 0 OR ${expiresAtSql} > ${soonCutoff})`,
    );
  }

  const sqlLimit = Math.min(Math.max(input.limit ?? 150, 1), 300);
  const rows = await db
    .select({
      detailId: digitalSaleDetails.id,
      invoiceId: digitalSaleDetails.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      createdAt: digitalSaleDetails.createdAt,
      branchId: invoices.branchId,
      branchName: branches.name,
      customerId: invoices.customerId,
      customerName: customers.name,
      offeringId: digitalSaleDetails.offeringId,
      offeringName: products.name,
      offeringType: digitalOfferings.offeringType,
      subscriptionDurationDays: digitalSaleDetails.subscriptionDurationDaysSnapshot,
      providerId: digitalSaleDetails.providerId,
      providerName: suppliers.name,
      sellPrice: digitalSaleDetails.sellPriceSnapshot,
      providerReference: digitalSaleDetails.providerReference,
      studentName: digitalSaleDetails.studentNameSnapshot,
      studentPhone: digitalSaleDetails.studentPhoneSnapshot,
      fulfillmentStatus: digitalSaleDetails.fulfillmentStatus,
    })
    .from(digitalSaleDetails)
    .innerJoin(invoices, eq(digitalSaleDetails.invoiceId, invoices.id))
    .innerJoin(branches, eq(invoices.branchId, branches.id))
    .leftJoin(customers, eq(invoices.customerId, customers.id))
    .innerJoin(digitalOfferings, eq(digitalSaleDetails.offeringId, digitalOfferings.id))
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .innerJoin(digitalProviders, eq(digitalSaleDetails.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(digitalSaleDetails.id))
    .limit(sqlLimit);

  const needleLower = needle.toLowerCase();

  const mapped: DigitalSubscriptionLogRow[] = [];
  for (const r of rows) {
    if (needleLower) {
      const hay = [
        r.providerReference ?? "",
        r.studentName ?? "",
        r.studentPhone ?? "",
        r.customerName ?? "",
        r.invoiceNumber ?? "",
        r.offeringName ?? "",
        r.providerName ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(needleLower)) continue;
    }

    const baseDate = r.createdAt instanceof Date
      ? r.createdAt
      : r.invoiceDate instanceof Date
        ? r.invoiceDate
        : new Date(String(r.createdAt ?? r.invoiceDate));
    const issuedAt = baseDate.toISOString();
    const duration = r.subscriptionDurationDays != null && r.subscriptionDurationDays > 0
      ? Number(r.subscriptionDurationDays)
      : null;
    const expiresDate = duration != null ? new Date(baseDate.getTime() + duration * 86_400_000) : null;
    const expiresAt = expiresDate ? expiresDate.toISOString() : null;
    const daysRemaining = expiresDate ? Math.ceil((expiresDate.getTime() - nowMs) / 86_400_000) : null;

    let status: SubscriptionLifecycleStatus;
    if (
      r.fulfillmentStatus === "REVERSED" ||
      r.fulfillmentStatus === "LOSS_REFUND" ||
      r.fulfillmentStatus === "LOSS_REFUND_PENDING"
    ) {
      status = "REVERSED";
    } else if (daysRemaining == null) {
      status = "ACTIVE";
    } else if (daysRemaining <= 0) {
      status = "EXPIRED";
    } else if (daysRemaining <= 7) {
      status = "EXPIRING_SOON";
    } else {
      status = "ACTIVE";
    }

    if (input.status && input.status !== "ALL" && status !== input.status) {
      continue;
    }

    mapped.push({
      detailId: Number(r.detailId),
      invoiceId: Number(r.invoiceId),
      invoiceNumber: r.invoiceNumber,
      branchId: Number(r.branchId),
      branchName: r.branchName,
      customerId: r.customerId != null ? Number(r.customerId) : null,
      customerName: r.customerName ?? null,
      offeringId: Number(r.offeringId),
      offeringName: r.offeringName,
      offeringType: r.offeringType,
      providerId: Number(r.providerId),
      providerName: r.providerName,
      sellPrice: r.sellPrice,
      providerReference: r.providerReference,
      studentName: r.studentName,
      studentPhone: r.studentPhone,
      subscriptionDurationDays: duration,
      issuedAt,
      expiresAt,
      daysRemaining,
      status,
    });
  }

  return mapped;
}
