# Bug Fix: Customer Print Confidentiality, Duplicate/Search Blindspots, Silent Drops, Raw English Leaks, and Snapshot Parity

- **Slug:** `print-confidentiality-search-and-lifecycle`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Removed internal `SHOP` carrier fees from customer slips/labels, surfaced dispatch slip print failures, included `WALK_IN` + legacy `+96407...` forms, fixed normalized/`ESCAPE '!'` searches, preserved `undefined` vs `null` edits, formatted dates in `Asia/Baghdad`, added `printedItemSummary` to 5 templates, localized English enums/labels across prints/UI/errors, added `allowZeroMaterialsWorkOrder` to product snapshots, and logged loyalty sweep errors.

## Files Touched
- `client/src/lib/printing/printDeliveryDispatchSlip.ts`
- `client/src/lib/printing/shippingLabel.ts`
- `client/src/lib/printing/deliveryDocs.ts`
- `client/src/lib/printing/invoiceShippingLabel.ts`
- `client/src/lib/printing/cashierLifecycleReceipts.ts`
- `client/src/lib/printing/onlineOrder.ts`
- `client/src/lib/printing/draftTicket.ts`
- `client/src/lib/printing/printTemplatesV2.ts`
- `client/src/lib/printing/printConsignmentNote.ts`
- `client/src/lib/printing/giftVoucherPrint.ts`
- `server/services/reception/duplicateOrders.ts`
- `server/services/storeAdmin/storeCustomerService.ts`
- `server/services/reception/draft.ts`
- `server/services/reception/queries.ts`
- `server/services/purchase/order.ts`
- `server/services/purchase/supplierInvoices.ts`
- `server/services/catalog/productEditDocument.ts`
- `server/services/catalog/productSnapshot.ts`
- `server/services/catalog/productVersioning.ts`
- `shared/productSnapshot.ts`
- `server/services/storeAdmin/loyaltyService.ts`
