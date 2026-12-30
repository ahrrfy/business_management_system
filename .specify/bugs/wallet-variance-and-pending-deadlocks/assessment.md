# Bug Assessment: Wallet Variance Dialog `LIMIT 200` Blindness & Multi-Pending Adjustment Deadlocks (`#2`, `#29`)

- **Slug**: wallet-variance-and-pending-deadlocks
- **Created**: 2026-12-30
- **Source**: pasted text + live production-clone screenshot (`http://127.0.0.1:3020/digital-cards?tab=review`, `media_1798626923633_08ba4432.jpg`)
- **Verdict**: valid
- **Severity**: critical

## Report (verbatim or summarized)

On `http://127.0.0.1:3020/digital-cards?tab=review` (running over the cloned real production database `erp_macos_ui_dev`), opening `معالجة اختلاف الرصيد — جهاز العربية 1` (`ResolveVarianceDialog`) for reconciliation `#9` (`2026-12-30`, expected `122,090`, actual `0`, variance `-122,090`) displays no warning or inline banner for existing pending adjustments, renders the green Owner button `اعتماد وتصحيح الرصيد فوراً`, and fails on click with:

> `تعذّر إنشاء طلب تعديل رصيد مكرر — يوجد بالفعل طلب تعديل رصيد معلّق (#29) على هذه المحفظة. احسم الطلب المعلّق #29 (اعتماداً أو رفضاً أو سحباً) قبل فتح طلب تعديل جديد.`

Attempting to cancel/void the typo reconciliation via `إلغاء المطابقة لإعادة العدّ` inside the same dialog also fails with `CONFLICT` because the checkbox to cancel pending adjustments is hidden.

## Symptom

1. `ResolveVarianceDialog`, `WalletStatementDialog`, and `WalletAdjustDialog` fail to surface historical `PENDING_APPROVAL` wallet adjustments (`#2` from `2026-08-06` and `#29` from `2026-08-15` on `walletId = 1`) once `> 200` subsequent card sales/deposits accumulate on the wallet.
2. When `>= 2` historical unapproved `PENDING_APPROVAL` adjustments exist on a wallet (created before duplicate-pending guards existed), neither approving/applying a fresh physical device reconciliation (`122,090 -> 0`) nor voiding a typo count (`dismissVariance`) can complete in one atomic step, forcing a multi-round rejection ritual (`المعالجة تحتاج إلى معالجة لتتم المعالجة`).
3. Parallel multi-agent audit (`digitalCards`, `decisions/MyWork`, `delivery`) identified companion `LIMIT`-truncation and hidden-blocker defects in `WalletOpsDialogs.tsx`, `walletOpsService.ts`, `finalizeService.listSubscriptions`, `dashboardService.ts`, `reviewResolutionService.getReviewDetails`, `shared/decisionRegistry.ts`, and `0454` migration deduplication.

## Reproduction

1. Load the cloned production database on `127.0.0.1:3320/erp_macos_ui_dev` (`424` `digitalWalletTransactions` rows; `walletId = 1` has `PENDING_APPROVAL` rows `#2` `-179,244.00` and `#29` `+393,845.00` from August 2026).
2. Record a daily reconciliation on `جهاز العربية 1` (`walletId = 1`) with actual balance `0` (`reconciliationId = 9`, `status = VARIANCE_OPEN`, `variance = -122090.00`).
3. Open `/digital-cards?tab=review` and click `معالجة الاختلاف` on reconciliation `#9`.
4. Observe that `ResolveVarianceDialog` shows zero pending-adjustment warning (`hasPendingAdjustment = false`), enter reason `تجريبي`, and click `اعتماد وتصحيح الرصيد فوراً` -> server returns `409 CONFLICT` citing `#29` (or `#2`).
5. Try `إلغاء المطابقة لإعادة العدّ` in the lower section -> server also returns `409 CONFLICT` citing `#29` / `#2`.

## Suspected Code Paths

