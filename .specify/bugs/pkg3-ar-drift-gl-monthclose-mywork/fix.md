# Bug Fix Record — Package 3: AR Drift, Double-Entry Activation Gate, Month-Close Deadlocks & MyWork `CONFLICT` Masking

- **Slug:** `pkg3-ar-drift-gl-monthclose-mywork`

## Files Changed
1. `server/services/voucher/create.ts` & `server/services/voucher/approval.ts`: propagated `invoiceId` to `postEntry` for customer invoice-linked vouchers/installments; fixed inverted null-branch check in `resubmitRejectedExpensePayment` (`!actor.isOwner && (actor.branchId == null || Number(actor.branchId) !== branchId)`).
2. `server/services/reports/arAging.ts`: added `LEGACY_RECLASS_SETTLE:` and `NO-RECEIPT-CREDIT:` to `invoiceCorrectionArMovement()`.
3. `server/services/reconcileService.ts`: joined `receipts` in `voucherSum` to prevent double-counting legacy invoice-linked vouchers while keeping `CHECKOUT_CHARGE:%`, `INVOICE_CHARGE_COLLECTION:%`, and `FULFILLMENT_CHARGE_REFUND:%` balanced; excluded `FULFILLMENT_COURIER_EXCESS_UNDO:%`; netted `fulfillmentChargePayments` collection rows out of `allocSum`; pushed `reconcileLedgerProfit` drift threshold into SQL `WHERE`.
4. `server/services/accounting/activationGate.ts`: recognized `CV-<id>`, `CT-`, `CANCEL-CT-`, `CD-`, `COMM-RUN-`, and 2-step `CH-` system receipts in `VOUCHER_CATEGORY_MAPPING`.
5. `server/services/reports/monthCloseReadiness.ts`: recognized standalone-disbursed commission runs as resolved; excluded terminated-employee and post-paid-payroll `PAYROLL_ADDITION` spot bonuses from blocking month close.
6. `server/services/payroll/remittance.ts`: allowed cancelling/rejecting `APPROVED` (unpaid) statutory remittance requests in `rejectRemittanceRequest`.
7. `server/services/decisions/index.ts`: restricted `CONFLICT -> STALE` conversion strictly to already-decided conflict errors so real operational conflicts surface to the user and keep cards visible in `MyWork`.
