import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { operationalCapsSchema, resolveOperationalCaps } from "../atomicPermissions";
import {
  allocateCombinedPaymentLegs,
  allocateCombinedUpfrontSplit,
  allocateProportionally,
  resolvePrintedExtraChargesTotals,
} from "../checkoutCharges";

const METHOD_AR: Record<string, string> = {
  CASH: "نقدي",
  CARD: "بطاقة",
  TRANSFER: "تحويل",
  WALLET: "محفظة",
};
const fmtMethod = (m: string) => METHOD_AR[m] ?? m;

describe("delegated SERVICE cap", () => {
  it.each(["admin", "manager", "cashier", "retail_cashier", "print_cashier", "reception_clerk"])(
    "%s defaults to unlimited (null) unless explicitly capped",
    (role) => {
      expect(resolveOperationalCaps(role).maxServiceChargeAmountIqd).toBeNull();
    },
  );
  it.each(["user", "auditor", "warehouse", "courier", "purchasing", "print_operator"])(
    "%s stays fail-closed (0.00) by default",
    (role) => {
      expect(resolveOperationalCaps(role).maxServiceChargeAmountIqd).toBe("0.00");
    },
  );
  it("uses current user override before role cap and never converts null to unlimited", () => {
    expect(
      resolveOperationalCaps(
        "cashier",
        { maxServiceChargeAmountIqd: "5000" },
        { maxServiceChargeAmountIqd: "3000" },
      ).maxServiceChargeAmountIqd,
    ).toBe("3000");
    expect(
      resolveOperationalCaps(
        "cashier",
        { maxServiceChargeAmountIqd: "5000" },
        { maxServiceChargeAmountIqd: null },
      ).maxServiceChargeAmountIqd,
    ).toBeNull();
    expect(
      resolveOperationalCaps(
        "custom",
        { maxServiceChargeAmountIqd: "5000" },
        null,
        "cashier",
      ).maxServiceChargeAmountIqd,
    ).toBe("5000");
  });
  it("validates exact money precision", () => {
    expect(operationalCapsSchema.safeParse({ maxServiceChargeAmountIqd: "0" }).success).toBe(true);
    expect(
      operationalCapsSchema.safeParse({ maxServiceChargeAmountIqd: "3000.01" }).success,
    ).toBe(true);
    expect(
      operationalCapsSchema.safeParse({ maxServiceChargeAmountIqd: "3000.001" }).success,
    ).toBe(false);
    expect(operationalCapsSchema.safeParse({ maxServiceChargeAmountIqd: "-1" }).success).toBe(
      false,
    );
  });
});

describe("allocateProportionally", () => {
  it("splits exact ratios cleanly and pins 0.01 IQD remainders deterministically", () => {
    expect(allocateProportionally("100.00", ["1.00", "2.00"])).toEqual(["33.33", "66.67"]);
    expect(allocateProportionally("0.01", ["100.00", "100.00"])).toEqual(["0.01", "0.00"]);
    expect(allocateProportionally("89999.99", ["45000.00", "45000.00"])).toEqual([
      "45000.00",
      "44999.99",
    ]);
    expect(allocateProportionally("50.00", ["0.01", "100.00"])).toEqual(["0.00", "50.00"]);
  });

  it("handles zero targets, zero weights, and exact full totals", () => {
    expect(allocateProportionally("0", ["45000", "45000"])).toEqual(["0.00", "0.00"]);
    expect(allocateProportionally("1000", ["0", "0"])).toEqual(["0.00", "0.00"]);
    expect(allocateProportionally("1000", ["0", "500", "500"])).toEqual([
      "0.00",
      "500.00",
      "500.00",
    ]);
    expect(allocateProportionally("90000", ["45000", "45000"])).toEqual([
      "45000.00",
      "45000.00",
    ]);
    expect(allocateProportionally("1000", [])).toEqual([]);
  });

  it("maintains exact sum and weight upper bound across odd IQD amounts", () => {
    const weights = ["12345.67", "23456.78", "34567.89"];
    const target = "40000.01";
    const shares = allocateProportionally(target, weights);
    const sum = shares.reduce((acc, s) => acc.plus(s), new Decimal(0));
    expect(sum.toFixed(2)).toBe(target);
    shares.forEach((share, idx) => {
      expect(new Decimal(share).gte(0)).toBe(true);
      expect(new Decimal(share).lte(weights[idx]!)).toBe(true);
    });
  });
});