- `client/src/components/digitalCards/WalletReviewPanels.tsx:292-360, 488-715` — `ResolveVarianceDialog` queries `digitalCards.wallets.statement` (`LIMIT 200` across all transaction types) instead of `digitalCards.wallets.pendingAdjustments({ walletId })`, missing `#2` and `#29`, passing `hasPendingAdjustment={false}` to `DismissWalletVarianceSection`, and blocking fresh reconciliation submission instead of allowing atomic superseding of stale mismatched pending requests.
- `client/src/pages/digitalCards/WalletOpsDialogs.tsx:254-336, 410-445` — `WalletAdjustDialog` never queries `pendingAdjustments({ walletId })` before submitting `requestAdjustment`, and `WalletStatementDialog` omits `PENDING_APPROVAL` rows older than the newest `200` transactions.
- `server/services/digitalCards/walletOpsService.ts:81-84, 803-905, 1277-1325, 1639-1680` —
  - `assertWalletBranch` checks `actor.role !== "admin"` without `&& !actor.isOwner`.
  - `requestAdjustment` blocks with `CONFLICT` (`.limit(1)`) even when a manager/owner submits an authoritative reconciliation fix (`reconciliationId` / `supersedePending: true`) that supersedes stale unapproved requests.
  - `dismissVariance` uses `.limit(1)` when `cancelPendingAdjustment: true`, cancelling only 1 row when `>= 2` historical `PENDING_APPROVAL` rows (`#2`, `#29`) exist.
  - `statement` (`LIMIT 200`) drops older `PENDING_APPROVAL` transactions when no date filter is set.
- `server/services/digitalCards/reviewResolutionService.ts:55-58, 615-647` — `assertBranch` omits `!actor.isOwner`; `getReviewDetails` omits `writeoffRequestedBy`, `writeoffRequestedAt`, and `writeoffReason`.
- `server/services/digitalCards/finalizeService.ts:1654-1752` — `listSubscriptions` applies `.limit(150..300)` before JS search (`q`) and maps `LOSS_REFUND` / `LOSS_REFUND_PENDING` to `"ACTIVE"`.
- `server/services/digitalCards/dashboardService.ts:471-548` — `pendingExecutions` omits `"WRITEOFF_PENDING"`, and `reconciliationStatus` filters `VARIANCE_OPEN` rows to `today` only, hiding yesterday's blocking variance.
- `shared/decisionRegistry.ts:1639, 1652, 1658` — `MyWork` deep-links for wallet adjustments/variances point to `/digital-cards?tab=wallets` instead of `/digital-cards?tab=review`.
- `drizzle/migrations/extras/0454_digital_reconciliations_gifts_expenses.sql:44-55` — `uq_dwrecon_wallet_variance_open` unique index creation lacks a pre-index deduplication `UPDATE` for wallets with `>= 2` historical `VARIANCE_OPEN` rows.

## Root Cause Hypothesis

High confidence (100% verified against live production data on `127.0.0.1:3320`). `wallets.statement` caps results to the newest `200` rows across all movement types (`SALE_CONSUMPTION`, `DEPOSIT`, etc.), whereas `walletId = 1` has `> 200` movements after August 2026. Consequently, August 2026 `PENDING_APPROVAL` rows `#2` and `#29` fall outside the `200`-row window in `ResolveVarianceDialog` and `WalletStatementDialog`, while the backend `FOR UPDATE` guards in `requestAdjustment` and `dismissVariance` query unbounded `PENDING_APPROVAL` rows and abort with `CONFLICT`. Furthermore, pre-guard production data contains two concurrent `PENDING_APPROVAL` adjustments (`#2` and `#29`) on the same wallet, so `.limit(1)` queries only surface or cancel one row at a time.

## Proposed Remediation

**Preferred**:
1. **Atomic Superseding & Multi-Pending Cleanup in `walletOpsService.ts` + `walletsRouter.ts`**:
   - Add optional `supersedePending?: boolean` to `wallets.requestAdjustment`. Fetch all `PENDING_APPROVAL` `ADJUSTMENT` rows on `walletId` (`ORDER BY id ASC`, `.for("update")`). When `supersedePending === true` (or `reconciliationId != null` with `supersedePending !== false`), atomically mark all stale `PENDING_APPROVAL` adjustments on that wallet as `REVERSED` with audit trail (`[استُبدل بتصحيح أحدث: ...]`) before creating (and for `isOwner`, immediately approving + closing `reconciliationId`) the new adjustment in one transaction. When `supersedePending` is not requested on a standalone call, report all blocking `#id`s in the `CONFLICT` message.
   - In `dismissVariance`, lock all `PENDING_APPROVAL` adjustments on `rec.walletId`; when `cancelPendingAdjustment: true`, reverse **all** of them (not `.limit(1)`).
   - In `statement`, when no `from`/`to` date filter is passed, include any older `PENDING_APPROVAL` rows on that wallet so `كشف الحساب` never hides unresolved pending items beyond the 200-row cap.
   - Fix `assertWalletBranch` (`walletOpsService.ts`) and `assertBranch` (`reviewResolutionService.ts`) to allow `actor.isOwner`.
