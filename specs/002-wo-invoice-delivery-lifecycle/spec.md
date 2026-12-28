# Feature Specification: Work Order & Invoice Delivery Switching/Assignment, Atomic Fee Payment & Lifecycle Reconciliation

**Feature Branch**: `002-wo-invoice-delivery-lifecycle`

**Created**: 2026-12-28

**Status**: Draft

**Input**: User description: "Enable editing a work order or invoice (including in-progress or completed orders originally set for direct store pickup) to switch to delivery—or assigning it to delivery—with a customer-paid delivery fee and immediate cash or card payment recorded atomically and cohesively without cancelling and recreating the order, and use Spec Kit to review and verify the session implementation plan against the repository while resolving all remaining dead-end operational scenarios and broken lifecycles across invoices and connected ERP departments."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Work Order Pickup-to-Delivery Switch with Customer-Paid Fee & Immediate Cash/Card Payment (Priority: P1)

Receptionists, cashiers, and managers can switch an existing direct-pickup work order—whether pre-invoice (`RECEIVED`, `IN_PROGRESS`, `READY`) or already completed/invoiced (`DELIVERED` with a live invoice and no active consignment)—to delivery, enter delivery address/phone/governorate and a customer-paid delivery fee (`COUNTER`), and record immediate cash or card payment atomically inside one database transaction without cancelling or recreating the order.

**Why this priority**: Currently `workOrders.setDeliveryMethod` rejects `COUNTER` without a pre-existing `DLV-FEE-WO-*` receipt, and `WorkOrderDetail` hides both delivery reclassification and courier dispatch once a work order reaches `DELIVERED`, forcing operators into destructive cancellation/recreation.

**Independent Test**: On `/work-orders/:id` and `/reception/workflow`, switch both a `READY`/`IN_PROGRESS` pickup work order and a `DELIVERED` pickup work order to delivery with `COUNTER` fee via `CASH` and via `CARD` (confirmed external attempt), verifying `DLV-FEE-WO-*`/`DLV-FEE-INV-*` receipt creation, `DELIVERY_FEE_HELD` ledger balance, drawer/card-account totals, 80mm thermal fee receipt, and dispatchability.

**Acceptance Scenarios**:

1. **Given** an `IN_PROGRESS` or `READY` direct-pickup work order with no active consignment, **When** an authorized operator switches it to delivery with `deliveryFeeCollection: "COUNTER"`, positive `deliveryCost`, and `deliveryFeeTender` (`CASH` on an open shift or confirmed `CARD` attempt), **Then** the work order delivery fields, `receipts` (`DLV-FEE-WO-*`), `accountingEntries` (`DELIVERY_FEE_HELD`), external payment binding (if `CARD`), and `DELIVERY_RECLASSIFIED` event commit atomically in one `withTx`, and an 80mm fee receipt prints.
2. **Given** a completed (`DELIVERED`) direct-pickup work order with a live `PAID` or `PENDING` invoice and no active consignment, **When** an authorized operator switches/assigns it to delivery with a customer-paid delivery fee and `CASH` or `CARD` payment, **Then** both `invoices` and `workOrders` reflect delivery readiness (`hasDelivery = true`, address/phone/fee), the fee is recorded atomically via `DLV-FEE-INV-*` without altering invoice merchandise totals or cancelling the order, and the order becomes immediately dispatchable (or directly assigned if a courier was chosen).

---

### User Story 2 - Sales/POS Invoice Delivery Switch & Inline Fee Payment at Dispatch (Priority: P1)

Cashiers, sales staff, and delivery coordinators can switch any live pickup invoice (`PAID`, `PARTIALLY_PAID`, `PENDING`, or `WORKORDER`-sourced) to delivery—either pre-dispatch (`InvoiceDeliverySwitchDialog`) or inline during courier assignment (`InvoiceDispatchDialog` / barcode dispatch)—entering delivery details and collecting a customer-paid delivery fee immediately via Cash or Card in one atomic transaction.

