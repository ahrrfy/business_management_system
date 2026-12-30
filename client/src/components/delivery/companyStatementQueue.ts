import type { DeliverySourceReference } from "@shared/deliverySource";
import { docBarcode, stripDocPrefix } from "@shared/documentNumber";
import {
  normalizeBarcodeScannerInput,
  normalizeKnownSystemBarcode,
  trackingRefsEquivalent,
  unwrapBarcodeScanEnvelope,
} from "@/lib/barcodeScannerInput";
import { D, fmt, round2 } from "@/lib/money";
import { digitsArabicToLatin } from "@shared/numberNormalize";
import { isShortfallReason, SHORTFALL_REASON_LABEL_AR, type ShortfallReason } from "@shared/shortfallReason";
import Decimal from "decimal.js";

export interface CompanyStatementQueueCandidate extends DeliverySourceReference {
  id: number;
  consignmentNumber: string;
  shipmentNumber?: string | null;
  externalTrackingRef?: string | null;
  shipmentTrackingRef?: string | null;
  shipmentLeaderConsignmentId?: number | null;
  shipmentInvoiceCount?: number;
  invoiceId?: number | null;
  invoiceNumber?: string | null;
  customerName?: string | null;
  recipientName?: string | null;
  customerPhone?: string | null;
  recipientPhone?: string | null;
  address?: string | null;
  deliveryAddress?: string | null;
  codAmount: string | number;
  collectedAmount: string | number;
  counterSettledAmount?: string | number | null;
  shortfallAssigned?: string | number | null;
  remainingDue?: string | number | null;
  codDue?: string | number | null;
  cashInCourierCustody?: string | number | null;
  orderTotal?: string | number | null;
  invoicePaidAmount?: string | number | null;
  parcelStatus?: string | null;
  deliveryFee?: string | number | null;
  feeDue?: string | number | null;
  feeSettledAt?: Date | string | null;
  feeWithholdingCash?: string | number | null;
  feeWithholdingBlocked?: boolean | null;
  feeCollection?: string | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  status?: string | null;
  consignmentStatus?: string | null;
  returnDeclaredAt?: Date | string | null;
}

export type StatementResponsibility =
  | "CUSTOMER"
  | "DELIVERY_PARTY"
  | "COURIER_CUSTODY"
  | "SHIPPING_FEE_ON_SHOP";
export type StatementDecision = {
  shortfallResponsibility?: StatementResponsibility;
  shortfallReason?: ShortfallReason;
  zeroDeliveryConfirmed?: boolean;
  shippingFeeOnShop?: string;
};

export function statementEffectiveLineCollected(
  candidate: CompanyStatementQueueCandidate,
  amountValue: string | undefined,
  decision?: StatementDecision,
): Decimal {
  const parsed = parseStatementAmount(amountValue);
  const due = statementQueueRemaining(candidate);
  if (
    decision?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP" &&
    parsed != null &&
    parsed.lt(due)
  ) {
    return due;
  }
  return parsed ?? D(0);
}

export function effectiveStatementLineShopFee(
  candidate: CompanyStatementQueueCandidate,
  amountValue: string | undefined,
  decision?: StatementDecision,
  partyDefaultFee?: string | number | null,
): Decimal {
  if (candidate.feeSettledAt != null || Boolean(candidate.feeWithholdingBlocked)) {
    return D(0);
  }
  if (decision?.shippingFeeOnShop != null && decision.shippingFeeOnShop.trim() !== "") {
    return parseStatementAmount(decision.shippingFeeOnShop) ?? D(0);
  }
  const due = statementQueueRemaining(candidate);
  const parsed = parseStatementAmount(amountValue);
  if (
    decision?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP" &&
    parsed != null &&
    parsed.lt(due)
  ) {
    return round2(Decimal.max(0, due.minus(parsed)));
  }
  const rawFeeStr = String(candidate.feeWithholdingCash ?? "0").trim() || "0";
  const rawFee = parseStatementAmount(rawFeeStr) ?? D(0);
  if (rawFee.gt(0)) return rawFee;
  const isCreditCourier =
    (candidate as { invoicePaymentMethod?: string | null }).invoicePaymentMethod === "CREDIT" &&
    candidate.feeCollection !== "SHOP" &&
    !candidate.deliveryFree;
  if (due.isZero() && candidate.feeCollection !== "COUNTER" && !isCreditCourier) {
    const fallback = Decimal.max(
      D(candidate.deliveryFee ?? 0),
      D(candidate.deliveryWaivedAmount ?? 0),
      D(partyDefaultFee ?? 0),
    );
    return fallback.gt(0) ? round2(fallback) : D(0);
  }
  return D(0);
}

