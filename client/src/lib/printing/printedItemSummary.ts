import Decimal from "decimal.js";
import { fmtQty } from "@shared/quantityFormat";

interface SummaryLine {
  quantity: string | number;
  unitName?: string | null;
  baseUnitName?: string | null;
  /** Inventory-base quantity saved with the sale, not recalculated from today's catalog factor. */
  baseQuantity?: string | number | null;
}

function quantity(value: string | number | null | undefined): Decimal | null {
  if (value == null || String(value).trim() === "") return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() && !parsed.isNegative() ? parsed : null;
  } catch {
    return null;
  }
}

export function printedItemSummary(items: readonly SummaryLine[]): string {
  const count = `عدد الأصناف: ${items.length}`;
  if (!items.length) return count;

  const byUnit = new Map<string, Decimal>();
  let pieces = new Decimal(0);
  let allPieces = true;
  for (const item of items) {
    const sold = quantity(item.quantity);
    if (!sold) return count;
    const unit = item.unitName?.trim() || "";
    const saved = quantity(item.baseQuantity);
    const pieceCount = unit === "قطعة"
      ? sold
      : unit && item.baseUnitName?.trim() === "قطعة" && saved && (sold.isZero() ? saved.isZero() : saved.gt(0))
        ? saved
        : null;
    if (pieceCount && pieceCount.isInteger()) pieces = pieces.plus(pieceCount);
    else allPieces = false;
    // Keep original sale units in the fallback rather than mixing converted and raw counts.
    const key = unit || "وحدة غير محددة";
    byUnit.set(key, (byUnit.get(key) ?? new Decimal(0)).plus(sold));
  }
  if (allPieces) return `${count} • مجموع القطع: ${fmtQty(pieces)}`;
  const breakdown = Array.from(byUnit, ([unit, qty]) => `${fmtQty(qty)} ${unit}`);
  return `${count} • الكميات حسب الوحدة: ${breakdown.join(" + ")}`;
}
