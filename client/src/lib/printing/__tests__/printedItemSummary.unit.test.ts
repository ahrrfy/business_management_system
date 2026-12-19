import { describe, expect, it } from "vitest";
import { printedItemSummary } from "../printedItemSummary";

describe("printedItemSummary", () => {
  it("keeps the total for piece-only sales", () => {
    expect(printedItemSummary([
      { quantity: "2.0000", unitName: "قطعة" },
      { quantity: 1, unitName: " قطعة " },
    ])).toBe("عدد الأصناف: 2 • مجموع القطع: 3");
  });

  it("never treats weighted measurements or missing conversions as pieces", () => {
    expect(printedItemSummary([
      { quantity: "0.125", unitName: "كغم", baseQuantity: "125", baseUnitName: "غم" },
      { quantity: 2, unitName: "درزن" },
      { quantity: 1, unitName: "درزن" },
    ])).toBe("عدد الأصناف: 3 • الكميات حسب الوحدة: 0.125 كغم + 3 درزن");
  });

  it("does not invent a unit for legacy or standalone lines", () => {
    expect(printedItemSummary([{ quantity: 2 }]))
      .toBe("عدد الأصناف: 1 • الكميات حسب الوحدة: 2 وحدة غير محددة");
  });

  it("does not report zero when a quantity is malformed", () => {
    expect(printedItemSummary([{ quantity: "", unitName: "قطعة" }]))
      .toBe("عدد الأصناف: 1");
  });
});
