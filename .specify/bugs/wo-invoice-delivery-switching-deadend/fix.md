# Bug Fix: Work Order & Invoice Pickup-to-Delivery Switching Dead-End & Orphaned Held Fees

- **Slug**: `wo-invoice-delivery-switching-deadend`
- **Fixed**: 2026-12-28T13:35:00Z
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Resolved the pickup-to-delivery switching dead-end, atomic `COUNTER` Cash/Card fee collection, `DELIVERED` work-order re-dispatch identity sync, multi-receipt fee refund accounting, and held-fee `dedupeKey` collision risks across schema, backend services, tRPC routers, and UI dialogs/pages under Feature `002-wo-invoice-delivery-lifecycle`.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `drizzle/schema/salesAndReturns.ts` | modified | Added `hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryGovernorate`, `plannedDeliveryFee`, `deliveryFeeCollection` (`invoiceDeliveryFeeCollection`) to `invoices` |
| `drizzle/migrations/0453_invoice_delivery_plan.sql` | added | Idempotent MySQL 8.4 DDL for invoice delivery plan columns, registered in `_journal.json` and `scripts/ci-apply-extra-migrations.mjs` |
| `server/services/delivery/feeHeld.ts` | modified | Ordered `receipts` insert before `postEntry`, suffixed `:R:${receiptId}` on repeat `DELIVERY_FEE_HELD` entries, and updated `assertNoPendingHeldFeeRefundTx` to match `receipts.invoiceId` + `DLV-FEE-INV-%`/`DLV-FEE-WO-%` |
| `server/services/sale/create.ts` | modified | Populated invoice pre-dispatch delivery plan columns inside `createSaleInTx` |
| `server/services/sale/deliverySwitch.ts` | added | Implemented `switchInvoiceDeliveryMethodInTx` for live `PAID`/`PARTIALLY_PAID`/`PENDING`/`WORKORDER` invoices with Cash/Card `COUNTER` collection, excess/pickup refund, and `workOrders` sync |
| `server/services/sale/correct.ts` | modified | Preserved invoice delivery plan metadata across correction reissues |
| `server/services/returnService.ts` | modified | Refunded unconsigned `DLV-FEE-INV-*` held fees on full sales return |
| `server/services/workOrder/fulfillment.ts` | modified | Added `governorate`, `deliveryFeeTender` (`CASH`/`CARD`), single-leader sibling delta collection/top-up, and `clientRequestId` idempotency in `updateWorkOrderDeliveryMethod` |
| `server/services/workOrder/deliver.ts` | modified | Supported `confirmFeeRefund`/`refundShiftId`/`approvedByManagerId` (fail-closed) on `convertToDirectPickup` with held fees and linked `DLV-FEE-WO-*` receipts on `hasLivePriorInvoice` |
| `server/services/workOrder/reverseDelivery.ts` | modified | Prelocked cash source and refunded both `DLV-FEE-WO-*` and `DLV-FEE-INV-*` when reversing delivery without active consignments |
| `server/services/workOrder/cancel.ts` | modified | Suffixed `:R:${refundReceiptId}` on repeat `DELIVERY_FEE_HELD_REFUND:WO:*` entries |
| `server/services/workOrder/deliveryFeeRefund.ts` | modified | Reconciled multi-source cash/non-cash held-fee refund breakdown and locking |
| `server/services/delivery/dispatchInvoice.ts`, `dispatch.ts`, `barcodeDispatchService.ts` | modified | Added inline `deliveryFeeTender` Cash/Card collection, synced `workOrders` (`hasDelivery`, `READY` reset on `DELIVERED` WOs, `workOrderEvents`), and dispatched `DELIVERED` WOs via their live invoice |
| `server/services/delivery/returns.ts`, `excessFeeRefund.ts`, `queries.ts` | modified | Supported multi-receipt net-held fee refunds, suffixed `:R:${refundReceiptId}`, relaxed `excessFeeRefund` eligibility, and surfaced switched `invoices.hasDelivery` rows in `readyForDispatch` |
| `server/services/delivery/workflow/preview.ts`, `dispatch.ts` | modified | Enabled `/reception/workflow` and `/delivery?tab=workflow` preview and dispatch for switched pickup invoices and invoiced `DELIVERED` work orders |
| `server/routers/workOrderRouter.ts`, `saleRouter.ts`, `deliveryRouter.ts` | modified | Exposed `sales.switchDeliveryMethod`, `deliveryFeeTender`, `convertToDirectPickup` refund params, and delivery plan projections |
| `client/src/lib/printing/cashierLifecycleReceipts.ts` | modified | Added 80mm thermal `buildDeliveryFeeHeldReceiptDoc` and `printDeliveryFeeHeldReceipt` |
| `client/src/components/delivery/InvoiceDeliverySwitchDialog.tsx` | added | Standalone pickup ↔ delivery switch + Cash/Card `COUNTER` fee payment dialog |
| `client/src/components/workOrders/ReclassifyDeliveryDialog.tsx`, `EditWorkOrderDialog.tsx`, `WorkOrderDetailDialogs.tsx` | modified | Enabled `COUNTER` Cash/Card fee collection, multi-open-shift selection, 2-phase Card proof, and shortcut from `EditWorkOrderDialog` |
| `client/src/components/delivery/DispatchDialog.tsx`, `InvoiceDispatchDialog.tsx` | modified | Added inline Cash/Card fee tender and open-shift selection during dispatch |
| `client/src/pages/WorkOrderDetail.tsx`, `InvoiceDetail.tsx`, `Invoices.tsx`, `DeliveryReadyForDispatchTab.tsx`, `client/src/components/reception/ReceptionOrderQueue.tsx`, `ReceptionInvoiceQueue.tsx`, `client/src/components/invoice/QuickSalesPaymentDialog.tsx`, `client/src/pages/reception/ReceptionWorkflowPage.tsx` | modified | Exposed switching/dispatch actions cleanly on `DELIVERED` WOs and live pickup invoices, prevented double fee collection, and lazy-loaded workflow station panels to stay within the 500KB chunk budget |

## Local Verification

- Static & guards: `pnpm check` (exit 0), `pnpm check:guards` (52/52 PASS), `node scripts/check-page-size.mjs` (0 violations), `python3 .specify/scripts/verify-ui-package-coverage.py` (1103/1103 PASS), `pnpm check:authz` & `BASE_REF=origin/main node scripts/authz-guard-diff.mjs` (0 new violations), `pnpm build` (exit 0).

## Deviations from Assessment

- Added lazy-loading (`lazyWithRetry` + `Suspense`) for the 6 station panels in `client/src/pages/reception/ReceptionWorkflowPage.tsx` after Vite's `enforce-build-contracts` flagged `CHUNK_BUDGET_EXCEEDED` (`503206 > 500000`) during integrated build verification.

## Follow-ups

- Complete final Gate 1/2 full Vitest suite (`pnpm test:db:init && TZ=UTC pnpm test:unit` + targeted DB integration suites) and live browser walkthrough (`chrome-devtools-plugin`) under `T025`–`T026` before `speckit.bug.test`.
