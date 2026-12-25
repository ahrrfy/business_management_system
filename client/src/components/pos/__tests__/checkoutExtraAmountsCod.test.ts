import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildPosSingleOrSplitPaymentFields,
  buildPrintedExtraCharges,
  checkoutExtraPayload,
  checkoutGoodsTenderAmount,
  resolvePosCheckoutSplit,
  resolveReceptionUpfrontExtra,
  splitCombinedCashierPaid,
} from "../checkoutExtraAmounts";
import { CheckoutExtraCharges } from "../CheckoutExtraCharges";
import { computePosSaleReceiptSnapshot, computePOSTotals } from "../posTotals";
import type { CartItem, PosPaymentLegDraft, PosRow, POSTab } from "../posShared";
import { buildPrintPosReceipt } from "@/components/print-pos/printPosReceipt";
import { computePrintEditFinancials, preparePrintSingleSubmit } from "@/components/print-pos/PrintPosCheckout";
import { buildPrintSplitSubmitPayload } from "@/components/print-pos/printPosSplitPayment";
import { buildReceptionCheckoutPayload } from "@/components/reception/ReceptionCheckoutPayload";
import { D } from "@/lib/money";
import type { CheckoutChargesInput } from "@shared/checkoutCharges";

const photoExtra: CheckoutChargesInput = {
  serviceCharges: [{ description: "سحب ورق صور عدد 30", amount: "45000" }],
};

beforeAll(() => {
  (globalThis as Record<string, unknown>).React = React;
});