**Why this priority**: Currently `invoices` lacks pre-dispatch delivery metadata (`hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryGovernorate`, `plannedDeliveryFee`), `InvoiceDetail` hides payment controls on `PAID` invoices and blocks `WORKORDER` dispatch, `InvoiceDispatchDialog` cannot collect `COUNTER` fees inline, and `readyForDispatch` omits switched pickup invoices.

**Independent Test**: Switch a `PAID` POS pickup invoice to delivery via `sales.switchDeliveryMethod` (with `CASH` and `CARD`), verify it appears in `/delivery?tab=dispatch` (`readyForDispatch` & `readyForDispatchCount`), and dispatch it via `InvoiceDispatchDialog`; also dispatch a `PENDING` pickup invoice directly in `InvoiceDispatchDialog` with inline `COUNTER` `CASH`/`CARD` fee tender in a single atomic request.

**Acceptance Scenarios**:

1. **Given** a live `PAID` or `PARTIALLY_PAID` pickup invoice without an active consignment, **When** the operator switches it to delivery with address, phone, governorate, positive `plannedDeliveryFee`, `deliveryFeeCollection: "COUNTER"`, and `CASH` or `CARD` tender, **Then** the invoice delivery columns persist, a `DLV-FEE-INV-*` receipt and `DELIVERY_FEE_HELD` ledger entry commit atomically, `invoices.total`/`paidAmount`/`status` remain unchanged, and the invoice surfaces in `readyForDispatch`.
2. **Given** any dispatchable invoice (including `WORKORDER` invoices without an active consignment) in `InvoiceDispatchDialog`, **When** the operator selects `COUNTER` ("يدفعها الزبون الآن بالكاونتر") with `CASH` or confirmed `CARD` tender and submits, **Then** `delivery.dispatchInvoice` records `DLV-FEE-INV-*`, `DELIVERY_FEE_HELD`, invoice/workOrder delivery fields, `deliveryConsignments` (`feeCollection: "COUNTER"`, `deliveryFee`), and dispatch snapshots atomically in one `withTx`.
3. **Given** a switched pickup invoice with a held `COUNTER` fee that has not yet been dispatched, **When** the operator switches it back to direct pickup (`hasDelivery: false`) with explicit fee refund confirmation, **Then** the held fee is refunded via cash drawer/shift governance (or pending non-cash refund) and delivery fields are cleared atomically.

---

### User Story 3 - Spec Kit Reconciliation & Remaining Cross-Department Dead-End Fixes (Priority: P2)

Reconcile `implementation_plan.md` (Waves 1–5) against `origin/main` (`a2d370847`) and in-flight `session/erp-lifecycle-pr3` (`39c33524f`), and resolve all remaining verified dead-ends: `stickyActions: true` on remaining wide operational tables (`SalesReturns`, `PurchaseReturns`, `CommissionRuns`, `WalletOpsDialogs`, `Payroll`, `EmployeeAdvances`, `EmployeePenaltiesTab`, `ExpenseDesktopTable`), thermal `printHrDecisionThermal` in `EmployeePenaltiesTab`, replacing raw `String(date).slice(0, 10)` with `fmtDate` (`WorkOrderDetail`, `InvoiceHeaderCard`, `WorkOrders`, `EmployeeAdvanceRepaymentPanel`), multi-receipt pre-dispatch held fee refund support (`excessFeeRefund.ts`), and barcode workflow `preview`/`dispatch` support for switched pickup invoices and completed work orders (`delivery/workflow/preview.ts`, `delivery/workflow/dispatch.ts`).

**Why this priority**: Closes every remaining gap from `implementation_plan.md` and guarantees that switched orders/invoices and wide operational tables work cleanly end-to-end across all connected departments without touching `erp-lifecycle-pr3`'s 11 claimed files.

**Independent Test**: Verify `stickyActions` pinning at `1366×768` across all listed tables, verify barcode workflow preview/dispatch on `/delivery?tab=workflow` for a switched `PAID` invoice and a `DELIVERED` work order, and verify `excessFeeRefund` when a held fee was previously refunded and re-collected.

