# Bug Verification: Wallet Variance Dialog `LIMIT 200` Blindness & Multi-Pending Adjustment Deadlocks (`#2`, `#29`)

- **Slug**: wallet-variance-and-pending-deadlocks
- **Tested**: 2026-12-30
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

Verified end-to-end against both the isolated MySQL test database (`erp_session_print_system_overhaul_test`) and the live cloned 50,257-invoice production database (`127.0.0.1:3320/erp_macos_ui_dev` + `http://127.0.0.1:3020/digital-cards?tab=review`). `ResolveVarianceDialog` now displays both historical August 2026 pending adjustments (`#29` and `#2`), allows 1-click Owner superseding + reconciliation `#9` closure (`122,090 -> 0.00`), exposes the multi-pending cancellation checkbox (`(2)`) for typo recounts, and passes all 52 repository guards and the production build with zero regressions.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| Reproduction (post-fix, live DB probe) | Rolled-back transaction probe on real production clone (`walletId = 1`, `reconciliationId = 9`, `#29` & `#2` pending) | pass | `autoApproved: true`, `reconciliationClosed: true`, `balanceAfter: "0.00"`, `afterPendingCount: 0`, `rec9Status: "RESOLVED"` |
| Reproduction (post-fix, live UI DOM) | Playwright/Brave inspection of `http://127.0.0.1:3020/digital-cards?tab=review` opening `معالجة الاختلاف` on reconciliation `#9` | pass | `has29And2Notice: true`, `hasPluralCancelCheckbox: true`, `hasOwnerApproveButton: true`, `0` page/API errors (`prod_clone_resolve_variance_fixed.png`) |
| New / updated tests | `DATABASE_URL="$TEST_DATABASE_URL" pnpm vitest run server/services/__tests__/digitalCardsLifecyclePackages3To6.test.ts` | pass | `6/6` live MySQL integration tests passed |
| Regression suite | `pnpm vitest run --config vitest.unit.config.ts server/services/__tests__/wave5cSupplyStore.unit.test.ts` | pass | `18/18` unit tests passed (duplicate-pending `CONFLICT` & SOD guards preserved) |
| Lint / type-check / 52 guards / build | `pnpm check && pnpm check:lint && pnpm check:guards && pnpm build` | pass | `0` TS errors, `0` ESLint warnings, `52/52` guards green, production bundle `ce6676b34c...` built |

## Output Excerpts

```text
REAL_PROD_REC9_PROBE: {"beforePendingIds":[29,2],"stmtPendingIds":[29,2],"fixRes":{"transactionId":550,"autoApproved":true,"reconciliationClosed":true,"balanceAfter":"0.00"},"afterPendingCount":0,"rec9Status":"RESOLVED","wallet1BalanceAfter":"0.00"}
✓ server/services/__tests__/digitalCardsLifecyclePackages3To6.test.ts (6 tests) 4156ms
✓ نجح جميع الحرّاس (52/52) في 91.8s
web release erp: ce6676b34c9b9f543e4453ab384a8de0e0ef635fb1fd14a1c6035240d787a56d (699 files)
```

## Residual Risks

- Reconciliation `#9` and historical pending adjustments `#29` and `#2` on `127.0.0.1:3320/erp_macos_ui_dev` were intentionally rolled back after backend verification so the operator can execute the 1-click resolution directly in their active `http://127.0.0.1:3020/digital-cards?tab=review` browser session.

## Recommendation

Close the bug — verified end-to-end across service, router, database invariants, 52 repository guards, and live browser DOM over real production data.
