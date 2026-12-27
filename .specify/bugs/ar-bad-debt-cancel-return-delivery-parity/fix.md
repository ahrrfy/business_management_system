# Bug Fix: AR Bad-Debt Write-Off Parity Across Invoice Cancel, Cart Returns, and Delivery Reconciliation

- **Slug:** `ar-bad-debt-cancel-return-delivery-parity`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Called `reverseExcessInvoiceBadDebtWriteOffInTx` after `reverseInvoiceSaleInTx` and in manual `cartReturnOperations` paths, and subtracted `getInvoiceBadDebtWriteOffTotalTx`/`getInvoicesBadDebtWriteOffMapTx` when computing open invoice remaining in `cartReturnOperations`, `delivery/remittance.ts`, and `delivery/reconcileDeliveryAr.ts`.

## Files Touched
- `server/services/reversal/invoiceReversal.ts`
- `server/services/returns/cartReturnOperations.ts`
- `server/services/delivery/remittance.ts`
- `server/services/delivery/reconcileDeliveryAr.ts`
