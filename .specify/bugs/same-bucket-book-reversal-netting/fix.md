# Bug Fix: Same-Bucket Book-Reversal Netting Across Expense, Cash-Drop, and Voucher Cancellations

- **Slug**: same-bucket-book-reversal-netting
- **Fixed**: 2026-12-26
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Extended `server/services/cash/bookReversalNetting.ts` (both JS `filterNettedSameBucketCorrectionReceipts` and SQL `buildNotNettedPairSql`) to net 1-to-1 same-shift, same-bucket compensating reversal pairs across `CORR-REV-*`, `CANCEL-VCH-*`, `CANCEL-EXP-*`, and `CD-CANCEL-*`, and stamped explicit reversal metadata on new cancelled expense and cash-drop receipts.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/services/cash/bookReversalNetting.ts` | modified | Added 1-to-1 same-shift/same-bucket netting for `CANCEL-VCH-*`, `CANCEL-EXP-*`, and `CD-CANCEL-*` alongside `CORR-REV-*`. |
| `server/services/expenseService.ts` | modified | Stamped `EXPENSE_CANCEL_REVERSAL:<expenseId>:<origReceiptId>` on `CANCEL-EXP-*` receipts. |
| `server/services/cashDropService.ts` | modified | Stamped `CASH_DROP_CANCEL_REVERSAL:<treasuryInId>:<drawerOutId>` on `CD-CANCEL-*` receipts. |
| `server/services/__tests__/bookReversalNetting.unit.test.ts` | added | Added unit tests for all 4 reversal families, cross-bucket non-netting, and generated MySQL SQL predicates. |
| `vitest.unit.config.ts` | modified | Registered `bookReversalNetting.unit.test.ts` in `UNIT_TEST_FILES`. |

## Tests Added or Updated

- `server/services/__tests__/bookReversalNetting.unit.test.ts` — verifies 4-family same-bucket netting, cross-bucket isolation, and SQL clause generation.

## Local Verification

- Commands run: `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/bookReversalNetting.unit.test.ts` → 3/3 passed.

## Deviations from Assessment

None.

## Follow-ups

- Verify `postingProfiles.test.ts` and full `pnpm check` in Phase 1 completion gate.
