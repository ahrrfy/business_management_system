import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deriveNextAction } from "@shared/nextAction";
import {
  computeWorkOrderRemainingDue,
  effectiveWoDeposit,
  effectiveWoTotal,
} from "@/components/workOrders/workOrderTypes";
import {
  computeShelfOrderAgeDays,
  isAbandonedShelfOrder,
  isShelfAuditEligible,
} from "@/components/reception/ReceptionOrderQueue";
import { receptionPaymentAmounts } from "@/components/reception/receptionPaymentAmounts";

describe("PR5 — 15-Inch Touch POS, Reception New-Customer COD, Collection Truth & Split Returns", () => {
  it("allows partial deposit or zero deposit on Reception COD (branch pickup or delivery) without forcing 100% payment", () => {
    const base = {
      expectedNow: "25000.00",
      directNet: "25000.00",
      deferred: false,
      quickFullPay: false,
      method: "CASH",
    };
    expect(
      receptionPaymentAmounts({
        ...base,
        paid: "0",
        hasExplicitAmount: false,
        isReservation: true,
      }).appliedPaidD.toFixed(2),
    ).toBe("0.00");
    expect(
      receptionPaymentAmounts({
        ...base,
        paid: "10000",
        hasExplicitAmount: true,
        isReservation: true,
      }).appliedPaidD.toFixed(2),
    ).toBe("10000.00");
    expect(
      receptionPaymentAmounts({
        ...base,
        paid: "30000",
        hasExplicitAmount: true,
        isReservation: true,
      }).appliedPaidD.toFixed(2),
    ).toBe("25000.00");
    expect(
      receptionPaymentAmounts({
        ...base,
        paid: "0",
        hasExplicitAmount: false,
        isReservation: false,
        hasDelivery: true,
      }).appliedPaidD.toFixed(2),
    ).toBe("0.00");
  });

  it("includes unpaid extraCharges via effectiveSalePrice/effectiveDeposit even when a live invoice exists", () => {
    const orderWithExtra = {
      status: "READY",
      salePrice: "10000.00",
      deposit: "0.00",
      invoiceId: 501,
      invoiceStatus: "PAID",
      invoiceTotal: "10000.00",
      invoicePaidAmount: "10000.00",
      invoiceReturnedTotal: "0.00",
      effectiveSalePrice: "15000.00",
      effectiveDeposit: "10000.00",
      paymentMode: "COD",
      hasDelivery: false,
    };
    expect(effectiveWoTotal(orderWithExtra)).toBe("15000.00");
    expect(effectiveWoDeposit(orderWithExtra)).toBe("10000.00");
    expect(computeWorkOrderRemainingDue(orderWithExtra).toFixed(2)).toBe("5000.00");
  });

  it("surfaces a COLLECT nextAction when PAID or RETURNED invoices still carry unpaid extra charges", () => {
    const paidWithExtra = deriveNextAction({
      kind: "SALE_INVOICE",
      invoiceId: 88,
      status: "PAID",
      hasLiveConsignment: false,
      deliveryPartyLabel: null,
      replacementInvoiceId: null,
      hoursUntilDue: null,
      hasUnpaidExtraCharges: true,
    });
    expect(paidWithExtra?.target).toEqual({
      docType: "SALE_INVOICE",
      docId: 88,
      action: "COLLECT",
    });

    const paidClean = deriveNextAction({
      kind: "SALE_INVOICE",
      invoiceId: 88,
      status: "PAID",
      hasLiveConsignment: false,
      deliveryPartyLabel: null,
      replacementInvoiceId: null,
      hoursUntilDue: null,
      hasUnpaidExtraCharges: false,
    });
    expect(paidClean).toBeNull();
  });

  it("distinguishes 100%-prepaid shelf audit orders from unpaid abandoned 30–90+ day shelf orders", () => {
    const fortyFiveDaysAgo = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const unpaidOld = {
      status: "READY" as const,
      hasDelivery: false,
      salePrice: "25000.00",
      deposit: "5000.00",
      consignmentStatus: null,
      parcelStatus: null,
      updatedAt: fortyFiveDaysAgo,
    };
    expect(computeShelfOrderAgeDays(unpaidOld)).toBeGreaterThanOrEqual(45);
    expect(isShelfAuditEligible(unpaidOld)).toBe(false);
    expect(isAbandonedShelfOrder(unpaidOld)).toBe(true);
  });

  it("preserves 15-inch POS quick Iraqi banknote chips, removes mandatory تسليم typing, and supports SPLIT return settlement", () => {
    const paymentPanel = readFileSync(
      new URL("../../../client/src/components/pos/PaymentPanel.tsx", import.meta.url),
      "utf8",
    );
    expect(paymentPanel).not.toContain("!dense && QUICK_AMTS");
    expect(paymentPanel).toContain("QUICK_AMTS.map");

    const pickupDialog = readFileSync(
      new URL("../../../client/src/components/delivery/MarkPickedUpDialog.tsx", import.meta.url),
      "utf8",
    );
    expect(pickupDialog).not.toContain('اكتب «تسليم» للتأكيد');
    expect(pickupDialog).toContain('zIndexClass="z-[160]"');

    const settlementMethods = readFileSync(
      new URL("../../../client/src/components/returns/SalesReturnSettlementMethods.tsx", import.meta.url),
      "utf8",
    );
    expect(settlementMethods).toContain("استرداد مقسوم: نقدي + بطاقة");
  });
});