describe("allocateCombinedUpfrontSplit", () => {
  it("zero upfront on COD/credit yields 0.00 goods and 0.00 extra with full remaining", () => {
    const res = allocateCombinedUpfrontSplit({
      goodsDue: "45000",
      extraTotal: "45000",
      paidNow: "0",
    });
    expect(res).toEqual({
      goodsDue: "45000.00",
      extraTotal: "45000.00",
      combinedTotal: "90000.00",
      paidNow: "0.00",
      appliedTotal: "0.00",
      changeAmount: "0.00",
      upfrontGoods: "0.00",
      upfrontExtra: "0.00",
      remainingGoods: "45000.00",
      remainingExtra: "45000.00",
      remainingTotal: "90000.00",
      mode: "ZERO_UPFRONT",
    });
  });

  it("full upfront and cash overpayment computes exact change without touching extraTotal", () => {
    const res = allocateCombinedUpfrontSplit({
      goodsDue: "45000",
      extraTotal: "45000",
      paidNow: "100000",
    });
    expect(res).toEqual({
      goodsDue: "45000.00",
      extraTotal: "45000.00",
      combinedTotal: "90000.00",
      paidNow: "100000.00",
      appliedTotal: "90000.00",
      changeAmount: "10000.00",
      upfrontGoods: "45000.00",
      upfrontExtra: "45000.00",
      remainingGoods: "0.00",
      remainingExtra: "0.00",
      remainingTotal: "0.00",
      mode: "FULL_UPFRONT",
    });
  });

  it("partial upfront splits proportionally to 0.01 IQD with exact remainder conservation", () => {
    const sym = allocateCombinedUpfrontSplit({
      goodsDue: "45000",
      extraTotal: "45000",
      paidNow: "30000",
    });
    expect(sym.mode).toBe("PARTIAL_UPFRONT");
    expect(sym.upfrontGoods).toBe("15000.00");
    expect(sym.upfrontExtra).toBe("15000.00");
    expect(sym.remainingGoods).toBe("30000.00");
    expect(sym.remainingExtra).toBe("30000.00");
    expect(sym.remainingTotal).toBe("60000.00");

    const odd = allocateCombinedUpfrontSplit({
      goodsDue: "10000.00",
      extraTotal: "20000.00",
      paidNow: "10000.00",
    });
    expect(odd.mode).toBe("PARTIAL_UPFRONT");
    expect(odd.upfrontGoods).toBe("3333.33");
    expect(odd.upfrontExtra).toBe("6666.67");
    expect(new Decimal(odd.upfrontGoods).plus(odd.upfrontExtra).toFixed(2)).toBe("10000.00");
    expect(odd.remainingGoods).toBe("6666.67");
    expect(odd.remainingExtra).toBe("13333.33");
    expect(new Decimal(odd.remainingGoods).plus(odd.remainingExtra).toFixed(2)).toBe("20000.00");
  });

  it("handles goodsDue=0 (charge-only) and extraTotal=0 cleanly", () => {
    const chargeOnly = allocateCombinedUpfrontSplit({
      goodsDue: "0",
      extraTotal: "3000",
      paidNow: "1000",
    });
    expect(chargeOnly.upfrontGoods).toBe("0.00");
    expect(chargeOnly.upfrontExtra).toBe("1000.00");
    expect(chargeOnly.remainingExtra).toBe("2000.00");

    const goodsOnly = allocateCombinedUpfrontSplit({
      goodsDue: "10000",
      extraTotal: "0",
      paidNow: "4000",
    });
    expect(goodsOnly.upfrontGoods).toBe("4000.00");
    expect(goodsOnly.upfrontExtra).toBe("0.00");
    expect(goodsOnly.remainingGoods).toBe("6000.00");
  });
});

