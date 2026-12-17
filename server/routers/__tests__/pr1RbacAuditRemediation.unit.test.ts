import { describe, expect, it } from "vitest";
import { redactAuditPayloadForNonCostViewer } from "../auditRouter";
import { sellingStationAllowed } from "../../trpc";
import {
  assertOfficialDocumentAccess,
  type OfficialDocumentSnapshot,
} from "../../services/documentDeliveryService";

describe("PR1 RBAC & Audit Remediation", () => {
  it("sellingStationAllowed permits retail, reception, and print cashiers even when return/void atomic flags are revoked", () => {
    expect(
      sellingStationAllowed({
        role: "cashier",
        permissionsOverride: { sales: "FULL", workorders: "NONE", pos: "NONE" },
      }),
    ).toBe(true);
    expect(
      sellingStationAllowed({
        role: "cashier",
        permissionsOverride: { sales: "NONE", workorders: "FULL", pos: "NONE" },
      }),
    ).toBe(true);
    expect(
      sellingStationAllowed({
        role: "print_operator",
        permissionsOverride: { sales: "NONE", workorders: "NONE", pos: "FULL" },
      }),
    ).toBe(true);
    expect(
      sellingStationAllowed({
        role: "auditor",
        permissionsOverride: null,
      }),
    ).toBe(false);
  });

  it("redactAuditPayloadForNonCostViewer strips nested valuation/cost/margin keys and cost-domain amounts", () => {
    const stocktakePayload = redactAuditPayloadForNonCostViewer(
      {
        reason: "تحديث أساس التقييم",
        netValue: "150000.00",
        changedCount: 2,
        topDeltas: [
          { variantId: 10, oldCost: "1200.00", newCost: "1500.00", delta: "300.00" },
        ],
      },
      { action: "stocktake.refreshOpeningValuationBasis", entityType: "stocktake" },
    ) as Record<string, unknown>;

    expect(stocktakePayload).toEqual({
      reason: "تحديث أساس التقييم",
      changedCount: 2,
    });

    const purchasePayload = redactAuditPayloadForNonCostViewer(
      JSON.stringify({
        supplierId: 7,
        total: "850000.00",
        shippingCost: "25000.00",
        items: 4,
        agreedCurrency: "IQD",
      }),
      { action: "purchase.updateOrder", entityType: "purchaseOrder" },
    );
    expect(JSON.parse(String(purchasePayload))).toEqual({
      supplierId: 7,
      agreedCurrency: "IQD",
    });
  });

  it("assertOfficialDocumentAccess honors shiftType and sourceType on invoice snapshots", () => {
    const baseSnapshot: OfficialDocumentSnapshot = {
      documentId: 101,
      kind: "INVOICE",
      branchId: 1,
      ownerId: 12,
      shiftType: "PRINT_SERVICES",
      sourceType: "POS",
      workOrderOwnerId: null,
      workOrderOwnerIds: [],
      customerId: null,
      customerPhone: "+9647701234567",
      customerConsent: "OPTED_IN",
      pdfData: {
        kind: "INVOICE",
        number: "100101",
        workOrderNumber: null,
        date: new Date("2026-12-17T08:00:00Z"),
        customerName: "زبون",
        customerPhone: "+9647701234567",
        subtotal: "5000.00",
        discountAmount: "0.00",
        taxAmount: "0.00",
        total: "5000.00",
        paidAmount: "5000.00",
        status: "PAID",
        returnedTotal: "0.00",
        paymentMode: "CASH",
        notes: null,
        items: [],
      },
    };

    expect(() =>
      assertOfficialDocumentAccess(baseSnapshot, {
        scopedBranchId: 1,
        scopedOwnerId: 12,
        invoiceScope: "print",
      }),
    ).not.toThrow();

    expect(() =>
      assertOfficialDocumentAccess(
        { ...baseSnapshot, shiftType: "RETAIL" },
        {
          scopedBranchId: 1,
          scopedOwnerId: 12,
          invoiceScope: "print",
        },
      ),
    ).toThrow();
  });
});
