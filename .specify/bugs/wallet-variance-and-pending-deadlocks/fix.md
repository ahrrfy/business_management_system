# Bug Fix: Wallet Variance Dialog `LIMIT 200` Blindness & Multi-Pending Adjustment Deadlocks (`#2`, `#29`)

- **Slug**: wallet-variance-and-pending-deadlocks
- **Fixed**: 2026-12-30
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Wired `ResolveVarianceDialog` and `WalletAdjustDialog` to query unbounded `digitalCards.wallets.pendingAdjustments({ walletId })` instead of relying on the `LIMIT 200` wallet statement slice, added atomic superseding (`supersedePending`) and multi-pending cleanup in `walletOpsService` (`requestAdjustment`, `approveAdjustment`, `dismissVariance`, and `statement`), and resolved companion `LIMIT`-truncation / cross-branch `isOwner` / dashboard visibility gaps discovered during the parallel multi-agent audit.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/services/digitalCards/walletOpsService.ts` | modified | Allowed `actor.isOwner` in `assertWalletBranch`; added atomic `supersedePending` multi-row cleanup in `requestAdjustment`; auto-cleared leftover stale `PENDING_APPROVAL` adjustments when `approveAdjustment` closes an open reconciliation; prepended older `PENDING_APPROVAL` rows in `statement`; updated `dismissVariance` (`cancelPendingAdjustment`) to cancel all pending adjustments on the wallet instead of `.limit(1)`. |
| `server/routers/digitalCards/walletsRouter.ts` | modified | Added optional `supersedePending` boolean to `digitalCards.wallets.requestAdjustment`. |
| `client/src/components/digitalCards/WalletReviewPanels.tsx` | modified | Queried `pendingAdjustments({ walletId })` in `ResolveVarianceDialog`; displayed stale mismatched pending requests (`#29`, `#2`) in an amber notice while keeping 1-click reconciliation submission active (`supersedePending: true`); passed accurate `hasPendingAdjustment` and `pendingCount` to `DismissWalletVarianceSection`. |
| `client/src/components/digitalCards/DismissWalletVarianceSection.tsx` | modified | Displayed accurate plural count (`pendingCount`) when cancelling multiple pending adjustments with a recount. |
| `client/src/pages/digitalCards/WalletOpsDialogs.tsx` | modified | Queried `pendingAdjustments({ walletId })` in `WalletAdjustDialog`, displayed existing pending requests, and passed `supersedePending: true` on submit. |
| `server/services/digitalCards/reviewResolutionService.ts` | modified | Allowed `actor.isOwner` in `assertBranch` and selected `writeoffRequestedBy`, `writeoffRequestedAt`, `writeoffReason` in `getReviewDetails`. |
| `server/services/digitalCards/finalizeService.ts` | modified | Pushed `q` search predicate into SQL in `listSubscriptions` before `.limit(...)` and mapped `LOSS_REFUND` / `LOSS_REFUND_PENDING` to `"REVERSED"`. |
| `server/services/digitalCards/dashboardService.ts` | modified | Included `"WRITEOFF_PENDING"` in `pendingExecutions` and included all `VARIANCE_OPEN` rows across dates in `reconciliationStatus`. |
| `shared/decisionRegistry.ts` | modified | Pointed `digitalCards.wallet.adjustment.approve`, `.reject`, and `variance.resolve` deep-links to `/digital-cards?tab=review`. |
| `drizzle/migrations/extras/0454_digital_reconciliations_gifts_expenses.sql` | modified | Deduplicated older `VARIANCE_OPEN` rows per wallet before creating `uq_dwrecon_wallet_variance_open`. |
| `server/services/__tests__/digitalCardsLifecyclePackages3To6.test.ts` | added test | Added live-MySQL test verifying `> limit` statement visibility, 1-step Owner superseding of 2 stale pending adjustments + reconciliation closure, and multi-row `dismissVariance` cancellation. |

## Tests Added or Updated

- `server/services/__tests__/digitalCardsLifecyclePackages3To6.test.ts::Spec-Kit Bug Fix` — verifies older `PENDING_APPROVAL` visibility beyond `statement` `limit`, atomic superseding of 2 historical `PENDING_APPROVAL` rows (`#2`, `#29`) during 1-step Owner reconciliation fix (`122,090 -> 0`), and multi-pending cancellation in `dismissVariance`.

## Local Verification

- Commands run:
  - `pnpm check` (`tsc --noEmit`) → passed (`0` errors)
  - `pnpm check:lint` (`eslint . --max-warnings 0`) → passed (`0` warnings)
  - `pnpm vitest run --config vitest.unit.config.ts server/services/__tests__/wave5cSupplyStore.unit.test.ts` → passed (`18/18` tests)

## Deviations from Assessment

None.

## Follow-ups

- Execute `/speckit-bug-test slug=wallet-variance-and-pending-deadlocks` across the live MySQL integration suite, 52 repository guards, production build, and live browser DOM verification on `http://127.0.0.1:3020/digital-cards?tab=review`.
