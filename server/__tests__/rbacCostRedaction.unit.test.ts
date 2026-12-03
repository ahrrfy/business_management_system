import { describe, expect, it } from "vitest";
import {
  assertCostAuthorized,
  assertOperationAuthorized,
  canSeeCostForUser,
} from "../operationAuthorization";
import { getOperationPermission } from "@shared/operationPermissions";
import { canSeeCostClient } from "@shared/workOrderInvoiceContract";
import { invoiceDetailPrintData } from "../../client/src/lib/printing/invoiceDetailPrintData";
import { invoiceToReceipt } from "../../client/src/lib/printing/invoiceReceipt";

describe("RBAC Cost, Margin, Profit & Printout Redaction (RBAC-01..RBAC-10)", () => {
  it("RBAC-01: blocks custom roles without saved operationPolicy on requiresCostVisibility paths", () => {
    const legacyCustomRoleUser = {
      id: 42,
      role: "user",
      customRoleId: 9,
      customRoleKey: "custom_inventory_clerk",
      isOwner: false,
      operationPolicyEnabled: false,
      resolvedOperationPolicy: null,
      permissionsOverride: { inventory: "READ", reports: "READ", products: "READ" },
    };

    expect(canSeeCostForUser(legacyCustomRoleUser)).toBe(false);
    expect(canSeeCostClient(legacyCustomRoleUser)).toBe(false);
    expect(() => assertCostAuthorized(legacyCustomRoleUser)).toThrow();
    expect(() =>
      assertOperationAuthorized(legacyCustomRoleUser, "inventory.costRevaluationPreview"),
    ).toThrow();
    expect(() =>
      assertOperationAuthorized(legacyCustomRoleUser, "reports.profitAndLoss"),
    ).toThrow();
    expect(() =>
      assertOperationAuthorized(legacyCustomRoleUser, "production.recipes.listForImport"),
    ).toThrow();
    expect(() =>
      assertOperationAuthorized(legacyCustomRoleUser, "catalog.forPurchase"),
    ).toThrow();
    expect(() =>
      assertOperationAuthorized(
        { role: "purchasing", isOwner: false, operationPolicyEnabled: false },
        "catalog.forPurchase",
      ),
    ).not.toThrow();
  });

  it("RBAC-01: blocks custom roles based on manager when no operationPolicy grants cost visibility", () => {
    const customManagerWithoutPolicy = {
      id: 43,
      role: "manager",
      customRoleId: 12,
      customRoleKey: "custom_shift_lead",
      isOwner: false,
      operationPolicyEnabled: false,
      resolvedOperationPolicy: {
        version: 1 as const,
        grants: { "operation.reports.profitAndLoss": true },
        dataVisibility: { purchaseCost: false, profitMargin: false },
      },
      permissionsOverride: { reports: "READ" },
    };

    expect(canSeeCostForUser(customManagerWithoutPolicy)).toBe(false);
    expect(() =>
      assertOperationAuthorized(customManagerWithoutPolicy, "reports.profitAndLoss"),
    ).toThrow();
  });

  it("RBAC-01: preserves cost visibility for owner and built-in admin/manager/accountant", () => {
    expect(
      canSeeCostForUser({
        role: "user",
        isOwner: true,
        operationPolicyEnabled: false,
      }),
    ).toBe(true);

    for (const role of ["admin", "manager", "accountant"] as const) {
      const builtIn = {
        role,
        isOwner: false,
        operationPolicyEnabled: false,
        permissionsOverride: null,
      };
      expect(canSeeCostForUser(builtIn), role).toBe(true);
      expect(canSeeCostClient(builtIn), role).toBe(true);
    }

    for (const role of [
      "reception_clerk",
      "cashier",
      "retail_cashier",
      "print_cashier",
      "print_operator",
      "warehouse",
      "purchasing",
      "sales_rep",
      "auditor",
      "courier",
      "user",
    ] as const) {
      const nonCostUser = {
        role,
        isOwner: false,
        operationPolicyEnabled: false,
        permissionsOverride: null,
      };
      expect(canSeeCostForUser(nonCostUser), role).toBe(false);
      expect(canSeeCostClient(nonCostUser), role).toBe(false);
    }
  });

  it("RBAC-06 & RBAC-08: marks anomalyWatch/purchasesReport/purchaseRegister/stocktakeVariance as cost-gated while keeping salesReport field-redacted for auditor", () => {
    for (const path of [
      "reports.anomalyWatch",
      "reports.purchasesReport",
      "reports.purchaseRegister",
      "reports.stocktakeVariance",
    ]) {
      expect(getOperationPermission(path)?.requiresCostVisibility, path).toBe(true);
    }
    expect(getOperationPermission("reports.salesReport")?.requiresCostVisibility).toBe(false);
    const attestOp = getOperationPermission("workOrders.attestHistoricalMaterials");
    expect(attestOp?.requiresCostVisibility).toBe(true);
    expect(attestOp?.delegable).toBe(false);
    expect(attestOp?.reservedKind).toBe("AUTHORITY");
  });

  it("RBAC-09: canSeeCostClient fails closed (false) when user is null/undefined or revoked via operationPolicy", () => {
    expect(canSeeCostClient(null)).toBe(false);
    expect(canSeeCostClient(undefined)).toBe(false);
    expect(
      canSeeCostClient({
        role: "manager",
        isOwner: false,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: {
          version: 1,
          grants: {},
          dataVisibility: { purchaseCost: true, profitMargin: false },
        },
      }),
    ).toBe(false);
  });

  it("Printout Channels: synthesize custom Work Order line item when items=[] and never include cost/profit fields", () => {
    const sampleInvoice = {
      invoiceNumber: "117921",
      invoiceDate: new Date("2026-11-18T10:00:00.000Z"),
      subtotal: "72000.00",
      total: "72000.00",
      paidAmount: "72000.00",
      returnedTotal: "0.00",
      status: "PAID" as const,
      notes: "أمر شغل #117921: بوستر فلكس",
      workOrderNumber: "117921",
      workOrder: {
        orderNumber: "117921",
        title: "بوستر فلكس",
        customizationText: "[المقاس] 2×3 م\n[الخامة] فلكس 510غ",
        quantity: 2,
      },
      items: [],
    };

    const a4Data = invoiceDetailPrintData(sampleInvoice, null);
    expect(a4Data.workOrderNumber).toBe("117921");
    expect(a4Data.items).toHaveLength(1);
    expect(a4Data.items[0]?.productName).toBe("أمر شغل #117921: بوستر فلكس");
    expect(a4Data.items[0]?.unitPrice).toBe("36000.00");
    expect(a4Data.items[0]?.specText).toContain("2×3 م");
    expect(a4Data.notes).toBeNull();
    expect(JSON.stringify(a4Data)).not.toContain("materialsCost");
    expect(JSON.stringify(a4Data)).not.toContain("unitCost");

    const thermalData = invoiceToReceipt(sampleInvoice);
    expect(thermalData.workOrderNumber).toBe("117921");
    expect(thermalData.items).toHaveLength(1);
    expect(thermalData.items[0]?.name).toBe("أمر شغل #117921: بوستر فلكس");
    expect(thermalData.items[0]?.quantity).toBe(2);
    expect(thermalData.items[0]?.price).toBe("36000.00");
    expect(thermalData.items[0]?.specText).toContain("فلكس 510غ");
    expect(JSON.stringify(thermalData)).not.toContain("materialsCost");
    expect(JSON.stringify(thermalData)).not.toContain("unitCost");
  });
});
