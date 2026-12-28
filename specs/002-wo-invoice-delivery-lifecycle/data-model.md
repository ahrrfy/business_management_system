# Data Model: Work Order & Invoice Delivery Switching/Assignment

## 1. Schema Additions (`0453_invoice_delivery_plan.sql` on `invoices`)

Source: `drizzle/schema/salesAndReturns.ts` (`export const invoices = mysqlTable("invoices", ...)`).

| Field | SQL Type | Constraints / Default | Purpose |
|---|---|---|---|
| `invoices.hasDelivery` | `BOOLEAN` | `NOT NULL DEFAULT false` | Marks whether the invoice is scheduled for delivery (before or after consignment creation) without altering `invoices.deliveryFee` revenue semantics. |
| `invoices.deliveryAddress` | `TEXT` | `NULL` | Delivery destination address persisted when switching an invoice to delivery or dispatching. |
| `invoices.deliveryPhone` | `VARCHAR(32)` | `NULL` | Recipient delivery phone persisted on the invoice. |
| `invoices.deliveryGovernorate` | `VARCHAR(40)` | `NULL` | Delivery governorate identifier (`shared/governorates.ts`). |
| `invoices.plannedDeliveryFee` | `DECIMAL(15,2)` | `NOT NULL DEFAULT '0.00'` | Pass-through delivery fee target configured for courier/counter/shop before or at dispatch; separate from revenue `invoices.deliveryFee`. |
| `invoices.deliveryFeeCollection` | `ENUM('COURIER','COUNTER','SHOP')` | `NOT NULL DEFAULT 'COURIER'` (col `invoiceDeliveryFeeCollection`) | Who collects/bears the pass-through delivery fee (`COURIER` on door, `COUNTER` collected upfront at cashier, `SHOP` borne by store). |

## 2. Canonical Entities & Cross-Table Invariants

- **`workOrders` (`drizzle/schema/workOrdersAndPrint.ts`)**:
  - `workOrders.hasDelivery`, `workOrders.deliveryAddress`, `workOrders.deliveryPhone`, `workOrders.deliveryCost`, `workOrders.deliveryFeeCollection`, `workOrders.paymentMode`, `workOrders.version`, `workOrders.status`, `workOrders.invoiceId`.
  - Invariant: Whenever a `WORKORDER`-sourced invoice (`invoices.sourceType === "WORKORDER"`) is switched or dispatched via `sales.switchDeliveryMethod` or `delivery.dispatchInvoice`, the linked `workOrders` row (`workOrders.invoiceId = invoices.id`) MUST be synced in the same `withTx` (when dispatching a `DELIVERED` `WORKORDER`, also atomically transitioning `workOrders.status = "READY"` and `deliveredAt = null` alongside `deliveryConsignments` creation so zero split-identity state arises) and a `DELIVERY_RECLASSIFIED` event appended to `workOrderEvents`.
  - Invariant (Sibling Basket Single-Fee Rule): When `siblings.total > 1`, `COUNTER` held delivery fee MUST be collected ONCE on the carrier/leader document only (`DLV-FEE-WO-{leaderId}` or `DLV-FEE-INV-{leaderInvoiceId}`), never double-collected across sibling orders or between `DLV-FEE-WO` and `DLV-FEE-INV`.
- **`receipts` (`drizzle/schema/cashAndAccounting.ts`)**:
  - `receipts.referenceNumber`: `DLV-FEE-WO-{workOrderId}` (pre-invoice WO; linked to `invoiceId` when invoiced) or `DLV-FEE-INV-{invoiceId}` (invoiced WO or POS/Sales invoice).
  - `receipts.paymentMethod`: `"CASH"` (`cashBucket: "DRAWER"`, open `shiftId` validated via `shiftIdForCashTx` with `DRAWER`-only enforcement when required for cashiers or explicit `shiftId` for multi-shift actors) or `"CARD"` (`cashBucket: null`, confirmed `externalPaymentAttempts` required and consumed via `consumeExternalReceiptAllocationsTx` or `bindExternalPaymentAttempt` with consistent `externalPaymentAttemptId` / `externalPaymentReference` `internalNote` metadata).
  - Invariant: `netHeld = Σ(IN COMPLETED) - Σ(OUT COMPLETED)` across `DLV-FEE-INV-{id}` and linked `DLV-FEE-WO-{woId}` equals the unrefunded, undispatched customer-paid fee custody. `assertNoPendingHeldFeeRefundTx` MUST also match `receipts.invoiceId === source.invoiceId` with `DLV-FEE-INV-%`/`DLV-FEE-WO-%` prefixes so corrected/reissued invoices cannot bypass pending refunds. Full returns (`returnService.ts`) and reversed+cancelled work orders (`reverseDelivery.ts`) refund any remaining net held fee atomically.
- **`accountingEntries` (`drizzle/schema/cashAndAccounting.ts`)**:
  - `entryType = "DELIVERY_FEE_HELD"`: `DR CASH` (or `CARD`) / `CR COURIER_PAYABLE`.
  - `dedupeKey`: `DELIVERY_FEE_HELD:INV:{id}` or `DELIVERY_FEE_HELD:WO:{id}` on initial collection (`DELIVERY_FEE_HELD_REFUND:...` on initial refund in `workOrder/cancel.ts` / `delivery/returns.ts`), and suffixed `:R:{receiptId}` whenever a prior ledger entry with that canonical key already exists (re-collection, top-up, or subsequent refund).
- **`deliveryConsignments` (`drizzle/schema/deliveryAndFulfillment.ts`)**:
  - Created or reactivated on dispatch with `feeCollection = "COUNTER"`, `deliveryFee = heldFee` (unless `absorbHeldFeeDifferenceByShop` covers positive difference), `codAmount = remaining` (goods + unpaid extra charges; excluding pass-through `COUNTER` fee).

## 3. Canonical Lock Order (Deadlock Prevention)

All `withTx` paths touching cash/card + delivery + documents MUST acquire locks in this strict order:
1. `shifts` / `lockMaterializedCashReceiptSourceForWrite` (via `shiftIdForCashTx` if `CASH`) or `externalPaymentAttempts` (`lockConfirmedExternalPaymentAttempt`, if `CARD`)
2. `deliveryParties` (if dispatching)
3. `workOrders` (ordered by `id` if multiple)
4. `invoices`
5. `deliveryConsignments`
6. `receipts` → `accountingEntries` → `workOrderEvents` / `deliveryEvents`
