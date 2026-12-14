import { describe, expect, it } from "vitest";
import {
  formatCashContainerLabelAr,
  formatPaymentMethodLabelAr,
  summarizeTenderLegs,
} from "../tenderBreakdown";

describe("shared/tenderBreakdown", () => {
  it("summarizes single CASH, single CARD, and SPLIT CASH+CARD deterministically using decimal.js", () => {
    const cashOnly = summarizeTenderLegs([
      { method: "CASH", amount: "45000", cashBucket: "DRAWER", shiftId: 1909 },
    ]);
    expect(cashOnly.effectiveMethod).toBe("CASH");
    expect(cashOnly.isSplit).toBe(false);
    expect(cashOnly.cashTotal).toBe("45000.00");
    expect(cashOnly.cardTotal).toBe("0.00");
    expect(cashOnly.compactSummaryAr).toBe("نقدي 45,000");

    const cardOnly = summarizeTenderLegs([
      { method: "CARD", amount: "50000", reference: "MC-7788" },
    ]);
    expect(cardOnly.effectiveMethod).toBe("CARD");
    expect(cardOnly.isSplit).toBe(false);
    expect(cardOnly.cardTotal).toBe("50000.00");
    expect(cardOnly.cardReferences).toEqual(["MC-7788"]);
    expect(cardOnly.compactSummaryAr).toBe("بطاقة 50,000 (#MC-7788)");

    const split = summarizeTenderLegs([
      { method: "CASH", amount: "20000.50", cashBucket: "DRAWER", shiftId: 1909 },
      { method: "CARD", amount: "29999.50", reference: "POS-991" },
    ]);
    expect(split.effectiveMethod).toBe("MIXED");
    expect(split.isSplit).toBe(true);
    expect(split.cashTotal).toBe("20000.50");
    expect(split.cardTotal).toBe("29999.50");
    expect(split.grandTotal).toBe("50000.00");
    expect(split.compactSummaryAr).toBe("نقدي 20,000.50 + بطاقة 29,999.50 (#POS-991)");
  });

  it("formats Arabic cash container and payment method labels cleanly with zero raw English enums", () => {
    expect(formatCashContainerLabelAr({ cashBucket: "TREASURY" })).toBe("خزينة الفرع");
    expect(
      formatCashContainerLabelAr({
        cashBucket: "DRAWER",
        shiftId: 1909,
        shiftUserName: "هبه محمد",
      }),
    ).toBe("درج وردية #1909 (هبه محمد)");
    expect(formatCashContainerLabelAr({ cashBucket: "DRAWER" })).toBe("درج الوردية");
    expect(formatCashContainerLabelAr({ cashBucket: null })).toBeNull();

    expect(formatPaymentMethodLabelAr("CASH")).toBe("نقدي");
    expect(formatPaymentMethodLabelAr("CARD")).toBe("بطاقة");
    expect(formatPaymentMethodLabelAr("MIXED")).toBe("مقسّم (نقدي + بطاقة)");
  });
});
