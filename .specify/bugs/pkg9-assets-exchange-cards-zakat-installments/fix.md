# Package 9 Fix Record (`pkg9-assets-exchange-cards-zakat-installments`)

## Remediations Applied

1. **Fixed Assets (`assets/lifecycle.ts`, `update.ts`, `create.ts`, `import.ts`, `reclassify.ts`, `dispose.ts`, `assetsService.ts`, `assetsRouter.ts`)**
   - Blocked custody handover and maintenance on `retired` assets (`status === "disposed" || status === "retired"`), closing retired-asset resurrection.
   - Replaced raw `Error` throws with structured `TRPCError(appErrorMessage)` across `lifecycle.ts` and `update.ts`.
   - Guarded `OPENING_EQUITY` lines behind `if (netBookValue.gt(0))` across `create.ts`, `import.ts`, and `reclassify.ts` so fully depreciated opening assets (`NBV = 0`) post cleanly.
   - Capped opening-asset disposal catch-up depreciation to post-system elapsed months (`monthlyShare * elapsedMonths`) matching `monthlyDepreciation.ts`, gated cash disposal proceeds (`proceeds > 0`) to Owner/Admin, stamped `internalNote: "ASSET_DISPOSAL:<id>"`, and added atomic `reverseAssetDisposal` + `assets.reverseDisposal`.

2. **Card & Telecom Accounts (`cardAccountService.ts`, `cardAccountRouter.ts`)**
   - Replaced full-branch `SELECT ... FROM receipts ... FOR UPDATE` in `settleCardBatchToTreasury` with per-`(branchId, accountKind)` `withTxNamedLock` after `lockCashSourceForUpdate(TREASURY)`, eliminating POS card stalls and ABBA deadlocks.
   - Stamped `voucherNumber`, `voucherDate`, `signatureHash`, `approvedBy`, and `approvedAt` on all batch settlement and reversal receipts.
   - Added Maker-Checker SoD on `reverseCardBatchSettlement` (`resolvedActor.isOwner || createdBy !== actor.userId`).
   - Generalized batch settlement & reversal to support `TELECOM` (`TELECOM_BALANCE`, `TBS-*`) alongside `CARD` (`CARD_BANK`, `CBS-*`).
   - Added `deleteCardReconciliation` + `cardAccount.deleteReconciliation`.

3. **Zakat & Sadaqah (`disbursementHelper.ts`, `zakatService.ts`, `sadaqahService.ts`, `zakatSadaqahRouter.ts`)**
   - Fixed `reverseCharityDisbursement` to check `assertPeriodOpen(tx, now)` instead of `disb.executedAt`, lock `cashSource` before `receipts`, and sign the compensating `IN` receipt with `computeSignature`.
   - Added `voidSadaqahRun` (detaches allocations, recalculates carryovers, and clears unpaid stuck runs like `2027-01` `#4`) and `deleteZakatDraft` (`zakatSadaqah.voidSadaqahRun` & `zakatSadaqah.deleteZakatDraft`).
   - Fixed `branchId: 0` audit bug in `voidZakatAssessment` and increased/parameterized pagination limits on `listSadaqahMonthlyRuns` and `listZakatAssessments`.

4. **Foreign Currency Exchange (`exchange/reverse.ts`, `approveDeposit.ts`, `deposit.ts`, `withdraw.ts`, `buyUsd.ts`, `statement.ts`, `exchangeHouseService.ts`, `exchangeRouter.ts`)**
   - Fixed inverted `isOwner`/SoD checks in `reverse.ts` using `resolveApprovalActor(tx, actor)`.
   - Removed hardcoded `currency = "USD"` filter from `listPendingExchangeDeposits` (showing pending IQD deposits too) and unblocked unassigned central accountants (`branchId = 0`) in `approveExchangeDeposit` and `rejectPendingExchangeDeposit`.
   - Made Owner USD deposit auto-approval atomic inside Tx 1 (`approveExchangeDepositInTx`) and logged `exchange.approveDeposit` audit in `exchangeRouter.ts`.
   - Added `payloadHash` idempotency verification to `deposit.ts`, `withdraw.ts`, and `buyUsd.ts`, and signed IQD withdrawal `TREASURY` receipts with `voucherNumber`/`voucherDate`/`signatureHash`/`approvedBy`/`approvedAt`.
   - Added `sellUsdAtExchange` + `exchange.sellUsd` rail, and bounded/branch-scoped/hardened `getExchangeStatement` against raw HTTP 500 crashes on legacy rows.

5. **Installments (`installmentRouter.ts`, `installment/queries.ts`, `installment/plan.ts`, `installmentService.ts`)**
   - Passed `isOwner: ctx.user.isOwner === true` in every `installmentRouter` mutation/query and hardened `restrictionFor` to fail-closed (`FORBIDDEN`) when a non-cross-branch user has `branchId == null`.
   - Included `"BOUNCED"` lines in `dueSoon()`.
   - Blocked `createPlan()` on invoices with active COD delivery consignments (`notInArray(status, ["CANCELLED", "RETURNED", "DELIVERED", "REMITTED"])`).
   - Added atomic `reschedulePlan` + `installment.reschedule` to reschedule remaining unpaid lines without touching paid lines.
