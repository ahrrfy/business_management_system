import { and, inArray, or } from "drizzle-orm";
import {
  RECEPTION_FEE_ALLOCATION,
  recordDeliveryFeeHeldInTx,
  type DeliveryFeeTender,
} from "./delivery/feeHeld";
import { externalPaymentAttempts } from "../../drizzle/schema";
import { fulfillmentRequestItems, fulfillmentRequests } from "../../drizzle/fulfillmentSchema";
import { extractInsertId } from "../lib/insertId";
import {
  lockConfirmedExternalPaymentAttempt,
  consumeExternalReceiptAllocationsTx,
  type ExternalPaymentBindingInput,
} from "./posExternalPayment";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { formatDocumentNumber, stripDocPrefix } from "@shared/documentNumber";
import { formatAddressWithGovernorate } from "@shared/governorates";
import { desc, eq, gte, sql } from "drizzle-orm";
import {
  auditLogs,
  customers,
  deliveryParties,
  invoices,
  receipts,
  shifts,
  workOrders as workOrdersTable,
} from "../../drizzle/schema";
import { logAuditTx } from "./auditService";
import type { SaleLineInput, PaymentMethod } from "./sale/types";
import { getCommissionAttributionPolicy } from "./commissions/policies";
import {
  recordInvoiceAttributionsInTx,
  resolveSaleAttribution,
  type SaleAttributionInput,
} from "./commissions/attribution";
import { userNameSnapshot } from "./userSnapshot";
import type { PriceTier } from "./pricing";
import { createSaleInTx } from "./sale/create";
import type { PrintSaleLineInput } from "./printSaleService";
import {
  createPrintSaleInTx,
  OFFLINE_PRINT_REPLAY_CAPABILITY,
} from "./printSaleService";
import { assertPosPaymentMethodEnabled } from "./posPaymentPolicy";
import type { CreateWorkOrderInput } from "./workOrder/types";
import { createWorkOrderInTx } from "./workOrder/create";
import {
  dispatchInvoiceInTx,
  resolveEffectiveGovernorate,
  resolveGovernorateTariffFeeTx,
} from "./delivery/dispatchInvoice";
import { normalizeExternalTrackingRef } from "./delivery/trackingRefPolicy";
import { dispatchInvoiceShipmentInTx } from "./delivery/shipments";
import { schedulePostDeliveryFeedbackForInvoice } from "./whatsapp";
import { withTx, type Actor } from "./tx";
import {
  checkIdempotency,
  findIdempotentRefId,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import Decimal from "decimal.js";
import { money, round2 } from "./money";
import { assertTelecomCollectAllowed } from "./reception/telecom";
import { canonicalIraqiMobile } from "../lib/phone";
import { lockMaterializedCashReceiptSourceForWrite } from "./cash/cashAvailability";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { isCreditSaleWithinCap } from "@shared/atomicPermissions";
import { readOpeningWindowState } from "./openingModeService";
import { toDbMoney } from "./money";
import { assertOfflineReplayNotDiscardedTx } from "./offline/replayStatus";
import type { ReceptionPaymentLeg } from "@shared/receptionPayments";
import { normalizeReceptionPayments, lockReceptionSplitProofs, finishReceptionSplit } from "./reception/splitPayments";
import {composeCheckoutChargesInTx,hasCheckoutCharges,checkoutAllocationReferences,type CheckoutAllocationProof,type CheckoutCompositionInput,type ExtraChargeExposure} from "./checkoutCharges";
import type {CheckoutChargesInput,CheckoutChargesResult} from "../../shared/checkoutCharges";
import {fulfillmentError} from "./fulfillment/core";
import type {CheckoutAuthorityPath} from "./checkoutChargesPolicy";

export interface ReceptionCheckoutInput extends CheckoutChargesInput {
  payments?: ReceptionPaymentLeg[];
  branchId: number;
  /** رقم التتبع الموحّد للمعاملة (R1). */
  trackingNumber?: string | null;
  shiftId: number;
  customerId?: number | null;
  /** إسناد المبيعات لسلة الاستقبال (R2). */
  attribution?: SaleAttributionInput | null;
  receptionistUserId?: number | null;
  salesRepId?: number | null;
  /** ٥/٨ — زبونٌ عابر: اسمٌ/هاتفٌ مرجعيّان يُكتبان على الفاتورة وأمر الشغل بلا إنشاء عميل.
   *  يُغني عن إجبار الكاشير على إنشاء عميلٍ (وكان يفشل بـFORBIDDEN لأدوار الاستقبال بلا crm=FULL). */
  contactName?: string | null;
  contactPhone?: string | null;
  /** طريقة القبض — **تلزم فقط حين يُقبض مالٌ جديد الآن**. سلّةٌ بلا قبض (آجل/عربون محتجَز
   *  سلفاً/COD) تُمرَّر `null` فتُختَم الفاتورة `paymentMethod = NULL` = «آجل» بحكم الاشتقاق.
   *  كانت إلزاميةً فيُختلَق «نقدي» لعمليةٍ صفريّة القبض (بلاغ المالك ١٨/٨). */
  paymentMethod?: Extract<
    PaymentMethod,
    "CASH" | "CARD" | "TRANSFER" | "WALLET" | "TELECOM"
  > | null;
  paymentReference?: string | null;
  paymentExternalPaymentAttemptId?: number | null;
  paymentExternalPaymentDeviceId?: string | null;
  /** المبلغ المطبّق على الطلب كله. البيع المباشر يُغطّى أولاً، ثم أوامر الشغل بالترتيب. */
  paidAmount?: string | null;
  clientRequestId: string;
  /** فئة سعر صريحة لكامل سلة الاستقبال (بيع مباشر + طباعة) — تتبع فئة العميل الافتراضية إن غابت
   *  (نمط resolveTier في sale/create.ts). غيابها يبقي السلوك السابق (RETAIL افتراضياً). */
  priceTier?: PriceTier | null;
  /** كوبون CRM — ينطبق على البيع المباشر فقط (createPrintSaleInTx لا يدعم كوبونات). */
  couponCode?: string | null;
  regularSale?: {
    lines: SaleLineInput[];
    amount: string;
    invoiceDiscount?: string | null;
  } | null;
  printSale?: {
    lines: PrintSaleLineInput[];
    amount: string;
    invoiceDiscount?: string | null;
  } | null;
  workOrders?: Array<
    Omit<CreateWorkOrderInput, "branchId" | "customerId" | "clientRequestId">
  >;
  priceOverrideApproved?: boolean;
  /** الاستقبال (٨/٨) — تأكيد الموظّف أن الأصناف غير المجرودة (رصيد سالب) **متوفّرة فيزيائياً**
   *  في وضع الافتتاح، فيُسمح ببيعها بالسالب حتى لطلب توصيل COD (المندوب يحملها بيده). يُمرَّر
   *  لـcreateSaleInTx (openingSellUnavailableConfirmed) وتبقى رِيلاته نافذة (افتتاح فعّال + تكلفة>0 + سقف). */
  openingSellUnavailableConfirmed?: boolean;
  /** بيع مباشر آجل (قرار المالك ١٠/٨): يسمح بأن يقلّ المقبوض عن إجمالي البضاعة/الطباعة **بلا توصيل**
   *  حين يوجد عميلٌ فعّال بهوية مكتملة (اسم + هاتف عراقي) — المتبقّي يصير ذمّةً على العميل (AR).
   *  التفويض محصور بهذه المعاملة ويُسجَّل تدقيقياً؛ بلا عميلٍ موثّق يبقى الحاجز صارماً. */
  deferredDirect?: boolean;
  /** نمط دفع الفاتورة (PREPAID/COD/CREDIT) — يميّز الحجز والدفع عند الاستلام عن البيع الآجل. */
  paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
  /** ش٠ (٥/٨، V1): تقريب نقدي IQD لأقرب ٢٥٠ — للبيع المباشر **الخالص** النقديّ فقط (بلا خدمات
   *  طباعة وبلا أوامر شغل). الواجهة تُقرّب أوّلاً وترسل المبالغ مقرَّبة، والخادم يعيد التقريب
   *  بنفس الدالة ويقيّد الفرق ADJUST (نمط POS حرفياً). السلة المختلطة عبر cashRoundingOverride
   *  أدناه (ش٦) — الحارس يُسقط هذا العلم عنها حتى لو أرسلته الواجهة سهواً. */
  cashRoundIQD?: boolean;
  /** ش٦ — تقريب السلّة المختلطة: فرق تقريب السلّة **كلّها** مبيّتٌ سلفاً في مبلغ الفاتورة
   *  الحاملة (regularSale.amount أو printSale.amount = الخام + الفرق)، وهذا الحقل يسمّيها
   *  فيمرَّر مبلغُها إجماليّاً فعّالاً صريحاً لخدمتها (قيد ADJUST بالفرق). NULL = لا تقريب مختلط. */
  cashRoundingOverride?: "SALE" | "PRINT" | null;
  /** ش٦ (V15) — أجرة توصيلٍ تُقبض في الاستقبال **الآن** لطلبٍ سيُسنَد للتوصيل بعد التثبيت:
   *  إيصال IN نقديّ (أمانةٌ للمندوب — تدخل الدرج حتماً مهما كانت طريقة دفع السلّة) + قيد
   *  DELIVERY_FEE_HELD بـdedupeKey `DELIVERY_FEE_HELD:INV:{invoiceId}` — مرآةُ مسار أمر الشغل
   *  حرفياً، وبها يُرفع حظر COUNTER عن dispatchInvoice (الأجرة في الدرج قبل صرفها للمندوب). */
  deliveryFeeHeld?: string | null;
  deliveryFeeTender?: DeliveryFeeTender | null;
  /** ش٦ (§٩.٣) — هويّة مُقِرّ تجاوز السعر/الخصم: حين priceOverrideApproved صادقة يُسجَّل سطرُ
   *  تدقيقٍ داخل المعاملة يسمّي المُقِرّ والأسعار النهائية (الراية وحدها كانت بلا هويّة). */
  priceApprovedBy?: number | null;
  /**
   * ش٧ (قرار المالك ٦/٨/٢٦) — **إسناد الطلب للتوصيل داخل نفس معاملة التثبيت**.
   *
   * «لا تُحتسَب الفاتورة التي فيها توصيل ولديها مندوب على الكاشير والدرج — الدرج فقط ما
   * قُبض عربوناً نقدياً أو كاشاً من الفواتير.» ⇒ الفاتورة تُنشأ بالمقبوض نقداً فعلاً
   * (`paidAmount`)، والمتبقّي يصير **عهدةً على المندوب** (قيد DELIVERY_DISPATCH) في نفس
   * المعاملة — فلا لحظةَ تكون فيها الفاتورة بلا دافعٍ ولا حاملِ عهدة.
   */
  delivery?: {
    partyId?: number | null;
    assignedUserId?: number | null;
    fee?: string | null;
    feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
    recipientName?: string | null;
    recipientPhone?: string | null;
    address?: string | null;
    governorate?: string | null;
    externalTrackingRef?: string | null;
  } | null;
  /** أوفلاين (تعميم على كاشير الاستقبال — داخليّ، يضبطه `offline.replayReception` حصراً):
   *  وسم منشأ الفاتورتين (البيع المباشر وخدمات الطباعة) بالالتقاط دون اتصال. أوامر الشغل
   *  لا تُلتقَط أصلاً (ترقيم/إسناد/صور خادميّة) فلا معنى لوسمها. */
  offlineCapture?: {
    capturedAt: Date;
    offlineReceiptNumber: string;
    deviceId?: string | null;
  } | null;
  /** ش٤ (§٧.٢) — مالٌ قُبض سلفاً على هذه السلة (عرابين مسوّدة، يضبطه commitDraft حصراً):
   *  يدخل التوزيع الجشع **أولاً** (البيع المباشر ⇒ أمر شغل ١ ⇒ ٢ …) ثم يكمله النقد الجديد
   *  (paidAmount)، ولا يُنشأ له إيصالٌ ثانٍ في أيّ خدمة (I5). receiptIds/paymentIds تحملها
   *  الحمولة لاكتمال العقد؛ التخصيص والختم في allocateAtCommit (حيث تُعرف وحدة الهدف). */
  preCollected?: {
    total: string;
    receiptIds?: number[];
    paymentIds?: number[];
  } | null;
  /** داخلي: تعرض الأجور غير المدفوعة من checkoutCharges. */
  extraChargeExposure?: ExtraChargeExposure | null;
  /** داخلي حصراً (يضبطه مسار استرداد الأوفلاين للمدير/الأدمن): يسمح بالترحيل على وردية المحطة المفتوحة. */
  offlineRecoveryAuthorized?: boolean;
}

/** حصص المال المقبوض سلفاً لكل هدفٍ بعد التوزيع الجشع — يستهلكها allocateAtCommit (ش٤). */
export interface PreCollectedSplit {
  sale: string;
  print: string;
  workOrders: string[];
}

async function isCompleteReplay(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  input: ReceptionCheckoutInput,
) {
  if (input.regularSale) {
    const row = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(eq(invoices.sourceId, `${input.clientRequestId}-sale`))
      .limit(1);
    if (!row[0]) return false;
  }
  if (input.printSale) {
    const row = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(eq(invoices.sourceId, `${input.clientRequestId}-print`))
      .limit(1);
    if (!row[0]) return false;
  }
  for (let index = 0; index < (input.workOrders?.length ?? 0); index += 1) {
    const id = await findIdempotentRefId(
      tx,
      "workOrder.create",
      `${input.clientRequestId}-wo-${index}`,
    );
    if (!id) return false;
  }
  return true;
}

function assertCheckoutAmountMatches(
  kind: "بيع البضاعة" | "خدمات الطباعة",
  submittedAmount: string | null | undefined,
  serverAmount: string | null | undefined,
) {
  if (submittedAmount == null || serverAmount == null) return;
  const submitted = round2(money(submittedAmount));
  const calculated = round2(money(serverAmount));
  if (submitted.eq(calculated)) return;
  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: `مبلغ ${kind} تغيّر أثناء التثبيت`,
      why: `المبلغ المرسل ${submitted.toFixed(2)} لا يطابق الإجمالي المحسوب خادمياً ${calculated.toFixed(2)} — منع النظام توزيع الدفعة على إجمالي غير موثوق`,
      doThis: "حدّث السلة والأسعار، ثم أعد التثبيت بمعرّف طلب جديد",
    }),
  });
}

