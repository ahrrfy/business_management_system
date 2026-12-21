import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSaleAttribution } from "../commissions/attribution";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Wave C2 (PR 7): Accounting, GL Reconciliation, Commissions, Z-Report & Party Rights", () => {
  it("shadowOpening & reportsFinancialService cover all 4 PASS_THROUGH reversal prefixes", () => {
    const shadow = read("server/services/accounting/shadowOpening.ts");
    const fin = read("server/services/reportsFinancialService.ts");
    for (const prefix of [
      "FULFILLMENT_CHARGE_PARTIAL_RETURN:",
      "FULFILLMENT_CHARGE_COURIER_CANCEL:",
      "FULFILLMENT_CHARGE_SHORTFALL_CANCEL:",
      "FULFILLMENT_CHARGE_STORE_CREDIT:",
    ]) {
      expect(shadow).toContain(prefix);
      expect(fin).toContain(prefix);
    }
  });

  it("shadowOpening handles SHIFT_RECOUNT_SV_NEW/REV with entryType guards, pending CD-*, COUNTER_DIFF, guest AR, and legacy pending WO refunds", () => {
    const shadow = read("server/services/accounting/shadowOpening.ts");
    expect(shadow).toContain("SHIFT_RECOUNT_SV_NEW:%");
    expect(shadow).toContain("SHIFT_RECOUNT_SV_REV:%");
    expect(shadow).toContain("receipts.CD.pendingInTransit");
    expect(shadow).toContain("DELIVERY_FEE_%:COUNTER_DIFF:%");
    expect(shadow).toContain("guest.invoices+fulfillmentCharges.unpaid");
    expect(shadow).toContain("i.invoiceStatus");
    expect(shadow).toContain("r.receiptStatus");
    expect(shadow).toContain("r.receiptApprovalStatus");
    expect(shadow).toContain("rc.receiptStatus");
    expect(shadow).toContain("NOT LIKE '%:DEFERRED_APPLY%'");
    expect(shadow).toContain("PAYMENT_IN:COURIER_DELIVERY_UNDO:");
  });

  it("cashVarianceService computes net active shift surplus across recount entries", () => {
    const src = read("server/services/cashVarianceService.ts");
    expect(src).toContain("SHIFT_RECOUNT_SV_NEW:");
    expect(src).toContain("SHIFT_RECOUNT_SV_REV:");
    expect(src).toContain("netSurplus");
  });

  it("reconcileDeliveryAr passes includeFulfillmentCharges and includeExcess in both dryRun and execute", () => {
    const src = read("server/services/delivery/reconcileDeliveryAr.ts");
    const matches = src.match(/includeFulfillmentCharges:\s*true/g) ?? [];
    const excessMatches = src.match(/includeExcess:\s*true/g) ?? [];
    expect(matches.length).toBe(2);
    expect(excessMatches.length).toBe(2);
  });

  it("undoDeliveryConfirmation keeps chk_fc_lifecycle intact, reverses FEE_OFFSET, COUNTER_DIFF, and guards excess refund; chargeDelivery appends :R cycle suffix", () => {
    const undo = read("server/services/delivery/undoDeliveryConfirmation.ts");
    const chargeDelivery = read("server/services/fulfillment/chargeDelivery.ts");
    expect(undo).not.toContain('status: nextChargePaid.gte(money(ch.amount)) ? "COMPLETED" : "APPROVED"');
    expect(undo).toContain("'FEE_REFUNDED', 'FEE_PAID', 'FEE_OFFSET'");
    expect(undo).toContain("DELIVERY_FEE_ACCRUAL_UNDO:COUNTER_DIFF:");
    expect(undo).toContain("FULFILLMENT_COURIER_EXCESS_UNDO:");
    expect(undo).toContain("FC-COURIER-EXCESS:");
    expect(undo).toContain("FULFILLMENT_CHARGE_CUSTODY_UNDO:");
    expect(chargeDelivery).toContain("PAYMENT_IN:COURIER_DELIVERY:${cn.id}${activeCycleSuffix}");
    expect(chargeDelivery).toContain("CN:${cn.id}:COD_COLLECTED${activeCycleSuffix}");
    expect(chargeDelivery).toContain("CN:${cn.id}:SHORTFALL_ASSIGNED${activeCycleSuffix}");
  });

  it("reconcileLegacyExtraCharges provides owner-only non-cash settleLegacyReclassLiability wired via ownerProcedure", () => {
    const svc = read("server/services/delivery/reconcileLegacyExtraCharges.ts");
    const router = read("server/routers/deliveryRouter.ts");
    expect(svc).toContain("export async function settleLegacyReclassLiability");
    expect(svc).toContain("if (!actor.isOwner)");
    expect(svc).toContain("LEGACY_RECLASS_SETTLE:");
    expect(router).toContain("settleLegacyReclassLiability: ownerProcedure");
  });

  it("shiftService & reportsDayCloseService separate DLV-FEE and CN-* payouts from sales/returns and split non-cash summaries", () => {
    const shift = read("server/services/shiftService.ts");
    const dayClose = read("server/services/reportsDayCloseService.ts");
    expect(shift).toContain('startsWith("DLV-FEE-")');
    expect(shift).toContain('startsWith("CN-")');
    expect(shift).toContain("nonCashMethodSummaries");
    expect(dayClose).toContain("NOT LIKE 'DLV-FEE-%'");
    expect(dayClose).toContain("NOT LIKE 'CN-%'");
  });

  it("commissions preserve RECEPTIONIST role in resolveSaleAttribution and exclude CORR-REV/CN-*/extra charges", () => {
    const plan = resolveSaleAttribution({
      branchId: 1,
      cashierUserId: 10,
      attribution: {
        repId: 22,
        role: "RECEPTIONIST",
        mode: "SPLIT",
        splitRatio: "0.70",
      },
      baseAmount: "10000.00",
    });
    const rec = plan.lines.find((l) => l.userId === 22);
    expect(rec?.role).toBe("RECEPTIONIST");

    const base = read("server/services/commissions/base.ts");
    const clawback = read("server/services/commissions/clawbackPosting.ts");
    expect(base).toContain("NOT LIKE 'CN-%'");
    expect(base).toContain("NOT LIKE 'CORR-REV-%'");
    expect(base).toContain("SALE_CORRECTION_REVERSAL:%");
    expect(base).toContain("appliedKind} IN ('INVOICE', 'WORKORDER')");
    expect(clawback).toContain("NOT LIKE 'CN-%'");
    expect(clawback).toContain("NOT LIKE 'CORR-REV-%'");
    expect(clawback).toContain("SALE_CORRECTION_REVERSAL:%");
  });

  it("arAging computes unapplied draft deposit remainders and includes open work order deposits", () => {
    const src = read("server/services/reports/arAging.ts");
    expect(src).toContain("IN ('COLLECTION','APPLICATION','REFUND')");
    expect(src).toContain("workOrders.deposit");
    expect(src).toContain("isNull(workOrders.invoiceId)");
  });

  it("cartReturnOperations releases redeemed coupons on full STORE_CREDIT return", () => {
    const src = read("server/services/returns/cartReturnOperations.ts");
    expect(src).toContain("releaseRedeemedCouponsForFullReturnTx");
  });
});