/** Keep the claim seen at selection time independent of the editable statement amount. */
export function statementClaimSnapshot(candidate: CompanyStatementQueueCandidate): string {
  return JSON.stringify({
    id: candidate.id,
    invoiceId: candidate.invoiceId ?? null,
    invoiceNumber: candidate.invoiceNumber ?? null,
    due: statementQueueRemaining(candidate).toFixed(2),
    custody: candidate.cashInCourierCustody == null ? null : round2(D(candidate.cashInCourierCustody)).toFixed(2),
    orderTotal: candidate.orderTotal == null ? null : round2(D(candidate.orderTotal)).toFixed(2),
    invoicePaid: candidate.invoicePaidAmount == null ? null : round2(D(candidate.invoicePaidAmount)).toFixed(2),
    parcelStatus: candidate.parcelStatus ?? null,
    status: candidate.consignmentStatus ?? candidate.status ?? null,
    leader: candidate.shipmentLeaderConsignmentId ?? null,
    fee: candidate.feeWithholdingCash == null ? null : round2(D(candidate.feeWithholdingCash)).toFixed(2),
  });
}

export function parseStatementAmount(value: string | undefined) {
  const normalized = digitsArabicToLatin(value ?? "").trim().replace(/٫/g, ".");
  if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(normalized)) return null;
  const amount = D(normalized);
  return amount.isFinite() && amount.lte("9999999999999.99") ? round2(amount) : null;
}

export function statementClaimMatchesSnapshot(
  candidate: CompanyStatementQueueCandidate,
  snapshotJson: string | undefined,
  decision?: StatementDecision,
): boolean {
  if (!snapshotJson) return false;
  const current = statementClaimSnapshot(candidate);
  if (snapshotJson === current) return true;
  if (
    decision?.shippingFeeOnShop != null &&
    decision.shippingFeeOnShop.trim() !== ""
  ) {
    try {
      const snap = JSON.parse(snapshotJson) as { fee?: string | null };
      const withPrevFee = statementClaimSnapshot({
        ...candidate,
        feeWithholdingCash: snap.fee ?? null,
      });
      return snapshotJson === withPrevFee;
    } catch {
      return false;
    }
  }
  return false;
}

export function statementAmountsMatchClaims(
  candidates: readonly CompanyStatementQueueCandidate[],
  amounts: Readonly<Record<number, string>>,
  snapshots: Readonly<Record<number, string>>,
  decisions: Readonly<Record<number, StatementDecision>> = {},
): boolean {
  return candidates.every((candidate) => {
    const amount = parseStatementAmount(amounts[candidate.id]);
    return (
      amount != null &&
      amount.lte(statementQueueRemaining(candidate)) &&
      statementClaimMatchesSnapshot(
        candidate,
        snapshots[candidate.id],
        decisions[candidate.id],
      )
    );
  });
}

/** Split only what existing collection evidence actually proves. */
export function statementDifference(candidate: CompanyStatementQueueCandidate, value: string | undefined) {
  const amount = parseStatementAmount(value);
  if (amount == null || candidate.cashInCourierCustody == null) return null;
  const due = statementQueueRemaining(candidate);
  const proven = round2(D(candidate.cashInCourierCustody));
  if (!proven.isFinite() || proven.lt(0) || proven.gt(due) || amount.gt(due)) return null;
  const custody = round2(Decimal.max(0, proven.minus(amount)));
  const unproven = round2(Decimal.max(0, due.minus(Decimal.max(proven, amount))));
  return { due, amount, proven, custody, unproven };
}