2. **Unbounded `pendingAdjustments` Wiring in `ResolveVarianceDialog` (`WalletReviewPanels.tsx`) & `WalletAdjustDialog` (`WalletOpsDialogs.tsx`)**:
   - Query `trpc.digitalCards.wallets.pendingAdjustments.useQuery({ walletId })` directly in both dialogs.
   - In `ResolveVarianceDialog`, distinguish a `matchingPending` row (same direction & amount as `reconciliation.variance` -> 1-click `approveAndResolveVariance`) from `staleMismatchedPending` rows (`#2`, `#29` -> display clear notice with optional per-row actions while keeping the 1-click `اعتماد وتصحيح الرصيد فوراً` / `إرسال طلب تصحيح` form active with `supersedePending: true`, and passing `hasPendingAdjustment={allPending.length > 0}` to `DismissWalletVarianceSection`).
   - In `WalletAdjustDialog`, display any existing pending adjustments on that wallet and allow replacing them atomically (`supersedePending: true`).
3. **Companion Deadlock & Truncation Fixes**:
   - `shared/decisionRegistry.ts`: point wallet adjustment/variance links to `/digital-cards?tab=review`.
   - `reviewResolutionService.ts`: return `writeoffRequestedBy`, `writeoffRequestedAt`, `writeoffReason` in `getReviewDetails`.
   - `finalizeService.ts`: push `q` filter into SQL in `listSubscriptions` and treat `LOSS_REFUND` / `LOSS_REFUND_PENDING` as `"REVERSED"`.
   - `dashboardService.ts`: include `"WRITEOFF_PENDING"` in `pendingExecutions` and include all open `VARIANCE_OPEN` rows (regardless of `businessDate`) in `reconciliationStatus.open` / `openVarianceTotal`.
   - `0454_digital_reconciliations_gifts_expenses.sql`: deduplicate older `VARIANCE_OPEN` rows per wallet before creating `uq_dwrecon_wallet_variance_open`.

**Files likely to change**:
- `server/services/digitalCards/walletOpsService.ts`
- `server/routers/digitalCards/walletsRouter.ts`
- `client/src/components/digitalCards/WalletReviewPanels.tsx`
- `client/src/components/digitalCards/DismissWalletVarianceSection.tsx`
- `client/src/pages/digitalCards/WalletOpsDialogs.tsx`
- `server/services/digitalCards/reviewResolutionService.ts`
- `server/services/digitalCards/finalizeService.ts`
- `server/services/digitalCards/dashboardService.ts`
- `shared/decisionRegistry.ts`
- `drizzle/migrations/extras/0454_digital_reconciliations_gifts_expenses.sql`
- `server/services/__tests__/digitalCardsLifecyclePackages3To6.test.ts`

**Tests to add or update**:
- Live MySQL integration test in `digitalCardsLifecyclePackages3To6.test.ts` reproducing `> 200` wallet movements + `2` historical `PENDING_APPROVAL` adjustments (`#2`, `#29`) + open reconciliation variance (`122,090 -> 0`), verifying:
  1. `statement` still surfaces older `PENDING_APPROVAL` rows;
  2. `requestAdjustment` with `reconciliationId` / `supersedePending: true` atomically supersedes both `#2` and `#29`, posts `-122,090`, updates wallet balance to `0.00`, and resolves the reconciliation in 1 step;
  3. `dismissVariance` with `cancelPendingAdjustment: true` cancels all `>= 2` pending adjustments on the wallet.
- Existing unit suite (`wave5cSupplyStore.unit.test.ts`) confirming standalone duplicate-pending `CONFLICT` and SOD guards remain intact.

## Risks & Considerations

- **Financial Integrity**: Superseding `PENDING_APPROVAL` adjustments touches zero GL entries and zero wallet balance because `PENDING_APPROVAL` rows have not been posted yet; marking them `REVERSED` with `approvedBy` / `approvedAt` satisfies `verify-digital-cards-integrity.mjs` (`wallet_transaction_shape` invariant: `status = 'REVERSED' -> type = 'ADJUSTMENT' AND approvedBy IS NOT NULL AND approvedAt IS NOT NULL`).
- **Backwards Compatibility**: Preserving `CONFLICT` when `supersedePending` is omitted and `reconciliationId` is null keeps existing caller contracts and unit tests (`wave5cSupplyStore.unit.test.ts`) unbroken.

## Open Questions

- None — 100% reproduced and verified against the cloned production database.