describe("allocateCombinedPaymentLegs", () => {
  it("emits no legs and no chargePayments on zero upfront (no synthetic 0.00 CASH leg)", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "45000",
      extraTotal: "45000",
      legs: [{ method: "CASH", amount: "0" }],
    });
    expect(res.split.mode).toBe("ZERO_UPFRONT");
    expect(res.goodsLegs).toEqual([]);
    expect(res.chargePayments).toEqual([]);
    expect(res.allocations).toEqual([]);
  });

  it("allocates partial multi-tender proportionally across legs while keeping leg totals intact for external proof", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "45000",
      extraTotal: "45000",
      legs: [
        { method: "CASH", amount: "30000" },
        {
          method: "CARD",
          amount: "20000",
          externalPaymentAttemptId: 88,
          externalPaymentDeviceId: "TERM-1",
        },
      ],
    });
    expect(res.split.mode).toBe("PARTIAL_UPFRONT");
    expect(res.split.upfrontGoods).toBe("25000.00");
    expect(res.split.upfrontExtra).toBe("25000.00");
    expect(res.goodsLegs).toEqual([
      { method: "CASH", amount: "15000.00", paymentIndex: 0 },
      {
        method: "CARD",
        amount: "10000.00",
        externalPaymentAttemptId: 88,
        externalPaymentDeviceId: "TERM-1",
        paymentIndex: 1,
      },
    ]);
    expect(res.chargePayments).toEqual([
      { paymentIndex: 0, amount: "15000.00" },
      { paymentIndex: 1, amount: "10000.00" },
    ]);
    // Proof check: goodsAmount + chargeAmount === original leg amount on every leg
    for (const alloc of res.allocations) {
      expect(new Decimal(alloc.goodsAmount).plus(alloc.chargeAmount).toFixed(2)).toBe(
        alloc.totalAmount,
      );
    }
  });

  it("keeps cash overpayment change in CASH goodsLegs while allocations keep net applied goodsAmount", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "10000",
      extraTotal: "3000",
      legs: [
        { method: "CARD", amount: "6000", externalPaymentAttemptId: 91 },
        { method: "CASH", amount: "9000" },
      ],
    });
    expect(res.split.mode).toBe("FULL_UPFRONT");
    expect(res.split.changeAmount).toBe("2000.00");
    // Applied amounts are CARD=6000, CASH=7000 -> extra 3000 split proportionally over [6000, 7000]
    expect(res.chargePayments).toEqual([
      { paymentIndex: 0, amount: "1384.62" },
      { paymentIndex: 1, amount: "1615.38" },
    ]);
    expect(res.allocations.map((a) => a.goodsAmount)).toEqual(["4615.38", "5384.62"]);
    expect(
      res.allocations.reduce((sum, a) => sum.plus(a.goodsAmount), new Decimal(0)).toFixed(2),
    ).toBe(res.split.upfrontGoods);
    expect(res.goodsLegs.map((l) => l.amount)).toEqual(["4615.38", "7384.62"]);
    expect(new Decimal(res.goodsLegs[0]!.amount).plus("1384.62").toFixed(2)).toBe("6000.00");
    expect(new Decimal(res.goodsLegs[1]!.amount).plus("1615.38").toFixed(2)).toBe("9000.00");
  });

  it("Challenger #4 regression: multi-leg overpayment (CARD 15000 + CASH 80000 on 45000+45000) keeps allocations.goodsAmount === 45000, CASH goodsLegs preserves change, and changeAmount === 5000", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "45000",
      extraTotal: "45000",
      legs: [
        { method: "CARD", amount: "15000" },
        { method: "CASH", amount: "80000" },
      ],
    });
    expect(res.split.changeAmount).toBe("5000.00");
    expect(res.split.upfrontGoods).toBe("45000.00");
    expect(res.split.upfrontExtra).toBe("45000.00");
    expect(res.allocations.map((a) => a.goodsAmount)).toEqual(["7500.00", "37500.00"]);
    expect(
      res.allocations.reduce((sum, a) => sum.plus(a.goodsAmount), new Decimal(0)).toFixed(2),
    ).toBe("45000.00");
    expect(res.goodsLegs.map((l) => l.amount)).toEqual(["7500.00", "42500.00"]);
    expect(res.chargePayments).toEqual([
      { paymentIndex: 0, amount: "7500.00" },
      { paymentIndex: 1, amount: "37500.00" },
    ]);
    expect(
      res.chargePayments.reduce((sum, c) => sum.plus(c.amount), new Decimal(0)).toFixed(2),
    ).toBe("45000.00");
    expect(res.allocations.map((a) => a.totalAmount)).toEqual(["15000.00", "75000.00"]);
  });

  it("Codex P2 regression: CASH 10000 + CASH 10000 on goods=10000, extra=0 preserves positive goodsLegs [10000.00, 10000.00] and changeAmount=10000.00", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "10000",
      extraTotal: "0",
      legs: [
        { method: "CASH", amount: "10000" },
        { method: "CASH", amount: "10000" },
      ],
    });
    expect(res.split.changeAmount).toBe("10000.00");
    expect(res.split.upfrontGoods).toBe("10000.00");
    expect(res.goodsLegs.map((l) => l.amount)).toEqual(["10000.00", "10000.00"]);
    expect(res.allocations.map((a) => a.goodsAmount)).toEqual(["10000.00", "0.00"]);
    expect(res.chargePayments).toEqual([]);
  });

  it("Codex P2 regression: CARD 10000 + CASH 10000 on goods=10000, extra=5000 keeps goods+charge === leg.amount and change=5000.00", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "10000",
      extraTotal: "5000",
      legs: [
        { method: "CARD", amount: "10000", externalPaymentAttemptId: 101 },
        { method: "CASH", amount: "10000" },
      ],
    });
    expect(res.split.changeAmount).toBe("5000.00");
    expect(res.split.upfrontGoods).toBe("10000.00");
    expect(res.split.upfrontExtra).toBe("5000.00");
    expect(res.goodsLegs.map((l) => l.amount)).toEqual(["6666.67", "8333.33"]);
    expect(res.chargePayments).toEqual([
      { paymentIndex: 0, amount: "3333.33" },
      { paymentIndex: 1, amount: "1666.67" },
    ]);
    expect(res.allocations.map((a) => a.goodsAmount)).toEqual(["6666.67", "3333.33"]);
    expect(new Decimal(res.goodsLegs[0]!.amount).plus("3333.33").toFixed(2)).toBe("10000.00");
    expect(new Decimal(res.goodsLegs[1]!.amount).plus("1666.67").toFixed(2)).toBe("10000.00");
  });

  it("filters out zero-amount legs before indexing so chargePayments indices match goodsLegs", () => {
    const res = allocateCombinedPaymentLegs({
      goodsDue: "10000",
      extraTotal: "5000",
      legs: [
        { method: "CASH", amount: "0" },
        { method: "CARD", amount: "15000", externalPaymentAttemptId: 7 },
      ],
    });
    expect(res.goodsLegs).toHaveLength(1);
    expect(res.goodsLegs[0]).toMatchObject({
      method: "CARD",
      amount: "10000.00",
      paymentIndex: 0,
      externalPaymentAttemptId: 7,
    });
    expect(res.chargePayments).toEqual([{ paymentIndex: 0, amount: "5000.00" }]);
  });
});