**Acceptance Scenarios**:

1. **Given** any of the 8 remaining wide tables (`SalesReturns`, `PurchaseReturns`, `CommissionRuns`, `WalletOpsDialogs`, `Payroll`, `EmployeeAdvances`, `EmployeePenaltiesTab`, `ExpenseDesktopTable`) rendered at `1366×768`, **When** scrolled horizontally, **Then** the `إجراء` action column stays pinned and unclipped with opaque background.
2. **Given** an order or invoice whose held `COUNTER` delivery fee was refunded and later re-collected (or topped up), **When** an excess fee refund is requested pre-dispatch, **Then** `excessFeeRefund` evaluates net held receipts (`IN - OUT`) rather than rejecting `sources.length !== 1`.

---

### Edge Cases

- What happens when `recordDeliveryFeeHeldInTx` is called a second time on the same `workOrderId` or `invoiceId` after a prior held fee was refunded or when increasing the fee? It MUST avoid `uq_ae_dedupe` collision on `DELIVERY_FEE_HELD:WO:{id}` / `DELIVERY_FEE_HELD:INV:{id}` by appending `:R:{receiptId}` when a prior `DELIVERY_FEE_HELD` entry already exists.
- What happens when a `CASH` fee payment is attempted without an open shift or on a closed accounting day? `lockMaterializedCashReceiptSourceForWrite` MUST reject cleanly before writing any delivery field or receipt.
- What happens when `CARD` fee payment is attempted without a confirmed `externalPaymentAttempts` record or with a mismatched amount/device/branch? `lockConfirmedExternalPaymentAttempt` MUST fail closed and roll back the entire transaction.
- What happens when `sourceType === "ONLINE"` storefront invoice is targeted? Storefront online order delivery custody remains governed by the online order fulfillment flow and is rejected cleanly with guidance.
- What happens when two operators concurrently switch and dispatch the same invoice/work order? Canonical lock ordering (`shift`/`externalAttempt` → `deliveryParties` → `workOrders` → `invoices` → `deliveryConsignments`) plus `expectedVersion` / `clientRequestId` idempotency prevents deadlocks and double-charging.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: System MUST persist pre-dispatch delivery intent on `invoices` (`hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryGovernorate`, `plannedDeliveryFee`, `deliveryFeeCollection` stored in physical MySQL column `invoiceDeliveryFeeCollection`) via additive migration `0453_invoice_delivery_plan.sql` without modifying `invoices.deliveryFee` revenue semantics, and carry those columns forward on invoice correction reissue (`server/services/sale/correct.ts`).
- **FR-002**: `workOrders.setDeliveryMethod` MUST accept `deliveryFeeTender` (`CASH` | `CARD`, optional `shiftId`, `channel`, or confirmed `externalPaymentAttemptId`/`externalPaymentDeviceId`) and `governorate`, allowing immediate customer-paid `COUNTER` fee collection or top-up atomically inside `withTx` via `shiftIdForCashTx` / `lockConfirmedExternalPaymentAttempt`, collecting ONCE on the carrier/leader document when `siblings.total > 1` (never double-collecting `DLV-FEE-INV` + `DLV-FEE-WO` or across sibling orders). `workOrders.deliver` (`convertToDirectPickup`) MUST refund or block cleanly when `workOrderFeeHeldNet > 0`.
- **FR-003**: System MUST expose `sales.switchDeliveryMethod` (`salesCashierProcedure`, plus reception `WORKORDER`-scoped access) allowing any live non-online invoice (`PENDING`, `PARTIALLY_PAID`, `PAID`, `WORKORDER`) without an active consignment to switch pickup ↔ delivery with optional immediate `CASH`/`CARD` `COUNTER` fee collection or held-fee refund, syncing linked `workOrders` rows when `sourceType === "WORKORDER"`; full invoice returns (`returnService.ts`) and reversed+cancelled work orders (`reverseDelivery.ts`) MUST refund any remaining unconsigned `DLV-FEE-INV-*` / `DLV-FEE-WO-*` custody atomically so zero fees orphan in `DELIVERY_FEE_HELD`.
- **FR-004**: `delivery.dispatchInvoice`, `delivery.dispatch`, and `delivery.dispatchByBarcode` MUST accept optional `deliveryFeeTender` (including `shiftId` and `channel?: "PRINT_POS" | "SALES_COLLECTION"`) for inline atomic `COUNTER` fee collection in the same `withTx` as consignment creation, sync `invoices`/`workOrders` delivery fields—and on `DELIVERED` `WORKORDER` dispatch, atomically set `workOrders.hasDelivery = true`, recipient address/phone, `deliveryCost`, `deliveryFeeCollection`, `status = "READY"`, `deliveredAt = null`, plus a `workOrderEvents` row alongside `deliveryConsignments` so no split-identity state remains—and support dispatching completed pickup work orders via their live invoice.
- **FR-005**: 2-phase Card external payment initiation/confirmation MUST work without `403 FORBIDDEN` across `reception_clerk`, `retail_cashier`, `print_cashier` (including `PrintPOS` `HeldOrdersDrawer` / `printPos.collectHeldSale` when `remaining === 0` and `includeDeliveryFeeAmount > 0`), and `sales_rep` (`QuotationDetail` quotation conversion deposit via `salesExternalPaymentProcedure` restricted to `channel === "SALES_COLLECTION"` for non-`sales: FULL`); `deliveryRouter` MUST also expose `initiateExternalPayment` & `confirmExternalPayment` under `deliveryCashierProcedure`.
- **FR-006**: `delivery.readyForDispatch` and `delivery.readyForDispatchCount` MUST include switched live invoices (`invoices.hasDelivery = true` with no active consignment and not already listed via a `READY` work order).
- **FR-007**: `recordDeliveryFeeHeldInTx`, `workOrder/cancel.ts`, and `delivery/returns.ts` MUST suffix `:R:{receiptId}` on held-fee collection/refund `dedupeKey` values whenever a prior `DELIVERY_FEE_HELD` / `DELIVERY_FEE_HELD_REFUND` ledger entry exists; `assertNoPendingHeldFeeRefundTx` MUST also match `receipts.invoiceId` + `DLV-FEE-INV-%`/`DLV-FEE-WO-%` markers so corrected/reissued invoices cannot bypass pending refunds; and both `refundHeldInvoiceFeeTx` (`delivery/returns.ts`) and `excessFeeRefund.ts` MUST resolve net held receipts across multiple `IN`/`OUT` rows (supporting `RECEIVED`/`IN_PROGRESS`/`READY` and invoiced `DELIVERED` WOs without active consignments).
- **FR-008**: UI dialogs (`ReclassifyDeliveryDialog`, `DispatchDialog`, `InvoiceDispatchDialog`, `InvoiceDeliverySwitchDialog`, `EditWorkOrderDialog`, `QuickSalesPaymentDialog`, `HeldOrdersDrawer`) and detail/queue pages (`WorkOrderDetail`, `ReceptionOrderQueue` in full parity with `WorkOrderDetail`, `InvoiceDetail`, `Invoices`, `ReceptionInvoiceQueue`, `DeliveryReadyForDispatchTab`, `QuotationDetail`) MUST expose 1:1 RBAC-gated controls for switching pickup → delivery (including `RETURNED` uncollected consignments on `InvoiceDetail`), selecting an open cash shift when >1 open shift exists, paying `COUNTER` fees via Cash or Card, coordinating `QuickSalesPaymentDialog` with `invoices.hasDelivery` without double-charging, and printing 80mm thermal receipts (`printDeliveryFeeHeldReceipt`) while keeping all pages ≤1200 non-empty/non-comment lines (`check:page-size`).
- **FR-009**: Remaining wide operational tables (`SalesReturns`, `PurchaseReturns`, `CommissionRuns`, `WalletOpsDialogs`, `Payroll`, `EmployeeAdvances`, `EmployeePenaltiesTab`, `ExpenseDesktopTable`) MUST pin their `إجراء` action column cleanly (`stickyActions: true` / sticky end cell), `EmployeePenaltiesTab` MUST wire `printHrDecisionThermal`, raw `String(date).slice(0, 10)` in `WorkOrderDetail`, `InvoiceHeaderCard`, `WorkOrders`, and `EmployeeAdvanceRepaymentPanel` MUST use `fmtDate(...)`, `/delivery?tab=workflow` MUST support switched pickup invoices and `DELIVERED` pickup work orders, and any new `client/src/` UI file MUST be registered in `specs/001-macos-sequoia-ui/package-manifest.json` alongside syncing UI counts across `.specify/memory/constitution.md` and `specs/001-macos-sequoia-ui/`.

