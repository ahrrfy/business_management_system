# Bug Assessment: AR Bad-Debt Write-Off Parity Across Invoice Cancel, Cart Returns, and Delivery Reconciliation

- **Slug:** `ar-bad-debt-cancel-return-delivery-parity`
- **Severity:** `CRITICAL`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
- `server/services/reversal/invoiceReversal.ts`
- `server/services/returns/cartReturnOperations.ts`
- `server/services/delivery/remittance.ts`
- `server/services/delivery/reconcileDeliveryAr.ts`

## Verified Root Cause
Cancelling/full-returning written-off credit invoices, cart-returning via CREDIT_OFFSET/manual branch, or remitting/reconciling written-off COD invoices double-credited AR and created phantom negative customer balances.