export function statementDecisionValid(candidate: CompanyStatementQueueCandidate, amount: string | undefined, decision: StatementDecision | undefined): boolean {
  const parsed = parseStatementAmount(amount);
  if (!parsed) return false;
  const due = statementQueueRemaining(candidate);
  if (
    parsed.isZero() &&
    (due.gt(0) || candidate.parcelStatus !== "DELIVERED") &&
    !decision?.zeroDeliveryConfirmed &&
    !(due.gt(0) && decision?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP")
  ) {
    return false;
  }
  if (candidate.cashInCourierCustody == null) return false;
  const proven = D(candidate.cashInCourierCustody);
  if (!proven.isFinite() || proven.lt(0) || proven.gt(due)) return false;
  if (parsed.eq(due)) return true;
  const difference = statementDifference(candidate, amount);
  if (!difference) return false;
  if (difference.unproven.isZero()) return decision?.shortfallResponsibility === "COURIER_CUSTODY";
  if (
    decision?.shortfallResponsibility === "CUSTOMER" ||
    decision?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP"
  ) {
    return true;
  }
  return decision?.shortfallResponsibility === "DELIVERY_PARTY" && isShortfallReason(decision.shortfallReason);
}

export function statementLineSummary(candidate: CompanyStatementQueueCandidate, amount: string, decision?: StatementDecision): string {
  const difference = statementDifference(candidate, amount);
  const labels: Record<StatementResponsibility, string> = {
    CUSTOMER: "العميل",
    DELIVERY_PARTY: "جهة التوصيل",
    COURIER_CUSTODY: "عهدة جهة التوصيل",
    SHIPPING_FEE_ON_SHOP: "أجرة توصيل على المكتبة",
  };
  const parts = [`${candidate.invoiceNumber ?? candidate.consignmentNumber}: ${fmt(amount)} د.ع`];
  if (difference?.custody.gt(0)) parts.push(`عهدة مثبتة متبقية ${fmt(difference.custody.toFixed(2))}`);
  if (difference?.unproven.gt(0)) parts.push(`فرق غير مثبت ${fmt(difference.unproven.toFixed(2))}`);
  if (decision?.shortfallResponsibility && parseStatementAmount(amount)?.lt(statementQueueRemaining(candidate))) {
    parts.push(`مسؤولية الفرق: ${labels[decision.shortfallResponsibility]}`);
    if (decision.shortfallResponsibility === "DELIVERY_PARTY" && decision.shortfallReason) parts.push(`السبب: ${SHORTFALL_REASON_LABEL_AR[decision.shortfallReason]}`);
  }
  return parts.join(" · ");
}

export type StatementNetDirection =
  | "COLLECT_FROM_COMPANY"
  | "PAY_TO_COMPANY"
  | "ZERO";

export interface StatementFeeSourceBreakdown {
  shopFreeDelivery: Decimal;
  counterEscrow: Decimal;
  commission: Decimal;
}

/** Fees pool across the batch (matching backend remittance.ts) while tracking per-shipment coverage and source breakdown. */
export function statementShipmentFees(
  candidates: readonly CompanyStatementQueueCandidate[],
  amounts: Readonly<Record<number, string>>,
  decisions: Readonly<Record<number, StatementDecision>> = {},
  partyDefaultFee?: string | number | null,
) {
  const groups = new Map<
    number,
    {
      cash: Decimal;
      fee: Decimal;
      shopFree: Decimal;
      counter: Decimal;
      commission: Decimal;
      uncertain: boolean;
    }
  >();
  for (const row of candidates) {
    const key = row.shipmentLeaderConsignmentId ?? row.id;
    const group = groups.get(key) ?? {
      cash: D(0),
      fee: D(0),
      shopFree: D(0),
      counter: D(0),
      commission: D(0),
      uncertain: false,
    };
    const decision = decisions[row.id];
    const cash = statementEffectiveLineCollected(row, amounts[row.id], decision);
    const rawFeeStr = String(row.feeWithholdingCash ?? "0").trim() || "0";
    const parsedRawFee = parseStatementAmount(rawFeeStr);
    const hasExplicitLineOverride =
      (decision?.shippingFeeOnShop != null && decision.shippingFeeOnShop.trim() !== "") ||
      decision?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP";
    if ((!parsedRawFee && !hasExplicitLineOverride) || Boolean(row.feeWithholdingBlocked)) {
      group.uncertain = true;
    } else {
      const fee = effectiveStatementLineShopFee(row, amounts[row.id], decision, partyDefaultFee);
      group.fee = group.fee.plus(fee);
      if (fee.gt(0)) {
        if (hasExplicitLineOverride) {
          group.shopFree = group.shopFree.plus(fee);
        } else if (row.feeCollection === "COUNTER") {
          group.counter = group.counter.plus(fee);
        } else {
          const rawDeliveryFee =
            row.deliveryFee != null
              ? parseStatementAmount(String(row.deliveryFee).trim() || "0")
              : null;
          const due = statementQueueRemaining(row);
          const isCommissionQuote =
            !due.isZero() &&
            ((rawDeliveryFee != null && rawDeliveryFee.gt(0) && !rawDeliveryFee.eq(fee)) ||
              (row.feeCollection != null &&
                row.feeCollection !== "SHOP" &&
                row.deliveryFree !== true));
          if (isCommissionQuote) {
            group.commission = group.commission.plus(fee);
          } else {
            group.shopFree = group.shopFree.plus(fee);
          }
        }
      }
    }
    group.cash = group.cash.plus(cash);
    groups.set(key, group);
  }
  let total = D(0);
  let collected = D(0);
  let shopFreeDelivery = D(0);
  let counterEscrow = D(0);
  let commission = D(0);
  let perShipmentInsufficient = false;
  let needsExplicit = false;
  for (const group of Array.from(groups.values())) {
    collected = collected.plus(group.cash);
    if (group.uncertain) {
      needsExplicit = true;
    } else {
      total = total.plus(group.fee);
      shopFreeDelivery = shopFreeDelivery.plus(group.shopFree);
      counterEscrow = counterEscrow.plus(group.counter);
      commission = commission.plus(group.commission);
      if (group.fee.gt(group.cash)) perShipmentInsufficient = true;
    }
  }
  const roundedTotal = round2(total);
  const roundedCollected = round2(collected);
  const netDue = round2(roundedCollected.minus(roundedTotal));
  const batchInsufficient = roundedTotal.gt(roundedCollected);
  const payoutFees = round2(Decimal.max(0, roundedTotal.minus(roundedCollected)));
  const netDirection: StatementNetDirection = netDue.gt(0)
    ? "COLLECT_FROM_COMPANY"
    : netDue.lt(0)
      ? "PAY_TO_COMPANY"
      : "ZERO";
  return {
    total: roundedTotal,
    collected: roundedCollected,
    netDue,
    netDirection,
    payoutFees,
    batchInsufficient,
    perShipmentInsufficient,
    insufficient: batchInsufficient,
    needsExplicit,
    breakdown: {
      shopFreeDelivery: round2(shopFreeDelivery),
      counterEscrow: round2(counterEscrow),
      commission: round2(commission),
    },
  };
}

export function statementDraftLines(
  candidates: readonly CompanyStatementQueueCandidate[],
  amounts: Readonly<Record<number, string>>,
  snapshots: Readonly<Record<number, string>>,
  decisions: Readonly<Record<number, StatementDecision>>,
) {
  if (!statementAmountsMatchClaims(candidates, amounts, snapshots, decisions)) return null;
  if (candidates.some((candidate) => candidate.cashInCourierCustody == null)) return null;
  if (candidates.some((candidate) => !statementDecisionValid(candidate, amounts[candidate.id], decisions[candidate.id]))) return null;
  return candidates.map((candidate) => {
    const amount = parseStatementAmount(amounts[candidate.id])!;
    const claim = JSON.parse(snapshots[candidate.id]) as { due: string; custody: string };
    const decision = decisions[candidate.id];
    const partial = amount.lt(statementQueueRemaining(candidate));
    const explicitShopFee =
      decision?.shippingFeeOnShop != null && decision.shippingFeeOnShop.trim() !== ""
        ? parseStatementAmount(decision.shippingFeeOnShop)
        : null;
    return {
      consignmentId: candidate.id,
      collectedAmount: amount.toFixed(2),
      expectedDue: claim.due,
      expectedProven: claim.custody,
      ...(amount.isZero() && decision?.zeroDeliveryConfirmed ? { zeroDeliveryConfirmed: true } : {}),
      ...(partial ? { shortfallResponsibility: decision?.shortfallResponsibility } : {}),
      ...(partial && decision?.shortfallResponsibility === "DELIVERY_PARTY" ? { shortfallReason: decision.shortfallReason } : {}),
      ...(explicitShopFee != null ? { shippingFeeOnShop: explicitShopFee.toFixed(2) } : {}),
    };
  });
}

export function shipmentStatementCandidates<T extends CompanyStatementQueueCandidate>(candidates: readonly T[], consignmentId: number): T[] {
  const selected = candidates.find((candidate) => candidate.id === consignmentId);
  if (!selected) return [];
  const leaderId = selected.shipmentLeaderConsignmentId ?? selected.id;
  return candidates.filter((candidate) =>
    (candidate.shipmentLeaderConsignmentId ?? candidate.id) === leaderId,
  );
}

export function statementQueueRemaining(candidate: CompanyStatementQueueCandidate) {
  if (candidate.sourceType === "AFTERCARE_EXECUTION") return D(0);
  const status = candidate.consignmentStatus ?? candidate.status;
  if (candidate.returnDeclaredAt != null || (status != null && !["DISPATCHED", "PARTIAL"].includes(status))) return D(0);
  const serverDue = candidate.remainingDue ?? candidate.codDue;
  if (serverDue != null) return round2(D(serverDue)).clamp(0, Infinity);
  const remaining = round2(
    D(candidate.codAmount)
      .minus(D(candidate.collectedAmount))
      .minus(D(candidate.counterSettledAmount))
      .minus(D(candidate.shortfallAssigned)),
  );
  return remaining.isNegative() ? D(0) : remaining;
}

export type StatementBarcodeResolution =
  | { kind: "EMPTY" }
  | { kind: "NOT_FOUND"; trackingRef: string }
  | { kind: "AMBIGUOUS"; trackingRef: string; matches: number }
  | { kind: "DUPLICATE"; trackingRef: string; candidate: CompanyStatementQueueCandidate }
  | { kind: "ADDED"; trackingRef: string; candidate: CompanyStatementQueueCandidate };

/**
 * يطابق الباركود مع رقم بوليصة الشركة حصراً، مع التسامح التام مع الأصفار البادئة (0, 00, 000):
 * 1. المطابقة التامة المباشرة (أولوية قصوى)
 * 2. المطابقة القانونية المتسامحة مع الأصفار البادئة عند اختلاف التنسيق بين الكشف المطبوع والمدخل
 * 3. حارس عدم اللبس: تعدّد فواتير الشحنة نفسها ليس تعدّد بوليصات؛ تعدّد الشحنات يرفض الحسم.
 */
export function resolveCompanyStatementBarcode(
  candidates: readonly CompanyStatementQueueCandidate[],
  raw: string,
  queuedIds: ReadonlySet<number>,
): StatementBarcodeResolution {
  const unwrapped = unwrapBarcodeScanEnvelope(String(raw ?? "").trim());
  const normalizedPipe = normalizeKnownSystemBarcode(unwrapped);
  const pipeMatch = /^(INV|WO|ORD|CNS?|SHP)\|([^|]+)/i.exec(normalizedPipe);
  const effectiveInput = pipeMatch
    ? docBarcode(
        pipeMatch[1]!.toUpperCase() === "CNS" ? "CN" : pipeMatch[1]!.toUpperCase(),
        stripDocPrefix(pipeMatch[2]!.trim()).replace(/^CNS-/i, "CN-"),
      )
    : unwrapped;
  const trackingRef = normalizeBarcodeScannerInput(effectiveInput);
  if (!trackingRef) return { kind: "EMPTY" };

  const references = (candidate: CompanyStatementQueueCandidate) =>
    [candidate.externalTrackingRef, candidate.shipmentTrackingRef].filter(
      (reference): reference is string => !!reference,
    );
  const documentReferences = (candidate: CompanyStatementQueueCandidate) => {
    const cleanOrder = candidate.orderNumber ? stripDocPrefix(candidate.orderNumber) : null;
    return [
      candidate.consignmentNumber,
      candidate.consignmentNumber ? docBarcode("CN", stripDocPrefix(candidate.consignmentNumber)) : null,
      candidate.shipmentNumber,
      candidate.shipmentNumber ? docBarcode("SHP", stripDocPrefix(candidate.shipmentNumber)) : null,
      candidate.invoiceNumber,
      candidate.invoiceNumber ? docBarcode("INV", stripDocPrefix(candidate.invoiceNumber)) : null,
      candidate.orderNumber,
      cleanOrder ? docBarcode("WO", cleanOrder) : null,
      cleanOrder ? docBarcode("ORD", cleanOrder) : null,
    ].filter((reference): reference is string => !!reference);
  };

  // Exact matches retain priority over the leading-zero fallback.
  const exactMatches = candidates.filter((candidate) =>
    references(candidate).some((reference) => normalizeBarcodeScannerInput(reference) === trackingRef),
  );
  const trackingMatches = exactMatches.length > 0 ? exactMatches : candidates.filter((candidate) =>
    references(candidate).some((reference) => trackingRefsEquivalent(reference, trackingRef)),
  );
  const systemRef = normalizeKnownSystemBarcode(trackingRef);
  const upperRef = systemRef.toUpperCase();
  const matches =
    trackingMatches.length > 0
      ? trackingMatches
      : /^(?:CNS?|SHP|INV|WO|ORD)-/i.test(systemRef)
        ? candidates.filter((candidate) =>
            documentReferences(candidate).some(
              (reference) => normalizeBarcodeScannerInput(reference).toUpperCase() === upperRef,
            ),
          )
        : [];
  if (matches.length === 0) return { kind: "NOT_FOUND", trackingRef };

  const groups = new Map<number, CompanyStatementQueueCandidate[]>();
  for (const candidate of matches) {
    const leaderId = candidate.shipmentLeaderConsignmentId ?? candidate.id;
    groups.set(leaderId, [...(groups.get(leaderId) ?? []), candidate]);
  }
  if (groups.size > 1) return { kind: "AMBIGUOUS", trackingRef, matches: groups.size };

  const [leaderId, matched] = groups.entries().next().value!;
  const candidate = matched.find((row) => row.id === leaderId) ?? matched[0];
  const shipment = shipmentStatementCandidates(candidates, candidate.id);
  return shipment.every((member) => queuedIds.has(member.id))
    ? { kind: "DUPLICATE", trackingRef, candidate }
    : { kind: "ADDED", trackingRef, candidate };
}

export function generateAutoStatementNumber(
  partyId?: number | string | null,
  now: Date = new Date(),
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const pid =
    partyId != null && String(partyId).trim() !== ""
      ? `-P${String(partyId).trim()}`
      : "";
  return `STMT-${datePart}-${timePart}${pid}`;
}

export function formatLeadingZeroTrackingMatch(
  scannedRef: string,
  candidate: Pick<
    CompanyStatementQueueCandidate,
    "externalTrackingRef" | "shipmentTrackingRef"
  >,
): string | null {
  const cleanScanned = normalizeBarcodeScannerInput(scannedRef);
  if (!cleanScanned) return null;
  const refs = [candidate.shipmentTrackingRef, candidate.externalTrackingRef].filter(
    (ref): ref is string => Boolean(ref?.trim()),
  );
  if (refs.some((ref) => normalizeBarcodeScannerInput(ref) === cleanScanned)) {
    return null;
  }
  const eqRef = refs.find((ref) => trackingRefsEquivalent(ref, cleanScanned));
  if (!eqRef) return null;
  return `${cleanScanned} <- ${normalizeBarcodeScannerInput(eqRef)}`;
}

