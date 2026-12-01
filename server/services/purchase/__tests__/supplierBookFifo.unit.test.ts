import { describe, expect, it } from "vitest";
import {
  buildSupplierBookFifo,
  type BookSource,
  type BookTarget,
} from "../supplierBookSettlement";
import { boundedSupplierUsdDelta } from "../supplierVoucherCurrency";

describe("buildSupplierBookFifo & supplier book settlement pure invariants", () => {
  const laterInvoiceTarget: BookTarget = {
    supplierInvoiceId: 551,
    openingEntryId: null,
    date: "2026-11-30",
    order: 551,
    amount: "4735000.00",
    currencyTotal: "0.00",
    currencyUsed: "0.00",
    total: "4735000.00",
    snapshot: { kind: "SUPPLIER_INVOICE", invoice: { id: 551, version: 1 } },
  };

  it("rejects an unlinked credit when dated before target without on-account flags, and retains/allocates cleanly with on-account flags (Supplier 12 scenario)", () => {
    const strictLegacyReturn: BookSource = {
      entryId: 27788,
      receiptId: null,
      exchangeId: null,
      kind: "CREDIT",
      date: "2026-09-24",
      amount: "718200.00",
      snapshot: { kind: "UNLINKED_RETURN_CREDIT", entryId: 27788 },
    };

    expect(() =>
      buildSupplierBookFifo([laterInvoiceTarget], [strictLegacyReturn]),
    ).toThrow(/تعذر توزيع القيد رقم 27788 بالكامل/);

    // When PAYMENT_IN (+718,200) offsets the legacy return on-account, allowUnallocated retains the credit cleanly
    // while the supplier's 4,735,000 payment voucher settles the 4,735,000 invoice in full.
    const retainedLegacyReturn: BookSource = {
      ...strictLegacyReturn,
      allowUnallocated: true,
    };
    const fullPaymentVoucher: BookSource = {
      entryId: 90001,
      receiptId: 5001,
      exchangeId: null,
      kind: "PAYMENT",
      date: "2026-12-01",
      amount: "4735000.00",
      snapshot: { kind: "VOUCHER_PAYMENT", receipt: { voucherNumber: "PV-1" } },
    };

    const retainedPlan = buildSupplierBookFifo(
      [laterInvoiceTarget],
      [retainedLegacyReturn, fullPaymentVoucher],
    );
    expect(retainedPlan.remaining).toBe("0.00");
    expect(retainedPlan.sources[0]?.entryId).toBe(27788);
    expect(retainedPlan.sources[0]?.allocations).toHaveLength(0);
    expect(retainedPlan.sources[0]?.unallocatedAmount).toBe("718200.00");
    expect(retainedPlan.sources[1]?.entryId).toBe(90001);
    expect(retainedPlan.sources[1]?.allocations).toHaveLength(1);
    expect(retainedPlan.sources[1]?.allocations[0]?.amount).toBe("4735000.00");
    expect(retainedPlan.sources[1]?.unallocatedAmount).toBe("0.00");

    // When no PAYMENT_IN consumed the credit, eligibleThrough lets the verified credit settle the later invoice.
    const eligibleCredit: BookSource = {
      ...strictLegacyReturn,
      eligibleThrough: "2026-12-01",
    };
    const netPaymentVoucher: BookSource = {
      ...fullPaymentVoucher,
      amount: "4016800.00",
    };
    const netPlan = buildSupplierBookFifo(
      [laterInvoiceTarget],
      [eligibleCredit, netPaymentVoucher],
    );
    expect(netPlan.remaining).toBe("0.00");
    expect(netPlan.sources[0]?.allocations[0]?.amount).toBe("718200.00");
    expect(netPlan.sources[1]?.allocations[0]?.amount).toBe("4016800.00");
  });

  it("assigns exact cumulative USD residual on multi-tranche partial settlements without rounding drift", () => {
    const usdTarget: BookTarget = {
      supplierInvoiceId: 77,
      openingEntryId: null,
      date: "2026-10-01",
      order: 77,
      amount: "1000000.00",
      currencyTotal: "666.67",
      currencyUsed: "0.00",
      total: "1000000.00",
      snapshot: { kind: "SUPPLIER_INVOICE", invoice: { id: 77, version: 1 } },
    };

    const p1: BookSource = {
      entryId: 101,
      receiptId: 1,
      exchangeId: null,
      kind: "PAYMENT",
      date: "2026-10-05",
      amount: "333333.33",
      snapshot: { kind: "P1" },
    };
    const p2: BookSource = {
      entryId: 102,
      receiptId: 2,
      exchangeId: null,
      kind: "PAYMENT",
      date: "2026-10-06",
      amount: "333333.33",
      snapshot: { kind: "P2" },
    };
    const p3: BookSource = {
      entryId: 103,
      receiptId: 3,
      exchangeId: null,
      kind: "PAYMENT",
      date: "2026-10-07",
      amount: "333333.34",
      snapshot: { kind: "P3" },
    };

    const plan = buildSupplierBookFifo([usdTarget], [p1, p2, p3]);
    expect(plan.remaining).toBe("0.00");
    const c1 = Number(plan.sources[0]?.allocations[0]?.currencyAmount ?? "0");
    const c2 = Number(plan.sources[1]?.allocations[0]?.currencyAmount ?? "0");
    const c3 = Number(plan.sources[2]?.allocations[0]?.currencyAmount ?? "0");
    expect((c1 + c2 + c3).toFixed(2)).toBe("666.67");
  });

  it("caps applied USD delta cleanly against supplier currentBalanceUsd when multi-rate FX spread exists", () => {
    expect(boundedSupplierUsdDelta("1342.49", "1347.33")).toBe("1342.49");
    expect(boundedSupplierUsdDelta("1500.00", "1347.33")).toBe("1347.33");
    expect(boundedSupplierUsdDelta("0.00", "500.00")).toBe("0.00");
    expect(boundedSupplierUsdDelta("-12.50", "500.00")).toBe("0.00");
  });
});