/**
 * The reception commit boundary. A mixed basket is one business operation:
 * inventory sale, print-service sale, work orders, deposits, receipts and ledger
 * entries either all commit or all roll back.
 *
 * ش٣ (§٧.١): الجسم مستخرَجٌ `checkoutReceptionInTx` **ميكانيكياً بصفر تغيير سلوكيّ** —
 * `withTx` = `db.transaction(fn)` غير قابلة لإعادة الدخول، فتثبيت المسوّدة (commitDraft)
 * يستدعي الجسم داخل معاملته ويُكمل بعده ذرّياً. الغلاف يبقى للمستدعين القائمين
 * (workOrders.receptionCheckout المباشر + offline.replayReception — يبقيان إلى الأبد).
 */
export async function checkoutReception(
  input: ReceptionCheckoutInput,
  actor: Actor,
) {
  assertReceptionPaymentMethod(input, hasCheckoutCharges(input));
  const result = await withTx((tx) => checkoutReceptionInTx(tx, input, actor));
  // استبيان ما بعد الاستلام لعملاء كاشير الاستقبال المسجّلين فقط (يُستثنى العميل النقدي والتوصيل المؤجّل).
  if (input.customerId != null && !input.delivery) {
    const targetSale = result.regularSale ?? result.printSale;
    if (targetSale?.invoiceId) {
      void schedulePostDeliveryFeedbackForInvoice({
        invoiceId: Number(targetSale.invoiceId),
        branchId: input.branchId,
        customerId: input.customerId,
        invoiceNumber: targetSale.invoiceNumber,
        deliveryMode: "POS_DIRECT",
      });
    }
  }
  return result;
}

/**
 * صدق طريقة الدفع (١٨/٨) — الطريقة تُفحَص وتلزم **فقط حين يُقبض مالٌ جديد الآن**:
 * قبضٌ موجب بلا طريقة = إدخالٌ ناقص يُرفض؛ وصفر قبض بطريقةٍ مُرسَلة سهواً تُهمَل الطريقة
 * (لا تُختَم على الفاتورة) بدل اختلاق «نقدي» لعمليةٍ لم يدخل فيها دينار.
 */
function assertReceptionPaymentMethod(input: ReceptionCheckoutInput,composed=false) {
  if (input.payments !== undefined) { normalizeReceptionPayments(input,composed); return; }
  const newCash = round2(money(input.paidAmount ?? "0"));
  if (newCash.lte(0)) return;
  if (!input.paymentMethod) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "طريقة القبض غير محدَّدة",
        why: `أرسلت مبلغاً مقبوضاً (${newCash.toFixed(2)}) لكن لم تحدّد طريقته (نقد/بطاقة/تحويل/…) — الطريقة إلزامية لتوجيه الإيصال`,
        doThis: "اختر طريقة القبض من زر «طريقة الدفع» ثم أعد التثبيت",
      }),
    });
  }
  assertPosPaymentMethodEnabled(input.paymentMethod);
}

export async function checkoutReceptionInTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  input: ReceptionCheckoutInput,
  actor: Actor,
  authorityPath:CheckoutAuthorityPath="workOrders.receptionCheckout",
):Promise<Awaited<ReturnType<typeof checkoutReceptionCoreInTx>>&Partial<CheckoutChargesResult>> {
  if(!hasCheckoutCharges(input))return checkoutReceptionCoreInTx(tx,input,actor);
  const hasPositivePaidAmount = money(input.paidAmount ?? "0").gt(0);
  const payments =
    input.payments ??
    (input.paymentMethod
      ? [
          {
            amount: input.paidAmount ?? "0",
            method: input.paymentMethod,
            externalPaymentAttemptId: input.paymentExternalPaymentAttemptId,
            externalPaymentDeviceId: input.paymentExternalPaymentDeviceId,
          },
        ]
      : hasPositivePaidAmount || (input.chargePayments?.length ?? 0) > 0
        ? [{ amount: input.paidAmount ?? "0", method: "CASH" as const }]
        : []);
  const isReservation = Boolean(
    input.paymentMode === "COD" && input.delivery == null && input.customerId != null,
  );
  const composition: CheckoutCompositionInput = {
    ...input,
    payments,
    isReservation,
  };
  const composed=await composeCheckoutChargesInTx(tx,composition,actor,"PRINT_POS",async(resolved,proof)=>{
    const {serviceCharges:_services,approvedChargeAllocations:_approved,chargePayments:_chargePayments,...source}=input;
    const coreInput: ReceptionCheckoutInput = {
      ...source,
      payments: resolved.payments as ReceptionPaymentLeg[] | undefined,
      paymentMethod: undefined,
      paymentReference: undefined,
      paymentExternalPaymentAttemptId: undefined,
      paymentExternalPaymentDeviceId: undefined,
      deliveryFeeTender: resolved.deliveryFeeTender as DeliveryFeeTender | undefined,
      extraChargeExposure: resolved.extraChargeExposure ?? null,
    };
    const result=await checkoutReceptionCoreInTx(tx,coreInput,actor,proof);
    const mapping=(result.paymentAllocations??[]).map(row=>({receiptId:row.receiptId,paymentIndex:row.paymentIndex,kind:row.workOrderId!=null?"DEPOSIT" as const:"GOODS" as const}));
    const invoiceIds=[result.regularSale?.invoiceId,result.printSale?.invoiceId].filter((id):id is number=>id!=null),orderIds=result.workOrders.map(row=>row.workOrderId);
    const conditions=[...(invoiceIds.length?[inArray(receipts.invoiceId,invoiceIds)]:[]),...(orderIds.length?[inArray(receipts.workOrderId,orderIds)]:[])];
    const feeRows=conditions.length?(await tx.select().from(receipts).where(and(eq(receipts.direction,"IN"),or(...conditions))).orderBy(receipts.id)).filter(row=>row.referenceNumber?.startsWith("DLV-FEE-")&&row.status==="COMPLETED"&&row.approvalStatus==="APPROVED"):[];
    return {
      result,
      invoiceId: result.regularSale?.invoiceId ?? result.printSale?.invoiceId ?? null,
      workOrderId: result.workOrders[0]?.workOrderId ?? null,
      workOrderIds: result.workOrders.map((row) => row.workOrderId),
      receiptIds:[...mapping.map(row=>row.receiptId),...feeRows.map(row=>row.id)],
      receiptAllocations:[...mapping,...feeRows.map(row=>({receiptId:row.id,paymentIndex:input.deliveryFeeTender?.combinedWithPaymentIndex??-1,kind:"HELD_DELIVERY" as const}))],
    };
  },authorityPath);
  return {...composed.result,checkoutPaymentSummary:composed.checkoutPaymentSummary,checkoutReceipts:composed.checkoutReceipts,chargeAllocations:composed.chargeAllocations};
}

