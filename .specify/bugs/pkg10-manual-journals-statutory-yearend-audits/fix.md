# Package 10 Fix Summary (`pkg10-manual-journals-statutory-yearend-audits`)

## Applied Surgical Fixes

### 1. Manual Journals (`accountsRouter.ts`, `manualJournalService.ts`)
- Fixed `accountsRouter.createManualJournal` `isOwner` propagation to check `isOwner === true` instead of treating non-owner `admin` as owner.
- Added strict `YYYY-MM-DD` validation on `listManualJournals` `from`/`to` inputs and escaped `search` via `escLike` with `ESCAPE '!'`.
- Expanded `FORBIDDEN_MANUAL_JOURNAL_ROLES` to block direct manual journal entry on subledger control accounts (`CARD_BANK`, `TELECOM_BALANCE`, `PAYMENT_WALLET`, `CHECKS_RECEIVABLE`, `EXCHANGE_*`, `FOREIGN_CASH_USD`, `DIGITAL_WALLET`, `DELIVERY_FLOAT`, `EMPLOYEE_ADVANCES`, `CONSIGNMENT_PAYABLE`, `FIXED_ASSETS`, `ACCUMULATED_DEPRECIATION`, `GRNI`).
- Aggregated and sorted AR/AP customer/supplier deltas ascending before locking/updating balances to prevent ABBA deadlocks.
- Guarded corrupt active/shadow double-entry cycles (`runtime.mode !== "OFF" && !runtime.cycleId`).
- Added full atomic reversal rail `reverseManualJournal` + `accounts.reverseManualJournal` with `MANUAL_JOURNAL_REV:<id>` idempotency/double-reversal guard, period lock check, branch scoping, and audit trail.

### 2. Missed Daily Count Exceptions (`missedDailyCountException.ts`, `missedDailyCountExceptionRouter.ts`)
- Moved owner auto-approval inside the same atomic transaction (`decideMissedDailyCountExceptionInTx`) with a bounded 59-char `owner-auto:<sha256[:48]>` `clientRequestId` (eliminating `varchar(64)` overflow and orphaned `PENDING` rows).
- Replaced stale session `actor.isOwner` with DB-verified `resolveApprovalActor(tx, actor)` inside `decideMissedDailyCountExceptionInTx`.
- Added `revokeMissedDailyCountException` + `missedDailyCountException.revoke` for revoking mistaken approvals while the period is open.

### 3. Statutory Accounting (`statutoryAccounting.ts`, `statutoryReports.ts`, `statutoryAccountingRouter.ts`)
- Added `lockFinancialPostingGate(tx)` before updating `journalLines` in `approveStatutoryProfile`.
- Enforced Maker-Checker SoD (`enforceSoD: true` from router, owner bypass via `isActiveOwnerTx`).
- Added `deleteDraftStatutoryProfile` + `statutoryAccounting.deleteDraftProfile` for cleaning up unapproved drafts.
- Added optional `offset` pagination support to `getStatutoryAccountLedgerExport`, `getStatutoryGeneralJournalExport`, and `accountLedgerExport` so ledgers exceeding 10,000 rows can be exported in chunks without breaking `requireCompleteExport`.

### 4. Year-End, Cash Remediation & Owner UI Parity (`yearEndService.ts`, `yearEndRouter.ts`, `cashRemediationRouter.ts`, `YearEnd.tsx`, `Reconcile.tsx`, `APReminders.tsx`, `CreditApprovals.tsx`)
- Logged `yearEnd.reopen.approve` atomically when owner auto-approves `yearEnd.requestReopen`.
- Added `withdrawYearEndReopen` + `yearEnd.withdrawReopen` so makers (or active owner) can withdraw pending reopen requests.
- Enforced explicit `FORBIDDEN` in `cashRemediationRouter.dryRun` when a branch-restricted user passes another branch's ID.
- Updated `isAdmin`/`canApprove`/`canPickBranch` checks in `YearEnd.tsx`, `Reconcile.tsx`, `APReminders.tsx`, and `CreditApprovals.tsx` to include `me.data?.isOwner === true`.

### 5. Credit Approvals & AR/AP Reminders (`creditApprovalRouter.ts`, `creditApprovalService.ts`, `apRemindersService.ts`, `arRemindersRouter.ts`, `apRemindersRouter.ts`)
- Switched `resolveCreditApprovalBranch` and `activeForCustomer` to `canCrossBranches`.
- Added `isNull(customers.deletedAt)` and broadened `customerOptions` to include work-order customers per branch and all active customers for cross-branch actors.
- Clamped cancelled `notes` to `.slice(0, 255)` in `creditApproval.cancel`.
- Blocked deleted customers in `createApproval` and allowed active DB owners (`isActiveOwnerTx`) to consume their own credit approval (captured in Self-Approval Audit).
- Broadened `assertSupplierHasBranchPO` to accept branch-scoped `accountingEntries` (`OPENING`/`PURCHASE`/`ADJUST`/`PURCHASE_RETURN`) and `fixedAssets` in addition to `purchaseOrders`.
- Tightened `moneyStr` regex in `arRemindersRouter.ts` and `apRemindersRouter.ts`.

### 6. Self-Approval Audit (`shared/selfApprovalKinds.ts`, `server/services/audit/selfApprovalReport.ts`)
- Excluded `charityDisbursements` and operational execution receipts (`ASSET_DISPOSAL:%`, `CARD_BATCH_%`, `EXCHANGE_WITHDRAW_IQD:%`) from `receipts` to eliminate false positives.
- Added 7 owner self-approval kinds (`yearEndClose`, `yearEndReopen`, `missedDailyCountException`, `zakatAssessment`, `sadaqahMonthlyRun`, `creditApproval`, `exchangeUsdDeposit`).
- Replaced non-sargable `DATE(COALESCE(...))` with indexed `baghdadDayRangeUtc` range bounds and capped each source query at 500 rows.
