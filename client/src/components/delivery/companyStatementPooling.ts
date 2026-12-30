import Decimal from "decimal.js";
import { D, round2 } from "@/lib/money";
import {
  effectiveStatementLineShopFee,
  parseStatementAmount,
  statementEffectiveLineCollected,
  statementQueueRemaining,
  statementShipmentFees,
  type CompanyStatementQueueCandidate,
  type StatementDecision,
} from "./companyStatementQueue";

export interface FeeWithholdingCandidate {
  deliveryFee?: string | number | null;
  feeDue?: string | number | null;
  feeWithholdingCash?: string | number | null;
  parcelStatus?: string | null;
  feeSettledAt?: unknown;
  feeWithholdingBlocked?: boolean | null;
}

export function canWithholdFeeWithinCapacity(
  due: Decimal,
  quotedCash: Decimal,
  capacity: Decimal,
): boolean {
  if (due.lte(0) || quotedCash.lte(0) || capacity.lte(0)) return false;
  if (quotedCash.lt(due) && quotedCash.gt(capacity)) return false;
  return true;
}

export function resolveConsignmentFeeQuote(
  row: FeeWithholdingCandidate,
  useCommissionForSettlement?: boolean | null,
): { due: Decimal; quotedCash: Decimal } {
  if (row.feeSettledAt != null || Boolean(row.feeWithholdingBlocked)) {
    return { due: D(0), quotedCash: D(0) };
  }
  const quotedCash = round2(Decimal.max(0, D(row.feeWithholdingCash ?? 0)));
  if (quotedCash.lte(0)) return { due: D(0), quotedCash: D(0) };
  const rawFee =
    row.parcelStatus === "DELIVERED" && row.feeDue != null && D(row.feeDue).gt(0)
      ? round2(D(row.feeDue))
      : round2(Decimal.max(0, D(row.deliveryFee ?? 0)));
  const due =
    useCommissionForSettlement === false || rawFee.lte(quotedCash)
      ? quotedCash
      : rawFee;
  return { due, quotedCash };
}

export function poolBatchFeeWithholding(opts: {
  rows: ReadonlyArray<FeeWithholdingCandidate>;
  collectedTotal: Decimal;
  useCommissionForSettlement?: boolean | null;
  explicitDeduction?: Decimal | null;
  feeUncertain?: boolean;
}) {
  const collected = round2(Decimal.max(0, opts.collectedTotal));
  const declared =
    opts.explicitDeduction != null ? round2(Decimal.max(0, opts.explicitDeduction)) : null;
  if (opts.feeUncertain && declared != null) {
    const feesWithheld = round2(Decimal.min(collected, declared));
    return {
      quotedTotal: feesWithheld,
      feesWithheld,
      extraDeductionsWithheld: D(0),
      actualWithheldFromCod: feesWithheld,
      deferredCommissionTotal: D(0),
      payoutFees: round2(Decimal.max(0, declared.minus(feesWithheld))),
      netExpectedCash: round2(Decimal.max(0, collected.minus(feesWithheld))),
    };
  }
  let capacity = declared != null ? round2(Decimal.min(declared, collected)) : collected;
  let quotedTotal = D(0);
  let feesWithheld = D(0);
  let deferredCommissionTotal = D(0);
  for (const row of opts.rows) {
    const { due, quotedCash } = resolveConsignmentFeeQuote(row, opts.useCommissionForSettlement);
    if (quotedCash.lte(0)) continue;
    quotedTotal = round2(quotedTotal.plus(quotedCash));
    if (!canWithholdFeeWithinCapacity(due, quotedCash, capacity)) {
      if (quotedCash.lt(due) && quotedCash.gt(capacity)) {
        deferredCommissionTotal = round2(deferredCommissionTotal.plus(quotedCash));
      }
      continue;
    }
    const take = round2(Decimal.min(quotedCash, capacity));
    feesWithheld = round2(feesWithheld.plus(take));
    capacity = round2(capacity.minus(take));
  }
  const extraDeclared =
    declared != null ? round2(Decimal.max(0, declared.minus(quotedTotal))) : D(0);
  const remainingCod = round2(Decimal.max(0, collected.minus(feesWithheld)));
  const extraDeductionsWithheld = round2(Decimal.min(extraDeclared, remainingCod));
  const actualWithheldFromCod = round2(feesWithheld.plus(extraDeductionsWithheld));
  const effectiveFeeTarget = declared != null ? declared : quotedTotal;
  return {
    quotedTotal,
    feesWithheld,
    extraDeductionsWithheld,
    actualWithheldFromCod,
    deferredCommissionTotal,
    payoutFees: round2(Decimal.max(0, effectiveFeeTarget.minus(actualWithheldFromCod))),
    netExpectedCash: round2(Decimal.max(0, collected.minus(actualWithheldFromCod))),
  };
}

