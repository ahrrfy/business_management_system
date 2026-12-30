# Package 9 Assessment (`pkg9-assets-exchange-cards-zakat-installments`)

## Scope
Fixed Assets (`assets/*`, `assetsRouter.ts`), Card & Telecom Accounts (`cardAccountService.ts`, `cardAccountRouter.ts`), Zakat & Sadaqah (`zakatService.ts`, `sadaqahService.ts`, `disbursementHelper.ts`, `zakatSadaqahRouter.ts`), Foreign Currency Exchange (`exchange/*`, `exchangeRouter.ts`), and Installments (`installment/*`, `installmentRouter.ts`).

## Verified Defect Inventory

### Fixed Assets
1. **Retired asset resurrection (`assets/lifecycle.ts:25,104,331-334`)**: `handoverCustody` and `addMaintenance` reject only `disposed` (not `retired`), allowing `retired -> maintenance -> active` resurrection and double depreciation/disposal.
2. **Fully depreciated opening assets (`NBV = 0`) crash GL posting (`assets/create.ts:210-217`, `import.ts:408-416`, `reclassify.ts:150-160`)**: unconditional `creditLine("OPENING_EQUITY", 0)` fails double-entry posting when `accumulatedDepreciation === purchaseValue`.
3. **Disposal governance & lifecycle gaps (`assets/dispose.ts`, `update.ts`, `lifecycle.ts`, `assetsRouter.ts`)**:
   - Non-owner `assets/FULL` users self-approve cash disposal receipts (`approvedBy = createdBy`).
   - Opening-asset disposal catch-up depreciation is uncapped (unlike `monthlyDepreciation.ts:95`).
   - Raw `new Error(...)` throws surface as HTTP 500 in `lifecycle.ts` and `update.ts`.
   - Zero reversal rail exists despite `update.ts:75` instructing `"يلزم تصحيح مستند الإخراج أولاً"`.

### Card & Telecom Accounts
4. **Full-branch `SELECT ... FROM receipts ... FOR UPDATE` (`cardAccountService.ts:793-798`)**: locks every historical `CARD` receipt row in the branch during batch settlement, stalling POS card sales and causing ABBA deadlocks.
5. **Receipt signatures, SoD, `TELECOM` settlement & reconciliation deletion (`cardAccountService.ts`, `cardAccountRouter.ts`)**:
   - Batch settlement and reversal receipts lack `voucherNumber`, `voucherDate`, `signatureHash`, `approvedBy`, `approvedAt`.
   - `reverseCardBatchSettlement` has no SoD check (creator can self-reverse immediately).
   - `TELECOM` (Zain Cash) lacks a batch settlement-to-treasury rail.
   - Mistaken `cardReconciliations` snapshots cannot be voided/deleted.

### Zakat & Sadaqah
6. **`reverseCharityDisbursement` month-close deadlock, lock order & unsigned receipt (`disbursementHelper.ts:402-521`)**:
   - Checks `assertPeriodOpen(tx, disb.executedAt)` instead of `now` (where reversal actually posts), permanently deadlocking cross-month reversals.
   - Locks `charityDisbursements -> receipts` without locking `cashSource` (`lockCashSourceForUpdate`) first.
   - Compensating `IN` receipt omits `signatureHash`.
7. **Charity lifecycle & pagination gaps (`zakatSadaqahRouter.ts`, `zakatService.ts`, `sadaqahService.ts`)**:
   - Missing `voidSadaqahRun` (fixes stuck runs like `2027-01` `#4`) and `deleteZakatDraft` (`voidZakatAssessment` rejects `DRAFT`).
   - `branchId: 0` written into `logAuditTx` for branchless owners (`zakatService.ts:1271`, `zakatSadaqahRouter.ts:98`).
   - Hardcoded `LIMIT 48`/`50` truncation without pagination (`sadaqahService.ts:1784`, `zakatService.ts:1306`).

### Foreign Currency Exchange
8. **Inverted `isOwner`/SoD in `exchange/reverse.ts:359-371`**: uses `actor.role !== "admin"` instead of `!resolvedActor.isOwner`, blocking non-admin owners and letting non-owner admins self-reverse.
9. **Pending IQD deposits hidden & central accountant deadlocked (`approveDeposit.ts:27,95,294`)**: `listPendingExchangeDeposits` hardcodes `currency = "USD"` hiding pending IQD deposits; `approveExchangeDeposit`/`rejectPendingExchangeDeposit` reject unassigned central accountants (`branchId = 0`).
10. **Non-atomic owner USD auto-approval, idempotency hash, unsigned withdrawal receipts, missing `sellUsd` / opening edit (`deposit.ts`, `withdraw.ts`, `buyUsd.ts`, `statement.ts`, `exchangeRouter.ts`)**:
    - Owner USD auto-approval runs outside Tx 1 and skips audit log (`exchange.approveDeposit`).
    - `deposit.ts`/`withdraw.ts`/`buyUsd.ts` omit `payloadHash` idempotency verification.
    - IQD withdrawal receipts omit `voucherNumber`/`voucherDate`/`signatureHash`/`approvedBy`/`approvedAt`.
    - No `sellUsd` rail (USD->IQD conversion); `getExchangeStatement` lacks `LIMIT`, branch scoping, and throws raw `Error` (HTTP 500) on legacy rows.

### Installments
11. **`installmentRouter.ts` omits `isOwner` on all mutations & `restrictionFor` leaks all branches to unassigned non-admin users**.
12. **`dueSoon()` hides `BOUNCED` checks (`installment/queries.ts:253`)**, `createPlan()` permits plans on active COD delivery invoices (deadlocking `pay`), and no remaining-line reschedule rail exists (`installment/plan.ts`).