### Key Entities

- **`invoices` (`drizzle/schema/salesAndReturns.ts`)**: Sales/POS/WorkOrder invoice record extended with `hasDelivery` (boolean, default `false`, NOT NULL), `deliveryAddress` (text, nullable), `deliveryPhone` (varchar 32, nullable), `deliveryGovernorate` (varchar 40, nullable), `plannedDeliveryFee` (decimal 15,2, default `0.00`, NOT NULL), `deliveryFeeCollection` (`COURIER` | `COUNTER` | `SHOP`, default `COURIER`, NOT NULL).
- **`workOrders` (`drizzle/schema/workOrdersAndPrint.ts`)**: Work order record carrying `hasDelivery`, `deliveryAddress`, `deliveryPhone`, `deliveryCost`, `deliveryFeeCollection`, `paymentMode`, `status`, `invoiceId`, synced atomically when its linked invoice is switched/dispatched.
- **`receipts` & `accountingEntries` (`drizzle/schema/cashAndAccounting.ts`)**: Financial custody trail for `DLV-FEE-WO-{id}` / `DLV-FEE-INV-{id}` (`DELIVERY_FEE_HELD`, `DR CASH/CARD`, `CR COURIER_PAYABLE`) and optional `shiftId` / `externalPaymentAttempts` binding.
- **`deliveryConsignments` (`drizzle/schema/deliveryAndFulfillment.ts`)**: Courier custody record created/reactivated upon dispatch with `feeCollection`, `deliveryFee`, `codAmount`, `deliveryAddress`, `governorate`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Switching an in-progress (`RECEIVED`/`IN_PROGRESS`/`READY`) or completed (`DELIVERED`) pickup work order, or a `PENDING`/`PARTIALLY_PAID`/`PAID` pickup invoice, to delivery with a `COUNTER` fee and immediate `CASH` or `CARD` payment completes in one atomic request with 0 cancelled/recreated orders and 100% ledger/receipt/drawer/card-account parity.
- **SC-002**: `pnpm check`, `pnpm check:test-types`, `pnpm check:guards`, `pnpm test:unit`, targeted DB integration tests on `127.0.0.1:3320`, and `pnpm build` all pass with exit code 0.
- **SC-003**: Live Chrome DevTools inspection on `http://127.0.0.1:3020/` verifies all affected UI flows, network mutations, 80mm receipt previews, and `stickyActions` tables at `1366×768` and `1440×900` with 0 console/network errors.
- **SC-004**: Zero files claimed by `erp-lifecycle-pr3` (`node scripts/coord.mjs list`) are modified, `.specify/scripts/verify-ui-package-coverage.py` passes (`0` missing/duplicated), and Spec Kit `check-prerequisites.sh` + `speckit-analyze` report zero critical drift.

## Assumptions

- `erp-lifecycle-pr3` (`session/erp-lifecycle-pr3`) owns its 11 claimed files and will merge independently; all milestones here avoid those 11 files completely.
- `employeeTerminations.pendingGuard` from the earlier draft plan is intentionally satisfied via `FOR UPDATE` pessimistic locking on `employees` + `employeeTerminations` in `promotionService.ts` to avoid breaking migrations on legacy duplicate rows.
