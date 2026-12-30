import {checkoutExtraPayload} from "@/components/pos/checkoutExtraAmounts";
import type { TenderPayment } from "@/components/payments/splitTender";
import type { ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import type { RouterOutputs } from "@/lib/trpc";
import type { ReceptionDeliveryFeeTender } from "./useDeliveryFeeTender";
import type { OrderDeliveryValue } from "@/components/reception/ReceptionTypes";
import {
  type CustomizationData,
  composeCustomizationText,
} from "@/components/CustomizationDialog";
import Decimal from "decimal.js";
import { D, round2 } from "@/lib/money";
import { stripRecipeSelectionMeta } from "@shared/recipeVariantSelection";
import {
  canCarryReceptionRecipeSelections,
  effectivePrice,
  lineTotal,
  officialReceptionPromoInfo,
  sanitizeReceptionCustomData,
  type CartLine,
  type PayMethod,
  type Tier,
} from "@/components/reception/cartMath";
import { applyFreeShippingToOrderDelivery } from "@/components/reception/useReceptionCartPromotions";

export interface ReceptionCheckoutPayloadInput {
  checkoutCharges?:import("@shared/checkoutCharges").CheckoutChargesInput;
  upfrontExtraAmount?: import("decimal.js").Decimal.Value;
  chargePaymentsOverride?: Array<{ paymentIndex: number; amount: string }>;
  payments?: TenderPayment[];
  heldDelivery: string;
  deliveryFeeTender: ReceptionDeliveryFeeTender | null;
  goodsExternalPayment?: ReceptionDeliveryFeeTender | null;
  branchId: number;
  cashRoundActive: boolean;
  effectiveGrandD: import("decimal.js").Decimal;
  regularSumRawD: import("decimal.js").Decimal;
  printSumRawD?: import("decimal.js").Decimal;
  invoiceDiscountAmountD: import("decimal.js").Decimal;
  saleInvoiceDiscountD?: import("decimal.js").Decimal;
  printInvoiceDiscountD?: import("decimal.js").Decimal;
  mixedRoundApplied: boolean;
  mixedCarrier: "SALE" | "PRINT" | null;
  mixedDeltaAppliedD: import("decimal.js").Decimal;
  printLines: import("@/components/reception/cartMath").CartLine[];
  customWithDeposits: {
    c: import("@/components/reception/cartMath").CartLine;
    depositStr: string;
    salePriceStr: string;
  }[];
  effectiveWoDelivery: (
    custom: import("@/components/CustomizationDialog").CustomizationData,
    idx: number,
  ) => {
    has: boolean;
    address: string | null;
    phone: string | null;
    cost: string;
    feeColl: "COURIER" | "COUNTER" | "SHOP";
    partyName: string | null;
  };
  method: import("@/components/reception/cartMath").PayMethod;
  paymentReference: string;
  channel: "OTHER" | "WALK_IN" | "WHATSAPP" | "INSTAGRAM" | "TIKTOK" | "PHONE";
  channelHandle: string;
  receptionPhone: string;
  regularLines: import("@/components/reception/cartMath").CartLine[];
  orderDelivery:
    | import("@/components/reception/ReceptionTypes").OrderDeliveryValue
    | null;
  hasGrandShortfall: boolean;
  isReserve: boolean;
  hasDirectShortfall: boolean;
  deferred: boolean;
  customer: import("@/components/customers/customerByPhoneMachine").PhoneCustomer;
  shift: NonNullable<RouterOutputs["shifts"]["current"]>;
  customerId: number | null;
  customerName: string | null;
  receiptPhone: string;
  appliedPaidD: import("decimal.js").Decimal;
  orderFeeHeldD: import("decimal.js").Decimal;
  routeDeliveryToWO: boolean;
  opts: {
    quickFullPay: boolean;
    openingConfirmed?: boolean | undefined;
    isReservation?: boolean | undefined;
  };
  mgrCredsRef: React.RefObject<ManagerApprovalInput | null>;
  reqIdRef: React.RefObject<string>;
  effectiveTier: import("@/components/reception/cartMath").Tier;
  couponCode: string | null;
  freeShippingPromoName?: string | null;
}
export function buildReceptionCheckoutPayload({
  payments, checkoutCharges, upfrontExtraAmount, chargePaymentsOverride,
  heldDelivery,
  deliveryFeeTender,
  goodsExternalPayment,
  branchId,
  cashRoundActive,
  effectiveGrandD,
  regularSumRawD,
  printSumRawD,
  invoiceDiscountAmountD,
  saleInvoiceDiscountD,
  printInvoiceDiscountD,
  mixedRoundApplied,
  mixedCarrier,
  mixedDeltaAppliedD,
  printLines,
  customWithDeposits,
  effectiveWoDelivery,
  method,
  paymentReference,
  channel,
  channelHandle,
  receptionPhone,
  regularLines,
  orderDelivery,
  hasGrandShortfall,
  isReserve,
  hasDirectShortfall,
  deferred,
  customer,
  shift,
  customerId,
  customerName,
  receiptPhone,
  appliedPaidD,
  orderFeeHeldD,
  routeDeliveryToWO,
  opts,
  mgrCredsRef,
  reqIdRef,
  effectiveTier,
  couponCode,
  freeShippingPromoName = null,
}: ReceptionCheckoutPayloadInput) {
  const effectiveSaleDiscD = saleInvoiceDiscountD ?? invoiceDiscountAmountD;
  const effectivePrintDiscD = printInvoiceDiscountD ?? D(0);
  const resolvedPrintRawD =
    printSumRawD ??
    printLines.reduce((s, c) => s.plus(D(lineTotal(c))), D(0));
  const saleAmount = cashRoundActive
    ? round2(effectiveGrandD).toFixed(2)
    : round2(
        regularSumRawD
          .minus(effectiveSaleDiscD)
          .plus(
            mixedRoundApplied && mixedCarrier === "SALE"
              ? mixedDeltaAppliedD
              : D(0),
          ),
      ).toFixed(2);
  const printAmount = round2(
    resolvedPrintRawD
      .minus(effectivePrintDiscD)
      .plus(
        mixedRoundApplied && mixedCarrier === "PRINT"
          ? mixedDeltaAppliedD
          : D(0),
      ),
  ).toFixed(2);
  const workOrderPayloads = customWithDeposits.map((x, woIndex) => {
    const c = x.c;
    const custom = sanitizeReceptionCustomData(c, c.custom!);
    const finalText = composeCustomizationText(custom);
    const eff = effectiveWoDelivery(custom, woIndex);
    // إصلاح P1 (٢٣/٦/٢٦): المنتجات المخصّصة ذات المخزون كانت تَخرج بلا materials ⇒ المخزون
    // لا يَنخفض و COGS صفر، وعند التسليم الفاتورة تُنشَأ بسطر للمنتج الأساس بدون خصم سابق
    // ⇒ بيعٌ بلا تكلفة، أرباح مُبالَغة، رصيدٌ مُبالَغ في المخزون.
    // الحل: لو المنتج Service (بلا مخزون) ⇒ لا مواد. غير ذلك ⇒ المنتج الأساس يَستهلك
    // baseQuantity = qty * conversionFactor (يُقرَّب لعدد صحيح لمطابقة فحص createWorkOrder).
    const matByVariant = new Map<number, number>();
    if (!c.row.isService && !c.manualService && c.row.variantId > 0) {
      const factor = new Decimal(c.row.conversionFactor || 1);
      const baseQty = new Decimal(c.qty).times(factor).toDecimalPlaces(4).toNumber();
      if (baseQty > 0) {
        matByVariant.set(c.row.variantId, baseQty);
      }
    }
    for (const sm of custom.selectedMaterials ?? []) {
      const vid = Number(sm.variantId);
      const addQty = new Decimal(sm.baseQuantity || 0).toDecimalPlaces(4).toNumber();
      if (vid > 0 && addQty > 0) {
        const prevQty = matByVariant.get(vid) ?? 0;
        matByVariant.set(vid, new Decimal(prevQty).plus(addQty).toDecimalPlaces(4).toNumber());
      }
    }
    const materials: { variantId: number; baseQuantity: number }[] = Array.from(
      matByVariant.entries(),
    ).map(([variantId, baseQuantity]) => ({ variantId, baseQuantity }));
    const strippedSelections = stripRecipeSelectionMeta(custom.recipeSelections);
    return {
      baseVariantId: c.manualService ? null : c.row.variantId,
      baseProductUnitId: c.manualService ? null : c.row.productUnitId,
      title: custom.title.trim() || c.row.productName,
      customizationText: finalText || null,
      quantity: c.qty,
      materials,
      ...(strippedSelections?.length ? { recipeSelections: strippedSelections } : {}),
      laborCost: D(custom.laborCost || 0).toFixed(2),
      // ٥/٨ — salePrice = بضاعة/خدمة فقط؛ أجرة التوصيل في عمودها المستقلّ (تمريرٌ لا إيراد).
      salePrice: x.salePriceStr,
      dueDate: custom.dueDate || null,
      priority: custom.priority,
      assignedTo: custom.assignedTo ?? undefined,
      deposit: x.depositStr,
      paymentMethod: D(x.depositStr).gt(0) ? method : null,
      paymentReference:
        D(x.depositStr).gt(0) && method !== "CASH"
          ? paymentReference.trim()
          : null,
      paymentReceiptUrl: custom.paymentReceiptImages[0]?.dataUrl || null,
      receptionChannel: channel,
      channelHandle:
        (channel === "INSTAGRAM" || channel === "TIKTOK"
          ? channelHandle
          : receptionPhone) || null,
      // ٨/٨ — التوصيل الفعّال (من «توصيل هذا الطلب» المُوجَّه للأمر، أو من كتلة التخصيص).
      hasDelivery: eff.has,
      deliveryAddress: eff.address,
      // ٥/٨ — الأجرة في عمودها وحدها: تمريرٌ للمندوب خارج salePrice/الفاتورة/الإيراد.
      deliveryCost: eff.has ? eff.cost : "0",
      deliveryFeeCollection: eff.has ? eff.feeColl : "COURIER",
      // اِستقبال (تكامل التوصيل، ٤/٨): هاتف المستلم كعمود مستقلّ قابل للاستعلام — كان
      // مُضمَّناً كنصٍّ حرٍّ داخل customizationText فقط (composeCustomizationText أدناه ما زال
      // يُضيفه للنصّ أيضاً — تكرارٌ مقصود: عرضٌ للفنّي في النص + مصدر حقيقة للتوصيل في العمود).
      deliveryPhone: eff.has ? eff.phone : null,
      designImages: custom.designImages.map((img, idx) => ({
        url: img.dataUrl,
        caption: img.name ?? null,
        sortOrder: idx,
      })),
    };
  });

  // ش٧ + مراجعة PR #495 — **الإسناد داخل معاملة التثبيت**: كانت الواجهة تُتمّ الطلب ثم
  // تنادي `delivery.dispatchInvoice` في معاملةٍ تالية، فتُنتج نافذةً تكون فيها الفاتورة بلا
  // دافعٍ ولا حاملِ عهدة (وفشلُ الإسناد يتركها يتيمةً بلا مندوب). الخادم يدعم `delivery`
  // على المسارين (receptionCheckout/draftCommit) منذ ش٧ — نمرّرها الآن فيصيران ذرّةً واحدة:
  // إمّا (فاتورة + عهدة مندوب) معاً وإمّا لا شيء. أوامر الشغل وحدها بلا فاتورةٍ حاملة
  // تبقى استثناءً مُعلَناً (تحذيرٌ بعد التثبيت) — الخادم يرفض `delivery` بلا فاتورة.
  const hasCarrierInvoice = regularLines.length > 0 || printLines.length > 0;
  const effectiveOrderDelivery =
    D(heldDelivery).gt(0)
      ? orderDelivery
      : applyFreeShippingToOrderDelivery(orderDelivery, freeShippingPromoName);
  const deliveryPayload =
    effectiveOrderDelivery && hasCarrierInvoice
      ? {
          partyId:
            effectiveOrderDelivery.partyId && effectiveOrderDelivery.partyId > 0
              ? effectiveOrderDelivery.partyId
              : null,
          fee: effectiveOrderDelivery.fee?.trim() ? effectiveOrderDelivery.fee : "0",
          feeCollection: effectiveOrderDelivery.feeCollection,
          recipientName: effectiveOrderDelivery.recipientName || undefined,
          recipientPhone: effectiveOrderDelivery.recipientPhone || undefined,
          address: effectiveOrderDelivery.address || undefined,
          governorate: effectiveOrderDelivery.governorate?.trim() || undefined,
          externalTrackingRef:
            effectiveOrderDelivery.externalTrackingRef?.trim() || undefined,
        }
      : undefined;

  const checkoutPaymentMode: "PREPAID" | "COD" | "CREDIT" = !hasGrandShortfall
    ? "PREPAID"
    : isReserve || orderDelivery
      ? "COD"
      : "CREDIT";

  const sendDeferredDirect =
    !orderDelivery &&
    hasDirectShortfall &&
    (deferred || isReserve || customer.customerId != null);

  const directCheckoutPayload = {
    ...checkoutExtraPayload(checkoutCharges, upfrontExtraAmount, chargePaymentsOverride),
    branchId,
    shiftId: shift.id,
    customerId: customerId ?? undefined,
    contactName: customerId == null ? (customerName ?? undefined) : undefined,
    contactPhone: customerId == null ? (receiptPhone ?? undefined) : undefined,
    payments,
    paymentMethod: !payments && appliedPaidD.gt(0) ? method : undefined,
    paymentReference:
      !payments && appliedPaidD.gt(0) && method !== "CASH"
        ? paymentReference.trim()
        : undefined,
    ...(goodsExternalPayment?.externalPaymentAttemptId != null && !payments && appliedPaidD.gt(0) && method !== "CASH"
      ? {
          paymentExternalPaymentAttemptId: goodsExternalPayment.externalPaymentAttemptId,
          paymentExternalPaymentDeviceId: goodsExternalPayment.externalPaymentDeviceId,
        }
      : {}),
    paidAmount: round2(appliedPaidD).toFixed(2),
    paymentMode: checkoutPaymentMode,
    cashRoundIQD: cashRoundActive,
    cashRoundingOverride: mixedRoundApplied
      ? (mixedCarrier ?? undefined)
      : undefined,
    deliveryFeeHeld: D(heldDelivery).gt(0) ? heldDelivery : undefined,
    deliveryFeeTender: deliveryFeeTender ?? undefined,
    delivery: deliveryPayload,
    openingSellUnavailableConfirmed: opts.openingConfirmed === true,
    deferredDirect: sendDeferredDirect,
    managerApproval: mgrCredsRef.current ?? undefined,
    clientRequestId: reqIdRef.current,
    priceTier: effectiveTier,
    couponCode: couponCode ?? undefined,
    regularSale:
      regularLines.length > 0
        ? {
            amount: saleAmount,
            ...(effectiveSaleDiscD.gt(0)
              ? { invoiceDiscount: effectiveSaleDiscD.toFixed(2) }
              : {}),
            lines: regularLines.map((c) => {
              const catalogUnit = round2(D(c.row.price ?? 0));
              const listUnit =
                c.origPrice != null && round2(D(c.origPrice)).gt(catalogUnit)
                  ? round2(D(c.origPrice))
                  : catalogUnit;
              const listGross = round2(listUnit.times(c.qty));
              const netLine = round2(D(lineTotal(c)));
              const discAmt = Decimal.max(0, round2(listGross.minus(netLine)));
              const promoInfo = officialReceptionPromoInfo(c);
              const promotionId = promoInfo?.promotionId;

              const promoDiscount = promoInfo
                ? Decimal.min(discAmt, promoInfo.promoDiscountD)
                : D(0);
              const cashierDiscount = Decimal.max(0, round2(discAmt.minus(promoDiscount)));

              const strippedLineSelections = canCarryReceptionRecipeSelections(c)
                ? stripRecipeSelectionMeta(c.recipeSelections)
                : undefined;
              return {
                variantId: c.row.variantId,
                productUnitId: c.row.productUnitId,
                quantity: String(c.qty),
                unitPriceOverride: listUnit.toFixed(2),
                ...(discAmt.gt(0) ? { discountAmount: discAmt.toFixed(2) } : {}),
                ...(promotionId != null ? { promotionId } : {}),
                ...(promoDiscount.gt(0) ? { promotionDiscount: promoDiscount.toFixed(2) } : {}),
                ...(cashierDiscount.gt(0) ? { cashierDiscountAmount: cashierDiscount.toFixed(2) } : {}),
                ...(strippedLineSelections?.length ? { recipeSelections: strippedLineSelections } : {}),
              };
            }),
          }
        : null,
    printSale:
      printLines.length > 0
        ? {
            amount: printAmount,
            ...(effectivePrintDiscD.gt(0)
              ? { invoiceDiscount: effectivePrintDiscD.toFixed(2) }
              : {}),
            lines: printLines.map((c) => {
              const strippedPrintSelections = canCarryReceptionRecipeSelections(c)
                ? stripRecipeSelectionMeta(c.recipeSelections)
                : undefined;
              return {
                variantId: c.row.variantId,
                productUnitId: c.row.productUnitId,
                quantity: String(c.qty),
                unitPriceOverride: round2(D(effectivePrice(c))).toFixed(2),
                ...(strippedPrintSelections?.length ? { recipeSelections: strippedPrintSelections } : {}),
              };
            }),
          }
        : null,
    workOrders: workOrderPayloads,
  };

  return {
    directCheckoutPayload,
    deliveryPayload,
    saleAmount,
    printAmount,
    checkoutPaymentMode,
    hasCarrierInvoice,
  };
}
