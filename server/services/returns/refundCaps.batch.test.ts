import { describe, expect, it, vi } from "vitest";
import { loadRefundCapsByInvoiceIds } from "./refundCaps";

describe("لقطات سقوف الاسترداد المجمعة", () => {
  it("تقرأ الروافد بستة استعلامات ثابتة وتفصل وعاء كل فاتورة", async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[
        { invoiceId: 11, rail: "CARD", direction: "IN", amount: "60.00" },
        { invoiceId: 11, rail: "CASH", direction: "OUT", amount: "10.00" },
        { invoiceId: 12, rail: "TELECOM", direction: "IN", amount: "15.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 11, rail: "TRANSFER", amount: "20.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 12, amount: "5.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 12, shiftId: 91, amount: "5.00" },
      ]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[]]);

    const result = await loadRefundCapsByInvoiceIds({ execute }, [11, 12, 11]);

    expect(execute).toHaveBeenCalledTimes(6);
    expect(result.size).toBe(2);
    expect(result.get(11)?.grossIn.toFixed(2)).toBe("80.00");
    expect(result.get(11)?.grossOut.toFixed(2)).toBe("10.00");
    expect(result.get(11)?.pool.toFixed(2)).toBe("70.00");
    expect(result.get(12)?.pool.toFixed(2)).toBe("20.00");
    expect(result.get(12)?.netByMethod.get("CASH")?.toFixed(2)).toBe("20.00");
  });

  it("تطرح أجور التوصيل المورّدة والمحصّلة غير المورّدة من deliveryRows وremittanceRows لإبقاء وعاء البضاعة صافياً", async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[
        { invoiceId: 21, remittedAmount: "90000.00", unremittedAmount: "0.00" },
        { invoiceId: 22, remittedAmount: "0.00", unremittedAmount: "90000.00" },
        { invoiceId: 23, remittedAmount: "0.00", unremittedAmount: "75000.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 21, shiftId: 7, amount: "90000.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 21, remittedExtra: "45000.00", collectedExtra: "45000.00", refundedCollExtra: "0.00" },
        { invoiceId: 22, remittedExtra: "0.00", collectedExtra: "45000.00", refundedCollExtra: "0.00" },
        { invoiceId: 23, remittedExtra: "0.00", collectedExtra: "45000.00", refundedCollExtra: "15000.00" },
      ]])
      .mockResolvedValueOnce([[
        { invoiceId: 21, shiftId: 7, amount: "45000.00" },
      ]]);

    const result = await loadRefundCapsByInvoiceIds({ execute }, [21, 22, 23]);

    expect(execute).toHaveBeenCalledTimes(6);
    const snapRemitted = result.get(21)!;
    expect(snapRemitted.pool.toFixed(2)).toBe("45000.00");
    expect(snapRemitted.cashNetByShift.get(7)?.toFixed(2)).toBe("45000.00");
    expect(snapRemitted.unremittedDeliveryCustody.toFixed(2)).toBe("0.00");

    const snapUnremitted = result.get(22)!;
    expect(snapUnremitted.pool.toFixed(2)).toBe("0.00");
    expect(snapUnremitted.unremittedDeliveryCustody.toFixed(2)).toBe("45000.00");

    const snapPartiallyRefunded = result.get(23)!;
    expect(snapPartiallyRefunded.unremittedDeliveryCustody.toFixed(2)).toBe("45000.00");
  });
});
