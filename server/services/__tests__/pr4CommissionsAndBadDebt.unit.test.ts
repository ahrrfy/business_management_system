import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  computeEligiblePerInvoiceShares,
  countSplitSuspectInvoices,
  type UserMonthBase,
} from "../commissions/base";
import { buildWorkOrderAttributionPlan } from "../commissions/attribution";
import { evaluateEmployeeCommission, type PlanWithTiers } from "../commissions/engine";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  validatePostingIntent,
} from "../accounting/postingEngine";
import { computeCourierCommission } from "../../../shared/courierCommission";

function makePlan(overrides: Partial<PlanWithTiers> = {}): PlanWithTiers {
  return {
    id: 1,
    name: "خطة تجريبية",
    basis: "NET_SALES",
    tierMode: "AMOUNT_SLAB",
    perInvoiceFixedAmount: new Decimal(0),
    perInvoiceMinNetAmount: new Decimal(0),
    bountyPerWorkOrder: new Decimal(0),
    bountyPerOnlineOrder: new Decimal(0),
    cashierBalancingAllowance: new Decimal(0),
    cashierDisqualificationThreshold: new Decimal(5000),
    tiers: [
      { sort: 0, threshold: new Decimal(0), ratePct: new Decimal(2), fixedBonus: new Decimal(0) },
    ],
    ...overrides,
  };
}

function makeBase(overrides: Partial<UserMonthBase> = {}): UserMonthBase {
  return {
    sales: new Decimal(0),
    returns: new Decimal(0),
    consigDeduction: new Decimal(0),
    consigReturnReversal: new Decimal(0),
    badDebtWriteOffs: new Decimal(0),
    collectedAmount: new Decimal(0),
    collectedRefunds: new Decimal(0),
    ownedCogs: new Decimal(0),
    saleEntryCount: 0,
    returnEntryCount: 0,
    fulfilledOrderCount: 0,
    workOrderCount: 0,
    invoiceShares: [],
    splitSuspectCount: 0,
    ...overrides,
  };
}

