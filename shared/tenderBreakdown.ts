import Decimal from "decimal.js";

export interface TenderBreakdownLeg {
  method: string;
  amount: string | number;
  reference?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
}

export interface TenderBreakdownSummary {
  cashTotal: string;
  cardTotal: string;
  otherNonCashTotal: string;
  grandTotal: string;
  cardReferences: string[];
  effectiveMethod: "CASH" | "CARD" | "MIXED" | string;
  isSplit: boolean;
  compactSummaryAr: string;
}

function toMoneyDec(v: string | number | null | undefined): Decimal {
  if (v == null || v === "") return new Decimal(0);
  try {
    const d = new Decimal(v);
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function fmtIqdCompact(d: Decimal): string {
  const rounded = d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const fixed = rounded.mod(1).isZero() ? rounded.toFixed(0) : rounded.toFixed(2);
  const [intPart, fracPart] = fixed.split(".");
  const groupedInt = (intPart ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart ? `${groupedInt}.${fracPart}` : groupedInt;
}

export function formatCashContainerLabelAr(params: {
  cashBucket?: string | null;
  shiftId?: number | string | null;
  shiftUserName?: string | null;
}): string | null {
  if (params.cashBucket === "TREASURY") return "خزينة الفرع";
  if (params.shiftId != null && String(params.shiftId).trim() !== "") {
    return `درج وردية #${params.shiftId}${params.shiftUserName ? ` (${params.shiftUserName})` : ""}`;
  }
  if (params.cashBucket === "DRAWER") return "درج الوردية";
  return null;
}

export function formatPaymentMethodLabelAr(method?: string | null): string {
  switch ((method ?? "").trim().toUpperCase()) {
    case "CASH":
      return "نقدي";
    case "CARD":
      return "بطاقة";
    case "MIXED":
      return "مقسّم (نقدي + بطاقة)";
    case "TRANSFER":
      return "تحويل مالي";
    case "WALLET":
      return "محفظة إلكترونية";
    case "CHECK":
      return "صك";
    case "CREDIT":
      return "آجل (ذمّة)";
    default:
      return method?.trim() || "غير محدد";
  }
}

export function summarizeTenderLegs(
  legs: readonly TenderBreakdownLeg[] | null | undefined,
): TenderBreakdownSummary {
  let cash = new Decimal(0);
  let card = new Decimal(0);
  let other = new Decimal(0);
  const refs: string[] = [];
  const methodsSeen = new Set<string>();

  for (const leg of legs ?? []) {
    const amt = toMoneyDec(leg.amount);
    if (amt.lte(0)) continue;
    const m = (leg.method ?? "").trim().toUpperCase();
    methodsSeen.add(m);
    if (m === "CASH") {
      cash = cash.plus(amt);
    } else if (m === "CARD") {
      card = card.plus(amt);
      const cleanRef = leg.reference?.trim();
      if (cleanRef && !refs.includes(cleanRef)) refs.push(cleanRef);
    } else {
      other = other.plus(amt);
      const cleanRef = leg.reference?.trim();
      if (cleanRef && !refs.includes(cleanRef)) refs.push(cleanRef);
    }
  }

  const grand = cash.plus(card).plus(other);
  const hasCash = cash.gt(0);
  const hasNonCash = card.gt(0) || other.gt(0);
  const isSplit = (hasCash && hasNonCash) || methodsSeen.size > 1;

  const effectiveMethod = isSplit
    ? "MIXED"
    : hasCash
      ? "CASH"
      : card.gt(0)
        ? "CARD"
        : Array.from(methodsSeen)[0] ?? "CASH";

  const parts: string[] = [];
  if (cash.gt(0)) parts.push(`نقدي ${fmtIqdCompact(cash)}`);
  if (card.gt(0)) {
    const refTag = refs.length > 0 ? ` (#${refs.join("، ")})` : "";
    parts.push(`بطاقة ${fmtIqdCompact(card)}${refTag}`);
  }
  if (other.gt(0)) parts.push(`غير نقدي ${fmtIqdCompact(other)}`);

  return {
    cashTotal: cash.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    cardTotal: card.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    otherNonCashTotal: other.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    grandTotal: grand.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    cardReferences: refs,
    effectiveMethod,
    isSplit,
    compactSummaryAr: parts.join(" + ") || "0",
  };
}
