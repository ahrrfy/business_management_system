# Bug Assessment: Same-Bucket Book-Reversal Netting Across Expense, Cash-Drop, and Voucher Cancellations

- **Slug**: same-bucket-book-reversal-netting
- **Created**: 2026-12-26
- **Source**: pasted text (Forensic Audit Axis 4 — `bookReversalNetting.ts`)
- **Verdict**: valid
- **Severity**: high

## Report (verbatim or summarized)

`server/services/cash/bookReversalNetting.ts` nets only `CORR-REV-*` (`SALE_CORRECTION_REVERSAL`) receipt pairs and fails to net same-shift, same-bucket compensating reversal pairs for `CANCEL-EXP-*` (`expenseService.ts`), `CD-CANCEL-*` (`cashDropService.ts`), and `CANCEL-VCH-*` (`voucher/cancel.ts` & `voucher/approval.ts`), inflating gross inflows and outflows in shift Z-reports, treasury cash-flow charts, open-shifts summaries, and day-close reconciliation.

## Symptom

When a cashier records and cancels an expense, pending cash drop, or voucher within the same open shift and cash bucket, `expectedCash` stays accurate (`+X - X = 0`), but gross `otherCashIn`/`inflow` and `expenses`/`cashDrops`/`outflow` include phantom non-physical cash movements.

## Reproduction

1. In an open shift (`DRAWER`, `CASH`), record a 25,000 IQD expense (`OUT / COMPLETED -> REVERSED`) and cancel it in the same shift (`IN / COMPLETED`, `referenceNumber = CANCEL-EXP-<id>`).
2. Run `filterNettedSameBucketCorrectionReceipts` or SQL queries using `notNettedSaleCorrectionReversalRawSql`: both rows survive, inflating `expenses` by 25,000 and `otherCashIn` by 25,000.

## Suspected Code Paths

- `server/services/cash/bookReversalNetting.ts:5-252` — JS filter and SQL predicate only recognize `CORR-REV-*`.
- `server/services/expenseService.ts:2738-2753` — inserts `CANCEL-EXP-${expenseId}` without stamping original receipt ID in `internalNote`.
- `server/services/cashDropService.ts:557-579` — inserts `CD-CANCEL-${inRec.id}` without stamping paired drawer `outRec.id` in `internalNote`.

## Root Cause Hypothesis

Confidence: high. `bookReversalNetting.ts` was originally built for invoice correction reversals (`CORR-REV-*`) and never extended to the other three same-bucket compensating receipt families (`CANCEL-VCH-*`, `CANCEL-EXP-*`, `CD-CANCEL-*`).

## Proposed Remediation

**Preferred**:
1. Stamp explicit traceable `internalNote` metadata on newly created `CANCEL-EXP-*` (`EXPENSE_CANCEL_REVERSAL:<expenseId>:<origReceiptId>`) and `CD-CANCEL-*` (`CASH_DROP_CANCEL_REVERSAL:<treasuryInId>:<drawerOutId>`) receipts.
2. Extend `filterNettedSameBucketCorrectionReceipts` and `buildNotNettedPairSql` in `server/services/cash/bookReversalNetting.ts` to net 1-to-1 same-branch, same-shift, same-bucket, same-payment-method, equal-amount opposite-direction pairs across all four families (`CORR-REV-*`, `CANCEL-VCH-*`, `CANCEL-EXP-*` with `expenses` fallback for historical rows, and `CD-CANCEL-*` with `CD-*` description/reference fallback for historical rows).

**Files likely to change**:
- `server/services/cash/bookReversalNetting.ts`
- `server/services/expenseService.ts`
- `server/services/cashDropService.ts`
- `server/services/__tests__/bookReversalNetting.unit.test.ts`

**Tests to add or update**:
- Unit tests verifying 1-to-1 same-bucket netting and cross-shift/cross-bucket non-netting across `CORR-REV-*`, `CANCEL-VCH-*`, `CANCEL-EXP-*`, and `CD-CANCEL-*` in both JS and generated SQL.

## Risks & Considerations

- Cross-shift or cross-bucket reversals (e.g., original `DRAWER` shift already closed so cancellation landed in `TREASURY`) MUST NOT be netted, preserving exact shift handover boundaries.

## Open Questions

- None.
