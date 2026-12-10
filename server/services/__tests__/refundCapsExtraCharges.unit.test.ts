import { describe, expect, it, vi } from "vitest";
import {
  loadRefundCaps,
  loadRefundCapsByInvoiceIds,
} from "../returns/refundCaps";

describe("loadRefundCaps & loadRefundCapsByInvoiceIds مع الأجور متعددة الفواتير", () => {
  it("يدرج قبض ورد الأجر الإضافي متعدد الفواتير (receipts.invoiceId IS NULL) في loadRefundCaps عند includeExtraCharges: true", async () => {
    const execute = vi
      .fn()
      // 1. receiptRows (invoices.receipts where invoiceId = 101)
      .mockResolvedValueOnce([[{ rail: "CASH", direction: "IN", shiftId: 1, amount: "100.00" }]])
      // 2. loadCustomerReceiptAllocationRows
      .mockResolvedValueOnce([[]])
      // 3. extraChargeReceiptRows (fulfillmentChargePayments where r.invoiceId IS NULL OR <> 101)
      .mockResolvedValueOnce([
        [
          { rail: "CASH", direction: "IN", shiftId: 1, amount: "40.00" },
          { rail: "CASH", direction: "OUT", shiftId: 1, amount: "10.00" },
        ],
      ])
      // 4. applicationRows (orderPayments)
      .mockResolvedValueOnce([[]])
      // 5. digitalIntentSettlements
      .mockResolvedValueOnce([[]])
      // 6. deliveryRows
      .mockResolvedValueOnce([[{ remittedAmount: "0.00", unremittedAmount: "0.00" }]])
      // 7. remittanceRows
      .mockResolvedValueOnce([[]]);

    const snap = await loadRefundCaps({ execute }, 101, {
      includeExtraCharges: true,
    });

    expect(execute).toHaveBeenCalledTimes(7);
    expect(snap.grossIn.toFixed(2)).toBe("140.00");
    expect(snap.grossOut.toFixed(2)).toBe("10.00");
    expect(snap.pool.toFixed(2)).toBe("130.00");
    expect(snap.netByMethod.get("CASH")?.toFixed(2)).toBe("130.00");
    expect(snap.cashNetByShift.get(1)?.toFixed(2)).toBe("130.00");
  });

  it("يدرج مقبوضات الأجور متعددة الفواتير لكل فاتورة في loadRefundCapsByInvoiceIds عند includeExtraCharges: true", async () => {
    const execute = vi
      .fn()
      // 1. grouped receipts + customer receipt allocations
      .mockResolvedValueOnce([[{ invoiceId: 201, rail: "CARD", direction: "IN", shiftId: null, amount: "50.00" }]])
      // 2. applicationRows + digitalIntentSettlements
      .mockResolvedValueOnce([[]])
      // 3. deliveryRows
      .mockResolvedValueOnce([[]])
      // 4. remittanceRows
      .mockResolvedValueOnce([[]])
      // 5. extraChargeReceiptRows (multi-invoice receipt with invoiceId IS NULL)
      .mockResolvedValueOnce([
        [
          { invoiceId: 201, rail: "CASH", direction: "IN", shiftId: 2, amount: "30.00" },
          { invoiceId: 202, rail: "CASH", direction: "IN", shiftId: 2, amount: "70.00" },
        ],
      ]);

    const snaps = await loadRefundCapsByInvoiceIds({ execute }, [201, 202], {
      includeExtraCharges: true,
    });

    expect(execute).toHaveBeenCalledTimes(5);
    expect(snaps.get(201)?.pool.toFixed(2)).toBe("80.00");
    expect(snaps.get(201)?.netByMethod.get("CASH")?.toFixed(2)).toBe("30.00");
    expect(snaps.get(201)?.cashNetByShift.get(2)?.toFixed(2)).toBe("30.00");
    expect(snaps.get(202)?.pool.toFixed(2)).toBe("70.00");
    expect(snaps.get(202)?.cashNetByShift.get(2)?.toFixed(2)).toBe("70.00");
  });
});