describe("resolvePrintedExtraChargesTotals — unified COD, partial, credit & strict paid priority", () => {
  it("handles absent extraCharges cleanly across COD, CREDIT, and dead invoices", () => {
    const codPlain = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "COD",
      paymentMethod: "دفع عند الاستلام (COD)",
      extraCharges: null,
    });
    expect(codPlain).toEqual({
      hasExtraCharges: false,
      extraTotal: "0.00",
      extraRefunded: "0.00",
      extraPaid: "0.00",
      extraUnpaid: "0.00",
      combinedTotal: "45000.00",
      combinedCurrentTotal: "45000.00",
      combinedPaid: "0.00",
      combinedRemaining: "45000.00",
      combinedCourierDue: "45000.00",
      combinedPaymentMethod: "دفع عند الاستلام (COD)",
      combinedPaymentLegs: null,
    });

    const creditPlain = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "CREDIT",
      collectCreditOnDelivery: false,
      extraCharges: null,
    });
    expect(creditPlain.combinedRemaining).toBe("45000.00");
    expect(creditPlain.combinedCourierDue).toBe("0.00");

    const deadPlain = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      isDead: true,
      extraCharges: null,
    });
    expect(deadPlain.combinedCurrentTotal).toBe("0.00");
    expect(deadPlain.combinedRemaining).toBe("0.00");
    expect(deadPlain.combinedCourierDue).toBe("0.00");
  });

  it("zero-upfront COD (#124377 invariant): extraPaid=0, extraUnpaid=45000, combinedCourierDue=90000, no نقدي (للأجور)", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "COD",
      paymentMethod: "دفع عند الاستلام (COD)",
      extraCharges: {
        total: "45000.00",
        paidAmount: "0.00",
        unpaidAmount: "45000.00",
        lines: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
        payments: [],
      },
      formatMethod: fmtMethod,
    });
    expect(res.extraTotal).toBe("45000.00");
    expect(res.extraPaid).toBe("0.00");
    expect(res.extraUnpaid).toBe("45000.00");
    expect(res.combinedTotal).toBe("90000.00");
    expect(res.combinedCurrentTotal).toBe("90000.00");
    expect(res.combinedPaid).toBe("0.00");
    expect(res.combinedRemaining).toBe("90000.00");
    expect(res.combinedCourierDue).toBe("90000.00");
    expect(res.combinedPaymentMethod).toBe("دفع عند الاستلام (COD)");
    expect(res.combinedPaymentMethod).not.toContain("لل" + "أجور");
    expect(res.combinedPaymentLegs).toBeNull();
  });

  it("enforces strict 3-tier priority for extraPaid (paidAmount > payments > legacy fallback)", () => {
    // 1) Explicit paidAmount wins even if payments array differs or is empty
    const explicitPaid = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "15000",
      paymentMode: "COD",
      paymentMethod: "نقدي",
      extraCharges: {
        total: "45000.00",
        paidAmount: "15000.00",
        lines: [{ description: "سحب ورق", amount: "45000.00" }],
        payments: [],
      },
      formatMethod: fmtMethod,
    });
    expect(explicitPaid.extraPaid).toBe("15000.00");
    expect(explicitPaid.extraUnpaid).toBe("30000.00");
    expect(explicitPaid.combinedPaid).toBe("30000.00");
    expect(explicitPaid.combinedRemaining).toBe("60000.00");
    expect(explicitPaid.combinedCourierDue).toBe("60000.00");

    // 2) Explicit payments: [] with paidAmount undefined resolves extraPaid to 0.00 (NOT legacy fallback)
    const explicitEmptyPayments = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "COD",
      paymentMethod: "دفع عند الاستلام (COD)",
      extraCharges: {
        total: "45000.00",
        lines: [{ description: "سحب ورق", amount: "45000.00" }],
        payments: [],
      },
    });
    expect(explicitEmptyPayments.extraPaid).toBe("0.00");
    expect(explicitEmptyPayments.extraUnpaid).toBe("45000.00");
    expect(explicitEmptyPayments.combinedPaid).toBe("0.00");
    expect(explicitEmptyPayments.combinedRemaining).toBe("90000.00");

    // 2b) Explicit paidAmount: "0.00" ignores stale payments and keeps workingLegs clean
    const paidZeroOverrides = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "5000",
      paymentMode: "COD",
      paymentMethod: "نقدي",
      paymentLegs: [{ method: "نقدي", amount: "5000.00" }],
      extraCharges: {
        total: "3000.00",
        paidAmount: "0.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CASH", amount: "3000.00", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(paidZeroOverrides.extraPaid).toBe("0.00");
    expect(paidZeroOverrides.extraUnpaid).toBe("3000.00");
    expect(paidZeroOverrides.combinedPaid).toBe("5000.00");
    expect(paidZeroOverrides.combinedRemaining).toBe("8000.00");
    expect(paidZeroOverrides.combinedPaymentMethod).toBe("نقدي");

    // 3) Legacy fallback ONLY when BOTH paidAmount === undefined && payments === undefined
    const legacy = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "10000",
      paymentMethod: "نقدي",
      extraCharges: {
        total: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
      },
    });
    expect(legacy.extraPaid).toBe("3000.00");
    expect(legacy.extraUnpaid).toBe("0.00");
    expect(legacy.combinedPaid).toBe("13000.00");
    expect(legacy.combinedRemaining).toBe("0.00");
  });

  it("never injects (للأجور) on partial/full same-method or goods-unpaid extra-paid invoices", () => {
    // Partial upfront cash on COD (both goods and extra partially paid via CASH)
    const partialCash = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "22500",
      paymentMode: "COD",
      paymentMethod: "نقدي",
      paymentLegs: [{ method: "نقدي", amount: "22500.00" }],
      extraCharges: {
        total: "45000.00",
        paidAmount: "22500.00",
        lines: [{ description: "سحب ورق", amount: "45000.00" }],
        payments: [{ method: "CASH", amount: "22500.00", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(partialCash.combinedPaid).toBe("45000.00");
    expect(partialCash.combinedRemaining).toBe("45000.00");
    expect(partialCash.combinedCourierDue).toBe("45000.00");
    expect(partialCash.combinedPaymentMethod).toBe("نقدي");
    expect(partialCash.combinedPaymentMethod).not.toContain("لل" + "أجور");

    // Raw paymentMethod "CASH" matches formatted "نقدي" without duplicating
    const rawCashMatch = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "10000",
      paymentMethod: "CASH",
      extraCharges: {
        total: "3000.00",
        paidAmount: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CASH", amount: "3000.00", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(rawCashMatch.combinedPaymentMethod).toBe("نقدي");

    // Separate upfront extra charge on CARD + CREDIT goods (no (للأجور))
    const extraCardCredit = resolvePrintedExtraChargesTotals({
      goodsTotal: "20000",
      goodsPaid: "0",
      paymentMode: "CREDIT",
      collectCreditOnDelivery: false,
      paymentMethod: null,
      extraCharges: {
        total: "3000.00",
        paidAmount: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CARD", amount: "3000.00", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(extraCardCredit.combinedPaymentMethod).toBe("بطاقة · آجل");
    expect(extraCardCredit.combinedPaymentMethod).not.toContain("لل" + "أجور");
    expect(extraCardCredit.combinedRemaining).toBe("20000.00");
    expect(extraCardCredit.combinedCourierDue).toBe("0.00");

    // Same with COD
    const extraCardCod = resolvePrintedExtraChargesTotals({
      goodsTotal: "20000",
      goodsPaid: "0",
      paymentMode: "COD",
      paymentMethod: "دفع عند الاستلام (COD)",
      extraCharges: {
        total: "3000.00",
        paidAmount: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CARD", amount: "3000.00", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(extraCardCod.combinedPaymentMethod).toBe("بطاقة · دفع عند الاستلام (COD)");
    expect(extraCardCod.combinedPaymentMethod).not.toContain("لل" + "أجور");
    expect(extraCardCod.combinedCourierDue).toBe("20000.00");
  });

  it("handles CREDIT with collectCreditOnDelivery=true and partial refund/dead status properly", () => {
    const creditCod = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "CREDIT",
      collectCreditOnDelivery: true,
      paymentMethod: "آجل",
      extraCharges: {
        total: "5000.00",
        paidAmount: "0.00",
        lines: [{ description: "تغليف", amount: "5000.00" }],
        payments: [],
      },
    });
    expect(creditCod.combinedRemaining).toBe("50000.00");
    expect(creditCod.combinedCourierDue).toBe("50000.00");

    const deadWithUnpaidExtra = resolvePrintedExtraChargesTotals({
      goodsTotal: "45000",
      goodsPaid: "0",
      paymentMode: "COD",
      isDead: true,
      extraCharges: {
        total: "5000.00",
        paidAmount: "0.00",
        lines: [{ description: "تغليف", amount: "5000.00" }],
        payments: [],
      },
    });
    expect(deadWithUnpaidExtra.combinedTotal).toBe("50000.00");
    expect(deadWithUnpaidExtra.combinedCurrentTotal).toBe("0.00");
    expect(deadWithUnpaidExtra.extraUnpaid).toBe("0.00");
    expect(deadWithUnpaidExtra.combinedRemaining).toBe("0.00");
    expect(deadWithUnpaidExtra.combinedCourierDue).toBe("0.00");
  });
});
