# Package 10 Assessment (`pkg10-manual-journals-statutory-yearend-audits`)

## Scope
Manual Journals (`accountsRouter.ts`, `manualJournalService.ts`), Missed Daily Count Exceptions (`missedDailyCountExceptionRouter.ts`, `missedDailyCountException.ts`), Statutory Accounting (`statutoryAccountingRouter.ts`, `statutoryAccounting.ts`, `statutoryReports.ts`), Year-End Close (`yearEndRouter.ts`, `yearEndService.ts`, `YearEnd.tsx`), Credit Approvals (`creditApprovalRouter.ts`, `creditApprovalService.ts`, `CreditApprovals.tsx`), AR/AP Reminders (`arRemindersRouter.ts`, `apRemindersRouter.ts`, `apRemindersService.ts`, `APReminders.tsx`), and Self-Approval Audit (`selfApprovalReport.ts`, `shared/selfApprovalKinds.ts`, `Reconcile.tsx`).

## Verified Defect Inventory

### Manual Journals
1. **`accountsRouter.ts:130`**: falsifies `isOwner: true` for non-owner `admin` accounts.
2. **`FORBIDDEN_MANUAL_JOURNAL_ROLES` (`manualJournalService.ts:36-41`)**: allows direct manual journal posting to subledger control accounts (`CARD_BANK`, `TELECOM_BALANCE`, `PAYMENT_WALLET`, `EXCHANGE_*`, `DELIVERY_FLOAT`, `EMPLOYEE_ADVANCES`, `CONSIGNMENT_PAYABLE`, `FIXED_ASSETS`, `ACCUMULATED_DEPRECIATION`), causing permanent GL-vs-subledger drift.
3. **Missing reversal rail, ABBA deadlock, `runtime.mode === "OFF"`, unvalidated dates & `escLike`**:
   - No `reverseManualJournal` endpoint/service rail.
   - Customer/supplier balance adjustments run in arbitrary caller line order (ABBA deadlock risk).
   - No guard when `runtime.mode === "OFF"` (`runtime.cycleId == null`).
   - `listManualJournals` lacks `YYYY-MM-DD` validation on `from`/`to` and `escLike(search)`.

### Missed Daily Count Exceptions
4. **Owner auto-approve overflows `varchar(64)` `clientRequestId` and runs non-atomically outside Tx 1** (`missedDailyCountException.ts:670-683`): `"owner-auto-" + clientRequestId` reaches 75 chars, crashing Tx 2 with `ER_DATA_TOO_LONG` and leaving owner requests stuck in `PENDING`.
5. **Stale session `actor.isOwner` in `decideMissedDailyCountException` (`line 756`)** instead of DB `resolveApprovalActor(tx, actor)`, and missing `revoke` rail for mistaken approvals.

### Statutory Accounting
6. **`approveStatutoryProfile` (`statutoryAccounting.ts:576-585`)**: unbatched `UPDATE journalLines` without `lockFinancialPostingGate(tx)`, no Maker-Checker SoD check, and no `deleteDraftProfile` rail.
7. **`statutoryReports.ts:830,940`**: `getStatutoryAccountLedgerExport` / `getStatutoryGeneralJournalExport` hard-cap at 10,000 rows without offset/pagination cursor support for chunked exports.

### Year-End Close & UI `isOwner` Checks
8. **`yearEndRouter.ts:104-136`**: owner auto-approved reopen logs only `yearEnd.reopen.request` (omitting `yearEnd.reopen.approve`); no `withdrawReopenRequest` rail for non-owner makers; `YearEnd.tsx`, `Reconcile.tsx`, `APReminders.tsx`, and `CreditApprovals.tsx` check `role === "admin"` ignoring `isOwner`.

### Credit Approvals & AR/AP Reminders
9. **`creditApprovalRouter.ts` & `creditApprovalService.ts`**: `resolveCreditApprovalBranch` and `activeForCustomer` ignore `isOwner`; `cancel` overflows `varchar(255)` `notes`; `createApproval` omits `deletedAt != null` check; `validateApproval` lacks active-owner exception; `customerOptions` hides cross-branch customers without prior invoices in that branch.
10. **`apRemindersService.ts` & `arRemindersRouter.ts`/`apRemindersRouter.ts`**: `assertSupplierHasBranchPO` deadlocks opening-balance, asset, and consignment suppliers; `moneyStr` lacks numeric regex validation.

### Self-Approval Audit (`selfApprovalReport.ts`)
11. **False positives, blind spots, and non-sargable scans**:
    - Exclude non-owner `charityDisbursements` and asset disposal receipts from `receipts` query.
    - Add missing owner self-approval flows (`yearEndClose`, `yearEndReopen`, `missedDailyCountException`, `exchangeUsdDeposit`, `zakatAssessment`, `sadaqahMonthlyRun`, `creditApproval`, `deliveryWriteoff`, `fulfillmentCharge`).
    - Replace non-sargable `DATE(COALESCE(...))` with indexed range bounds (`baghdadDayRangeUtc`) and add safe per-source row caps.
