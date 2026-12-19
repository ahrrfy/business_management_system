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
import { money } from "../money";
import { allocateSplitRefundLegsAcrossGoodsAndExtra } from "../returns/invoiceExtraChargesReversal";
import { computeAvailableDigitalCardRefundCap } from "../digitalCards/refundPayments";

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

  it("blocks NO_CUSTOMER AR debt bypass in MarkPickedUpDialog, syncs creditHeadroom in linkCustomer, and threads POS tier/customerId into PosQuickPriceCheckDialog", () => {
    const pickupDialog = readFileSync(
      new URL("../../../client/src/components/delivery/MarkPickedUpDialog.tsx", import.meta.url),
      "utf8",
    );
    expect(pickupDialog).toContain(
      "(!noCustomerLinked &&\n      effectiveDebtSelected &&\n      (canDirectCredit || canSelfApproveDebt || Boolean(managerApproval)))",
    );

    const customerByPhoneHook = readFileSync(
      new URL("../../../client/src/components/customers/useCustomerByPhone.ts", import.meta.url),
      "utf8",
    );
    expect(customerByPhoneHook).toContain("setCreditHeadroom(nextHeadroom);");

    const quickPriceCheck = readFileSync(
      new URL("../../../client/src/components/pos/PosQuickPriceCheckDialog.tsx", import.meta.url),
      "utf8",
    );
    expect(quickPriceCheck).toContain(
      "{ branchId: targetBranchId, tier, customerId, query: debounced, limit: 20 }",
    );
    const posHeader = readFileSync(
      new URL("../../../client/src/components/pos/POSHeader.tsx", import.meta.url),
      "utf8",
    );
    expect(posHeader).toContain("tier={effectiveTier}");
    expect(posHeader).toContain("customerId={customerId}");
  });

  it("allocates SPLIT (CASH + CARD) refund legs across goods and extra charges without collapsing to CASH and checks drawer availability on cash leg only", () => {
    const legs = [
      {
        method: "CASH" as const,
        amount: "20000.00",
        shiftId: 7,
        cashBucket: "DRAWER" as const,
        reference: null,
      },
      {
        method: "CARD" as const,
        amount: "80000.00",
        shiftId: null,
        cashBucket: null,
        reference: "POS-SLIP-99",
      },
    ];

    // 70,000 goods + 30,000 extra charge => 20k CASH + 50k CARD on goods, 30k CARD on extra
    const split70_30 = allocateSplitRefundLegsAcrossGoodsAndExtra(
      legs,
      money("70000.00"),
      money("30000.00"),
    );
    expect(split70_30.goodsLegs.map((l) => ({ method: l.method, amount: l.amount }))).toEqual([
      { method: "CASH", amount: "20000.00" },
      { method: "CARD", amount: "50000.00" },
    ]);
    expect(
      split70_30.extraLegs.map((l) => ({
        method: l.method,
        amount: l.amount.toFixed(2),
        reference: l.reference,
      })),
    ).toEqual([{ method: "CARD", amount: "30000.00", reference: "POS-SLIP-99" }]);

    // 10,000 goods + 90,000 extra charge => 10k CASH on goods, 10k CASH + 80k CARD on extra
    const split10_90 = allocateSplitRefundLegsAcrossGoodsAndExtra(
      legs,
      money("10000.00"),
      money("90000.00"),
    );
    expect(split10_90.goodsLegs.map((l) => ({ method: l.method, amount: l.amount }))).toEqual([
      { method: "CASH", amount: "10000.00" },
    ]);
    expect(
      split10_90.extraLegs.map((l) => ({
        method: l.method,
        amount: l.amount.toFixed(2),
      })),
    ).toEqual([
      { method: "CASH", amount: "10000.00" },
      { method: "CARD", amount: "80000.00" },
    ]);

    // Extra-charges-only split return => 0 goods, 20k CASH + 80k CARD on extra
    const splitExtraOnly = allocateSplitRefundLegsAcrossGoodsAndExtra(
      legs,
      money("0.00"),
      money("100000.00"),
    );
    expect(splitExtraOnly.goodsLegs).toEqual([]);
    expect(
      splitExtraOnly.extraLegs.map((l) => ({
        method: l.method,
        amount: l.amount.toFixed(2),
      })),
    ).toEqual([
      { method: "CASH", amount: "20000.00" },
      { method: "CARD", amount: "80000.00" },
    ]);

    const returnServiceSrc = readFileSync(
      new URL("../returnService.ts", import.meta.url),
      "utf8",
    );
    expect(returnServiceSrc).toContain("amount: cashRefundAmount,");
    expect(returnServiceSrc).toContain("payoutLegs: splitAllocated.extraLegs");
  });

  it("keeps recorded partial work-order deposit refunds settleable after DELIVERED handover and deducts open CARD digital refund reservations from cardCap", () => {
    const woCancelSrc = readFileSync(
      new URL("../workOrder/cancel.ts", import.meta.url),
      "utf8",
    );
    expect(woCancelSrc).toContain('wo?.status === "DELIVERED"');
    expect(woCancelSrc).toContain("refund.invoiceId == null");

    // 200,000 MIXED digital invoice paid 100k CASH + 100k CARD:
    expect(computeAvailableDigitalCardRefundCap("100000.00", []).toFixed(2)).toBe("100000.00");
    const firstReserved = [
      {
        id: 41,
        amount: "100000.00",
        method: "CARD",
        originalMethod: "CARD",
        status: "RESERVED",
        receiptId: null,
      },
    ];
    // Second concurrent/sequential refund sees 0 remaining CARD cap -> falls back to CASH / blocks 2nd CARD reservation
    expect(computeAvailableDigitalCardRefundCap("100000.00", firstReserved).toFixed(2)).toBe("0.00");
    // Re-evaluating the first refund itself (excludeRefundId = 41) still sees its 100,000 CARD cap
    expect(computeAvailableDigitalCardRefundCap("100000.00", firstReserved, 41).toFixed(2)).toBe(
      "100000.00",
    );
    // Completed CARD refund already backed by an OUT receipt is not double-deducted from loadRefundCaps netByMethod
    expect(
      computeAvailableDigitalCardRefundCap("40000.00", [
        {
          id: 42,
          amount: "60000.00",
          method: "CARD",
          originalMethod: "CARD",
          status: "COMPLETED",
          receiptId: 9001,
        },
      ]).toFixed(2),
    ).toBe("40000.00");

    const receptionCollectSrc = readFileSync(
      new URL("../reception/collect.ts", import.meta.url),
      "utf8",
    );
    expect(receptionCollectSrc).not.toContain('["RECEPTION", "PRINT_SERVICES", "RETAIL"]');
    expect(receptionCollectSrc).toContain("!isReceptionOrPrintShift &&");
    expect(receptionCollectSrc).toContain("!isNonRetailChannelOrder &&");
    expect(receptionCollectSrc).toContain("!isCodOrHandoverOrder");
  });

  it("scopes useLastPosReceipt persistence to its active storageKey, reserves REJECTED unsettled partial deposit refunds, and suspends POS shortcuts while price-check modal is open", () => {
    const lastPosReceiptSrc = readFileSync(
      new URL("../../../client/src/components/pos/useLastPosReceipt.ts", import.meta.url),
      "utf8",
    );
    expect(lastPosReceiptSrc).toContain("if (state.key !== storageKey) return;");
    expect(lastPosReceiptSrc).toContain("state.key === storageKey ? state.lastInv : null");

    const depositReceiptSetSrc = readFileSync(
      new URL("../workOrder/depositReceiptSet.ts", import.meta.url),
      "utf8",
    );
    expect(depositReceiptSetSrc).toContain('eq(receipts.approvalStatus, "REJECTED")');

    const quickPriceCheckSrc = readFileSync(
      new URL("../../../client/src/components/pos/PosQuickPriceCheckDialog.tsx", import.meta.url),
      "utf8",
    );
    expect(quickPriceCheckSrc).toContain('data-pos-price-check-open="true"');
    expect(quickPriceCheckSrc).toContain("POS_MODAL_BLOCKED_KEYS");

    const keyboardShortcutsSrc = readFileSync(
      new URL("../../../client/src/components/pos/usePOSKeyboardShortcuts.ts", import.meta.url),
      "utf8",
    );
    expect(keyboardShortcutsSrc).toContain('data-pos-price-check-open="true"');

    const catalogSearchSrc = readFileSync(
      new URL("../../../client/src/components/pos/usePOSCatalogSearch.ts", import.meta.url),
      "utf8",
    );
    expect(catalogSearchSrc).toContain("enabled: scannerEnabled && !priceCheckOpen");
  });
});
