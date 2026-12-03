import { describe, expect, it } from "vitest";
import {
  aggregateWorkOrderMaterialsForSnapshot,
  computeWorkOrderInvoiceLineEconomics,
} from "../materializeInvoiceItems";

describe("materializeInvoiceItems — pure economics & material snapshot rules", () => {
  it("builds a complete invoiceItems row for custom Work Orders with baseVariantId = null (#117921 scenario)", () => {
    const line = computeWorkOrderInvoiceLineEconomics({
      workOrderId: 117921,
      orderNumber: "117921",
      title: "بوستر فلكس",
      customizationText: "[المقاس: 300×200 سم] [الخامة: فلكس 510غ] حلقات معدنية",
      quantity: 2,
      salePrice: "72000.00",
      materialsCost: "18500.00",
      baseSnapshot: null,
    });

    expect(line).toEqual({
      variantId: null,
      productUnitId: null,
      workOrderId: 117921,
      quantity: "2.000",
      baseQuantity: 2,
      unitPrice: "36000.00",
      unitCost: "9250.00",
      lineCost: "18500.00",
      total: "72000.00",
      itemNameSnapshot: "أمر شغل #117921: بوستر فلكس",
      specSnapshotJson: {
        version: 1,
        workOrderId: 117921,
        orderNumber: "117921",
        title: "بوستر فلكس",
        customizationText:
          "[المقاس: 300×200 سم] [الخامة: فلكس 510غ] حلقات معدنية",
        dimensionsLabel: "300×200 سم",
        mediaName: "فلكس 510غ",
      },
      serviceMaterialsSnapshotted: true,
    });
  });

  it("divides unitCost by effectiveBaseQty (TRAP-01/TRAP-04) and never capitalizes quoted labor into lineCost", () => {
    // 2 boxes of 12 pcs each => baseQuantity = 24, materialsCost = 60,000 (labor = 12 stays on header costTotal only)
    const line = computeWorkOrderInvoiceLineEconomics({
      workOrderId: 500,
      orderNumber: "WO-500",
      title: "طباعة دروع تكريم",
      quantity: 2,
      salePrice: "100000.00",
      materialsCost: "60000.00",
      baseSnapshot: {
        variantId: 42,
        productUnitId: 9,
        baseQuantity: 24,
        consumesInventory: true,
      },
      baseProductName: "درع كريستال",
    });

    expect(line.variantId).toBe(42);
    expect(line.productUnitId).toBe(9);
    expect(line.baseQuantity).toBe(24);
    expect(line.lineCost).toBe("60000.00");
    // 60000 / 24 = 2500.00 (NOT 60012 / 2 = 30006.00!)
    expect(line.unitCost).toBe("2500.00");
    expect(line.unitPrice).toBe("50000.00");
    expect(line.total).toBe("100000.00");
  });

  it("aggregates duplicate variantId rows, preserves 4-decimal roll quantities, and skips service/bundle/zero rows (TRAP-02)", () => {
    const flags = new Map([
      [10, { isService: false, isBundle: false }],
      [20, { isService: true, isBundle: false }],
      [30, { isService: false, isBundle: true }],
      [5, { isService: false, isBundle: false }],
    ]);

    const aggregated = aggregateWorkOrderMaterialsForSnapshot(
      [
        // Two separate batches of flex roll variant 10 (initial + delta addition)
        { variantId: 10, baseQuantity: "4.2500", unitCost: "2000.00", lineCost: "8500.00" },
        { variantId: 10, baseQuantity: "1.7500", unitCost: "2400.00", lineCost: "4200.00" },
        // Service & bundle rows must be skipped
        { variantId: 20, baseQuantity: "1.0000", unitCost: "5000.00", lineCost: "5000.00" },
        { variantId: 30, baseQuantity: "1.0000", unitCost: "3000.00", lineCost: "3000.00" },
        // Zero quantity must be skipped
        { variantId: 5, baseQuantity: "0.0000", unitCost: "1000.00", lineCost: "0.00" },
        // Ink consumable fractional consumption (0.0450 L) sorted ascending by variantId (5 before 10)
        { variantId: 5, baseQuantity: "0.0450", unitCost: "20000.00", lineCost: null },
      ],
      flags,
    );

    expect(aggregated).toEqual([
      {
        materialVariantId: 5,
        baseQuantity: 0.045,
        unitCost: "20000.00",
        lineCost: "900.00",
      },
      {
        materialVariantId: 10,
        baseQuantity: 6,
        // (8500 + 4200) / 6 = 12700 / 6 = 2116.67
        unitCost: "2116.67",
        lineCost: "12700.00",
      },
    ]);
  });
});
