import { describe, expect, it } from "vitest";
import {
  COD_TRANSIT_GRACE_DAYS,
  classifyInTransitCodExposure,
} from "../delivery/inTransitCodExposure";
import { computeMissingDeliveryArCredit } from "../delivery/reconcileDeliveryAr";
import { buildCashVariancePostingPlan } from "../cashVarianceService";
import { resolveCashVarianceCounterAccountRole } from "@shared/cashVariance";
import { purchaseOrderControlTrigger } from "@shared/approvalTriggers";
import { PURCHASE_ORDER_STATUSES } from "@shared/nextAction";

describe("PR #5 — Delivery-to-AR & Cross-Module Dead-Ends", () => {
  it("E3/R2-10: classifies fresh (<=7d) vs overdue (>7d) in-transit COD and caps by LEAST(invRemaining, codPending)", () => {
    expect(COD_TRANSIT_GRACE_DAYS).toBe(7);
    const map = classifyInTransitCodExposure([
      // طازج (3 أيام): متبقي الفاتورة 100,000 والـ COD 100,000
      { customerId: 10, invRemaining: "100000", codPending: "100000", ageDays: 3 },
      // متأخر (10 أيام): متبقي الفاتورة 50,000 والـ COD 80,000 -> يُسقَّف بـ 50,000
      { customerId: 10, invRemaining: "50000", codPending: "80000", ageDays: 10 },
      // فاتورة آجل بلا COD (codPending = 0) -> لا تُعفى إطلاقاً
      { customerId: 20, invRemaining: "75000", codPending: "0", ageDays: 1 },
    ]);

    const c10 = map.get(10)!;
    expect(c10.freshInTransitCod).toBe("100000.00");
    expect(c10.overdueInTransitCod).toBe("50000.00");
    expect(c10.totalInTransitCod).toBe("150000.00");
    expect(c10.activeConsignmentCount).toBe(2);
    expect(c10.overdueConsignmentCount).toBe(1);
    expect(map.has(20)).toBe(false);
  });

  it("E3: computes missing historical delivery AR credit safely without over-crediting", () => {
    const missing = computeMissingDeliveryArCredit({
      codAmount: "120000",
      counterSettledAmount: "20000",
      collectedAmount: "100000",
      ledgerCollectedOrShortfall: "100000",
      alreadyCreditedAr: "40000",
      invoiceRemaining: "70000",
    });
    // صافي COD = 100,000؛ المحصّل = 100,000؛ المُقَيَّد سابقاً = 40,000 -> الناقص = 60,000 (أقل من متبقي الفاتورة 70,000)
    expect(missing.toFixed(2)).toBe("60000.00");

    // لا يُقَيَّد أكثر من متبقي الفاتورة الفعلي
    const capped = computeMissingDeliveryArCredit({
      codAmount: "100000",
      counterSettledAmount: "0",
      collectedAmount: "100000",
      ledgerCollectedOrShortfall: "100000",
      alreadyCreditedAr: "0",
      invoiceRemaining: "35000",
    });
    expect(capped.toFixed(2)).toBe("35000.00");
  });

  it("T1: builds balanced CASH_CUSTODY_SHORTAGE_LOSS posting plan (Dr TREASURY_CASH + Dr LOSSES / Cr CASH_IN_TRANSIT)", () => {
    expect(
      resolveCashVarianceCounterAccountRole("CUSTODY", "SHORTAGE", "EMPLOYEE_LIABILITY"),
    ).toBe("EMPLOYEE_ADVANCES");
    expect(
      resolveCashVarianceCounterAccountRole("CUSTODY", "SHORTAGE", "OWNER_APPROVED_LOSS"),
    ).toBe("LOSSES");

    const plan = buildCashVariancePostingPlan({
      sourceType: "CUSTODY",
      expectedAmount: "500000.00",
      actualAmount: "485000.00",
      settlementMode: "OWNER_APPROVED_LOSS",
    });
    expect(plan.postingProfile).toBe("CASH_CUSTODY_SHORTAGE_LOSS");
    expect(plan.counterAccountRole).toBe("LOSSES");
    expect(plan.adjustmentAmount).toBe("15000.00");
    expect(plan.sourceComponents.roleDebits).toEqual({
      TREASURY_CASH: "485000.00",
      LOSSES: "15000.00",
    });
    expect(plan.sourceComponents.roleCredits).toEqual({
      CASH_IN_TRANSIT: "500000.00",
    });
  });

  it("I1: registers SHORT_CLOSED status and ERASE_EFFECT approval trigger for SHORT_CLOSE", () => {
    expect(PURCHASE_ORDER_STATUSES).toContain("SHORT_CLOSED");
    expect(purchaseOrderControlTrigger("SHORT_CLOSE", true)).toBe("ERASE_EFFECT");
    expect(purchaseOrderControlTrigger("SHORT_CLOSE", false)).toBeNull();
  });
});
