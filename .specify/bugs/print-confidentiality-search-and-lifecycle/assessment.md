# Bug Assessment: Customer Print Confidentiality, Duplicate/Search Blindspots, Silent Drops, Raw English Leaks, and Snapshot Parity

- **Slug:** `print-confidentiality-search-and-lifecycle`
- **Severity:** `CRITICAL`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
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

## Verified Root Cause
Shop-borne carrier fees leaked onto customer dispatch slips/labels; `printDeliveryDispatchSlip` swallowed async errors returning `true`; `duplicateOrders` excluded `WALK_IN` and `+96407...`; `searchNorm`/phone/`ESCAPE '!'` gaps in Reception/Store/Purchases; silent `dueDate`/`notes` drops on edit; non-Baghdad print dates; missing `printedItemSummary` on 5 printouts; raw English enums/codes; `allowZeroMaterialsWorkOrder` snapshot drop; silent loyalty sweep catch.