async function checkoutReceptionCoreInTx(
  tx: Parameters<Parameters<typeof withTx>[0]>[0],
  input: ReceptionCheckoutInput,
  actor: Actor,
  allocationProof?:CheckoutAllocationProof,
) {
  // commitDraft يستدعي النواة داخل معاملته بلا الغلاف؛ لذلك الحارس هنا أيضاً.
  // يسبق isCompleteReplay حتى لا يكشف مفتاحٌ مخمّن فاتورةً قديمة غير نقدية.
  if(allocationProof)checkoutAllocationReferences(tx,actor,input,allocationProof);
  assertReceptionPaymentMethod(input,allocationProof!=null);
  {
    const checkoutPayloadHash = idempotencyHash(input);
    const splitPlan = input.payments === undefined ? null : normalizeReceptionPayments(input,allocationProof!=null);
    const checkoutReplayRefId = await checkIdempotency(
      tx,
      "reception.checkout",
      input.clientRequestId,
      checkoutPayloadHash,
      { requireStoredHash: true },
    );
    // إعادة ردّ عملية سبق التزامها لا تحتاج وردية ما زالت مفتوحة. هذا مهم إذا وصل الالتزام
    // إلى القاعدة ثم انقطع الرد وأُغلقت الوردية قبل إعادة المحاولة. أي عملية جديدة/ناقصة تمرّ
    // بالحارس الصارم أدناه؛ والحالة الناقصة لا يمكن أن تنتج عن هذه الخدمة لأن الالتزام ذرّي.
    // المفتاح المركّب جديد؛ غيابه قد يعني عمليةً تاريخية التزمت قبل إضافته. نحافظ على replay
    // التاريخي الكامل، لكن لا نخترع له بصمةً لأن حمولة الالتزام الأصلية غير قابلة للإثبات.
    const legacyCompleteReplay =
      checkoutReplayRefId == null && (await isCompleteReplay(tx, input));
    const completeReplay = checkoutReplayRefId != null || legacyCompleteReplay;
    if(allocationProof&&completeReplay)throw fulfillmentError("مصدر الاستقبال مثبت سابقاً بلا تخصيص الأجور الحالي؛ افتح الإيصال الأصلي ولا تضف قبضاً جديداً على مفتاحه","CONFLICT");
    if (!completeReplay && input.clientRequestId) {
      await assertOfflineReplayNotDiscardedTx(tx, input.clientRequestId);
    }
    if (splitPlan) {
      await lockReceptionSplitProofs(tx, input, splitPlan, actor, completeReplay,allocationProof);
      input = { ...input, paidAmount: splitPlan.summary.appliedAmount,
        paymentMethod: splitPlan.allCash ? "CASH" : splitPlan.legs.find(l => l.method !== "CASH")!.method,
        ...(splitPlan.roundingEligible ? {} : { cashRoundIQD: false, cashRoundingOverride: null }) };
    }
    let resolvedFeeTender = input.deliveryFeeTender;
    if (splitPlan && resolvedFeeTender?.method !== "CASH" && resolvedFeeTender) {
      resolvedFeeTender = { ...resolvedFeeTender, reference: splitPlan.references.get(resolvedFeeTender.combinedWithPaymentIndex ?? -1) ?? null };
    }
    let resolvedPaymentReference = input.paymentReference;
    let feeBinding: ExternalPaymentBindingInput | null = null;
    let goodsBinding: ExternalPaymentBindingInput | null = null;
    const combinedFee =
      input.deliveryFeeTender?.combinedWithPaymentIndex != null;
    if (!splitPlan && input.deliveryFeeTender && money(input.deliveryFeeHeld ?? "0").gt(0)) {
      const tender = input.deliveryFeeTender;
      if (
        combinedFee &&
        (tender.combinedWithPaymentIndex !== 0 ||
          tender.method !== input.paymentMethod ||
          !money(input.paidAmount ?? "0").gt(0))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تخصيص دفعة الاستقبال",
            why: "القبض الموحد للأجرة يجب أن يطابق وسيلة القبض الجديد للسلة وفهرسه صفر",
            doThis:
              "اختر وسيلة واحدة للقبض الموحد أو استخدم إثباتاً مستقلاً للأجرة",
          }),
        });
      }
      if (tender.method === "CASH" && tender.externalPaymentAttemptId != null)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر قبض الأجرة نقداً",
            why: "القبض النقدي لا يستهلك إثبات دفع خارجي",
            doThis: "احذف الإثبات أو اختر الوسيلة الفعلية",
          }),
        });
      if (tender.method !== "CASH") {
        feeBinding = {
          branchId: input.branchId,
          channel: "PRINT_POS",
          method: tender.method,
          amount: money(input.deliveryFeeHeld!)
            .plus(combinedFee ? money(input.paidAmount ?? "0") : money("0"))
            .toFixed(2),
          attemptId: tender.externalPaymentAttemptId,
          deviceId: tender.externalPaymentDeviceId,
        };
        const attempt = completeReplay
          ? (
              await tx
                .select()
                .from(externalPaymentAttempts)
                .where(
                  eq(
                    externalPaymentAttempts.id,
                    tender.externalPaymentAttemptId ?? -1,
                  ),
                )
                .limit(1)
            )[0]
          : await lockConfirmedExternalPaymentAttempt(tx, feeBinding, actor);
        if (!attempt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "أكّد الدفع الخارجي قبل إعادة المحاولة",
              why: "إثبات أجرة التوصيل غير موجود",
              doThis: "استرجع إثبات العملية المؤكدة دون تمرير البطاقة مجدداً",
            }),
          });
        resolvedFeeTender = { ...tender, reference: attempt.externalReference };
        if (combinedFee) resolvedPaymentReference = attempt.externalReference;
      }
    }

    if (!splitPlan && !combinedFee && money(input.paidAmount ?? "0").gt(0) && input.paymentMethod !== "CASH"
      && (input.deliveryFeeTender != null || input.paymentExternalPaymentAttemptId != null)) {
      goodsBinding = {branchId:input.branchId,channel:"PRINT_POS",method:input.paymentMethod!,amount:money(input.paidAmount!).toFixed(2),
        attemptId:input.paymentExternalPaymentAttemptId,deviceId:input.paymentExternalPaymentDeviceId};
      const goodsAttempt = completeReplay ? (await tx.select().from(externalPaymentAttempts).where(eq(externalPaymentAttempts.id,input.paymentExternalPaymentAttemptId ?? -1)).limit(1))[0]
        : await lockConfirmedExternalPaymentAttempt(tx,goodsBinding,actor);
      if (!goodsAttempt) throw new TRPCError({code:"BAD_REQUEST",message:appErrorMessage({what:"أكّد الدفع الخارجي قبل إعادة المحاولة",why:"إثبات قبض البضاعة المستقل غير موجود",doThis:"استرجع إثبات قبض البضاعة أو ادمج الأجرة معه إذا كانت عملية واحدة"})});
      resolvedPaymentReference=goodsAttempt.externalReference;
    }
    if (!completeReplay) {
      const shift = await tx
        .select()
        .from(shifts)
        .where(eq(shifts.id, input.shiftId))
        .for("update")
        .limit(1);
      const current = shift[0];
      if (
        !current ||
        current.status !== "OPEN" ||
        Number(current.branchId) !== input.branchId
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تثبيت الطلب على هذه الوردية",
            why: "الوردية المرسلة أُغلقت للتوّ أو تخص فرعاً مختلفاً — لا مسار قبض متاح",
            doThis:
              "افتح وردية استقبال جديدة على هذا الفرع من شاشة الورديات، ثم أعد التثبيت",
          }),
        });
      }
      if (current.shiftType !== "RECEPTION") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "الوردية ليست وردية استقبال",
            why: `ورديتك المفتوحة نوعها «${current.shiftType}» — الاستقبال يلزمه وردية RECEPTION (لأنّ درجها يستقبل العرابين والأمانات)`,
            doThis:
              "أغلق وردية المبيعات الحالية وافتح وردية استقبال (RECEPTION) من شاشة الورديات، ثم أعد التثبيت",
          }),
        });
      }
      if (
        actor.role !== "admin" &&
        actor.role !== "manager" &&
        Number(current.userId) !== Number(actor.userId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكنك التسجيل على هذه الوردية",
            why: "الوردية المرسلة مفتوحة باسم مستخدم آخر، ودورك لا يعبُر الورديات (admin/manager فقط)",
            doThis:
              "افتح وردية استقبال باسمك من شاشة الورديات ثم أعد التثبيت، أو اطلب من الإدارة تنفيذها",
          }),
        });
      }
      const writesMaterialCash =
        (splitPlan?.legs.some(l => l.method === "CASH") && money(splitPlan.summary.appliedAmount).gt(0)) ||
        (input.paymentMethod === "CASH" &&
          money(input.paidAmount ?? "0").gt(0)) ||
        (money(input.deliveryFeeHeld ?? "0").gt(0) &&
          (input.deliveryFeeTender?.method ?? "CASH") === "CASH");
      if (writesMaterialCash) {
        await lockMaterializedCashReceiptSourceForWrite(tx, {
          branchId: input.branchId,
          shiftId: input.shiftId,
          cashBucket: "DRAWER",
          paymentMethod: "CASH",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        });
      }
    }

    // «بدون عربون» سياسة استقبال وليست تجاوزاً عاماً للائتمان: نُقفل العميل داخل معاملة التثبيت
    // ونتحقق من كونه فعّالاً وذا اسم وهاتف عراقي كامل. بعدها فقط نمرّر تفويضاً داخلياً لخدمتَي
    // البيع والطباعة؛ الراوترات العامة لا تستطيع إرسال هذا التفويض.
    let receptionDeferredAuthorized = false;
    if (!completeReplay && input.deferredDirect === true) {
      if (input.delivery) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن إتمام هذا الطلب",
            why: "خيار «بدون عربون» (بيع مباشر آجل) لا يُجمع مع التوصيل — التوصيل يشترط سداداً حتى ولو COD على المندوب",
            doThis:
              "احذف التوصيل من الطلب لبيعٍ آجل داخل المكتبة، أو قبضْ عرباناً وتابع التوصيل عادةً",
          }),
        });
      }
      if (input.customerId == null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "خيار «بدون عربون» يتطلب عميلاً محفوظاً",
            why: "بيعٌ آجل بلا عميلٍ يعني ذمّةً بلا صاحب — لن تعرف من يدفع لك لاحقاً",
            doThis:
              "اربط الطلب بعميلٍ محفوظ من قائمة العملاء، أو أنشئ العميل من شاشة العملاء أوّلاً",
          }),
        });
      }
      const customer = (
        await tx
          .select({
            id: customers.id,
            name: customers.name,
            phone: customers.phone,
            isActive: customers.isActive,
          })
          .from(customers)
          .where(eq(customers.id, input.customerId))
          .for("update")
          .limit(1)
      )[0];
      if (!customer || customer.isActive === false) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن ربط الطلب بهذا العميل",
            why: "العميل غير موجود أو معطَّل (isActive=false) — لا يجوز فتح ذمّة على حساب مغلق",
            doThis:
              "افتح شاشة العميل من قائمة العملاء وفعّله، أو اختر عميلاً آخر نشطاً",
          }),
        });
      }
      if (
        customer.name.trim().length < 2 ||
        !canonicalIraqiMobile(customer.phone)
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "بيانات العميل ناقصة",
            why: "بيع «بدون عربون» يشترط عميلاً فعّالاً باسم لا يقلّ عن حرفين ورقم هاتف عراقي مكتمل — أحد الشرطين مفقود",
            doThis:
              "افتح شاشة العميل من قائمة العملاء وأكمل الاسم ورقم الهاتف العراقي، ثم أعد التثبيت",
          }),
        });
      }
      const loadOptionalReceptionAuthorityTx = async (uid: number) => {
        try {
          return await loadCurrentOperationalAuthorityTx(tx, uid);
        } catch (err) {
          if (
            err instanceof TRPCError &&
            err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
          ) {
            return null;
          }
          throw err;
        }
      };
      const receptionActorAuthority = await loadOptionalReceptionAuthorityTx(
        actor.userId,
      );
      const receptionOverrideManagerAuthority =
        input.priceApprovedBy != null &&
        Number(input.priceApprovedBy) !== Number(actor.userId)
          ? await loadOptionalReceptionAuthorityTx(
              Number(input.priceApprovedBy),
            )
          : null;
      const governingReceptionAuthority =
        receptionOverrideManagerAuthority ?? receptionActorAuthority;
      const explicitReceptionCaps = governingReceptionAuthority?.explicitCaps;
      const estimatedCartGross = round2(
        money(input.regularSale?.amount ?? "0").plus(
          money(input.printSale?.amount ?? "0"),
        ),
      );
      const estimatedPaid = round2(
        splitPlan
          ? money(splitPlan.summary.appliedAmount)
          : money(input.paidAmount ?? "0"),
      );
      const estimatedDeferredUnpaid = round2(
        estimatedCartGross
          .minus(estimatedPaid)
          .plus(money(input.extraChargeExposure?.newServiceUnpaid ?? "0")),
      );
      if (
        input.paymentMode !== "COD" &&
        estimatedDeferredUnpaid.gt(0) &&
        governingReceptionAuthority &&
        !governingReceptionAuthority.isOwner &&
        explicitReceptionCaps?.maxCreditSaleLimitIqd !== undefined &&
        !(await readOpeningWindowState(tx)).active &&
        !isCreditSaleWithinCap(
          toDbMoney(estimatedDeferredUnpaid),
          explicitReceptionCaps,
        )
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "البيع الاجل بدون عربون يتجاوز السقف التشغيلي — يتطلب موافقة مدير",
            why: `الذمة المتبقية (${estimatedDeferredUnpaid.toFixed(2)} د.ع) تتجاوز سقف البيع الاجل المسموح (${explicitReceptionCaps.maxCreditSaleLimitIqd ?? "0.00"} د.ع)`,
            doThis: "اطلب موافقة مدير يملك سقف بيع اجل كافيا او اقبض قيمة الطلب نقدا",
          }),
        });
      }
      // القرار ٥ (أ): لا يُعفى البيع الآجل (CREDIT) من assertCreditLimit إلا باعتماد مدير صريح؛
      // أما COD فيبقى بلا سقف ائتماني لأن البضاعة/التحصيل مرتبط بالمندوب أو الحجز.
      const creditApproverAuthority =
        receptionOverrideManagerAuthority ??
        (input.priceApprovedBy != null &&
        Number(input.priceApprovedBy) === Number(actor.userId)
          ? receptionActorAuthority
          : null);
      const hasCreditOverrideApproval = Boolean(
        creditApproverAuthority &&
          (creditApproverAuthority.isOwner ||
            creditApproverAuthority.role === "admin" ||
            creditApproverAuthority.role === "manager"),
      );
      receptionDeferredAuthorized =
        input.paymentMode === "COD" || hasCreditOverrideApproval;
    }

    // ش٥ (§٩.٤): رصيد زين على أيّ قبضٍ جديد في السلة — خلف ضوابطه (كودٌ أحاديّ + سقفان + قفل
    // تقادم المطابقة). يُفحص مرّةً على مبلغ القبض الجديد كلّه قبل أيّ إنشاء مستند.
    // (يُتخطّى عند إعادة ردّ عمليةٍ ملتزمة — الكود سُجِّل فيها فسيصطدم بنفسه زوراً.)
    if (
      !completeReplay &&
      input.paymentMethod === "TELECOM" &&
      money(input.paidAmount ?? "0").gt(0)
    ) {
      await assertTelecomCollectAllowed(tx, {
        userId: actor.userId,
        branchId: input.branchId,
        amount: round2(money(input.paidAmount ?? "0")).toFixed(2),
        reference: input.paymentReference,
      });
    }

    const resolvedPaymentMode: "PREPAID" | "COD" | "CREDIT" | undefined =
      input.delivery != null
        ? "COD"
        : input.paymentMode != null
          ? input.paymentMode
          : input.deferredDirect || receptionDeferredAuthorized
            ? "CREDIT"
            : undefined;

    // ش٤: التوزيع الجشع بترتيب السلّة كما هو، لكن **المقبوض سلفاً يُطبَّق أولاً** (§٧.٢):
    // البيع المباشر (العادي ثم الطباعة) ⇒ أمر شغل ١ ⇒ ٢ … كلُّ هدفٍ يستهلك P المتبقّي قبل N.
    const preTotalD = round2(money(input.preCollected?.total ?? "0"));
    const preSplit: PreCollectedSplit = {
      sale: "0.00",
      print: "0.00",
      workOrders: [],
    };
    // ش٧: المقبوض فعلاً المخصَّص لكل فاتورة (يساوي مبلغها الكامل بلا توصيل — والفرق مع COD).
    let saleApplied = round2(money(input.regularSale?.amount ?? "0"));
    let printApplied = round2(money(input.printSale?.amount ?? "0"));
    let normalizedWorkOrders = (input.workOrders ?? []).map((order) => ({
      ...order,
      paymentMode: order.paymentMode ?? resolvedPaymentMode,
      depositPreCollected: "0.00",
    }));
    if (input.paidAmount != null || preTotalD.gt(0)) {
      const regularAmount = round2(money(input.regularSale?.amount ?? "0"));
      const printAmount = round2(money(input.printSale?.amount ?? "0"));
      const directTotal = round2(regularAmount.plus(printAmount));
      const workTotal = round2(
        normalizedWorkOrders.reduce(
          (sum, order) => sum.plus(money(order.salePrice)),
          money("0"),
        ),
      );
      const grandTotal = round2(directTotal.plus(workTotal));
      const applied = round2(money(input.paidAmount ?? "0").plus(preTotalD));
      // ش٧: طلبٌ يُسنَد للتوصيل في نفس المعاملة ⇒ **لا يُشترط تغطية البيع المباشر نقداً**
      // (الزبون يدفع للمندوب). المتبقّي يصير عهدةً عليه أدناه، والدرج يبقى على المقبوض فعلاً.
      // بيع مباشر آجل (قرار المالك ١٠/٨): يُرخّى هذا الحاجز حين يوجد عميلٌ مسجَّل والعلَم الصريح
      // مرفوع — المتبقّي يصير ذمّةً على العميل عبر createSaleInTx (حدّ الائتمان نافذٌ فيها). بلا
      // عميلٍ (أو بلا علَم) يبقى صارماً: لا ذمّةٌ بلا صاحب، ولا ذمّةٌ صامتةٌ من إدخالٍ خاطئ.
      const allowDeferredDirect =
        input.deferredDirect === true && input.customerId != null;
      if (!input.delivery && applied.lt(directTotal) && !allowDeferredDirect) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "المبلغ المقبوض لا يغطي البيع المباشر",
            why: `البيع المباشر (${directTotal.toFixed(2)}) لا يُسدَّد جزئياً بلا توصيلٍ أو خيار آجل معتمد، والمقبوض حالياً ${applied.toFixed(2)}`,
            doThis: `أكمل المبلغ إلى ${directTotal.toFixed(2)} فأكثر، أو فعّل التوصيل، أو استعمل «بدون عربون» مع عميلٍ محفوظ`,
          }),
        });
      }
      if (applied.gt(grandTotal)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "المبلغ المدفوع يتجاوز إجمالي الطلب",
            why: `مجموع المقبوض حديثاً + المحتجز سلفاً = ${applied.toFixed(2)}، وهو أكبر من إجمالي الطلب ${grandTotal.toFixed(2)}`,
            doThis: `أنقص المبلغ المستلَم إلى ${grandTotal.toFixed(2)} فأقلّ، أو أضف بنوداً للطلب لرفع الإجمالي`,
          }),
        });
      }

      // ش٧: **الفاتورة الحاملة للـCOD واحدةٌ فقط** (البضاعة إن وُجدت، وإلا الطباعة) — لأنّ
      // الإرسالية تُربط بفاتورةٍ واحدة. فلو بقيت فاتورةٌ ثانية غير مدفوعة لصار متبقّيها بلا
      // حاملٍ ولا دافع = مالٌ بلا مسار. لذلك: الطباعة تُسدَّد أولاً كاملةً عند التوصيل، ثم
      // تحمل البضاعةُ المتبقّي عهدةً على المندوب. وبلا توصيلٍ يبقى الترتيب الأصلي كما هو.
      const codCarrier: "SALE" | "PRINT" | null = input.delivery
        ? input.regularSale
          ? "SALE"
          : input.printSale
            ? "PRINT"
            : null
        : null;

      // حصص P: البيع العادي ثم الطباعة ثم أوامر الشغل — نفس ترتيب استهلاك N بالضبط.
      // (عند التوصيل بحاملٍ SALE يُقلب الترتيب: الطباعة أولاً كي تبقى الحاملةُ وحدها ناقصة.)
      let preLeft = preTotalD;
      let salePre: ReturnType<typeof money>;
      let printPre: ReturnType<typeof money>;
      if (codCarrier === "SALE") {
        printPre = round2(preLeft.gte(printAmount) ? printAmount : preLeft);
        preLeft = round2(preLeft.minus(printPre));
        salePre = round2(preLeft.gte(regularAmount) ? regularAmount : preLeft);
        preLeft = round2(preLeft.minus(salePre));
      } else {
        salePre = round2(preLeft.gte(regularAmount) ? regularAmount : preLeft);
        preLeft = round2(preLeft.minus(salePre));
        printPre = round2(preLeft.gte(printAmount) ? printAmount : preLeft);
        preLeft = round2(preLeft.minus(printPre));
      }
      preSplit.sale = salePre.toFixed(2);
      preSplit.print = printPre.toFixed(2);

      // ش٧: توزيع **المقبوض فعلاً** (نقداً + سلفاً) على الفواتير بحدّ كلٍّ — كان يفترض أنّه
      // يغطّي البيع المباشر دائماً (صحيحٌ بلا توصيل، خاطئٌ مع COD حيث الدرج لا يستلم شيئاً).
      let leftApplied = applied;
      if (codCarrier === "SALE") {
        printApplied = round2(
          leftApplied.gte(printAmount) ? printAmount : leftApplied,
        );
        leftApplied = round2(leftApplied.minus(printApplied));
        saleApplied = round2(
          leftApplied.gte(regularAmount) ? regularAmount : leftApplied,
        );
        leftApplied = round2(leftApplied.minus(saleApplied));
      } else {
        saleApplied = round2(
          leftApplied.gte(regularAmount) ? regularAmount : leftApplied,
        );
        leftApplied = round2(leftApplied.minus(saleApplied));
        printApplied = round2(
          leftApplied.gte(printAmount) ? printAmount : leftApplied,
        );
        leftApplied = round2(leftApplied.minus(printApplied));
      }
      let remainingForWork = leftApplied;
      normalizedWorkOrders = normalizedWorkOrders.map((order) => {
        const orderTotal = round2(money(order.salePrice));
        const deposit = remainingForWork.lte(0)
          ? money("0")
          : round2(
              remainingForWork.gte(orderTotal) ? orderTotal : remainingForWork,
            );
        remainingForWork = round2(remainingForWork.minus(deposit));
        const woPre = round2(preLeft.gte(deposit) ? deposit : preLeft);
        preLeft = round2(preLeft.minus(woPre));
        preSplit.workOrders.push(woPre.toFixed(2));
        const newDeposit = round2(deposit.minus(woPre));
        return {
          ...order,
          deposit: deposit.toFixed(2),
          depositPreCollected: woPre.toFixed(2),
          // طريقة/مرجع إيصال العربون الجديد — تلزم فقط حين يوجد جزءٌ جديد N يُقبض الآن.
          paymentMethod: newDeposit.gt(0)
            ? (input.paymentMethod ?? null)
            : null,
          paymentReference:
            newDeposit.gt(0) && input.paymentMethod !== "CASH"
              ? resolvedPaymentReference?.trim() || null
              : null,
        };
      });
    }

    // ش٠ (V1): العلم يسري على البيع المباشر أو بيع الطباعة الخالص النقديّ حصراً — مزجُهما أو مع أوامر شغل
    // يمرّ عبر cashRoundingOverride (ش٦) أدناه.
    const roundDirectCash =
      input.cashRoundIQD === true &&
      input.paymentMethod === "CASH" &&
      !input.delivery &&
      input.deferredDirect !== true &&
      !input.printSale &&
      normalizedWorkOrders.length === 0;
    const roundDirectPrintCash =
      input.cashRoundIQD === true &&
      input.paymentMethod === "CASH" &&
      !input.delivery &&
      input.deferredDirect !== true &&
      !input.regularSale &&
      Boolean(input.printSale) &&
      normalizedWorkOrders.length === 0;
    // ش٦ — تقريب السلّة المختلطة: الفاتورة الحاملة تستلم مبلغها (المبيَّت فيه فرق السلّة كلّها)
    // إجماليّاً فعّالاً صريحاً. نقديّ فقط، ولا يجتمع مع علم البيع الخالص أو التوصيل أو الآجل.
    const overrideTarget =
      input.paymentMethod === "CASH" &&
      !input.delivery &&
      input.deferredDirect !== true &&
      !roundDirectCash &&
      !roundDirectPrintCash
        ? input.cashRoundingOverride === "SALE" && input.regularSale
          ? "SALE"
          : input.cashRoundingOverride === "PRINT" && input.printSale
            ? "PRINT"
            : null
        : null;

    // مراجعة PR #495 — أساس تقريب السلّة المختلطة **خادميّ بالكامل**: مجموع أوامر الشغل
    // (سعرُها هو ما يُخزَّن فعلاً على الأمر) + إجماليُّ الفاتورة الأخرى **كما حسبه الخادم**
    // لا كما أرسله العميل. لذلك تُنشأ الفاتورةُ غيرُ الحاملة أوّلاً حين تحمل الأخرى الفرق:
    // الحاملة وحدها تحتاج «الباقي» لتشتقّ الفرق، فلا يبقى للعميل أثرٌ على المبلغ النهائيّ.
    const workTotalServerD = round2(
      normalizedWorkOrders.reduce(
        (sum, order) => sum.plus(money(order.salePrice)),
        money("0"),
      ),
    );
    // النقد **الجديد** لكل فاتورة = المخصَّص لها ناقصَ حصّتها من المقبوض سلفاً (P له إيصالاته
    // منذ قبضه — I5). موجبٌ ⇒ دفعةٌ بطريقةٍ حقيقية؛ صفرٌ ⇒ لا دفعة ولا طريقة.
    const saleNewCashD = round2(saleApplied.minus(money(preSplit.sale)));
    const printNewCashD = round2(printApplied.minus(money(preSplit.print)));
    let sharedTrackingNumber: string | null = input.trackingNumber?.trim()
      ? stripDocPrefix(input.trackingNumber.trim())
      : null;
    const hasBothSaleInvoices = Boolean(input.regularSale && input.printSale);
    const receptionDraftSplitRatio =
      input.attribution == null && input.receptionistUserId != null
        ? round2(
            money(
              (await getCommissionAttributionPolicy(input.branchId, tx))
                .receptionDraftSplitPct,
            ).div(100),
          ).toFixed(2)
        : "0.50";

    let effectiveActor = actor;
    if (
      !completeReplay &&
      actor.canWaiveShipping === false &&
      input.delivery?.feeCollection === "SHOP" &&
      input.priceOverrideApproved === true &&
      input.priceApprovedBy != null
    ) {
      effectiveActor = { ...actor, canWaiveShipping: true };
    }

    const preResolvedDeliveryGov = input.delivery
      ? resolveEffectiveGovernorate(
          input.delivery.governorate,
          null,
          input.delivery.address,
        )
      : null;

    const buildSale = async (basketOthers: string | null) => {
      if (!input.regularSale) return null;
      const res = await createSaleInTx(
        tx,
        {
          branchId: input.branchId,
          trackingNumber: sharedTrackingNumber,
          siblingIndex: hasBothSaleInvoices ? 1 : null,
          shiftId: input.shiftId,
          allowNonRetailShift: true,
          offlineRecoveryAuthorized: input.offlineRecoveryAuthorized === true,
          customerId: input.customerId ?? null,
          contactName: input.contactName ?? null,
          contactPhone: input.contactPhone ?? null,
          sourceType: "POS",
          priceTier: input.priceTier ?? null,
          couponCode: input.couponCode?.trim() || null,
          lines: input.regularSale.lines,
          // ٢٣/٨ — خصمُ رأس الفاتورة على البيع المباشر (مرآة POS.tsx buildSaleLine): يمرَّر مبلغاً
          // مطلقاً فيدخل computeInvoiceTotals ويحرسه invoiceDiscountExceedsThreshold على الإجماليّ.
          // صفر/غياب ⇒ فرعُ NULL في sale/create.ts (بلا خصمٍ رأس، صفر تغيير سلوكيّ).
          invoiceDiscount: input.regularSale.invoiceDiscount ?? undefined,
          cashRoundIQD: roundDirectCash,
          cashRoundingBasketOthers:
            overrideTarget === "SALE" ? basketOthers : null,
          // ش٤: حصة البيع المباشر من المقبوض سلفاً — تدخل paidAmount بلا إيصالٍ ثانٍ (I5)،
          // والدفعة الجديدة payment.amount تُقلَّص بها (الفاتورة تستلم P + N = أمانها الكامل).
          preCollected: money(preSplit.sale).gt(0)
            ? { amount: preSplit.sale, receiptIds: [] }
            : null,
          // صدق طريقة الدفع (١٨/٨): الدفعة تُبنى **فقط حين يُقبض نقدٌ جديد الآن**. كان الكائن
          // يُبنى دائماً ولو بصفر، فيموت فرع `?? null` في sale/create.ts ويُختَم «نقدي» على
          // فاتورةٍ لم يدخلها دينار. صفر ⇒ null ⇒ paymentMethod NULL = «آجل» بالاشتقاق.
          ...(splitPlan ? { payments: splitPlan.targets.get("SALE") ?? [] } : {}),
          payment: !splitPlan && saleNewCashD.gt(0)
            ? {
                // ش٧: المدفوع = **المخصَّص فعلاً** لا مبلغ الفاتورة — مع COD يبقى الفرق عهدةَ مندوب.
                amount: saleNewCashD.toFixed(2),
                method: input.paymentMethod!,
                reference: resolvedPaymentReference?.trim() || null,
              }
            : null,
          codDispatchPending: input.delivery != null,
          externalDeliveryContext:
            input.delivery && !input.offlineCapture
              ? ({
                  partyId: input.delivery.partyId,
                  fee: input.delivery.fee ?? null,
                  feeCollection: input.delivery.feeCollection ?? "COURIER",
                  deliveryFeeHeld: input.deliveryFeeHeld ?? null,
                  governorate: preResolvedDeliveryGov,
                } as NonNullable<
                  Parameters<typeof createSaleInTx>[1]["externalDeliveryContext"]
                >)
              : null,
          // م١ (PR-1) — الجذر: `credit.ts` يعبر COD حين يصله `paymentMode` فقط، ولم يكن يُمرَّر من هنا.
          paymentMode: resolvedPaymentMode,
          // الاستقبال (٨/٨): يفتح السالب لطلب COD في وضع الافتتاح بتأكيد الموظّف — رِيلات الأمان في createSaleInTx.
          openingSellUnavailableConfirmed:
            input.openingSellUnavailableConfirmed === true,
          clientRequestId: `${input.clientRequestId}-sale`,
          offlineCapture: input.offlineCapture ?? null,
          // البضاعة خرجت فعلاً أثناء الانقطاع والنقد قُبض؛ رفض التسجيل يجعل الدفاتر تكذب
          // (قرار المالك ١٨/٧: تسجيل بوسم مراجعة لا تعليق). الوسم = originatedOffline.
          allowNegativeStock: input.offlineCapture != null,
          creditApproved: false,
          receptionDeferredAuthorized,
          extraChargeExposure: input.extraChargeExposure ?? null,
          priceApprovedBy: input.priceApprovedBy ?? null,
          priceOverrideApproved: input.priceOverrideApproved === true,
          attribution:
            input.attribution ??
            (input.receptionistUserId
              ? {
                  repId: input.receptionistUserId,
                  role: "RECEPTIONIST",
                  mode: "SPLIT",
                  splitRatio: receptionDraftSplitRatio,
                }
              : undefined),
          salesRepId: input.salesRepId ?? input.receptionistUserId,
        },
        effectiveActor,
      );
      if (!sharedTrackingNumber && res?.invoiceNumber) {
        sharedTrackingNumber = stripDocPrefix(res.invoiceNumber).split("-")[0];
      }
      return res;
    };

    const buildPrint = async (basketOthers: string | null) => {
      if (!input.printSale) return null;
      const res = await createPrintSaleInTx(
        tx,
        {
          branchId: input.branchId,
          trackingNumber: sharedTrackingNumber,
          siblingIndex: hasBothSaleInvoices ? 2 : null,
          shiftId: input.shiftId,
          offlineRecoveryAuthorized: input.offlineRecoveryAuthorized === true,
          customerId: input.customerId ?? null,
          contactName: input.contactName ?? null,
          contactPhone: input.contactPhone ?? null,
          priceTier: input.priceTier ?? null,
          lines: input.printSale.lines,
          invoiceDiscount: input.printSale.invoiceDiscount ?? undefined,
          cashRoundIQD: roundDirectPrintCash,
          cashRoundingBasketOthers:
            overrideTarget === "PRINT" ? basketOthers : null,
          preCollected: money(preSplit.print).gt(0)
            ? { amount: preSplit.print, receiptIds: [] }
            : null,
          // صدق طريقة الدفع (١٨/٨) — انظر التعليق في buildSale.
          ...(splitPlan ? { payments: splitPlan.targets.get("PRINT") ?? [] } : {}),
          payment: !splitPlan && printNewCashD.gt(0)
            ? {
                // ش٧: المخصَّص فعلاً (الطباعة تُسدَّد كاملةً عند التوصيل بحاملٍ SALE — حارسٌ أعلاه).
                amount: printNewCashD.toFixed(2),
                method: input.paymentMethod!,
                reference: resolvedPaymentReference?.trim() || null,
              }
            : null,
          codDispatchPending: input.delivery != null,
          // م١ (PR-1) — نفس الجذر على قناة الطباعة (كانت تفحص الحدّ inline بلا فرع COD).
          paymentMode: resolvedPaymentMode,
          clientRequestId: `${input.clientRequestId}-print`,
          offlineCapture: input.offlineCapture ?? null,
          creditApproved: false,
          receptionDeferredAuthorized,
          extraChargeExposure: input.regularSale ? null : (input.extraChargeExposure ?? null),
          priceApprovedBy: input.priceApprovedBy ?? null,
          priceOverrideApproved: input.priceOverrideApproved === true,
        },
        effectiveActor,
        input.offlineCapture != null
          ? OFFLINE_PRINT_REPLAY_CAPABILITY
          : undefined,
      );
      if (
        res &&
        !res.idempotentReplay &&
        (input.attribution != null ||
          input.salesRepId != null ||
          input.receptionistUserId != null)
      ) {
        const resolvedPrintAttribution =
          input.attribution ??
          (input.receptionistUserId
            ? {
                repId: input.receptionistUserId,
                role: "RECEPTIONIST" as const,
                mode: "SPLIT" as const,
                splitRatio: receptionDraftSplitRatio,
              }
            : undefined);
        const attributionPlan = resolveSaleAttribution({
          branchId: input.branchId,
          cashierUserId: actor.userId,
          receptionistUserId:
            input.receptionistUserId ??
            (resolvedPrintAttribution?.role === "RECEPTIONIST"
              ? (resolvedPrintAttribution.repId ?? null)
              : null),
          attribution: resolvedPrintAttribution,
          salesRepId:
            resolvedPrintAttribution?.repId ??
            input.salesRepId ??
            input.receptionistUserId,
          assistedByUserId: resolvedPrintAttribution?.assistedById ?? null,
          attributionMode: resolvedPrintAttribution?.mode ?? null,
          baseAmount: round2(money(res.total)),
        });
        const primarySnapshot = await userNameSnapshot(
          tx,
          attributionPlan.primaryUserId,
        );
        if (primarySnapshot != null) {
          await tx
            .update(invoices)
            .set({
              salesRepId: attributionPlan.primaryUserId,
              attributionMode: attributionPlan.attributionMode,
              salespersonNameSnapshot: primarySnapshot,
            })
            .where(eq(invoices.id, res.invoiceId));
          const allParticipantsExist = (
            await Promise.all(
              attributionPlan.lines.map((l) => userNameSnapshot(tx, l.userId)),
            )
          ).every((snap) => snap != null);
          if (allParticipantsExist) {
            await recordInvoiceAttributionsInTx(tx, {
              branchId: input.branchId,
              invoiceId: res.invoiceId,
              plan: attributionPlan,
              teamPoolId: resolvedPrintAttribution?.teamPoolId ?? null,
            });
          }
        }
      }
      if (!sharedTrackingNumber && res?.invoiceNumber) {
        sharedTrackingNumber = stripDocPrefix(res.invoiceNumber).split("-")[0];
      }
      return res;
    };

    // ترتيب الإنشاء: غير الحاملة أوّلاً (كي يُعرَف إجماليُّها الخادميّ) ثم الحاملة بأساسها.
    // بلا تقريبٍ مختلط يبقى الترتيب الأصليّ حرفياً (بيع ⇐ طباعة) — صفر تغيير سلوكيّ.
    let regularSale: Awaited<ReturnType<typeof buildSale>>;
    let printSale: Awaited<ReturnType<typeof buildPrint>>;
    if (overrideTarget === "SALE") {
      printSale = await buildPrint(null);
      regularSale = await buildSale(
        round2(money(printSale?.total ?? "0").plus(workTotalServerD)).toFixed(
          2,
        ),
      );
    } else if (overrideTarget === "PRINT") {
      regularSale = await buildSale(null);
      printSale = await buildPrint(
        round2(money(regularSale?.total ?? "0").plus(workTotalServerD)).toFixed(
          2,
        ),
      );
    } else {
      regularSale = await buildSale(null);
      printSale = await buildPrint(null);
    }

    // `amount` قادم من الواجهة ويُستعمل مؤقتاً لتوزيع المقبوض. لا يصبح سلطةً مالية: بعد أن
    // تحسب خدمتَا البيع والطباعة الإجمالي الحقيقي داخل المعاملة، يلزم التطابق أو تُردّ كل الآثار.
    // replay التاريخي وحده مستثنى لأن عملياتٍ قديمة التزمت قبل هذا الثابت وبمبالغ غير مطابقة.
    if (!legacyCompleteReplay) {
      assertCheckoutAmountMatches(
        "بيع البضاعة",
        input.regularSale?.amount,
        regularSale?.total,
      );
      assertCheckoutAmountMatches(
        "خدمات الطباعة",
        input.printSale?.amount,
        printSale?.total,
      );
    }

    if (!completeReplay && input.deferredDirect === true) {
      const deferredAmount = round2(
        money(regularSale?.total ?? "0")
          .minus(saleApplied)
          .plus(money(printSale?.total ?? "0").minus(printApplied))
          .plus(money(input.extraChargeExposure?.newServiceUnpaid ?? "0")),
      );
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: input.branchId },
        {
          action: "reception.deferredDirect",
          entityType: "receptionCheckout",
          entityId: input.clientRequestId,
          newValue: {
            customerId: input.customerId,
            deferredAmount: deferredAmount.toFixed(2),
            regularInvoiceId: regularSale?.invoiceId ?? null,
            printInvoiceId: printSale?.invoiceId ?? null,
          },
        },
      );
    }

    // ش٦ (V15) — أمانة أجرة توصيل الطلب: إيصال IN نقديّ + قيد DELIVERY_FEE_HELD مربوطان
    // بالفاتورة الحاملة (البيع المباشر ثم الطباعة) — بها يُرفع حظر COUNTER عن dispatchInvoice.
    // تُكتب داخل نفس معاملة المستندات (ذرّية) وتُتخطّى عند replay (كُتبت مع الالتزام الأول).
    // ملاحظة الترتيب: تسبق الإسناد عمداً — dispatchInvoiceInTx يشترط وجودها لقبول COUNTER.
    const feeHeldD = round2(money(input.deliveryFeeHeld ?? "0"));
    const basketFeeTender = input.deliveryFeeTender != null;
    const workOrderHeldD = normalizedWorkOrders.reduce((sum,order)=>sum.plus(order.hasDelivery && order.deliveryFeeCollection==="COUNTER"?money(order.deliveryCost??"0"):money(0)),money(0));
    const orderHeldD = input.delivery?.feeCollection==="COUNTER"?round2(money(input.delivery.fee??"0")):money(0);
    if(basketFeeTender && !feeHeldD.eq(workOrderHeldD.plus(orderHeldD)))throw new TRPCError({code:"BAD_REQUEST",message:appErrorMessage({what:"إجمالي أمانة الأجرة لا يطابق مصادرها",why:`المقبوض ${feeHeldD.toFixed(2)} لا يساوي أجرة الطلب وأوامر الشغل ${workOrderHeldD.plus(orderHeldD).toFixed(2)}`,doThis:"أرسل مجموع أجور COUNTER المقبوضة مرة واحدة واترك مبلغ البضاعة منفصلاً"})});
    const invoiceFeeHeldD = basketFeeTender
      ? input.regularSale || input.printSale
        ? orderHeldD
        : money(0)
      : input.regularSale || input.printSale
        ? Decimal.max(0, feeHeldD.minus(workOrderHeldD))
        : money(0);
    if (invoiceFeeHeldD.gt(0) && !completeReplay) {
      // حارس خادميّ (مراجعة عدائية ٩/٨): حين يُرافق الالتقاطَ توصيلٌ في نفس التثبيت يجب أن
      // تكون أجرته «مقبوضة في الاستقبال» وبنفس المبلغ — أمانةٌ مع توصيل COURIER = المندوب
      // يقبض أجرته من الزبون ثانيةً والأمانة تعلق بلا تبرئة؛ ومبلغٌ يخالف الأجرة يترك فرقاً
      // في الدرج بلا مسار ردّ. **بلا توصيلٍ في التثبيت يبقى الالتقاط مشروعاً** (الإسناد
      // المؤجَّل من الطابور — ش٦/V15): dispatchInvoice يفرض المساواة مع الإيصال لحظة الإسناد،
      // وإلغاء الطلب/الإرجاع يردّانها.
      if (
        input.delivery &&
        (input.delivery.feeCollection ?? "COURIER") !== "COUNTER"
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "أمانة الأجرة لا تناسب طريقة التوصيل",
            why: `أرسلت مبلغ أمانة أجرة (${invoiceFeeHeldD.toFixed(2)}) مع توصيل أجرته على المندوب (COURIER) — المندوب سيقبضها من الزبون فيصير قبضاً مزدوجاً وأمانتك تعلق بلا تبرئة`,
            doThis:
              "غيّر «التحصيل» إلى «مقبوضة في الاستقبال» (COUNTER)، أو احذف مبلغ الأمانة",
          }),
        });
      }
      if (
        input.delivery &&
        !invoiceFeeHeldD.eq(round2(money(input.delivery.fee ?? "0")))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "قيمة الأمانة يجب أن تساوي أجرة التوصيل",
            why: `الأمانة المقبوضة ${invoiceFeeHeldD.toFixed(2)} لا تساوي أجرة التوصيل ${round2(money(input.delivery.fee ?? "0")).toFixed(2)} — الفرق سيترك مالاً بلا مسار ردٍّ عند التوريد`,
            doThis: `اضبط الأمانة على ${round2(money(input.delivery.fee ?? "0")).toFixed(2)} بالضبط، أو عدّل أجرة التوصيل لتطابقها`,
          }),
        });
      }
      const carrierInvoiceId =
        regularSale?.invoiceId ?? printSale?.invoiceId ?? null;
      if (carrierInvoiceId == null) {
        if (normalizedWorkOrders.length === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا فاتورة تحمل أمانة الأجرة",
              why: "أمانة أجرة التوصيل تُختم على فاتورة (بضاعة أو طباعة) أو أمر شغل، ولا يوجد أي منها في هذا الطلب",
              doThis:
                "أضف فاتورة بضاعة أو طباعة أو أمر شغل للسلّة قبل قبض الأمانة، أو انزع أمانة الأجرة",
            }),
          });
        }
        // عند عدم وجود فاتورة بضاعة أو طباعة ووجود أوامر شغل، تُسجَّل أمانة الأجرة
        // على أمر الشغل الأول تلقائياً عبر createWorkOrderInTx (بإيصال DLV-FEE-WO وقيد DELIVERY_FEE_HELD).
      } else {
        await recordDeliveryFeeHeldInTx(tx, {
          branchId: input.branchId,
          shiftId: input.shiftId,
          invoiceId: carrierInvoiceId,
          amount: invoiceFeeHeldD,
          actorUserId: actor.userId,
          tender: resolvedFeeTender,
          description: "أجرة توصيل مقبوضة أمانةً للمندوب — طلب استقبال",
        });
      }
    }

    // ش٧ (قرار المالك ٦/٨) — **الإسناد داخل المعاملة**: متبقّي فاتورة التوصيل يصير عهدةً على
    // المندوب (DELIVERY_DISPATCH) في نفس اللحظة التي تُنشأ فيها الفاتورة. بهذا لا توجد لحظةٌ
    // واحدة يكون فيها مالٌ بلا مالك: إمّا (فاتورة + عهدة) معاً وإمّا لا شيء.
    let dispatch: Awaited<ReturnType<typeof dispatchInvoiceInTx>> | null = null;
    if (input.delivery && !completeReplay) {
      const carrierInvoiceId =
        regularSale?.invoiceId ?? printSale?.invoiceId ?? null;
      const effectiveGovernorate = preResolvedDeliveryGov;
      const plannedFeeD = round2(money(input.delivery.fee ?? "0"));
      const plannedFeeCollection =
        regularSale?.effectiveDeliveryFeeCollection ??
        input.delivery.feeCollection ??
        "COURIER";
      if (
        plannedFeeCollection === "SHOP" &&
        regularSale?.effectiveDeliveryFeeCollection !== "SHOP" &&
        effectiveActor.canWaiveShipping === false
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية منح توصيل مجاني على حساب المكتبة",
            why: "هذا الطلب غير مشمول بعرض توصيل مجاني فعّال، والإعفاء اليدوي من أجرة التوصيل مقيّد بصلاحية الإدارة",
            doThis:
              "اطلب اعتماد المدير للتوصيل على حساب المكتبة، أو اختر تحصيل الأجرة عبر المندوب أو في الاستقبال",
          }),
        });
      }
      const govTariffFallbackD = await resolveGovernorateTariffFeeTx(
        tx,
        effectiveGovernorate,
        input.branchId,
      );
      const assignedPartyId =
        input.delivery.partyId != null && Number(input.delivery.partyId) > 0
          ? Number(input.delivery.partyId)
          : null;
      const selectedPartyRow =
        assignedPartyId != null
          ? (
              await tx
                .select({
                  id: deliveryParties.id,
                  partyType: deliveryParties.partyType,
                  defaultFee: deliveryParties.defaultFee,
                })
                .from(deliveryParties)
                .where(eq(deliveryParties.id, assignedPartyId))
                .limit(1)
            )[0] ?? null
          : null;
      const fallbackPartyDefD = round2(
        money(selectedPartyRow?.defaultFee ?? "0"),
      );
      const effectivePlannedFeeD =
        plannedFeeD.gt(0)
          ? plannedFeeD
          : plannedFeeCollection === "SHOP"
            ? fallbackPartyDefD.gt(0)
              ? fallbackPartyDefD
              : govTariffFallbackD
            : plannedFeeD;
      const createdInvoiceIds = [regularSale?.invoiceId, printSale?.invoiceId].filter(
        (id): id is number => id != null,
      );
      if (createdInvoiceIds.length > 0) {
        await tx
          .update(invoices)
          .set({
            hasDelivery: true,
            deliveryAddress: input.delivery.address?.trim() || null,
            deliveryPhone:
              (input.delivery.recipientPhone ?? input.contactPhone ?? "").trim() ||
              null,
            deliveryGovernorate: effectiveGovernorate,
            plannedDeliveryFee: toDbMoney(effectivePlannedFeeD),
            deliveryFeeCollection: plannedFeeCollection,
            ...(plannedFeeCollection === "SHOP"
              ? {
                  deliveryFree: true,
                  ...(effectivePlannedFeeD.gt(0)
                    ? { deliveryWaivedAmount: toDbMoney(effectivePlannedFeeD) }
                    : {}),
                }
              : {}),
          })
          .where(inArray(invoices.id, createdInvoiceIds));
      }
      const normalizedTracking = normalizeExternalTrackingRef(
        input.delivery.externalTrackingRef,
      );
      const deferCompanyWithoutWaybill =
        selectedPartyRow?.partyType === "COMPANY" && normalizedTracking == null;
      if (
        carrierInvoiceId != null &&
        (assignedPartyId == null || deferCompanyWithoutWaybill)
      ) {
        // حفظ خطة التوصيل المؤجلة (partyId=0 أو شركة توصيل قبل مسح البوليصة الورقية عند التغليف) في fulfillmentRequests
        const recipientName =
          (input.delivery.recipientName ?? input.contactName ?? "مستلم غير محدد").trim() || "مستلم غير محدد";
        const recipientPhone =
          (input.delivery.recipientPhone ?? input.contactPhone ?? "").trim() || "-";
        const deliveryAddress =
          formatAddressWithGovernorate(
            effectiveGovernorate,
            input.delivery.address,
          ) || "يُحدد عند الإسناد";
        const reqFee = effectivePlannedFeeD;
        const reqFeeCollection = plannedFeeCollection;
        const frClientReqId = `${input.clientRequestId}-fr`.slice(0, 80);
        const requestId = extractInsertId(
          await tx.insert(fulfillmentRequests).values({
            branchId: input.branchId,
            customerId: input.customerId ?? null,
            requestNumber: `FR-INV-${carrierInvoiceId}`,
            status: "READY",
            recipientName,
            recipientPhone,
            deliveryAddress,
            partyId: assignedPartyId,
            deliveryFee: toDbMoney(reqFee),
            feeCollection: reqFeeCollection,
            notes: `INV:${carrierInvoiceId}`,
            createdBy: actor.userId,
            clientRequestId: frClientReqId,
            sourceHash: idempotencyHash({
              invoiceId: carrierInvoiceId,
              partyId: assignedPartyId,
              recipientName,
              recipientPhone,
              deliveryAddress,
              deliveryFee: toDbMoney(reqFee),
              feeCollection: reqFeeCollection,
            }),
          }),
        );
        const sourceInvoiceIds = Array.from(new Set(createdInvoiceIds));
        if (sourceInvoiceIds.length > 0) {
          await tx.insert(fulfillmentRequestItems).values(
            sourceInvoiceIds.map((invoiceId) => ({
              requestId,
              invoiceId,
              status: "READY" as const,
              isActive: true,
            })),
          );
        }
      } else if (carrierInvoiceId != null && assignedPartyId != null) {
        // Re-read the stored grant before assignment; revocation rolls back the whole checkout.
        // Untouched legacy accounts retain their existing reception delivery behavior.
        await assertOperationAuthorityTx(tx, effectiveActor, "delivery.dispatchInvoice", true);
        const dispatchPayload = {
          invoiceId: carrierInvoiceId,
          partyId: assignedPartyId,
          assignedUserId: input.delivery.assignedUserId ?? null,
          deliveryFee: input.delivery.fee ?? "0",
          feeCollection: plannedFeeCollection,
          recipientName:
            input.delivery.recipientName ?? input.contactName ?? null,
          recipientPhone:
            input.delivery.recipientPhone ?? input.contactPhone ?? null,
          deliveryAddress: input.delivery.address ?? null,
          governorate: effectiveGovernorate,
          externalTrackingRef: input.delivery.externalTrackingRef ?? null,
          extraChargeUnpaid: input.extraChargeExposure?.totalUnpaid ?? null,
          extraChargeTotal: input.extraChargeExposure?.totalCharges ?? null,
          extraChargePaid: input.extraChargeExposure?.totalPaidUpfront ?? null,
          clientRequestId: `${input.clientRequestId}-dispatch`,
        };
        const dispatchActor = {
          userId: effectiveActor.userId,
          branchId: effectiveActor.branchId ?? null,
          role: effectiveActor.role,
          canWaiveShipping: effectiveActor.canWaiveShipping,
        } as never;
        const bothSaleAndPrintUnpaid =
          regularSale?.invoiceId != null &&
          printSale?.invoiceId != null &&
          round2(money(printSale.total).minus(printApplied)).gt(0);
        dispatch = bothSaleAndPrintUnpaid
          ? ((await dispatchInvoiceShipmentInTx(
              tx,
              {
                ...dispatchPayload,
                invoiceIds: [regularSale!.invoiceId, printSale!.invoiceId],
              },
              dispatchActor,
            )) as unknown as Awaited<ReturnType<typeof dispatchInvoiceInTx>>)
          : await dispatchInvoiceInTx(tx, dispatchPayload, dispatchActor);
      } else if (normalizedWorkOrders.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا فاتورة تصلح للتوصيل",
            why: "الإرسالية تتطلب فاتورة بيع مباشر أو طباعة أو أمر شغل، ولا يوجد أي منها في هذا الطلب",
            doThis:
              "أضف بضاعة أو طباعة أو أمر شغل قبل جدولة التوصيل، أو انزع خيار التوصيل من الطلب",
          }),
        });
      }
      // إذا كان carrierInvoiceId == null وهناك أوامر شغل، تبقى dispatch = null هنا
      // وتُحفظ بيانات التوصيل على أمر الشغل ليُرسل عند جاهزيته.
    }

    // ش٦ (§٩.٣) — هويّة مُقِرّ السعر داخل المعاملة: الراية بلا هويّةٍ كانت تُذيب المسؤولية.
    if (
      !completeReplay &&
      input.priceOverrideApproved === true &&
      input.priceApprovedBy != null
    ) {
      const overriddenLines = [
        ...(input.regularSale?.lines ?? []).filter(
          (l) => l.unitPriceOverride != null || l.discountAmount != null,
        ),
        ...(input.printSale?.lines ?? []).filter(
          (l) =>
            (l as { unitPriceOverride?: string }).unitPriceOverride != null,
        ),
      ].map((l) => ({
        variantId: (l as { variantId?: number }).variantId ?? null,
        productUnitId: (l as { productUnitId?: number }).productUnitId ?? null,
        finalUnitPrice:
          (l as { unitPriceOverride?: string }).unitPriceOverride ?? null,
        discountAmount:
          (l as { discountAmount?: string }).discountAmount ?? null,
      }));
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: input.branchId },
        {
          action: "reception.priceOverride",
          entityType: "invoice",
          entityId: String(regularSale?.invoiceId ?? printSale?.invoiceId ?? 0),
          newValue: {
            approvedBy: input.priceApprovedBy,
            lines: overriddenLines,
          },
          preserveFullStructure: true,
        },
      );
    }

    if (input.delivery && normalizedWorkOrders.length > 0) {
      const carrierInvoiceId =
        regularSale?.invoiceId ?? printSale?.invoiceId ?? null;
      normalizedWorkOrders = normalizedWorkOrders.map((order, idx) => {
        const isFirst = idx === 0;
        let woDeliveryCost = order.deliveryCost ?? "0.00";
        let woFeeCollection =
          order.deliveryFeeCollection ??
          input.delivery!.feeCollection ??
          "COURIER";
        if (carrierInvoiceId == null && isFirst) {
          if (feeHeldD.gt(0)) {
            woDeliveryCost = basketFeeTender ? round2(money(order.deliveryFeeCollection==="COUNTER" ? order.deliveryCost??"0" : "0").plus(orderHeldD)).toFixed(2) : feeHeldD.toFixed(2);
            woFeeCollection = "COUNTER";
          } else if (input.delivery!.fee) {
            woDeliveryCost = input.delivery!.fee;
          }
        }
        if (carrierInvoiceId != null && order.hasDelivery === false) {
          return order;
        }
        return {
          ...order,
          hasDelivery: true,
          deliveryAddress:
            order.deliveryAddress ?? input.delivery!.address ?? null,
          deliveryPhone:
            order.deliveryPhone ??
            input.delivery!.recipientPhone ??
            input.contactPhone ??
            null,
          contactName:
            order.contactName ??
            input.delivery!.recipientName ??
            input.contactName ??
            null,
          deliveryCost: woDeliveryCost,
          deliveryFeeCollection: woFeeCollection,
          paymentMode: order.paymentMode ?? "COD",
        };
      });
    }

    const workOrders = [] as Array<
      Awaited<ReturnType<typeof createWorkOrderInTx>> & { deposit: string }
    >;
    const hasAnySaleInvoice = Boolean(input.regularSale || input.printSale);
    const woNeedsSibling =
      normalizedWorkOrders.length > 1 || hasAnySaleInvoice;
    for (let index = 0; index < normalizedWorkOrders.length; index += 1) {
      const order = normalizedWorkOrders[index];
      const derivedOrderNumber =
        order.orderNumber?.trim() ||
        (sharedTrackingNumber
          ? formatDocumentNumber(
              sharedTrackingNumber,
              woNeedsSibling ? index + 1 : 0,
            )
          : null);
      const created = await createWorkOrderInTx(
        tx,
        {
          ...order,
          orderNumber: derivedOrderNumber,
          siblingIndex:
            order.siblingIndex ?? (woNeedsSibling ? index + 1 : null),
          branchId: input.branchId,
          customerId: input.customerId ?? null,
          contactName: order.contactName ?? input.contactName ?? null,
          contactPhone: order.contactPhone ?? input.contactPhone ?? null,
          clientRequestId: `${input.clientRequestId}-wo-${index}`,
          ...(splitPlan ? {
            depositPayments: splitPlan.targets.get(`WO:${index}`) ?? [],
            paymentMethod: splitPlan.targets.get(`WO:${index}`)?.[0]?.method ?? null,
            paymentReference: splitPlan.targets.get(`WO:${index}`)?.[0]?.reference ?? null,
          } : {}),
          // ش٠ (V4): الوردية المُتحقَّق منها أعلاه (OPEN + RECEPTION + الفرع + المالك تحت قفل) تُمرَّر
          // لكل أمر شغل ⇒ عرابين السلة تهبط على درج قابضها نفسه، لا على وردية أخرى يحلّها
          // openShiftIdTx بنفسه (سلّةٌ كانت قابلة للانشطار على درجين ⇒ محاسبة موظّفٍ على نقدٍ لم يستلمه).
          shiftId: input.shiftId,
          deliveryFeeTender: basketFeeTender && order.hasDelivery && order.deliveryFeeCollection==="COUNTER"
            ? resolvedFeeTender : (!hasAnySaleInvoice && index===0 ? resolvedFeeTender : order.deliveryFeeTender),
        },
        actor,
        basketFeeTender && order.hasDelivery && order.deliveryFeeCollection==="COUNTER" && (splitPlan != null || feeBinding || resolvedFeeTender?.combinedWithPaymentIndex != null)
          ? RECEPTION_FEE_ALLOCATION : undefined,
      );
      if (!sharedTrackingNumber && created?.orderNumber) {
        sharedTrackingNumber = stripDocPrefix(created.orderNumber).split("-")[0];
      }
      const attributedWoSellerId =
        input.attribution?.repId ?? input.salesRepId ?? input.receptionistUserId ?? null;
      if (
        created &&
        !(created as { idempotentReplay?: boolean }).idempotentReplay &&
        attributedWoSellerId != null &&
        Number(attributedWoSellerId) > 0 &&
        Number(attributedWoSellerId) !== actor.userId
      ) {
        const sellerSnap = await userNameSnapshot(tx, Number(attributedWoSellerId));
        if (sellerSnap != null) {
          await tx
            .update(workOrdersTable)
            .set({ createdBy: Number(attributedWoSellerId) })
            .where(eq(workOrdersTable.id, created.workOrderId));
        }
      }
      // ش٤: العربون الموزَّع يرافق النتيجة — تطبعه تذكرة الأمر («مدفوع مقدماً/المتبقّي») بلا
      // إعادة حسابٍ واجهيّ قد ينحرف عن الجشع الخادميّ.
      workOrders.push({
        ...created,
        deposit: round2(money(order.deposit ?? "0")).toFixed(2),
      });
    }

    if (checkoutReplayRefId == null && !legacyCompleteReplay) {
      const checkoutRefId =
        regularSale?.invoiceId ??
        printSale?.invoiceId ??
        workOrders[0]?.workOrderId;
      if (checkoutRefId != null) {
        await recordIdempotencyKey(
          tx,
          "reception.checkout",
          input.clientRequestId,
          checkoutRefId,
          checkoutPayloadHash,
        );
      }
    }

    if (feeBinding || goodsBinding) {
      const invoiceIds = [regularSale?.invoiceId, printSale?.invoiceId].filter(
        (id): id is number => id != null,
      );
      const workOrderIds = workOrders.map((o) => o.workOrderId);
      const conditions = [
        ...(invoiceIds.length ? [inArray(receipts.invoiceId, invoiceIds)] : []),
        ...(workOrderIds.length
          ? [inArray(receipts.workOrderId, workOrderIds)]
          : []),
      ];
      const collected = conditions.length
        ? await tx
            .select()
            .from(receipts)
            .where(
              and(
                or(...conditions),
                eq(receipts.direction, "IN"),
                eq(receipts.status, "COMPLETED"),
              ),
            )
            .orderBy(receipts.id)
        : [];
      const feeReceiptRefs=new Set([
        ...invoiceIds.map(id=>`DLV-FEE-INV-${id}`),...workOrderIds.map(id=>`DLV-FEE-WO-${id}`),
      ]);
      const feeReceipts=collected.filter(r=>r.referenceNumber!=null&&feeReceiptRefs.has(r.referenceNumber));
      if(feeBinding&&feeReceipts.length===0)throw new Error("Missing fee receipt allocation");
      const goods = combinedFee || goodsBinding
        ? collected.filter(
            (r) =>
              !r.referenceNumber?.startsWith("DLV-FEE-") &&
              r.referenceNumber === resolvedPaymentReference &&
              Number(r.createdBy) === actor.userId,
          )
        : [];
      if (feeBinding) await consumeExternalReceiptAllocationsTx(
        tx,feeBinding,[...feeReceipts.map(r=>Number(r.id)), ...(combinedFee ? goods.map((r) => Number(r.id)) : [])],actor,
      );
      if (goodsBinding) await consumeExternalReceiptAllocationsTx(tx,goodsBinding,goods.map(r=>Number(r.id)),actor);
    }
    const splitMetadata = splitPlan ? await finishReceptionSplit(tx, input, splitPlan, { regularSale, printSale, workOrders }, actor, completeReplay,allocationProof) : {};
    return { regularSale, printSale, workOrders, preSplit, dispatch, ...splitMetadata };
  }
}
