import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { buildReceptionCheckoutPayload } from "../ReceptionCheckoutPayload";
import { materialize } from "../../../../../server/services/reception/commit";
import { encodeDraftNotes } from "../../../../../server/services/reception/draft";
import { money } from "../../../../../server/services/money";

const D = (v: Decimal.Value) => new Decimal(v);

function makeBasePayloadArgs(overrides: Record<string, unknown> = {}) {
  return ({
    checkoutCharges: {},
    heldDelivery: "0.00",
    deliveryFeeTender: null,
    goodsExternalPayment: null,
    branchId: 1,
    cashRoundActive: false,
    effectiveGrandD: D("15000.00"),
    regularSumRawD: D("15000.00"),
    printSumRawD: D("0.00"),
    invoiceDiscountAmountD: D("0.00"),
    saleInvoiceDiscountD: D("0.00"),
    printInvoiceDiscountD: D("0.00"),
    mixedRoundApplied: false,
    mixedCarrier: null,
    mixedDeltaAppliedD: D("0.00"),
    printLines: [],
    customWithDeposits: [],
    effectiveWoDelivery: () => ({
      has: false,
      address: null,
      phone: null,
      cost: "0.00",
      feeColl: "COURIER" as const,
      partyName: null,
    }),
    method: "CASH" as const,
    paymentReference: "",
    channel: "WALK_IN" as const,
    channelHandle: "",
    receptionPhone: "07701234567",
    regularLines: [
      {
        key: "g-1",
        qty: 3,
        row: {
          productId: 1,
          variantId: 10,
          productUnitId: 100,
          productName: "دفتر",
          unitName: "قطعة",
          conversionFactor: "1",
          price: "5000.00",
        },
      } as never,
    ],
    orderDelivery: null,
    hasGrandShortfall: true,
    isReserve: true,
    hasDirectShortfall: true,
    deferred: false,
    customer: { customerId: 5, name: "عميل الاستقبال", phone: "07701234567", isNew: false } as never,
    shift: { id: 9 } as never,
    customerId: 5,
    customerName: "عميل الاستقبال",
    receiptPhone: "07701234567",
    appliedPaidD: D("0.00"),
    orderFeeHeldD: D("0.00"),
    routeDeliveryToWO: false,
    opts: { quickFullPay: false, isReservation: true },
    mgrCredsRef: { current: null },
    reqIdRef: { current: "req-cod-1" },
    effectiveTier: "RETAIL" as const,
    couponCode: null,
    freeShippingPromoName: null,
    ...overrides,
  }) as Parameters<typeof buildReceptionCheckoutPayload>[0];
}