describe("PR #4: Commissions Full Lifecycle, Per-Invoice Fixed, Bases & Bad-Debt Write-Off", () => {
  it("computes NET_SALES, COLLECTED, and PROFIT bases distinctly and prevents cross-basis carryIn bleed", () => {
    const base = makeBase({
      sales: new Decimal("1000000"),
      returns: new Decimal("100000"),
      consigDeduction: new Decimal("100000"), // net consig = 150,000 - 50,000
      consigReturnReversal: new Decimal("50000"),
      badDebtWriteOffs: new Decimal("50000"),
      collectedAmount: new Decimal("600000"),
      collectedRefunds: new Decimal("40000"),
      ownedCogs: new Decimal("400000"),
    });

    // NET_SALES = 1,000,000 - 100,000 - (150,000 - 50,000) - 50,000 = 750,000
    const netRes = evaluateEmployeeCommission({
      plan: makePlan({ basis: "NET_SALES" }),
      base,
      carrySnapshot: { carryOut: new Decimal("-50000"), planBasis: "NET_SALES" },
      target: null,
    });
    expect(netRes.effectiveBase.toFixed(2)).toBe("700000.00");
    expect(netRes.totalLineCommission.toFixed(2)).toBe("14000.00");

    // COLLECTED = 600,000 - 40,000 = 560,000 (ignores NET_SALES carryIn and badDebtWriteOffs!)
    const colRes = evaluateEmployeeCommission({
      plan: makePlan({ basis: "COLLECTED" }),
      base,
      carrySnapshot: { carryOut: new Decimal("-50000"), planBasis: "NET_SALES" },
      target: null,
    });
    expect(colRes.carryIn.toFixed(2)).toBe("0.00");
    expect(colRes.effectiveBase.toFixed(2)).toBe("560000.00");
    expect(colRes.totalLineCommission.toFixed(2)).toBe("11200.00");

    // PROFIT = 1,000,000 - 100,000 - 100,000 - 400,000 - 50,000 = 350,000
    const profRes = evaluateEmployeeCommission({
      plan: makePlan({ basis: "PROFIT" }),
      base,
      carrySnapshot: undefined,
      target: null,
    });
    expect(profRes.effectiveBase.toFixed(2)).toBe("350000.00");
    expect(profRes.totalLineCommission.toFixed(2)).toBe("7000.00");
  });

  it("clamps consignment return reversal so it never inflates sales when reversal exceeds accrual", () => {
    const res = evaluateEmployeeCommission({
      plan: makePlan({ basis: "NET_SALES" }),
      base: makeBase({
        sales: new Decimal("500000"),
        consigDeduction: new Decimal("-60000"), // 20,000 accrual - 80,000 cross-month reversal
        consigReturnReversal: new Decimal("80000"),
      }),
      carrySnapshot: undefined,
      target: null,
    });
    expect(res.netConsigDeduction.toFixed(2)).toBe("0.00");
    expect(res.effectiveBase.toFixed(2)).toBe("500000.00");
  });

  it("applies perInvoiceFixedAmount respecting minNetAmount, sharePct, and anti-double-count with bounties", () => {
    const shares = [
      { invoiceId: 1, sourceType: "POS", customerId: 10, invoiceDateMs: 1_000_000, invoiceNetEligible: new Decimal("50000"), sharePct: new Decimal("1.0"), roles: ["CASHIER"] },
      { invoiceId: 2, sourceType: "POS", customerId: 10, invoiceDateMs: 1_120_000, invoiceNetEligible: new Decimal("15000"), sharePct: new Decimal("0.5"), roles: ["FLOOR_REP"] },
      { invoiceId: 3, sourceType: "WORKORDER", customerId: 20, invoiceDateMs: 2_000_000, invoiceNetEligible: new Decimal("80000"), sharePct: new Decimal("0.7"), roles: ["RECEPTIONIST"] },
      { invoiceId: 4, sourceType: "POS", customerId: 30, invoiceDateMs: 3_000_000, invoiceNetEligible: new Decimal("5000"), sharePct: new Decimal("1.0"), roles: ["CASHIER"] },
    ];

    const stats = computeEligiblePerInvoiceShares({
      invoiceShares: shares,
      minNetAmount: new Decimal("10000"),
      hasWorkOrderBounty: true,
      hasOnlineOrderBounty: false,
    });
    // Inv 1 (1.0) + Inv 2 (0.5) = 1.5; Inv 3 skipped (WORKORDER bounty active); Inv 4 skipped (< 10,000)
    expect(stats.eligibleInvoiceCount).toBe(2);
    expect(stats.eligibleShareCount.toFixed(4)).toBe("1.5000");

    // Inv 1 & Inv 2 share customerId=10 within 2 minutes -> 1 split suspect
    expect(countSplitSuspectInvoices(shares)).toBe(1);
  });

  it("splits work order attribution cleanly between RECEPTIONIST and TECHNICIAN", () => {
    const splitPlan = buildWorkOrderAttributionPlan({
      branchId: 1,
      receptionistUserId: 11,
      technicianUserId: 22,
      workOrderTechnicianPct: "30.00",
      baseAmount: "100000.00",
    });
    expect(splitPlan.attributionMode).toBe("SPLIT");
    expect(splitPlan.lines).toHaveLength(2);
    expect(splitPlan.lines.find((l) => l.role === "RECEPTIONIST")?.creditedBaseAmount).toBe("70000.00");
    expect(splitPlan.lines.find((l) => l.role === "TECHNICIAN")?.creditedBaseAmount).toBe("30000.00");

    // Same user or 0% -> DIRECT 100% RECEPTIONIST
    const directPlan = buildWorkOrderAttributionPlan({
      branchId: 1,
      receptionistUserId: 11,
      technicianUserId: 11,
      workOrderTechnicianPct: "30.00",
      baseAmount: "100000.00",
    });
    expect(directPlan.attributionMode).toBe("DIRECT");
    expect(directPlan.lines).toHaveLength(1);
    expect(directPlan.lines[0]?.sharePct).toBe("1.0000");
  });

  it("validates balanced ADJUST_AR_BAD_DEBT_WRITEOFF and REVERSAL posting intents on LOSSES / AR", () => {
    const intent = createPostingIntent("ADJUST_AR_BAD_DEBT_WRITEOFF", "ADJUST", [
      debitLine("LOSSES", "75000.00"),
      creditLine("AR", "75000.00"),
    ]);
    expect(() => validatePostingIntent(intent)).not.toThrow();

    const revIntent = createPostingIntent(
      "ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL",
      "ADJUST",
      [debitLine("AR", "75000.00"), creditLine("LOSSES", "75000.00")],
      {
        roleDebits: { AR: "75000.00" },
        roleCredits: { LOSSES: "75000.00" },
      },
    );
    expect(() => validatePostingIntent(revIntent)).not.toThrow();
  });

  it("filters courier commission rules by branchId and effective date window deterministically", () => {
    const rules = [
      { id: 1, partyId: 5, branchId: null, ruleType: "FLAT_PER_DELIVERY", flatAmount: "3000.00", percentValue: null, isActive: true, effectiveFrom: "2026-01-01", effectiveTo: null },
      { id: 2, partyId: 5, branchId: 2, ruleType: "FLAT_PER_DELIVERY", flatAmount: "4000.00", percentValue: null, isActive: true, effectiveFrom: "2026-06-01", effectiveTo: "2026-08-31" },
      { id: 3, partyId: 5, branchId: 2, ruleType: "FLAT_PER_DELIVERY", flatAmount: "4500.00", percentValue: null, isActive: true, effectiveFrom: "2026-09-01", effectiveTo: null },
    ];
    expect(computeCourierCommission(rules, { branchId: 2, deliveryDate: "2026-07-15" })?.ruleId).toBe(2);
    expect(computeCourierCommission(rules, { branchId: 2, deliveryDate: "2026-10-01" })?.ruleId).toBe(3);
    expect(computeCourierCommission(rules, { branchId: 9, deliveryDate: "2026-10-01" })?.ruleId).toBe(1);
  });
});
