import type Decimal from "decimal.js";
import type { CartLine, PayMethod } from "@/components/reception/cartMath";
import { canCarryReceptionRecipeSelections, effectivePrice, lineTotal, officialReceptionPromoInfo } from "@/components/reception/cartMath";
import { stripRecipeSelectionMeta } from "@shared/recipeVariantSelection";
import type { OrderDeliveryValue } from "@/components/reception/ReceptionTypes";
import { toDigitalPrepareLine } from "@/components/pos/digitalBasket";
import { isDisconnected, type ConnState } from "@/lib/offline/connectivity";
import { notify } from "@/lib/notify";
import { D, round2 } from "@/lib/money";
export interface ReceptionDigitalValidationInput {
  digitalLines: readonly CartLine[];
  offline: boolean;
  connState: ConnState;
  draftAtSubmit: { id: number; version: number } | null;
  customItems: readonly CartLine[];
  printLines: readonly CartLine[];
  orderDelivery: OrderDeliveryValue | null;
  method: PayMethod;
  deferred: boolean;
  couponCode: string | null;
  rawInvoiceDiscountPctD: Decimal;
  regularLines: readonly CartLine[];
}
export function validateReceptionDigitalCart({
  digitalLines,
  offline,
  connState,
  draftAtSubmit,
  customItems,
  printLines,
  orderDelivery,
  method,
  deferred,
  couponCode,
  rawInvoiceDiscountPctD,
  regularLines,
}: ReceptionDigitalValidationInput) {
  if (digitalLines.length > 0) {
    if (offline || isDisconnected(connState)) {
      notify.err("الكروت والاشتراكات تحتاج اتصالاً فعّالاً بالخادم.");
      return false;
    }
    if (draftAtSubmit) {
      notify.err(
        "لا تُنفّذ الكروت ضمن طلب محفوظ؛ ثبّت الطلب أولاً أو افتح سلة جديدة.",
      );
      return false;
    }
    if (customItems.length > 0 || printLines.length > 0) {
      notify.err(
        "افصل الكروت الرقمية عن أوامر الشغل والطباعة في عملية مستقلة.",
      );
      return false;
    }
    const isCreditMode = deferred && !orderDelivery;
    if (!isCreditMode && method !== "CASH" && method !== "CARD") {
      notify.err(
        "بيع الكروت من الاستقبال يقبل النقد أو البطاقة (أو البيع الآجل لعميل مسجّل)؛ أكّد قبض البطاقة واربط إثباتها بالعملية.",
      );
      return false;
    }
    if (deferred && orderDelivery) {
      notify.err("طلب التوصيل يُحصَّل عند الاستلام مع عربون الكروت — ألغِ وضع «آجل» وأدخل مبلغ العربون.");
      return false;
    }
    if (couponCode || rawInvoiceDiscountPctD.gt(0)) {
      notify.err(
        "لا تُطبّق الكوبونات أو الخصومات الإجمالية على عملية تحتوي كروتاً رقمية؛ افصلها في فاتورة أخرى.",
      );
      return false;
    }
    const promoDigital = digitalLines.find(
      (line) =>
        (line.row as any).promotionId != null ||
        line.cartPromo != null ||
        (line.disc != null && line.disc > 0),
    );
    if (promoDigital) {
      notify.err("لا يمكن تطبيق عروض ترويجية أو خصومات على الكروت الرقمية.");
      return false;
    }
    const changedDigital = digitalLines.find(
      (line) =>
        line.qty !== 1 ||
        !line.digital ||
        !D(effectivePrice(line)).eq(line.digital.sellPriceSnapshot),
    );
    if (changedDigital) {
      notify.err(
        `بيانات «${changedDigital.row.productName}» تغيّرت؛ احذفها وأعد إضافتها من سلة المزوّد.`,
      );
      return false;
    }
  }

  return true;
}

