import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { buildReceptionCheckoutPayload } from "../ReceptionCheckoutPayload";
import { buildReceptionCheckoutReceipts } from "../ReceptionCheckoutReceipts";
import { loadDraftLineMeta, materialize } from "../../../../../server/services/reception/commit";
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

  it("يجرّد اختيارات الكانسون الملوّثة من أوامر الشغل الحرّة في الدفع المباشر وتثبيت المسوّدة مع صونها لخدمة الكانسون الفعلية", () => {
    const cansonSelection = [
      {
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
        color: "أسود",
        colorHex: "#111827",
      },
    ];
    const res = buildReceptionCheckoutPayload(
      makeBasePayloadArgs({
        regularSumRawD: D("5000.00"),
        effectiveGrandD: D("43000.00"),
        appliedPaidD: D("0.00"),
        customWithDeposits: [
          {
            c: {
              key: "c-0-manual",
              qty: 1,
              manualService: true,
              row: {
                variantId: 0,
                productUnitId: 0,
                productName: "خدمة / أمر شغل",
                unitName: "خدمة",
                conversionFactor: "1",
                price: "0",
                isService: true,
                isCustomizable: true,
              },
              custom: {
                title: "لافتة محل",
                unitPrice: "10000",
                laborCost: "0",
                assignedTo: null,
                size: "",
                material: "",
                customizationText: "لافتة محل تجاري",
                priority: "NORMAL",
                dueDate: "",
                hasDelivery: false,
                deliveryAddress: "",
                deliveryPhone: "",
                deliveryCost: "0",
                deliveryFeeCollection: "COURIER",
                designImages: [],
                paymentReceiptImages: [],
                deposit: "0",
                recipeSelections: cansonSelection,
              },
            } as never,
            depositStr: "0.00",
            salePriceStr: "10000.00",
          },
          {
            c: {
              key: "c-20-canson",
              qty: 1,
              manualService: false,
              row: {
                productId: 10,
                variantId: 20,
                productUnitId: 200,
                productName: "طباعة كانسون",
                unitName: "خدمة",
                conversionFactor: "1",
                price: "2000",
                isService: true,
                isCustomizable: true,
              },
              custom: {
                title: "طباعة كانسون",
                unitPrice: "1000",
                laborCost: "0",
                assignedTo: null,
                size: "",
                material: "",
                customizationText: "لوحة تخرج",
                priority: "NORMAL",
                dueDate: "",
                hasDelivery: false,
                deliveryAddress: "",
                deliveryPhone: "",
                deliveryCost: "0",
                deliveryFeeCollection: "COURIER",
                designImages: [],
                paymentReceiptImages: [],
                deposit: "0",
                recipeSelections: cansonSelection,
              },
            } as never,
            depositStr: "0.00",
            salePriceStr: "3000.00",
          },
          {
            c: {
              key: "c-105-award",
              qty: 1,
              manualService: false,
              row: {
                productId: 50,
                variantId: 105,
                productUnitId: 305,
                productName: "درع تكريم",
                unitName: "قطعة",
                conversionFactor: "1",
                price: "20000",
                isService: false,
                isCustomizable: true,
              },
              custom: {
                title: "درع تكريم",
                unitPrice: "5000",
                laborCost: "0",
                assignedTo: null,
                size: "A4",
                material: "",
                customizationText: "نقش ليزر",
                priority: "NORMAL",
                dueDate: "",
                hasDelivery: false,
                deliveryAddress: "",
                deliveryPhone: "",
                deliveryCost: "0",
                deliveryFeeCollection: "COURIER",
                designImages: [],
                paymentReceiptImages: [],
                deposit: "0",
                recipeSelections: cansonSelection,
              },
            } as never,
            depositStr: "0.00",
            salePriceStr: "25000.00",
          },
        ],
        regularLines: [
          {
            key: "d-306-nb",
            qty: 1,
            row: {
              productId: 51,
              variantId: 106,
              productUnitId: 306,
              productName: "دفتر جامعي",
              unitName: "قطعة",
              conversionFactor: "1",
              price: "5000",
              isService: false,
              isPrintService: false,
              isCustomizable: false,
            },
            recipeSelections: cansonSelection,
          } as never,
        ],
        sumDirect: 5000,
        effectiveSaleDiscD: D("0"),
      }),
    );

    const workOrders = res.directCheckoutPayload.workOrders;
    expect(workOrders).toHaveLength(3);
    expect(workOrders[0]?.baseVariantId).toBeNull();
    expect((workOrders[0] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();
    expect(workOrders[0]?.customizationText).toBe("لافتة محل تجاري");

    expect(workOrders[1]?.baseVariantId).toBe(20);
    expect((workOrders[1] as { recipeSelections?: unknown })?.recipeSelections).toEqual([
      { recipeLineId: 9913, variantId: 1627 },
    ]);
    expect(workOrders[1]?.customizationText).toContain("ورق كانسون قياس 50×70: أسود");

    expect(workOrders[2]?.baseVariantId).toBe(105);
    expect((workOrders[2] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();
    expect(workOrders[2]?.customizationText).toBe("[المقاس] A4\n---\nنقش ليزر");
    expect(workOrders[2]?.materials).toEqual([{ variantId: 105, baseQuantity: 1 }]);

    const directGoodsLines = res.directCheckoutPayload.regularSale?.lines ?? [];
    expect(directGoodsLines).toHaveLength(1);
    expect((directGoodsLines[0] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();

    const materialized = materialize(
      {
        id: 79,
        branchId: 1,
        draftNumber: "5003",
        customerId: 5,
        contactName: "عميل الاستقبال",
        contactPhone: "07701234567",
        priceTier: "RETAIL",
        channel: "WALK_IN",
        channelHandle: null,
        conversationId: null,
        notes: null,
        checkoutCharges: null,
        commitRequestId: "draft-poison-recovery-79",
        status: "OPEN",
        version: 1,
      } as never,
      [
        {
          id: 1,
          draftId: 79,
          lineKind: "CUSTOM",
          variantId: null,
          productUnitId: null,
          title: "لافتة محل",
          quantity: "1",
          unitPrice: "10000.00",
          discountAmount: "0.00",
          lineTotal: "10000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: JSON.stringify({ recipeSelections: cansonSelection }),
          designImages: null,
          customizationText:
            "[الألوان/المواد] ورق كانسون قياس 50×70: أسود\n---\nلافتة محل تجاري",
          dueDate: null,
          assignedTo: null,
          sortOrder: 0,
        } as never,
        {
          id: 2,
          draftId: 79,
          lineKind: "CUSTOM",
          variantId: 20,
          productUnitId: 200,
          title: "طباعة كانسون",
          quantity: "1",
          unitPrice: "3000.00",
          discountAmount: "0.00",
          lineTotal: "3000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: JSON.stringify({ recipeSelections: cansonSelection }),
          designImages: null,
          customizationText:
            "[الألوان/المواد] ورق كانسون قياس 50×70: أسود\n---\nلوحة تخرج",
          dueDate: null,
          assignedTo: null,
          sortOrder: 1,
        } as never,
        {
          id: 3,
          draftId: 79,
          lineKind: "CUSTOM",
          variantId: 105,
          productUnitId: 305,
          title: "درع تكريم",
          quantity: "1",
          unitPrice: "25000.00",
          discountAmount: "0.00",
          lineTotal: "25000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: JSON.stringify({ recipeSelections: cansonSelection }),
          designImages: null,
          customizationText:
            "[الألوان/المواد] ورق كانسون قياس 50×70: أسود\n[المقاس] A4\n---\nنقش ليزر",
          dueDate: null,
          assignedTo: null,
          sortOrder: 2,
        } as never,
        {
          id: 4,
          draftId: 79,
          lineKind: "GOODS",
          variantId: 20,
          productUnitId: 200,
          title: "طباعة كانسون جاهزة",
          quantity: "1",
          unitPrice: "2000.00",
          discountAmount: "0.00",
          lineTotal: "2000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: JSON.stringify({ recipeSelections: cansonSelection }),
          designImages: null,
          customizationText: null,
          dueDate: null,
          assignedTo: null,
          sortOrder: 3,
        } as never,
        {
          id: 5,
          draftId: 79,
          lineKind: "GOODS",
          variantId: 106,
          productUnitId: 306,
          title: "دفتر جامعي",
          quantity: "1",
          unitPrice: "5000.00",
          discountAmount: "0.00",
          lineTotal: "5000.00",
          promotionId: null,
          promotionDiscount: null,
          printSpec: JSON.stringify({ recipeSelections: cansonSelection }),
          designImages: null,
          customizationText: null,
          dueDate: null,
          assignedTo: null,
          sortOrder: 4,
        } as never,
      ],
      {
        draftId: 79,
        version: 1,
        expectedTotal: "45000.00",
        shiftId: 9,
        collectNow: null,
        paymentMode: "COD",
      },
      money("0.00"),
      {
        factorByUnit: new Map([[200, 1], [305, 1]]),
        serviceByVariant: new Map([[20, true], [105, false], [106, false]]),
      },
    );

    const draftWorkOrders = materialized.workOrders ?? [];
    expect(draftWorkOrders).toHaveLength(3);
    expect(draftWorkOrders[0]?.baseVariantId).toBeNull();
    expect((draftWorkOrders[0] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();
    expect(draftWorkOrders[0]?.customizationText).toBe("لافتة محل تجاري");

    expect(draftWorkOrders[1]?.baseVariantId).toBe(20);
    expect((draftWorkOrders[1] as { recipeSelections?: unknown })?.recipeSelections).toEqual([
      { recipeLineId: 9913, variantId: 1627 },
    ]);
    expect(draftWorkOrders[1]?.customizationText).toContain("ورق كانسون قياس 50×70: أسود");

    expect(draftWorkOrders[2]?.baseVariantId).toBe(105);
    expect((draftWorkOrders[2] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();
    expect(draftWorkOrders[2]?.customizationText).toBe("[المقاس] A4\n---\nنقش ليزر");

    const draftGoods = materialized.regularSale?.lines ?? [];
    expect(draftGoods).toHaveLength(2);
    expect((draftGoods[0] as { recipeSelections?: unknown })?.recipeSelections).toEqual([
      { recipeLineId: 9913, variantId: 1627 },
    ]);
    expect((draftGoods[1] as { recipeSelections?: unknown })?.recipeSelections).toBeUndefined();

    // إيصال الطباعة للعميل والورشة لا يطبع الكانسون الملوّث لأمر الشغل الحرّ ويطبعه لخدمة الكانسون
    const builtReceipts = buildReceptionCheckoutReceipts({
      customerName: "عميل الاستقبال",
      receiptPhone: "07701234567",
      method: "CASH",
      inputPaidD: D("0"),
      expectedNowD: D("13000"),
      appliedPaidD: D("0"),
      result: {
        regularSale: null,
        printSale: null,
        workOrders: [
          { workOrderId: 901, orderNumber: "WO-901", deposit: "0.00" },
          { workOrderId: 902, orderNumber: "WO-902", deposit: "0.00" },
        ],
      } as never,
      shift: { id: 9 } as never,
      orderDelivery: null,
      printLines: [],
      regularLines: [],
      saleAmount: "0.00",
      printAmount: "0.00",
      checkoutPaymentMode: "COD",
      printedAt: new Date("2026-12-11T12:00:00Z"),
      me: { data: undefined },
      hasCarrierInvoice: false,
      invoiceDiscountAmountD: D("0"),
      customWithDeposits: makeBasePayloadArgs().customWithDeposits.length
        ? []
        : [
            {
              c: {
                key: "c-0-manual",
                qty: 1,
                manualService: true,
                row: {
                  variantId: 0,
                  productUnitId: 0,
                  productName: "خدمة / أمر شغل",
                  unitName: "خدمة",
                  conversionFactor: "1",
                  price: "0",
                  isService: true,
                  isCustomizable: true,
                },
                custom: {
                  title: "لافتة محل",
                  unitPrice: "10000",
                  laborCost: "0",
                  assignedTo: null,
                  size: "",
                  material: "",
                  customizationText: "لافتة محل تجاري",
                  priority: "NORMAL",
                  dueDate: "",
                  hasDelivery: false,
                  deliveryAddress: "",
                  deliveryPhone: "",
                  deliveryCost: "0",
                  deliveryFeeCollection: "COURIER",
                  designImages: [],
                  paymentReceiptImages: [],
                  deposit: "0",
                  recipeSelections: cansonSelection,
                },
              } as never,
              depositStr: "0.00",
              salePriceStr: "10000.00",
            },
            {
              c: {
                key: "c-20-canson",
                qty: 1,
                manualService: false,
                row: {
                  productId: 10,
                  variantId: 20,
                  productUnitId: 200,
                  productName: "طباعة كانسون",
                  unitName: "خدمة",
                  conversionFactor: "1",
                  price: "2000",
                  isService: true,
                  isCustomizable: true,
                },
                custom: {
                  title: "طباعة كانسون",
                  unitPrice: "1000",
                  laborCost: "0",
                  assignedTo: null,
                  size: "",
                  material: "",
                  customizationText: "لوحة تخرج",
                  priority: "NORMAL",
                  dueDate: "",
                  hasDelivery: false,
                  deliveryAddress: "",
                  deliveryPhone: "",
                  deliveryCost: "0",
                  deliveryFeeCollection: "COURIER",
                  designImages: [],
                  paymentReceiptImages: [],
                  deposit: "0",
                  recipeSelections: cansonSelection,
                },
              } as never,
              depositStr: "0.00",
              salePriceStr: "3000.00",
            },
          ],
      effectiveWoDelivery: () => ({
        has: false,
        address: null,
        phone: null,
        cost: "0",
        feeColl: "COURIER",
        partyName: null,
      }),
    });
    expect(builtReceipts.workOrdersToPrint[0]?.specs).toBe("لافتة محل تجاري");
    expect(builtReceipts.workOrdersToPrint[1]?.specs).toContain("ورق كانسون قياس 50×70: أسود");
  });

  it("يحمّل loadDraftLineMeta حالة isService لجميع أسطر المسوّدة (CUSTOM + GOODS + PRINT) كي لا تسقط اختيارات الخدمة الجاهزة عند التثبيت", async () => {
    const queriedTables: number[] = [];
    const mockTx = {
      select: (proj: Record<string, unknown>) => ({
        from: () => {
          if ("factor" in proj) {
            return {
              where: async () => [{ id: 305, factor: "1" }],
            };
          }
          queriedTables.push(1);
          return {
            innerJoin: () => ({
              where: async () => [
                { id: 20, isService: true },
                { id: 105, isService: false },
                { id: 106, isService: false },
              ],
            }),
          };
        },
      }),
    };

    const draftLines = [
      { id: 1, lineKind: "CUSTOM", variantId: null, productUnitId: null },
      { id: 2, lineKind: "CUSTOM", variantId: 105, productUnitId: 305 },
      { id: 3, lineKind: "GOODS", variantId: 20, productUnitId: 200 },
      { id: 4, lineKind: "GOODS", variantId: 106, productUnitId: 306 },
    ] as never;

    const meta = await loadDraftLineMeta(mockTx as never, draftLines);
    expect(queriedTables).toHaveLength(1);
    expect(meta.factorByUnit.get(305)).toBe(1);
    expect(meta.serviceByVariant.get(20)).toBe(true);
    expect(meta.serviceByVariant.get(105)).toBe(false);
    expect(meta.serviceByVariant.get(106)).toBe(false);
  });
});