describe("Unified COD, Partial-Upfront & Credit Extra Charges across POS, PrintPOS & Reception", () => {
  it("POS zero-upfront COD (45,000 goods + 45,000 extra, empty payInput): emits 0 upfront, no payment leg, no chargePayments", () => {
    const split = resolvePosCheckoutSplit({
      payInput: "",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: true,
      isSplitPayment: false,
      method: "CASH",
    });

    expect(split.collectionMode).toBe("COD");
    expect(split.upfrontGoodsD.toFixed(2)).toBe("0.00");
    expect(split.upfrontExtraD.toFixed(2)).toBe("0.00");
    expect(split.remainingGoodsD.toFixed(2)).toBe("45000.00");
    expect(split.remainingExtraD.toFixed(2)).toBe("45000.00");
    expect(split.remainingTotalD.toFixed(2)).toBe("90000.00");
    expect(split.sendsPayment).toBe(false);

    const paymentFields = buildPosSingleOrSplitPaymentFields({
      isSplitPayment: false,
      splitLegs: [],
      sendsGoodsPayment: split.sendsPayment,
      payAmount: split.goodsTenderD.toFixed(2),
      method: "CASH",
    });
    expect(paymentFields).toEqual({});

    const extraPayload = checkoutExtraPayload(photoExtra, split.upfrontExtraD) as {
      serviceCharges?: Array<{ description: string; amount: string }>;
      chargePayments?: Array<{ paymentIndex: number; amount: string }>;
    };
    expect(extraPayload.serviceCharges).toEqual(photoExtra.serviceCharges);
    expect(extraPayload.chargePayments).toBeUndefined();
  });

  it("POS partial upfront + COD (20,000 on 45,000 + 45,000): splits proportionally to 10,000 + 10,000 with 70,000 remaining", () => {
    const split = resolvePosCheckoutSplit({
      payInput: "20000",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: true,
      isSplitPayment: false,
      method: "CASH",
    });

    expect(split.collectionMode).toBe("PARTIAL");
    expect(split.upfrontGoodsD.toFixed(2)).toBe("10000.00");
    expect(split.upfrontExtraD.toFixed(2)).toBe("10000.00");
    expect(split.remainingGoodsD.toFixed(2)).toBe("35000.00");
    expect(split.remainingExtraD.toFixed(2)).toBe("35000.00");
    expect(split.remainingTotalD.toFixed(2)).toBe("70000.00");
    expect(split.sendsPayment).toBe(true);

    const goodsAmount = checkoutGoodsTenderAmount({
      extraCharges: photoExtra,
      method: "CASH",
      paidAmount: split.goodsTenderD.toFixed(2),
      codMode: true,
      fallbackAmount: "45000.00",
      upfrontExtraAmount: split.upfrontExtraD.toFixed(2),
    });
    expect(goodsAmount).toBe("10000.00");

    const extraPayload = checkoutExtraPayload(photoExtra, split.upfrontExtraD) as {
      chargePayments?: Array<{ paymentIndex: number; amount: string }>;
    };
    expect(extraPayload.chargePayments).toEqual([{ paymentIndex: 0, amount: "10000.00" }]);
  });

  it("POS full upfront (90,000 on 45,000 + 45,000) & overpayment computes exact change without touching extra", () => {
    const exact = resolvePosCheckoutSplit({
      payInput: "90000",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: false,
      isSplitPayment: false,
      method: "CASH",
    });
    expect(exact.collectionMode).toBe("UPFRONT");
    expect(exact.upfrontGoodsD.toFixed(2)).toBe("45000.00");
    expect(exact.upfrontExtraD.toFixed(2)).toBe("45000.00");
    expect(exact.remainingTotalD.toFixed(2)).toBe("0.00");

    const overpaid = resolvePosCheckoutSplit({
      payInput: "100000",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: false,
      isSplitPayment: false,
      method: "CASH",
    });
    expect(overpaid.collectionMode).toBe("UPFRONT");
    expect(overpaid.changeD.toFixed(2)).toBe("10000.00");
    expect(overpaid.goodsTenderD.toFixed(2)).toBe("55000.00");
    expect(overpaid.upfrontExtraD.toFixed(2)).toBe("45000.00");
  });

  it("Credit (آجل) with 0 upfront and chargeOnly (goodsDue=0) work consistently", () => {
    const creditZero = resolvePosCheckoutSplit({
      payInput: "0",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: false,
      isSplitPayment: false,
      method: "CASH",
    });
    expect(creditZero.collectionMode).toBe("CREDIT");
    expect(creditZero.upfrontGoodsD.toFixed(2)).toBe("0.00");
    expect(creditZero.upfrontExtraD.toFixed(2)).toBe("0.00");
    expect(creditZero.creditLimitExposureD.toFixed(2)).toBe("90000.00");
    expect(creditZero.sendsPayment).toBe(false);

    const chargeOnly = splitCombinedCashierPaid({
      payInput: "20000",
      extraCharges: photoExtra,
      goodsDue: "0",
    });
    expect(chargeOnly.underpaidExtra).toBe(true);
    expect(chargeOnly.goodsTenderD.toFixed(2)).toBe("0.00");
    expect(chargeOnly.extraTenderD.toFixed(2)).toBe("20000.00");
  });

  it("PrintPOS receipt helper preserves explicit paidAmount=0.00 and unpaidAmount=45000.00 on zero-upfront COD", () => {
    const receipt = buildPrintPosReceipt(
      { invoiceId: 124377, invoiceNumber: "124377", shiftId: 1909 },
      {
        tabId: 1,
        extraChargesSnapshot: photoExtra,
        lines: [{ name: "طباعة ألبوم", unit: "قطعة", qty: 1, price: 45000, total: 45000 }],
        method: "CASH",
        cashTotal: 45000,
        rawTotal: 45000,
        cashRounding: 0,
        received: 0,
        change: 0,
        credit: 45000,
        isCredit: true,
      },
      "كاشير الطباعة",
      1909,
      null,
    );
    expect(receipt.extraCharges).toEqual({
      total: "45000.00",
      paidAmount: "0.00",
      unpaidAmount: "45000.00",
      lines: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
      payments: [],
    });

    const explicitZero = buildPrintedExtraCharges(photoExtra, []);
    expect(explicitZero).toMatchObject({
      total: "45000.00",
      paidAmount: "0.00",
      unpaidAmount: "45000.00",
      payments: [],
    });
  });

  it("Reception resolveReceptionUpfrontExtra & payload builder cover zero-upfront COD, partial upfront, and credit", () => {
    const zeroCodExtra = resolveReceptionUpfrontExtra({
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      payInput: "",
      deferred: false,
      isReserve: true,
      quickFullPay: false,
      hasDirect: true,
      hasDelivery: true,
    });
    expect(zeroCodExtra.toFixed(2)).toBe("0.00");

    const zeroCreditExtra = resolveReceptionUpfrontExtra({
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      payInput: "",
      deferred: true,
      isReserve: false,
      quickFullPay: false,
      hasDirect: true,
      hasDelivery: false,
    });
    expect(zeroCreditExtra.toFixed(2)).toBe("0.00");

    const partialExtra = resolveReceptionUpfrontExtra({
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      payInput: "20000",
      deferred: false,
      isReserve: true,
      quickFullPay: false,
      hasDirect: true,
      hasDelivery: true,
    });
    expect(partialExtra.toFixed(2)).toBe("10000.00");

    const fullUpfrontExtra = resolveReceptionUpfrontExtra({
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      payInput: "",
      deferred: false,
      isReserve: false,
      quickFullPay: true,
      hasDirect: true,
      hasDelivery: false,
    });
    expect(fullUpfrontExtra.toFixed(2)).toBe("45000.00");

    const payloadResult = buildReceptionCheckoutPayload({
      checkoutCharges: photoExtra,
      upfrontExtraAmount: partialExtra,
      heldDelivery: "0.00",
      deliveryFeeTender: null,
      goodsExternalPayment: null,
      branchId: 1,
      cashRoundActive: false,
      effectiveGrandD: D("45000.00"),
      regularSumRawD: D("45000.00"),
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
        feeColl: "COURIER",
        partyName: null,
      }),
      method: "CASH",
      paymentReference: "",
      channel: "WALK_IN",
      channelHandle: "",
      receptionPhone: "07701234567",
      regularLines: [
        {
          key: "g-1",
          qty: 1,
          row: {
            productId: 1,
            variantId: 10,
            productUnitId: 100,
            productName: "ألبوم",
            unitName: "قطعة",
            conversionFactor: "1",
            price: "45000.00",
          },
        } as never,
      ],
      orderDelivery: {
        partyId: 7,
        partyName: "ابراهيم احمد",
        fee: "2000.00",
        feeCollection: "COURIER",
        recipientName: "زبون",
        recipientPhone: "07701234567",
        address: "بغداد",
        externalTrackingRef: "",
      },
      hasGrandShortfall: true,
      isReserve: true,
      hasDirectShortfall: true,
      deferred: false,
      customer: { customerId: 5, name: "زبون", phone: "07701234567", isNew: false } as never,
      shift: { id: 1909 } as never,
      customerId: 5,
      customerName: "زبون",
      receiptPhone: "07701234567",
      appliedPaidD: D("10000.00"),
      orderFeeHeldD: D("0.00"),
      routeDeliveryToWO: false,
      opts: { quickFullPay: false, isReservation: true },
      mgrCredsRef: { current: null },
      reqIdRef: { current: "req-reception-partial-cod" },
      effectiveTier: "RETAIL",
      couponCode: null,
      freeShippingPromoName: null,
    });
    expect(payloadResult.directCheckoutPayload.paidAmount).toBe("10000.00");
    expect((payloadResult.directCheckoutPayload as { chargePayments?: unknown }).chargePayments).toEqual([
      { paymentIndex: 0, amount: "10000.00" },
    ]);
  });

  it("CheckoutExtraCharges component renders mode-accurate Arabic helper copy without misleading upfront claim", () => {
    const renderMode = (
      collectionMode: "UPFRONT" | "COD" | "CREDIT" | "PARTIAL",
      extraProps: Partial<React.ComponentProps<typeof CheckoutExtraCharges>> = {},
    ) =>
      renderToStaticMarkup(
        React.createElement(CheckoutExtraCharges, {
          branchId: 1,
          customerId: null,
          channel: "RECEPTION",
          value: photoExtra,
          onChange: () => {},
          collectionMode,
          ...extraProps,
        }),
      );

    const oldMisleadingPhrase = "تُضاف إلى وسيلة القبض الأولى في العملية نفسها";

    const codHtml = renderMode("COD");
    expect(codHtml).toContain("مشمولة في إجمالي الفاتورة وتُحصَّل بالدفع عند الاستلام مع جهة التوصيل.");
    expect(codHtml).toContain("مشمولة في المطلوب عند التسليم (لا قبضَ الآن)");
    expect(codHtml).not.toContain(oldMisleadingPhrase);

    const creditHtml = renderMode("CREDIT");
    expect(creditHtml).toContain("مشمولة في إجمالي الفاتورة وتُقيَّد على حساب العميل (آجل)");
    expect(creditHtml).toContain("مشمولة في رصيد الآجل");
    expect(creditHtml).not.toContain(oldMisleadingPhrase);

    const partialHtml = renderMode("PARTIAL", {
      upfrontExtraAmount: "10000.00",
      deferredExtraAmount: "35000.00",
    });
    expect(partialHtml).toContain("المقبوض الآن من الأجور: 10,000 د.ع (نسبة من البضاعة والأجور)");
    expect(partialHtml).toContain("المتبقي للتحصيل: 35,000 د.ع");
    expect(partialHtml).not.toContain(oldMisleadingPhrase);

    const upfrontHtml = renderMode("UPFRONT", {
      goodsTender: "45000.00",
      firstMethodLabel: "نقدي",
    });
    expect(upfrontHtml).toContain("تشمل الفاتورة الموحّدة وتُحصَّل مع إجمالي العملية عبر نقدي.");
    expect(upfrontHtml).toContain("90,000 د.ع");
    expect(upfrontHtml).not.toContain(oldMisleadingPhrase);
  });

  it("POS split-payment COD (isSplitPayment=true, codMode=true, 10k CARD + 10k CASH on 45k + 45k): splits proportionally without forcing 100% upfront extra", () => {
    const split = resolvePosCheckoutSplit({
      payInput: "",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: true,
      isSplitPayment: true,
      splitLegs: [
        { method: "CARD", amount: "10000" },
        { method: "CASH", amount: "10000" },
      ],
      method: "CASH",
    });

    expect(split.collectionMode).toBe("PARTIAL");
    expect(split.upfrontGoodsD.toFixed(2)).toBe("10000.00");
    expect(split.upfrontExtraD.toFixed(2)).toBe("10000.00");
    expect(split.remainingGoodsD.toFixed(2)).toBe("35000.00");
    expect(split.remainingExtraD.toFixed(2)).toBe("35000.00");
    expect(split.remainingTotalD.toFixed(2)).toBe("70000.00");
    expect(split.sendsPayment).toBe(true);
    expect(split.splitGoodsLegs).toEqual([
      { method: "CARD", amount: "5000.00", paymentIndex: 0 },
      { method: "CASH", amount: "5000.00", paymentIndex: 1 },
    ]);
    expect(split.chargePayments).toEqual([
      { paymentIndex: 0, amount: "5000.00" },
      { paymentIndex: 1, amount: "5000.00" },
    ]);
  });

  it("computePOSTotals externalPaymentAmount matches resolvePosCheckoutSplit across CARD partial credit, zero credit, zero COD, partial COD, and full upfront", () => {
    const sampleRow: PosRow = {
      productUnitId: 1,
      variantId: 1,
      productId: 1,
      productName: "ألبوم صور",
      unitName: "قطعة",
      sku: "ALB-1",
      barcode: null,
      price: "45000.00",
      costPrice: "20000.00",
      conversionFactor: "1",
      stock: 10,
      isService: false,
      productType: "PHYSICAL",
      priceTier: "RETAIL",
    } as unknown as PosRow;
    const cart: CartItem[] = [{ row: sampleRow, qty: 1 }];
    const makeTab = (overrides: Partial<POSTab>): POSTab => ({
      id: 1,
      label: "1",
      cart,
      payInput: "",
      method: "CARD",
      selId: null,
      numMode: "PAY",
      customerId: 1,
      tierOverride: null,
      clientRequestId: "pos-totals-test",
      couponInput: "",
      couponCode: null,
      couponLabel: null,
      paymentRef: "",
      externalPayment: null,
      dueDate: "",
      invoiceDiscountPct: "",
      extraCharges: photoExtra,
      delivery: null,
      ...overrides,
    });
    const codDelivery = {
      governorate: "baghdad",
      address: "بغداد",
      partyId: 1,
      partyType: "INDIVIDUAL" as const,
      partyName: "مندوب",
      driverRequired: false,
      assignedUserId: 3,
      externalTrackingRef: "",
      fee: "2000",
      feeManual: false,
      feeCollection: "COURIER" as const,
      recipientName: "زبون",
      recipientPhone: "07701234567",
      customerPhone: "07701234567",
    };

    // 1) Non-cash (CARD) partial credit: 20,000 paid on 45k goods + 45k extra
    const partialCredit = computePOSTotals({ cart, activeTab: makeTab({ payInput: "20000" }) });
    const partialCreditSplit = resolvePosCheckoutSplit({
      payInput: "20000",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: false,
      isSplitPayment: false,
      method: "CARD",
    });
    expect(partialCredit.externalPaymentAmount).toBe(
      partialCreditSplit.upfrontGoodsD.plus(partialCreditSplit.upfrontExtraD).toFixed(2),
    );
    expect(partialCredit.externalPaymentAmount).toBe("20000.00");

    // 2) Non-cash (CARD) zero credit: explicit "0"
    const zeroCredit = computePOSTotals({ cart, activeTab: makeTab({ payInput: "0" }) });
    const zeroCreditSplit = resolvePosCheckoutSplit({
      payInput: "0",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: false,
      isSplitPayment: false,
      method: "CARD",
    });
    expect(zeroCredit.externalPaymentAmount).toBe(
      zeroCreditSplit.upfrontGoodsD.plus(zeroCreditSplit.upfrontExtraD).toFixed(2),
    );
    expect(zeroCredit.externalPaymentAmount).toBe("0.00");

    // 3) Non-cash (CARD) zero COD: delivery mode with empty payInput
    const zeroCod = computePOSTotals({ cart, activeTab: makeTab({ delivery: codDelivery, payInput: "" }) });
    const zeroCodSplit = resolvePosCheckoutSplit({
      payInput: "",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: true,
      isSplitPayment: false,
      method: "CARD",
    });
    expect(zeroCod.externalPaymentAmount).toBe(
      zeroCodSplit.upfrontGoodsD.plus(zeroCodSplit.upfrontExtraD).toFixed(2),
    );
    expect(zeroCod.externalPaymentAmount).toBe("0.00");

    // 4) Non-cash (CARD) partial COD: delivery mode with 20,000 upfront
    const partialCod = computePOSTotals({ cart, activeTab: makeTab({ delivery: codDelivery, payInput: "20000" }) });
    const partialCodSplit = resolvePosCheckoutSplit({
      payInput: "20000",
      extraCharges: photoExtra,
      goodsDue: "45000.00",
      codMode: true,
      isSplitPayment: false,
      method: "CARD",
    });
    expect(partialCod.externalPaymentAmount).toBe(
      partialCodSplit.upfrontGoodsD.plus(partialCodSplit.upfrontExtraD).toFixed(2),
    );
    expect(partialCod.externalPaymentAmount).toBe("20000.00");

    // 5) Non-cash (CARD) full upfront: no delivery, empty payInput
    const fullUpfront = computePOSTotals({ cart, activeTab: makeTab({ payInput: "" }) });
    expect(fullUpfront.externalPaymentAmount).toBe("90000.00");
  });

  it("PrintPOS preparePrintSingleSubmit handles non-250 CASH totals (45200, 45100) across COD, partial credit, exact unrounded, and full rounded cash", () => {
    const baseInput = {
      tabId: 1,
      method: "CASH" as const,
      rawTotal: 45200,
      invoiceDiscountAmount: 0,
      forceFullPayment: false,
      confirmedForAmount: true,
      customerId: 7,
      contactName: "زبون",
      contactPhone: "07701234567",
      cart: [],
    };
    const matchExtra: CheckoutChargesInput = {
      serviceCharges: [{ description: "خدمة", amount: "45200" }],
    };

    // 1) COD (isReservation=true) with total=45200 never rounds or splits against 45250
    const codZero = preparePrintSingleSubmit({
      ...baseInput,
      total: 45200,
      payInput: "",
      implicitFull: false,
      isReservation: true,
      extraCharges: matchExtra,
    });
    expect(codZero.error).toBeUndefined();
    expect(codZero.cashFull).toBe(false);
    expect(codZero.hasUpfrontPayment).toBe(false);
    expect(codZero.pendingSnapshot.cashTotal).toBe(45200);
    expect(codZero.pendingSnapshot.credit).toBe(45200);
    expect(codZero.pendingSnapshot.paymentMode).toBe("COD");

    const codPartial = preparePrintSingleSubmit({
      ...baseInput,
      total: 45200,
      payInput: "20000",
      implicitFull: false,
      isReservation: true,
      extraCharges: matchExtra,
    });
    expect(codPartial.goodsPaymentAmount).toBe("10000.00");
    expect(codPartial.upfrontExtraD?.toFixed(2)).toBe("10000.00");
    expect(codPartial.pendingSnapshot.cashTotal).toBe(45200);

    const codExact = preparePrintSingleSubmit({
      ...baseInput,
      total: 45200,
      payInput: "45200",
      implicitFull: false,
      isReservation: true,
    });
    expect(codExact.goodsPaymentAmount).toBe("45200.00");
    expect(codExact.pendingSnapshot.credit).toBe(0);

    // 2) Partial credit (isReservation=false) on 45200 splits against 45200, not 45250
    const partialCredit = preparePrintSingleSubmit({
      ...baseInput,
      total: 45200,
      payInput: "20000",
      implicitFull: false,
      isReservation: false,
      extraCharges: matchExtra,
    });
    expect(partialCredit.cashFull).toBe(false);
    expect(partialCredit.goodsPaymentAmount).toBe("10000.00");
    expect(partialCredit.upfrontExtraD?.toFixed(2)).toBe("10000.00");
    expect(partialCredit.pendingSnapshot.cashTotal).toBe(45200);
    expect(partialCredit.pendingSnapshot.cashRounding).toBe(0);

    // 3) Explicit unrounded full payment (45200 on 45200) is NOT marked credit
    const exactUnrounded = preparePrintSingleSubmit({
      ...baseInput,
      total: 45200,
      payInput: "45200",
      implicitFull: false,
      isReservation: false,
    });
    expect(exactUnrounded.cashFull).toBe(false);
    expect(exactUnrounded.goodsPaymentAmount).toBe("45200.00");
    expect(exactUnrounded.pendingSnapshot.isCredit).toBe(false);
    expect(exactUnrounded.pendingSnapshot.credit).toBe(0);
    expect(exactUnrounded.pendingSnapshot.cashTotal).toBe(45200);

    // 4) Full cash on 45100 (implicitFull=true or payInput="45000") applies -100 IQD cash rounding
    const implicitRounded = preparePrintSingleSubmit({
      ...baseInput,
      total: 45100,
      rawTotal: 45100,
      payInput: "",
      implicitFull: true,
      isReservation: false,
    });
    expect(implicitRounded.cashFull).toBe(true);
    expect(implicitRounded.goodsPaymentAmount).toBe("45000.00");
    expect(implicitRounded.pendingSnapshot.cashTotal).toBe(45000);
    expect(implicitRounded.pendingSnapshot.cashRounding).toBe(-100);

    const explicitRounded = preparePrintSingleSubmit({
      ...baseInput,
      total: 45100,
      rawTotal: 45100,
      payInput: "45000",
      implicitFull: false,
      isReservation: false,
    });
    expect(explicitRounded.cashFull).toBe(true);
    expect(explicitRounded.goodsPaymentAmount).toBe("45000.00");
    expect(explicitRounded.pendingSnapshot.isCredit).toBe(false);
    expect(explicitRounded.pendingSnapshot.cashRounding).toBe(-100);
  });

  it("POS and PrintPOS split-payment preserve tendered CASH legs (no 0.00 legs) while keeping receipt paymentLegs net of change", () => {
    const sampleRow: PosRow = {
      productUnitId: 1,
      variantId: 1,
      productId: 1,
      productName: "منتج",
      unitName: "قطعة",
      sku: "P-1",
      barcode: null,
      price: "10000.00",
      costPrice: "5000.00",
      conversionFactor: "1",
      stock: 10,
      isService: false,
      productType: "PHYSICAL",
      priceTier: "RETAIL",
    } as unknown as PosRow;
    const cashLegs: PosPaymentLegDraft[] = [
      { id: "l1", method: "CASH", amount: "10000", paymentRef: "", externalPayment: null },
      { id: "l2", method: "CASH", amount: "10000", paymentRef: "", externalPayment: null },
    ];

    // [CASH 10000, CASH 10000] on goods=10000, extra=0
    const posCashOver = resolvePosCheckoutSplit({
      payInput: "",
      goodsDue: "10000.00",
      codMode: false,
      isSplitPayment: true,
      splitLegs: cashLegs,
      method: "CASH",
    });
    const cashFields = buildPosSingleOrSplitPaymentFields({
      isSplitPayment: true,
      splitLegs: posCashOver.splitGoodsLegs,
      chargePayments: posCashOver.chargePayments,
      sendsGoodsPayment: posCashOver.sendsPayment,
      payAmount: "0.00",
      method: "CASH",
    });
    expect(cashFields.payments).toEqual([
      { amount: "10000.00", method: "CASH" },
      { amount: "10000.00", method: "CASH" },
    ]);

    const cashTab: POSTab = {
      id: 1,
      label: "1",
      cart: [{ row: sampleRow, qty: 1 }],
      payInput: "",
      method: "CASH",
      selId: null,
      numMode: "PAY",
      customerId: null,
      tierOverride: null,
      clientRequestId: "split-cash-over",
      couponInput: "",
      couponCode: null,
      couponLabel: null,
      paymentRef: "",
      externalPayment: null,
      paymentLegs: cashLegs,
      dueDate: "",
      invoiceDiscountPct: "",
    };
    const cashSnap = computePosSaleReceiptSnapshot({
      activeTab: cashTab,
      effectiveTotalD: D(10000),
      cashRoundedPaidD: D(20000),
      paidD: D(20000),
      isCredit: false,
      codMode: false,
    });
    expect(cashSnap.received).toBe(10000);
    expect(cashSnap.change).toBe(10000);
    expect(cashSnap.paymentLegs).toEqual([{ method: "نقدي", amount: 10000, reference: null }]);

    const printCashOver = buildPrintSplitSubmitPayload({
      cart: [],
      splitLegs: cashLegs,
      total: 10000,
      isReservation: false,
    });
    expect(printCashOver.paymentsPayload).toEqual([
      { amount: "10000.00", method: "CASH" },
      { amount: "10000.00", method: "CASH" },
    ]);
    expect(printCashOver.pendingSnapshot.change).toBe(10000);
    expect(printCashOver.pendingSnapshot.paymentLegs).toEqual([{ method: "نقدي", amount: 10000, reference: null }]);

    // [CARD 10000, CASH 10000] on goods=10000, extra=5000
    const mixedLegs: PosPaymentLegDraft[] = [
      {
        id: "m1",
        method: "CARD",
        amount: "10000",
        paymentRef: "AUTH-1",
        externalPayment: { attemptId: 701, requestId: "r1", fingerprint: "CARD|10000.00|AUTH-1", state: "CONFIRMED", deviceId: "DEV-1" },
      },
      { id: "m2", method: "CASH", amount: "10000", paymentRef: "", externalPayment: null },
    ];
    const mixedExtra: CheckoutChargesInput = {
      serviceCharges: [{ description: "تغليف", amount: "5000" }],
    };
    const posMixedOver = resolvePosCheckoutSplit({
      payInput: "",
      extraCharges: mixedExtra,
      goodsDue: "10000.00",
      codMode: false,
      isSplitPayment: true,
      splitLegs: mixedLegs,
      method: "CASH",
      splitExternalConfirmed: true,
    });
    const mixedFields = buildPosSingleOrSplitPaymentFields({
      isSplitPayment: true,
      splitLegs: posMixedOver.splitGoodsLegs,
      chargePayments: posMixedOver.chargePayments,
      sendsGoodsPayment: posMixedOver.sendsPayment,
      payAmount: "0.00",
      method: "CASH",
    });
    expect(posMixedOver.chargePayments).toEqual([
      { paymentIndex: 0, amount: "3333.33" },
      { paymentIndex: 1, amount: "1666.67" },
    ]);
    expect(mixedFields.payments).toEqual([
      { amount: "6666.67", method: "CARD", reference: "AUTH-1", externalPaymentAttemptId: 701 },
      { amount: "8333.33", method: "CASH" },
    ]);

    const printMixedOver = buildPrintSplitSubmitPayload({
      cart: [],
      splitLegs: mixedLegs,
      extraCharges: mixedExtra,
      total: 10000,
      isReservation: false,
    });
    expect(printMixedOver.chargePayments).toEqual([
      { paymentIndex: 0, amount: "3333.33" },
      { paymentIndex: 1, amount: "1666.67" },
    ]);
    expect(printMixedOver.paymentsPayload).toEqual([
      { amount: "6666.67", method: "CARD", reference: "AUTH-1", externalPaymentAttemptId: 701 },
      { amount: "8333.33", method: "CASH" },
    ]);
    expect(printMixedOver.pendingSnapshot.change).toBe(5000);
    expect(printMixedOver.pendingSnapshot.paymentLegs).toEqual([
      { method: "بطاقة", amount: 6666.67, reference: "AUTH-1" },
      { method: "نقدي", amount: 3333.33, reference: null },
    ]);

    // Guard filters out stray non-positive leg without charge payment
    const guarded = buildPosSingleOrSplitPaymentFields({
      isSplitPayment: true,
      splitLegs: [
        { amount: "10000.00", method: "CASH" },
        { amount: "0.00", method: "CASH" },
      ],
      sendsGoodsPayment: true,
      payAmount: "0.00",
      method: "CASH",
    });
    expect(guarded.payments).toEqual([{ amount: "10000.00", method: "CASH" }]);

    // Regression: non-cash split legs without an externalPayment attempt (TRANSFER/WALLET/CHECK/manual CARD) do not throw
    const manualNonCashLegs: PosPaymentLegDraft[] = [
      { id: "n1", method: "TRANSFER", amount: "4000", paymentRef: "TRX-10", externalPayment: null },
      { id: "n2", method: "WALLET", amount: "3000", paymentRef: "WLT-20", externalPayment: null },
      { id: "n3", method: "CARD", amount: "3000", paymentRef: "MAN-30", externalPayment: null },
    ];
    const manualPosFields = buildPosSingleOrSplitPaymentFields({
      isSplitPayment: true,
      splitLegs: [
        ...manualNonCashLegs,
        { amount: "2000", method: "CHECK", paymentRef: "CHK-40", externalPayment: null },
      ],
      sendsGoodsPayment: true,
      payAmount: "0.00",
      method: "TRANSFER",
    });
    expect(manualPosFields.payments).toEqual([
      { amount: "4000.00", method: "TRANSFER", reference: "TRX-10" },
      { amount: "3000.00", method: "WALLET", reference: "WLT-20" },
      { amount: "3000.00", method: "CARD", reference: "MAN-30" },
      { amount: "2000.00", method: "CHECK", reference: "CHK-40" },
    ]);

    const manualPrintSplit = buildPrintSplitSubmitPayload({
      cart: [],
      splitLegs: manualNonCashLegs,
      total: 10000,
      isReservation: false,
    });
    expect(manualPrintSplit.paymentsPayload).toEqual([
      { amount: "4000.00", method: "TRANSFER", reference: "TRX-10" },
      { amount: "3000.00", method: "WALLET", reference: "WLT-20" },
      { amount: "3000.00", method: "CARD", reference: "MAN-30" },
    ]);
  });

  it("computePrintEditFinancials keeps editRemainingDueD goods-only while exposing editCombinedRemainingDueD when unpaid extras exist", () => {
    const res = computePrintEditFinancials(
      {
        id: 12,
        invoiceNumber: "PRT-12",
        preCollected: "50.00",
        originalTotal: "150.00",
        extraCharges: {
          total: "100.00",
          paidAmount: "0.00",
          unpaidAmount: "100.00",
          lines: [{ description: "تجليد", amount: "100.00" }],
          payments: [],
        },
      },
      150,
    );
    expect(res.editExtraUnpaidD.toFixed(2)).toBe("100.00");
    expect(res.editRemainingDueD.toFixed(2)).toBe("100.00");
    expect(res.editCombinedRemainingDueD.toFixed(2)).toBe("200.00");
  });

  it("computePOSTotals and resolvePosCheckoutSplit agree identically on partial CASH and partial CASH-only split with non-250 IQD goods total (45100 + 10000, paid 30000)", () => {
    const sampleRow: PosRow = {
      productUnitId: 1,
      variantId: 1,
      productId: 1,
      productName: "منتج غير مقرب",
      unitName: "قطعة",
      sku: "NON250-1",
      barcode: null,
      price: "45100.00",
      costPrice: "20000.00",
      conversionFactor: "1",
      stock: 10,
      isService: false,
      productType: "PHYSICAL",
      priceTier: "RETAIL",
    } as unknown as PosRow;
    const cart: CartItem[] = [{ row: sampleRow, qty: 1 }];
    const extra10k: CheckoutChargesInput = {
      serviceCharges: [{ description: "تغليف", amount: "10000" }],
    };
    const makeCashTab = (overrides: Partial<POSTab>): POSTab => ({
      id: 1,
      label: "1",
      cart,
      payInput: "",
      method: "CASH",
      selId: null,
      numMode: "PAY",
      customerId: 1,
      tierOverride: null,
      clientRequestId: "cash-partial-non250",
      couponInput: "",
      couponCode: null,
      couponLabel: null,
      paymentRef: "",
      externalPayment: null,
      dueDate: "",
      invoiceDiscountPct: "",
      extraCharges: extra10k,
      delivery: null,
      ...overrides,
    });

    // Single CASH partial payment: 30,000 on 45,100 + 10,000
    const singleTab = makeCashTab({ payInput: "30000" });
    const singleTotals = computePOSTotals({ cart, activeTab: singleTab });
    const singleSplit = resolvePosCheckoutSplit({
      payInput: singleTab.payInput,
      extraCharges: singleTab.extraCharges,
      goodsDue: singleTotals.effectiveTotalD,
      codMode: singleTotals.codMode,
      isSplitPayment: false,
      method: "CASH",
    });
    const singleSnap = computePosSaleReceiptSnapshot({
      activeTab: singleTab,
      effectiveTotalD: singleTotals.effectiveTotalD,
      cashRoundedPaidD: singleTotals.cashRoundedPaidD,
      paidD: singleTotals.paidD,
      isCredit: singleTotals.isCredit,
      codMode: singleTotals.codMode,
      upfrontExtraD: singleSplit.upfrontExtraD,
    });
    expect(singleTotals.total).toBe(45100);
    expect(singleTotals.isCashFull).toBe(false);
    expect(singleTotals.isCredit).toBe(true);
    expect(singleTotals.cashRoundingDelta).toBe(0);
    expect(singleTotals.paid).toBe(singleSplit.upfrontGoodsD.toNumber());
    expect(D(singleTotals.paid).plus(singleSplit.upfrontExtraD).toFixed(2)).toBe("30000.00");
    expect(singleSnap.received).toBe(singleTotals.paid);
    expect(D(singleSnap.received).plus(singleSplit.upfrontExtraD).toFixed(2)).toBe("30000.00");

    // Split CASH-only partial payment: [CASH 20000, CASH 10000] on 45,100 + 10,000
    const splitLegs: PosPaymentLegDraft[] = [
      { id: "c1", method: "CASH", amount: "20000", paymentRef: "", externalPayment: null },
      { id: "c2", method: "CASH", amount: "10000", paymentRef: "", externalPayment: null },
    ];
    const splitTab = makeCashTab({ paymentLegs: splitLegs });
    const splitTotals = computePOSTotals({ cart, activeTab: splitTab });
    const splitRes = resolvePosCheckoutSplit({
      payInput: "",
      extraCharges: splitTab.extraCharges,
      goodsDue: splitTotals.effectiveTotalD,
      codMode: splitTotals.codMode,
      isSplitPayment: true,
      splitLegs,
      method: "CASH",
    });
    const splitSnap = computePosSaleReceiptSnapshot({
      activeTab: splitTab,
      effectiveTotalD: splitTotals.effectiveTotalD,
      cashRoundedPaidD: splitTotals.cashRoundedPaidD,
      paidD: splitTotals.paidD,
      isCredit: splitTotals.isCredit,
      codMode: splitTotals.codMode,
      upfrontExtraD: splitRes.upfrontExtraD,
    });
    expect(splitTotals.total).toBe(45100);
    expect(splitTotals.isCashFull).toBe(false);
    expect(splitTotals.isCredit).toBe(true);
    expect(splitTotals.cashRoundingDelta).toBe(0);
    expect(splitTotals.paid).toBe(splitRes.upfrontGoodsD.toNumber());
    expect(D(splitTotals.paid).plus(splitRes.upfrontExtraD).toFixed(2)).toBe("30000.00");
    expect(splitSnap.received).toBe(splitTotals.paid);
    expect(D(splitSnap.received).plus(splitRes.upfrontExtraD).toFixed(2)).toBe("30000.00");
  });
});