describe("كاشير الاستقبال — عقود الدفع عند الاستلام (COD)", () => {
  it("يرسل paymentMode=COD وdeferredDirect=true عند الدفع عند الاستلام بلا توصيل فوري", () => {
    const res = buildReceptionCheckoutPayload(makeBasePayloadArgs());
    expect(res.checkoutPaymentMode).toBe("COD");
    expect(res.directCheckoutPayload.paymentMode).toBe("COD");
    expect(res.directCheckoutPayload.deferredDirect).toBe(true);
    expect(res.directCheckoutPayload.delivery).toBeUndefined();
  });

  it("يعطّل deferredDirect تلقائياً عند الدفع عند الاستلام مع وجود جهة توصيل لمنع التعارض", () => {
    const res = buildReceptionCheckoutPayload(
      makeBasePayloadArgs({
        orderDelivery: {
          partyId: 2,
          partyName: "مندوب بغداد",
          fee: "5000.00",
          feeCollection: "COURIER",
          recipientName: "عميل الاستقبال",
          recipientPhone: "07701234567",
          address: "الكرادة",
        },
      }),
    );
    expect(res.checkoutPaymentMode).toBe("COD");
    expect(res.directCheckoutPayload.paymentMode).toBe("COD");
    expect(res.directCheckoutPayload.deferredDirect).toBe(false);
    expect(res.directCheckoutPayload.delivery?.partyId).toBe(2);
  });

  it("يجسّد تثبيت مسودة الاستقبال بـ paymentMode=COD مع paidAmount=0.00 وdeferredDirect=true", () => {
    const materialized = materialize(
      {
        id: 77,
        branchId: 1,
        draftNumber: "5001",
        customerId: 5,
        contactName: "عميل الاستقبال",
        contactPhone: "07701234567",
        priceTier: "RETAIL",
        channel: "WALK_IN",
        channelHandle: null,
        conversationId: null,
        notes: null,
        checkoutCharges: null,
        commitRequestId: "draft-cod-commit-77",
        status: "OPEN",
        version: 1,
      } as never,
      [
        {
          id: 1,
          draftId: 77,
          lineKind: "GOODS",
          variantId: 10,
          productUnitId: 100,
          title: "دفتر",
          quantity: "3",
          unitPrice: "5000.00",
          discountAmount: "0.00",
          lineTotal: "15000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: null,
          designImages: null,
          customizationText: null,
          dueDate: null,
          assignedTo: null,
          sortOrder: 0,
        } as never,
      ],
      {
        draftId: 77,
        version: 1,
        expectedTotal: "15000.00",
        shiftId: 9,
        collectNow: null,
        paymentMode: "COD",
      },
      money("0.00"),
      { factorByUnit: new Map([[100, 1]]), serviceByVariant: new Map([[10, false]]) },
    );
    expect(materialized.paymentMode).toBe("COD");
    expect(materialized.paidAmount).toBe("0.00");
    expect(materialized.deferredDirect).toBe(true);
  });

  it("لا يفعّل deferredDirect عند تثبيت مسودة COD تحمل orderDelivery محفوظة في الملاحظات دون إرسال input.delivery", () => {
    const materialized = materialize(
      {
        id: 78,
        branchId: 1,
        draftNumber: "5002",
        customerId: 5,
        contactName: "عميل الاستقبال",
        contactPhone: "07701234567",
        priceTier: "RETAIL",
        channel: "WALK_IN",
        channelHandle: null,
        conversationId: null,
        notes: encodeDraftNotes(null, {
          partyId: 3,
          partyName: "مندوب المنصور",
          fee: "5000.00",
          feeCollection: "COURIER",
        }),
        checkoutCharges: null,
        commitRequestId: "draft-cod-commit-78",
        status: "OPEN",
        version: 1,
      } as never,
      [
        {
          id: 2,
          draftId: 78,
          lineKind: "GOODS",
          variantId: 10,
          productUnitId: 100,
          title: "دفتر",
          quantity: "3",
          unitPrice: "5000.00",
          discountAmount: "0.00",
          lineTotal: "15000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: null,
          designImages: null,
          customizationText: null,
          dueDate: null,
          assignedTo: null,
          sortOrder: 0,
        } as never,
      ],
      {
        draftId: 78,
        version: 1,
        expectedTotal: "15000.00",
        shiftId: 9,
        collectNow: null,
        paymentMode: "COD",
      },
      money("0.00"),
      { factorByUnit: new Map([[100, 1]]), serviceByVariant: new Map([[10, false]]) },
    );
    expect(materialized.delivery?.partyId).toBe(3);
    expect(materialized.deferredDirect).toBeUndefined();
  });

  it("لا يرسل chargePayments أو payments وهمية عند الدفع عند الاستلام بأجور إضافية مع صفر مدفوع الآن", () => {
    const res = buildReceptionCheckoutPayload(
      makeBasePayloadArgs({
        checkoutCharges: {
          serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
        },
        upfrontExtraAmount: "0.00",
        effectiveGrandD: D("45000.00"),
        regularSumRawD: D("45000.00"),
        appliedPaidD: D("0.00"),
        orderDelivery: {
          partyId: 2,
          partyName: "ابراهيم احمد",
          fee: "2000.00",
          feeCollection: "COURIER",
          recipientName: "زبون",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      }),
    );
    expect(res.checkoutPaymentMode).toBe("COD");
    expect(res.directCheckoutPayload.deferredDirect).toBe(false);
    expect(res.directCheckoutPayload.paidAmount).toBe("0.00");
    expect(res.directCheckoutPayload.payments).toBeUndefined();
    expect(res.directCheckoutPayload.paymentMethod).toBeUndefined();
    expect((res.directCheckoutPayload as { serviceCharges?: unknown }).serviceCharges).toEqual([
      { description: "سحب ورق صور عدد 30", amount: "45000.00" },
    ]);
    expect((res.directCheckoutPayload as { chargePayments?: unknown }).chargePayments).toBeUndefined();
  });

  it("يربط حصة الأجور الجزئية (proportional) فقط عند دفع جزء مقدم مع الدفع عند الاستلام", () => {
    const res = buildReceptionCheckoutPayload(
      makeBasePayloadArgs({
        checkoutCharges: {
          serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
        },
        upfrontExtraAmount: "10000.00",
        effectiveGrandD: D("45000.00"),
        regularSumRawD: D("45000.00"),
        appliedPaidD: D("10000.00"),
        orderDelivery: {
          partyId: 2,
          partyName: "ابراهيم احمد",
          fee: "2000.00",
          feeCollection: "COURIER",
          recipientName: "زبون",
          recipientPhone: "07701234567",
          address: "بغداد",
        },
      }),
    );
    expect(res.checkoutPaymentMode).toBe("COD");
    expect(res.directCheckoutPayload.paidAmount).toBe("10000.00");
    expect(res.directCheckoutPayload.paymentMethod).toBe("CASH");
    expect((res.directCheckoutPayload as { chargePayments?: unknown }).chargePayments).toEqual([
      { paymentIndex: 0, amount: "10000.00" },
    ]);
  });

  it("يدعم الدفع عند الاستلام المباشر بدون توصيل فوري مع أجور إضافية غير مدفوعة (deferredDirect=true)", () => {
    const res = buildReceptionCheckoutPayload(
      makeBasePayloadArgs({
        checkoutCharges: {
          serviceCharges: [{ description: "خدمة تصميم", amount: "15000.00" }],
        },
        upfrontExtraAmount: "0.00",
        appliedPaidD: D("0.00"),
        orderDelivery: null,
      }),
    );
    expect(res.checkoutPaymentMode).toBe("COD");
    expect(res.directCheckoutPayload.deferredDirect).toBe(true);
    expect(res.directCheckoutPayload.delivery).toBeUndefined();
    expect((res.directCheckoutPayload as { chargePayments?: unknown }).chargePayments).toBeUndefined();
  });
});
