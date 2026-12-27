# Bug Verification: AR Bad-Debt Write-Off Read/Write Parity & Reversal Safety

- **Slug**: ar-bad-debt-writeoff-parity
- **Tested**: 2026-12-26
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

Verified balanced `ADJUST_AR_BAD_DEBT_WRITEOFF` and `ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL` posting intents and preserved 100% `openBalance.test.ts` SQL/TS parity (43/43 tests) without perturbing `SIGNED` reconciliation predicates.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| New / updated tests | `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts server/services/__tests__/pr4CommissionsAndBadDebt.unit.test.ts` | pass | 6/6 tests passed |
| Regression suite | `TZ=UTC node ./node_modules/vitest/vitest.mjs run --config vitest.unit.config.ts shared/predicates/openBalance.test.ts` | pass | 43/43 tests passed |

## Output Excerpts

`Test Files 2 passed (2) | Tests 49 passed (49)`

## Residual Risks

- None on write-off read/write parity.

## Recommendation

Close the bug — verified end-to-end across read predicates, write mutations, and posting engine policies.