export function buildReceptionDigitalCheckoutPayload(params: {
  branchId: number;
  shiftId: number | null;
  clientRequestId: string;
  effectiveDigitalMethod: "CASH" | "CARD" | "CREDIT";
  customerId: number | null;
  effectiveTier: "RETAIL" | "WHOLESALE" | "GOVERNMENT";
  customerName: string | null;
  receiptPhone: string | null;
  cashRoundActive: boolean;
  isDigitalCredit: boolean;
  isDigitalCod: boolean;
  appliedPaidD: Decimal;
  inputPaidD: Decimal;
  heldDelivery: number;
  deliveryFeeTender?: {
    method: "CASH" | "CARD" | "TRANSFER" | "WALLET";
    shiftId?: number | null;
    reference?: string | null;
    externalPaymentAttemptId?: number | null;
    externalPaymentDeviceId?: string | null;
  } | null;
  dispatchOrderDelivery: OrderDeliveryValue | null;
  regularLines: readonly CartLine[];
  digitalLines: readonly CartLine[];
  digitalCaptureConfirmed: boolean;
  paymentReference: string;
}) {
  const {
    branchId, shiftId, clientRequestId, effectiveDigitalMethod, customerId, effectiveTier,
    customerName, receiptPhone, cashRoundActive, isDigitalCredit, isDigitalCod, appliedPaidD,
    inputPaidD, heldDelivery, deliveryFeeTender, dispatchOrderDelivery, regularLines, digitalLines,
    digitalCaptureConfirmed, paymentReference,
  } = params;
  const digitalDeliveryPayload = dispatchOrderDelivery
    ? {
        partyId: dispatchOrderDelivery.partyId && dispatchOrderDelivery.partyId > 0 ? dispatchOrderDelivery.partyId : null,
        fee: dispatchOrderDelivery.fee?.trim() ? dispatchOrderDelivery.fee : "0",
        feeCollection: dispatchOrderDelivery.feeCollection,
        recipientName: dispatchOrderDelivery.recipientName?.trim() || customerName || null,
        recipientPhone: dispatchOrderDelivery.recipientPhone?.trim() || receiptPhone || null,
        address: dispatchOrderDelivery.address?.trim() || null,
        governorate: (dispatchOrderDelivery as { governorate?: string | null }).governorate?.trim() || null,
        externalTrackingRef: dispatchOrderDelivery.externalTrackingRef?.trim() || null,
      }
    : null;
  return {
    prepare: {
      branchId,
      shiftId,
      clientRequestId,
      paymentMethod: effectiveDigitalMethod,
      cartFingerprint: clientRequestId,
      customerId: customerId ?? undefined,
      priceTier: effectiveTier,
      sourceType: "RECEPTION" as const,
      sourcePayload: {
        version: 1,
        contactName: customerName ?? null,
        contactPhone: receiptPhone ?? null,
        cashRoundIQD: effectiveDigitalMethod === "CASH" && !isDigitalCod && cashRoundActive,
        paymentMode: isDigitalCredit ? "CREDIT" : isDigitalCod ? "COD" : "PREPAID",
        depositAmount: isDigitalCredit ? "0.00" : round2(appliedPaidD).toFixed(2),
        ...(D(heldDelivery).gt(0)
          ? {
              deliveryFeeHeld: D(heldDelivery).toFixed(2),
              deliveryFeeTender: deliveryFeeTender
                ? {
                    method: deliveryFeeTender.method,
                    ...(deliveryFeeTender.shiftId != null
                      ? { shiftId: deliveryFeeTender.shiftId }
                      : {}),
                    ...(deliveryFeeTender.reference?.trim()
                      ? { reference: deliveryFeeTender.reference.trim() }
                      : {}),
                    ...(deliveryFeeTender.externalPaymentAttemptId != null
                      ? { externalPaymentAttemptId: deliveryFeeTender.externalPaymentAttemptId }
                      : {}),
                    ...(deliveryFeeTender.externalPaymentDeviceId?.trim()
                      ? { externalPaymentDeviceId: deliveryFeeTender.externalPaymentDeviceId.trim() }
                      : {}),
                  }
                : effectiveDigitalMethod === "CASH"
                  ? { method: "CASH" as const }
                  : undefined,
            }
          : {}),
        ...(digitalDeliveryPayload ? { delivery: digitalDeliveryPayload } : {}),
      },
      regularLines: regularLines.map((line, index) => {
        const listWhole = D(line.row.price ?? 0).toDecimalPlaces(0, 4);
        const listGross = listWhole.times(line.qty);
        const netLine = round2(D(lineTotal(line)));
        const discAmt = listGross.gt(netLine) ? round2(listGross.minus(netLine)) : D(0);
        const promoInfo = officialReceptionPromoInfo(line);
        const promotionId = promoInfo?.promotionId;
        const promoDiscount = promoInfo ? (promoInfo.promoDiscountD.gt(discAmt) ? discAmt : promoInfo.promoDiscountD) : D(0);
        const cashierDiscount = discAmt.gt(promoDiscount) ? round2(discAmt.minus(promoDiscount)) : D(0);
        const recipeSelections = canCarryReceptionRecipeSelections(line) ? stripRecipeSelectionMeta(line.recipeSelections) : undefined;
        return {
          lineKey: `regular:${index}:${line.row.productUnitId}`,
          variantId: line.row.variantId,
          productUnitId: line.row.productUnitId,
          quantity: String(line.qty),
          unitPriceOverride: listWhole.toFixed(2),
          ...(discAmt.gt(0) ? { discountAmount: discAmt.toFixed(2) } : {}),
          ...(promotionId != null ? { promotionId } : {}),
          ...(promoDiscount.gt(0) ? { promotionDiscount: promoDiscount.toFixed(2) } : {}),
          ...(cashierDiscount.gt(0) ? { cashierDiscountAmount: cashierDiscount.toFixed(2) } : {}),
          ...(recipeSelections?.length ? { recipeSelections } : {}),
        };
      }),
      lines: digitalLines.map((line) => toDigitalPrepareLine(line.digital!)),
    },
    amount: isDigitalCredit ? "0.00" : round2(appliedPaidD).toFixed(2),
    tenderedAmount: isDigitalCredit ? "0.00" : round2(inputPaidD).toFixed(2),
    customerName,
    captureConfirmed: isDigitalCredit || digitalCaptureConfirmed,
    reference: effectiveDigitalMethod === "CARD" ? paymentReference.trim() : null,
  };
}
