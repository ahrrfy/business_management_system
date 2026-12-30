# Bug Assessment — Package 3: AR Drift (`arDriftCount = 11`), Double-Entry Activation Gate, Month-Close Deadlocks & MyWork `CONFLICT` Masking

- **Slug:** `pkg3-ar-drift-gl-monthclose-mywork`
- **Severity:** CRITICAL (P0)
- **Scope:** Isolated worktree (`print-system-overhaul`) against `127.0.0.1:3320/erp_macos_ui_dev`

## Verified Root Causes
1. **AR Drift (`arDriftCount = 11` on real production data):**
   - `voucher/create.ts:1354` & `voucher/approval.ts:3056` omit `invoiceId` on `postEntry` for invoice-linked customer vouchers/installments, causing `reconcileCustomerBalances` (`reconcileService.ts:681`) to double-subtract payments (`#172`, `#1036`, `#1686`, `#2227`).
   - `reconcileService.ts:681` excludes `INVOICE_CHARGE_COLLECTION:%` and `FULFILLMENT_CHARGE_REFUND:%` when `invoiceId != null` (`#4479`), omits `FULFILLMENT_COURIER_EXCESS_UNDO:%`, omits `LEGACY_RECLASS_SETTLE:` and `NO-RECEIPT-CREDIT:` from `invoiceCorrectionArMovement()`, and `reconcileLedgerProfit` loads all `SALE`/`RETURN` rows into memory.
2. **Double-Entry Activation Gate (`activationGate.ts:700-721`):**
   - `VOUCHER_CATEGORY_MAPPING` fails on system-generated `OTHER` receipts carrying `CV-<id>`, `CT-`, `CANCEL-CT-`, `CD-`, `COMM-RUN-`, and 2-step `CH-` vouchers.
3. **Month-Close Readines 3 Deadlocks (`monthCloseReadiness.ts:775-925`) & Statutory Remittance Dead-End (`payroll/remittance.ts:440`):**
   - Standalone-disbursed commission runs still trip `commissionRunUnresolved`; `PAYROLL_ADDITION` spot bonuses on terminated employees or approved post-payroll block month close; `APPROVED` unpaid statutory remittance requests cannot be rejected/cancelled.
4. **MyWork `CONFLICT` Masking & Resubmit Branch Guard (`decisions/index.ts:369`, `voucher/approval.ts:3846`):**
   - Every `TRPCError("CONFLICT")` is masked as `"STALE"` (`"لم يعد معلقا"`), dropping still-pending items from `MyWork`; `resubmitRejectedExpensePayment` has an inverted `branchId == null` guard (`actor.branchId != null`).