export function buildEffectiveStatementPoolingRows<
  TRow extends CompanyStatementQueueCandidate & FeeWithholdingCandidate,
>(
  selectedRows: ReadonlyArray<TRow>,
  statementAmounts: Readonly<Record<number, string>>,
  statementDecisions: Readonly<Record<number, StatementDecision>>,
  partyDefaultFee?: string | number | null,
): TRow[] {
  return selectedRows.map((row) => {
    const effFee = effectiveStatementLineShopFee(
      row,
      statementAmounts[row.id],
      statementDecisions[row.id],
      partyDefaultFee,
    );
    return !effFee.eq(round2(D(row.feeWithholdingCash ?? 0)))
      ? {
          ...row,
          deliveryFee: effFee.toFixed(2),
          feeWithholdingCash: effFee.toFixed(2),
        }
      : row;
  });
}

export function computeCompanyStatementSelectionTotals<
  TRow extends CompanyStatementQueueCandidate & FeeWithholdingCandidate,
>(opts: {
  selectedRows: ReadonlyArray<TRow>;
  statementAmounts: Readonly<Record<number, string>>;
  statementDecisions: Readonly<Record<number, StatementDecision>>;
  statementDeductions: string;
  partyDefaultFee?: string | number | null;
  useCommissionForSettlement?: boolean | null;
}) {
  const statementFeePreview = statementShipmentFees(
    opts.selectedRows,
    opts.statementAmounts,
    opts.statementDecisions,
    opts.partyDefaultFee,
  );
  const hasExplicitStatementDeductions = opts.statementDeductions.trim().length > 0;
  const parsedStatementDeductions = hasExplicitStatementDeductions
    ? parseStatementAmount(opts.statementDeductions)
    : null;
  const statementDeductionsInvalid =
    hasExplicitStatementDeductions && parsedStatementDeductions == null;
  const statementFeeBlocked =
    opts.selectedRows.some((row) => row.feeWithholdingBlocked) &&
    !hasExplicitStatementDeductions;
  const statementExpectedTotal = opts.selectedRows.reduce(
    (sum, row) => sum.plus(statementQueueRemaining(row)),
    D(0),
  );
  const statementSelectedCodTotal = opts.selectedRows.reduce(
    (sum, row) =>
      sum.plus(
        statementEffectiveLineCollected(
          row,
          opts.statementAmounts[row.id],
          opts.statementDecisions[row.id],
        ),
      ),
    D(0),
  );
  const statementAutomaticFees = statementFeePreview.total;
  const statementDeductionsNum = hasExplicitStatementDeductions
    ? (parsedStatementDeductions ?? D(0))
    : statementAutomaticFees;
  const statementFeeNeedsExplicit =
    (statementFeePreview.needsExplicit && !hasExplicitStatementDeductions) ||
    statementDeductionsInvalid;
  const statementFeeMismatch =
    !statementFeePreview.needsExplicit &&
    hasExplicitStatementDeductions &&
    parsedStatementDeductions != null &&
    !parsedStatementDeductions.eq(statementAutomaticFees);
  const effectivePoolingRows = buildEffectiveStatementPoolingRows(
    opts.selectedRows,
    opts.statementAmounts,
    opts.statementDecisions,
    opts.partyDefaultFee,
  );
  const pooled = poolBatchFeeWithholding({
    rows: effectivePoolingRows,
    collectedTotal: statementSelectedCodTotal,
    feeUncertain: statementFeePreview.needsExplicit,
    useCommissionForSettlement: opts.useCommissionForSettlement,
    explicitDeduction: hasExplicitStatementDeductions
      ? (parsedStatementDeductions ?? D(0))
      : null,
  });
  return {
    statementFeePreview,
    hasExplicitStatementDeductions,
    statementFeeBlocked,
    statementExpectedTotal,
    statementSelectedCodTotal,
    statementAutomaticFees,
    statementDeductionsNum,
    statementFeeNeedsExplicit,
    statementFeeMismatch,
    statementNetExpected: pooled.netExpectedCash,
  };
}
