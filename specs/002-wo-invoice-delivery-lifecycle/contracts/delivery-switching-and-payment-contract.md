# Contract: Work Order & Invoice Delivery Switching, Inline Fee Payment & 2-Phase Card RBAC

## 1. Work Order & Invoice Delivery Switching Contracts

### 1.1 `workOrders.setDeliveryMethod` (`server/routers/workOrderRouter.ts` -> `server/services/workOrder/fulfillment.ts`)
- **Procedure**: `workordersCashierProcedure` (`workorders: FULL`, branch-scoped).
- **Extended Input**:
  - `governorate?: string | null`
  - `deliveryFeeTender?: { method: "CASH" | "CARD"; shiftId?: number | null; reference?: string | null; externalPaymentAttemptId?: number | null; externalPaymentDeviceId?: string | null; channel?: "PRINT_POS" | "SALES_COLLECTION" } | null`
  - `confirmFeeRefund?: boolean`
  - `refundShiftId?: number | null`
- **Atomic Invariants (`withTx`)**:
  - If `hasDelivery === true && deliveryFeeCollection === "COUNTER"`:
    - `targetFee = round2(money(deliveryCost))` MUST be `> 0`.
    - `currentHeld = workOrderFeeHeldNet(tx, wo.id)`.
    - **Sibling / Unified Basket Guard (`siblings.total > 1`)**: If the work order belongs to a multi-order unified basket, `COUNTER` fee MUST be collected ONCE on the carrier/leader document only (`DLV-FEE-WO-{leaderId}` / `DLV-FEE-INV-{leaderInvoiceId}`), never duplicated on follower orders or duplicated across both `DLV-FEE-WO` and `DLV-FEE-INV`.
    - If `targetFee.gt(currentHeld)`: require `deliveryFeeTender`, collect `delta = targetFee.minus(currentHeld)` via `recordDeliveryFeeHeldInTx` (`CASH` resolved via `shiftIdForCashTx` + `lockMaterializedCashReceiptSourceForWrite`; `CARD` locked via `lockConfirmedExternalPaymentAttempt` on `channel ?? "PRINT_POS"` + `bindExternalPaymentAttempt` / `consumeExternalReceiptAllocationsTx`).
    - If `targetFee.lt(currentHeld)`: require `confirmFeeRefund === true` and refund excess `(currentHeld - targetFee)`; else reject `PRECONDITION_FAILED`.

### 1.2 `sales.switchDeliveryMethod` (`server/routers/saleRouter.ts` -> `server/services/sale/deliverySwitch.ts`)
- **Procedure**: `salesCashierProcedure` (plus `workordersCashierProcedure` access for linked `WORKORDER` invoices from `WorkOrderDetail`/`ReceptionOrderQueue` or guarded `sales.switchDeliveryMethod` parity — specifically allow `sales: FULL` OR (`workorders: FULL` scoped to `WORKORDER` / `RECEPTION`-shift invoices)).
- **Guards**:
  - Idempotency key `"sale.switchDeliveryMethod"` on `clientRequestId`.
  - Reject `CANCELLED` / `RETURNED` / `SUPERSEDED` and `sourceType === "ONLINE"` invoices.
  - Reject if an active (non-`CANCELLED`, non-`RETURNED`) `deliveryConsignments` row exists.
  - `enforceBranchId(actor, inv.branchId)`.
- **Atomic Invariants (`withTx`)**:
  - Only mutates pre-dispatch delivery plan columns (`invoices.hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryGovernorate`, `plannedDeliveryFee`, `deliveryFeeCollection` [SQL `invoiceDeliveryFeeCollection`]). Never mutates `invoices.total`, `invoices.paidAmount`, or `invoices.status`.
  - Syncs linked `workOrders` row (`hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryCost`, `deliveryFeeCollection`) + appends `DELIVERY_RECLASSIFIED` in `workOrderEvents` when `inv.sourceType === "WORKORDER"`.
  - When `hasDelivery === false` and `currentHeld > 0`, requires `confirmFeeRefund === true` and invokes `refundHeldInvoiceFeeTx`.

### 1.3 `delivery.dispatchInvoice` (`server/services/delivery/dispatchInvoice.ts`) on Completed `DELIVERED` `WORKORDER` Invoices
- When `linkedOrder != null && linkedOrder.status === "DELIVERED"` (and `!already` active consignment):
  - `dispatchInvoiceInTx` MUST atomically update `workOrders` alongside `deliveryConsignments` creation:
    - `hasDelivery: true`
    - `deliveryAddress`, `deliveryPhone`, `deliveryCost: toDbMoney(fee)`, `deliveryFeeCollection: effectiveFeeCollection`
    - `status: "READY"`, `deliveredAt: null`
  - Append a `workOrderEvents` event (`DELIVERY_RECLASSIFIED` / `REOPENED_FOR_DELIVERY`) inside the same `withTx` so `workOrders` and `deliveryConsignments` never hold split-identity state (`workOrders.status === "DELIVERED"` while an active consignment is `PENDING_PICKUP`).
