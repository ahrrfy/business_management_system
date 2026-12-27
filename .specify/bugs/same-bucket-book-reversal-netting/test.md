# Bug Verification: Same-Bucket Book-Reversal Netting Across Expense, Cash-Drop, and Voucher Cancellations

- **Slug**: same-bucket-book-reversal-netting
- **Tested**: 2026-12-26
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

Verified 1-to-1 same-shift, same-bucket netting across all 4 non-physical reversal families (`CORR-REV-*`, `CANCEL-VCH-*`, `CANCEL-EXP-*`, `CD-CANCEL-*`) while keeping cross-shift/cross-bucket reversals untouched.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| New / updated tests | `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/bookReversalNetting.unit.test.ts` | pass | 3/3 tests passed |
| Posting engine & profile suite | `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/postingEngine.test.ts server/services/__tests__/postingProfiles.test.ts` | pass | 41/41 tests passed |

## Output Excerpts

`Test Files 3 passed (3) | Tests 44 passed (44)`

## Residual Risks

- None for the four cash reversal receipt families.

## Recommendation

Close the bug — verified across in-memory shift breakdowns and MySQL aggregate cash-flow queries.
