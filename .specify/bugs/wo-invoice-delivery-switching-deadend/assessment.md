# Bug Assessment: Work Order & Invoice Pickup-to-Delivery Switching Dead-End & Orphaned Held Fees

- **Slug:** `wo-invoice-delivery-switching-deadend`
- **Severity:** `CRITICAL`
- **Status:** `Assessed (Spec Ready — Feature 002-wo-invoice-delivery-lifecycle)`

## Affected Files
- `drizzle/schema/salesAndReturns.ts`
- `server/services/workOrder/fulfillment.ts`
- `server/services/workOrder/deliver.ts`
- `server/services/workOrder/reverseDelivery.ts`
- `server/services/workOrder/cancel.ts`
- `server/services/delivery/feeHeld.ts`
- `server/services/delivery/dispatchInvoice.ts`
- `server/services/delivery/dispatch.ts`
- `server/services/delivery/barcodeDispatchService.ts`
- `server/services/delivery/returns.ts`
- `server/services/delivery/excessFeeRefund.ts`
- `server/services/delivery/queries.ts`
- `server/services/sale/correct.ts`
- `server/services/returnService.ts`
- `client/src/pages/WorkOrderDetail.tsx`, `client/src/pages/InvoiceDetail.tsx`, `client/src/pages/Invoices.tsx`
- `client/src/components/workOrders/ReclassifyDeliveryDialog.tsx`, `EditWorkOrderDialog.tsx`
- `client/src/components/delivery/DispatchDialog.tsx`, `InvoiceDispatchDialog.tsx`

## Verified Root Causes
1. `workOrders.setDeliveryMethod` rejects `deliveryFeeCollection: "COUNTER"` without an existing `DLV-FEE-WO-*` receipt and accepts no `deliveryFeeTender` (`CASH` | `CARD`).
2. `WorkOrderDetail` hides delivery switching and dispatch once `status === "DELIVERED"`, forcing order cancellation/recreation; `dispatchInvoiceInTx` does not sync `workOrders.status = "READY"` / `deliveredAt = null` + `hasDelivery` on `DELIVERED` `WORKORDER` dispatch, risking split-identity state.
3. `invoices` lacks pre-dispatch delivery plan columns (`hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryGovernorate`, `plannedDeliveryFee`, `invoiceDeliveryFeeCollection`), preventing `PAID`/`PARTIALLY_PAID`/`PENDING` pickup invoices from switching to delivery before courier assignment or carrying metadata across `sale/correct.ts`.
4. `recordDeliveryFeeHeldInTx`, `workOrder/cancel.ts`, and `delivery/returns.ts` use static `dedupeKey` values that collide on re-collection/re-refund (`:R:${receiptId}` missing), and `assertNoPendingHeldFeeRefundTx` ignores `DLV-FEE-INV-*` receipts transferred onto corrected invoices.
5. `returnService.ts` (`fullyReturned`), `reverseDelivery.ts` (`reopen !== true`), and `deliver.ts` (`convertToDirectPickup`) can leave `DLV-FEE-INV-*` / `DLV-FEE-WO-*` held fees unrefunded.
6. `refundHeldInvoiceFeeTx` (`delivery/returns.ts`) and `excessFeeRefund.ts` reject `sources.length !== 1`, blocking multi-receipt net-held refunds.