- When `deliveryFeeTender` is provided with `feeCollection === "COUNTER"` and `fee > held`: collect `delta = fee.minus(held)` atomically via `recordDeliveryFeeHeldInTx` inside the same `withTx` before consignment creation/reactivation.

---

## 2. Held-Fee Dedupe & Pending-Refund Integrity Contracts

1. **Fee Collection Dedupe (`server/services/delivery/feeHeld.ts`)**:
   - Insert `receipts` first to obtain `receiptId`.
   - Use canonical `DELIVERY_FEE_HELD:INV:{id}` / `DELIVERY_FEE_HELD:WO:{id}` if unused in `accountingEntries`; otherwise suffix `:R:${receiptId}` to avoid `uq_ae_dedupe` collisions on re-collection or fee top-up.
2. **Fee Refund Dedupe (`server/services/workOrder/cancel.ts`, `server/services/delivery/returns.ts`)**:
   - When inserting `DELIVERY_FEE_HELD` refund ledger rows (`DELIVERY_FEE_HELD_REFUND:WO:{id}`, `DELIVERY_FEE_HELD_REFUND:INV:{id}`, `DELIVERY_FEE_HELD_REFUND:{consignmentId}`), check if that `dedupeKey` already exists on `accountingEntries`; if so, suffix `:R:${refundReceiptId}`.
3. **Pending Held-Fee Refund Guard (`assertNoPendingHeldFeeRefundTx` in `server/services/delivery/feeHeld.ts`)**:
   - Must detect pending `OUT` refunds matching EITHER canonical `refs` (`DLV-FEE-INV-{invoiceId}`, `DLV-FEE-WO-{woIds}`) OR transferred held-fee receipts on corrected/reissued invoices (`receipts.invoiceId === source.invoiceId` AND (`receipts.referenceNumber LIKE 'DLV-FEE-INV-%'` OR `receipts.referenceNumber LIKE 'DLV-FEE-WO-%'`)).
4. **Zero Orphan Held Fees on Terminal Reversal/Return**:
   - `returnService.ts` (`fullyReturned` with `!activeConsignment` and `netHeld > 0`): pre-lock cash refund source if `CASH` (or create pending non-cash refund) and invoke `refundHeldInvoiceFeeTx` inside `withTx`.
   - `workOrder/reverseDelivery.ts` (`reopen !== true`): check and refund **both** `DLV-FEE-WO-{id}` and `DLV-FEE-INV-{invoiceId}` (when `wo.invoiceId != null` and `!activeConsignment`).
   - `workOrder/deliver.ts` (`convertToDirectPickup === true`): check `workOrderFeeHeldNet > 0` and refund or fail closed cleanly.

---

## 3. 2-Phase Card External Payment RBAC Parity Matrix

| Role Key | Entry Surface | Procedure / Channel | Contract |
|---|---|---|---|
| `reception_clerk` (`workorders: FULL`, `sales: READ`, `pos: NONE`, `store: FULL`, `products: READ`) | `ReclassifyDeliveryDialog`, `WorkOrderDetail`, `ReceptionOrderQueue`, `InvoiceDispatchDialog` | `reception.initiateExternalPayment` (`PRINT_POS` \| `SALES_COLLECTION`), `delivery.initiateExternalPayment` (`SALES_COLLECTION`), `sales.initiateExternalPayment` (`SALES_COLLECTION` only) | 200 OK across reception + delivery + invoice collection; `403 FORBIDDEN` only if attempting standalone `channel: "POS"` |
| `retail_cashier` (`sales: FULL`, `pos: NONE`, `workorders: NONE`, `store: FULL`) | `POS`, `InvoiceDetail`, `Invoices`, `InvoiceDeliverySwitchDialog`, `InvoiceDispatchDialog` | `sales.initiateExternalPayment` (`POS` \| `SALES_COLLECTION`), `delivery.initiateExternalPayment` (`SALES_COLLECTION`) | 200 OK across retail sales + invoice switch + courier dispatch |
| `print_cashier` (`pos: FULL`, `sales: NONE`, `workorders: NONE`, `store: FULL`) | `PrintPOS`, `HeldOrdersDrawer`, `InvoiceDispatchDialog`, `DeliveryReadyForDispatchTab` | `printPos.initiateExternalPayment` (`PRINT_POS` \| `SALES_COLLECTION`), `printPos.collectHeldSale` (supporting `includeDeliveryFeeAmount > 0` even when product `remaining === 0`), `delivery.initiateExternalPayment` (`SALES_COLLECTION`) | 200 OK across Print POS, held orders (including fee-only collection), and invoice dispatch |
| `sales_rep` (`sales: READ`, `reservations: FULL`, `crm: FULL`, `store: FULL`, `products: READ`) | `QuotationDetail` (`quotations.convert` deposit), `InvoiceDispatchDialog` | `sales.initiateExternalPayment` via `salesExternalPaymentProcedure` (`SALES_COLLECTION` only when not `sales: FULL`), `delivery.initiateExternalPayment` (`SALES_COLLECTION`) | 200 OK on quotation conversion & delivery fee card confirmation; `403 FORBIDDEN` if `channel: "POS"` |
