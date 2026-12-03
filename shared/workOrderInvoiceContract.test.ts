import { describe, expect, it } from "vitest";
import {
  buildWorkOrderInvoiceItemName,
  buildWorkOrderInvoiceSpecSnapshot,
  canSeeCostClient,
  deriveWorkOrderHistoricalCostStatus,
} from "./workOrderInvoiceContract";

describe("workOrderInvoiceContract", () => {
  it("formats Work Order invoice item names deterministically without double-prefixing", () => {
    expect(
      buildWorkOrderInvoiceItemName({
        orderNumber: "117921",
        title: "بوستر فلكس",
      }),
    ).toBe("أمر شغل #117921: بوستر فلكس");

    expect(
      buildWorkOrderInvoiceItemName({
        orderNumber: "#117921",
        title: "أمر شغل #117921: بوستر فلكس",
      }),
    ).toBe("أمر شغل #117921: بوستر فلكس");

    expect(
      buildWorkOrderInvoiceItemName({
        orderNumber: "117922",
        title: "  ",
        baseProductName: "درع كريستال",
      }),
    ).toBe("أمر شغل #117922: درع كريستال");
  });

  it("builds spec snapshots and extracts dimensions/media tags from customizationText", () => {
    const snap = buildWorkOrderInvoiceSpecSnapshot({
      workOrderId: 42,
      orderNumber: "#117921",
      title: "بوستر فلكس",
      customizationText: "[المقاس: 300×200 سم] [الخامة: فلكس كوري] مع حلقات",
      areaSqm: 6,
    });
    expect(snap).toEqual({
      version: 1,
      workOrderId: 42,
      orderNumber: "117921",
      title: "بوستر فلكس",
      customizationText: "[المقاس: 300×200 سم] [الخامة: فلكس كوري] مع حلقات",
      dimensionsLabel: "300×200 سم",
      areaSqm: 6,
      mediaName: "فلكس كوري",
    });
  });

  it("classifies historical Work Order cost status accurately", () => {
    expect(
      deriveWorkOrderHistoricalCostStatus({
        sourceType: "POS",
        materialsCost: "0.00",
      }),
    ).toBe("NOT_APPLICABLE");

    expect(
      deriveWorkOrderHistoricalCostStatus({
        sourceType: "WORKORDER",
        invoiceStatus: "CANCELLED",
        materialsCost: "0.00",
      }),
    ).toBe("NOT_APPLICABLE");

    expect(
      deriveWorkOrderHistoricalCostStatus({
        sourceType: "WORKORDER",
        invoiceStatus: "PAID",
        materialsCost: "0.00",
        lineCost: "0.00",
        serviceMaterialsSnapshotted: false,
      }),
    ).toBe("UNATTESTED_ZERO_COST");

    expect(
      deriveWorkOrderHistoricalCostStatus({
        sourceType: "WORKORDER",
        invoiceStatus: "PAID",
        materialsCost: "0.00",
        serviceMaterialsSnapshotted: true,
      }),
    ).toBe("ATTESTED");

    expect(
      deriveWorkOrderHistoricalCostStatus({
        sourceType: "WORKORDER",
        invoiceStatus: "PAID",
        materialsCost: "18500.00",
        serviceMaterialsSnapshotted: false,
      }),
    ).toBe("ATTESTED");
  });

  it("enforces fail-closed client cost visibility across null, legacy, override, and operationPolicy users", () => {
    expect(canSeeCostClient(null)).toBe(false);
    expect(canSeeCostClient(undefined)).toBe(false);
    expect(canSeeCostClient({ role: "cashier" })).toBe(false);
    expect(canSeeCostClient({ role: "admin" })).toBe(true);
    expect(canSeeCostClient({ role: "cashier", isOwner: true })).toBe(true);
    expect(
      canSeeCostClient({
        role: "manager",
        permissionsOverride: { reports: "NONE" },
      }),
    ).toBe(false);
    expect(
      canSeeCostClient({
        role: "manager",
        operationPolicyEnabled: true,
        resolvedOperationPolicy: {
          version: 1,
          grants: {},
          dataVisibility: { purchaseCost: true, profitMargin: false },
        },
      }),
    ).toBe(false);
    expect(
      canSeeCostClient({
        role: "cashier",
        operationPolicyEnabled: true,
        resolvedOperationPolicy: {
          version: 1,
          grants: {},
          dataVisibility: { purchaseCost: true, profitMargin: true },
        },
      }),
    ).toBe(true);
  });
});
